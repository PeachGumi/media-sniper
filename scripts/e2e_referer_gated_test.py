#!/usr/bin/env python3
"""Referer-gated, masked-extension media E2E: an HLS download from a CDN that
answers 403 unless the request carries the embedding page's Referer, and that
serves its segments under a name the HLS demuxer refuses (.jpg).

This is the shape hianime's stream host creates. Measured on the live site
(2026-09-28): `fetch.nexabloom.top/.../master.m3u8` returns 200 only for
`Referer: https://megaplay.buzz/` - the player iframe's own origin - and 403 for
no referer, for the wrong origin, or for the top page's origin. The extension's
own fetch goes out with an empty Referer (the header is on fetch()'s forbidden
list, so nothing in `headers` can set it) and the download dies as "http 403".

The fixture reproduces that with two origins on one host: the page is served
from 127.0.0.1:<page port>, the media from 127.0.0.1:<media port>, and the media
server rejects anything whose Referer is not exactly the page origin. Its
segments are named `seg-1-f1-v1-a1.jpg` and carry TS bytes, which is the same
shape: ffmpeg's HLS demuxer answers "not in allowed_segment_extensions" for that
name, so the playlist handed to ffmpeg has to carry an accepted extension as a
fragment (the fragment never reaches the server).

Ordering contract (the run is meaningless without it):
  - the bare control fetch happens right after the service worker starts, before
    any fixture tab exists and before any media request can be detected, so the
    automatic referer session rule cannot exist yet (asserted empty first);
  - the fixture page carries a <video> WITHOUT a src attribute, so loading it
    performs no media request; detection is triggered by exactly one explicit
    page-side fetch(), issued only after the dynamic content script
    registration is confirmed ready (no fixed sleeps);
  - the server checks count requests after the save is dispatched, not the
    page's earlier detection fetch.

Verified here:
  1. the gate really rejects a bare request (control fetch from the worker: 403,
     with the rejection recorded server-side as a referer-less request);
  2. the real popup -> worker HLS path completes and writes a real MP4;
  3. after the save, the media server saw the playlist AND the segment with the
     page's Referer, i.e. the value came from the rule, not from the page;
  4. the session rule that did it is scoped to this extension;
  5. the download completes even though every segment is served as .jpg.

Run directly, or through scripts/run_e2e.py with MEDIA_SNIPER_E2E_REFERER=1.
Set MEDIA_SNIPER_EXTENSION_ROOT to point the harness at a pre-packaged/patched
extension tree instead of the checkout; the checkout remains the default.
"""
import asyncio
import hashlib
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from e2e_browser import macos_keychain_args

try:
    import websockets
except ImportError as exc:  # pragma: no cover - environment check
    raise SystemExit("websockets is required for E2E: pip install websockets") from exc

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SEGMENT_FILE = os.path.join(REPO_ROOT, "test", "fixture", "hls", "realseg0.ts")
PLAYLIST_PATH = "/hls/refgate/index.m3u8"
SEGMENT_PATH = "/hls/refgate/seg-1-f1-v1-a1.jpg"
verdict = {"steps": [], "pass": False}
media_log = []      # (path, referer) for every media request
rejected_log = []   # (path, referer) for every 403
PAGE_ORIGIN = [""]  # filled in main()


def step(name, ok, detail=""):
    verdict["steps"].append({"step": name, "ok": bool(ok), "detail": str(detail or "")[:300]})
    print(f"[{'ok ' if ok else 'FAIL'}] {name} {str(detail or '')[:200]}", flush=True)


def free_port():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def find_browser():
    env_browser = os.environ.get("MEDIA_SNIPER_BRAVE")
    if env_browser and os.path.exists(env_browser):
        return env_browser
    for candidate in [
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        shutil.which("brave-browser") or "",
        shutil.which("google-chrome") or "",
    ]:
        if candidate and os.path.exists(candidate):
            return candidate
    return None


def same_origin(a, b):
    def origin(url):
        parts = urllib.parse.urlsplit(url or "")
        defaults = {"http": 80, "https": 443}
        port = parts.port
        return parts.scheme, parts.hostname, defaults[parts.scheme] if port is None else port

    try:
        return bool(a and b) and origin(a) == origin(b)
    except (KeyError, ValueError):
        return False


def make_harness():
    """Copy the extension into a harness dir and overlay the loopback host
    permission. MEDIA_SNIPER_EXTENSION_ROOT selects the source tree so a
    packaged or pre-patched build can be E2E'd without misreading the checkout;
    the checkout itself stays the default."""
    src = os.environ.get("MEDIA_SNIPER_EXTENSION_ROOT") or REPO_ROOT
    if not os.path.exists(os.path.join(src, "manifest.json")):
        raise SystemExit(f"extension root has no manifest.json: {src}")
    dst = tempfile.mkdtemp(prefix="media-sniper-referer-harness-")
    shutil.rmtree(dst)
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns(".git", ".venv", "node_modules", "media-sniper.zip"))
    manifest_path = os.path.join(dst, "manifest.json")
    with open(manifest_path, encoding="utf-8") as handle:
        manifest = json.load(handle)
    # Same overlay every functional run uses: the interactive host grant cannot
    # be approved by a headless browser.
    manifest["host_permissions"] = ["http://127.0.0.1/*"]
    with open(manifest_path, "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    return dst


def get_json(base, path):
    with urllib.request.urlopen(base + path, timeout=5) as response:
        return json.load(response)


def open_tab(base, url):
    request = urllib.request.Request(base + "/json/new?" + urllib.parse.quote(url, safe=":/?=&"), method="PUT")
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


async def evaluate(ws_url, expression, timeout=45):
    async with websockets.connect(ws_url, max_size=50 * 1024 * 1024) as ws:
        await ws.send(json.dumps({"id": 1, "method": "Runtime.enable"}))
        await ws.recv()
        await ws.send(json.dumps({
            "id": 2,
            "method": "Runtime.evaluate",
            "params": {"expression": expression, "awaitPromise": True, "returnByValue": True},
        }))
        deadline = time.time() + timeout
        while time.time() < deadline:
            message = json.loads(await asyncio.wait_for(ws.recv(), timeout=max(0.1, deadline - time.time())))
            if message.get("id") != 2:
                continue
            result = message.get("result", {})
            if result.get("exceptionDetails"):
                raise RuntimeError(json.dumps(result["exceptionDetails"])[:400])
            remote = result.get("result", {})
            return remote.get("value", remote.get("description"))
    raise TimeoutError("Runtime.evaluate timed out")


async def find_target(base, predicate, seconds=40):
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            for target in get_json(base, "/json/list"):
                if predicate(target):
                    return target
        except Exception:
            pass
        await asyncio.sleep(0.25)
    return None


# NOTE: the <video> deliberately carries no src attribute. Loading this page
# must perform no media request at all; detection is triggered by one explicit
# page-side fetch() issued by the harness after the detector is confirmed ready.
PAGE_HTML = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Referer gate fixture</title></head>
<body><h1>referer gate</h1>
<video id="v" controls width="320"></video>
</body></html>
"""


class PageHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?")[0] == "/hls/refgate.html":
            body = PAGE_HTML.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_error(404)

    def log_message(self, *args):
        pass


class MediaHandler(BaseHTTPRequestHandler):
    def _gate_headers(self):
        # The page-side detection fetch is cross-port, so the media server must
        # answer CORS for the body to be readable; ACAO:* is enough because no
        # credentials are used. no-store keeps every response out of the cache
        # so each logged request is a real network hit.
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")

    def do_GET(self):
        path = self.path.split("?")[0]
        referer = self.headers.get("Referer")
        media_log.append((path, referer))
        if not path.startswith("/hls/refgate/"):
            self.send_error(404)
            return
        if referer != PAGE_ORIGIN[0]:
            rejected_log.append((path, referer))
            body = b"blocked: the player's referer is required"
            self.send_response(403)
            self.send_header("Content-Type", "text/plain")
            self._gate_headers()
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path.endswith("index.m3u8"):
            body = b"#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2.000000,\nseg-1-f1-v1-a1.jpg\n#EXT-X-ENDLIST\n"
            self.send_response(200)
            self.send_header("Content-Type", "application/vnd.apple.mpegurl")
            self._gate_headers()
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path == SEGMENT_PATH:
            # Masked extension, TS bytes below it - exactly what the CDN serves.
            with open(SEGMENT_FILE, "rb") as handle:
                body = handle.read()
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self._gate_headers()
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_error(404)

    def log_message(self, *args):
        pass


PAGE_PORT = [0]
MEDIA_PORT = [0]


def start_server(handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def probe(port, path, referer=None):
    request = urllib.request.Request(f"http://127.0.0.1:{port}{path}")
    if referer:
        request.add_header("Referer", referer)
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            return response.status, response.read()[:64]
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()[:64]


def ffprobe_stream_summary(ffprobe, path):
    result = subprocess.run(
        [ffprobe, "-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json", path],
        capture_output=True, text=True, timeout=15, check=False)
    if result.returncode != 0:
        raise ValueError(result.stderr.strip() or f"ffprobe exit {result.returncode}")
    parsed = json.loads(result.stdout)
    return {s["codec_type"] for s in parsed.get("streams", [])}, float(parsed["format"]["duration"])


async def main():
    if not os.path.exists(SEGMENT_FILE):
        raise SystemExit(f"fixture segment missing: {SEGMENT_FILE}")
    browser = find_browser()
    if not browser:
        raise SystemExit("no Chromium browser found")
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        raise SystemExit("ffprobe is required to verify the saved MP4")

    page_server = start_server(PageHandler)
    media_server = start_server(MediaHandler)
    PAGE_PORT[0] = page_server.server_address[1]
    MEDIA_PORT[0] = media_server.server_address[1]
    PAGE_ORIGIN[0] = f"http://127.0.0.1:{PAGE_PORT[0]}/"
    page_url = f"http://127.0.0.1:{PAGE_PORT[0]}/hls/refgate.html"
    playlist_url = f"http://127.0.0.1:{MEDIA_PORT[0]}{PLAYLIST_PATH}"

    # The gate itself, before any browser is involved: this is what makes the
    # rest of the test meaningful.
    code_no_ref, _ = probe(MEDIA_PORT[0], PLAYLIST_PATH)
    code_wrong_ref, _ = probe(MEDIA_PORT[0], PLAYLIST_PATH, referer=f"http://127.0.0.1:{MEDIA_PORT[0]}/")
    code_ok, body = probe(MEDIA_PORT[0], PLAYLIST_PATH, referer=PAGE_ORIGIN[0])
    step("fixture gate rejects a request without the player's referer", code_no_ref == 403, f"status={code_no_ref}")
    step("fixture gate rejects the media origin's own referer", code_wrong_ref == 403, f"status={code_wrong_ref}")
    step("fixture gate serves the playlist with the page referer",
         code_ok == 200 and b"#EXTM3U" in body, f"status={code_ok} body={body[:32]!r}")
    rejected_log.clear()
    media_log.clear()

    harness = make_harness()
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    profile = tempfile.mkdtemp(prefix="media-sniper-referer-profile-")
    download_dir = os.path.join(profile, "downloads")
    os.makedirs(os.path.join(profile, "Default"), exist_ok=True)
    os.makedirs(download_dir, exist_ok=True)
    with open(os.path.join(profile, "Default", "Preferences"), "w", encoding="utf-8") as handle:
        json.dump({"download": {"prompt_for_download": False, "default_directory": download_dir, "directory_upgrade": True}}, handle)
    log = open(os.path.join(profile, "browser.log"), "w", encoding="utf-8")
    brave = subprocess.Popen([
        browser, "--headless=new", *macos_keychain_args(), f"--remote-debugging-port={port}", f"--user-data-dir={profile}",
        f"--disable-extensions-except={harness}", f"--load-extension={harness}",
        "--no-first-run", "--no-default-browser-check", "--disable-gpu",
        "--autoplay-policy=no-user-gesture-required", "about:blank",
    ], stdout=log, stderr=log)
    try:
        sw = await find_target(base, lambda t: t.get("type") == "service_worker" and t.get("url", "").endswith("/src/background-entry.js"))
        step("service worker started", sw is not None, str((sw or {}).get("url") or ""))
        if not sw:
            return
        sw_ws = sw["webSocketDebuggerUrl"]
        extension_id = sw["url"].split("/")[2]

        # --- Control phase: before any fixture tab or media request exists. ---
        # The referer session rule is installed by the extension when it first
        # sees the gated media; the bare control is only meaningful while no
        # rule can exist yet, so assert that explicitly instead of assuming it.
        pre_rules = await evaluate(sw_ws, "chrome.declarativeNetRequest.getSessionRules()", timeout=20)
        step("no session rules exist before detection", pre_rules == [], json.dumps(pre_rules)[:200])
        if pre_rules != []:
            return

        control_log_offset = len(media_log)
        control_reject_offset = len(rejected_log)
        control = await evaluate(sw_ws,
            "(async () => { try { const r = await fetch(%s, {cache:'no-store'}); return String(r.status); } catch (e) { return 'ERR ' + e.message; } })()"
            % json.dumps(playlist_url), timeout=30)
        step("the extension's own bare request is refused by the gate", control == "403", f"status={control}")
        # Strict server-side confirmation: exactly the playlist path, exactly a
        # missing Referer, recorded as a 403 by the gate since the control.
        post_control = media_log[control_log_offset:]
        post_control_rejected = rejected_log[control_reject_offset:]
        bare_hit = post_control == [(PLAYLIST_PATH, None)] and post_control_rejected == [(PLAYLIST_PATH, None)]
        step("that refusal really came from the referer check",
             bare_hit,
             json.dumps({"media": post_control, "rejected": post_control_rejected})[:250])
        if control != "403" or not bare_hit:
            return

        # Wait for dynamic registration before navigating the fixture: a script
        # registered after navigation does not inject into that document.
        registered = []
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            registered = await evaluate(sw_ws,
                "chrome.scripting.getRegisteredContentScripts().then(r => r.map(s => s.id))", timeout=5)
            if "media-sniper-sites" in registered:
                break
            await asyncio.sleep(0.25)
        step("dynamic detector content script registered", "media-sniper-sites" in registered, str(registered))
        if "media-sniper-sites" not in registered:
            return

        open_tab(base, f"chrome-extension://{extension_id}/popup/popup.html")
        popup = await find_target(base, lambda t: "popup/popup.html" in t.get("url", ""))
        step("popup context opened", popup is not None, str((popup or {}).get("url") or ""))
        if not popup:
            return
        popup_ws = popup["webSocketDebuggerUrl"]

        open_tab(base, page_url)
        page = await find_target(base, lambda t: t.get("type") == "page" and str(PAGE_PORT[0]) in t.get("url", ""))
        step("fixture page opened", page is not None, str((page or {}).get("url") or ""))
        if not page:
            return
        page_ws = page["webSocketDebuggerUrl"]
        # The fixture video carries no src, so nothing has been requested yet.
        step("the fixture page itself requested no media",
             len(media_log) == control_log_offset + 1,
             json.dumps(media_log[control_log_offset + 1:])[:200])

        tab_id = await evaluate(sw_ws, "chrome.tabs.query({active:true,currentWindow:true}).then(t => t[0] && t[0].id)", timeout=20)

        # Exactly one explicit page-side media request, after the detector is
        # confirmed ready. It carries the page's own referer, so the gate serves
        # it; every later playlist/segment hit is attributed by log offset.
        fetch_result = await evaluate(page_ws,
            "(async () => { try { const r = await fetch(%s, {cache:'no-store'}); await r.text(); return String(r.status); } catch (e) { return 'ERR ' + e.message; } })()"
            % json.dumps(playlist_url), timeout=30)
        step("the single page-side detection fetch is served", fetch_result == "200", f"status={fetch_result}")
        if fetch_result != "200":
            return

        detected = []
        deadline = time.time() + 30
        while time.time() < deadline:
            raw = await evaluate(popup_ws,
                "chrome.runtime.sendMessage({type:'ms-get-items', tabId: %d}).then(r => JSON.stringify((r && r.items) || []))" % tab_id,
                timeout=20)
            try:
                detected = json.loads(raw) if raw else []
            except Exception:
                detected = []
            if any(str(item.get("url", "")) == playlist_url for item in detected):
                break
            await asyncio.sleep(0.5)
        item = next((i for i in detected if str(i.get("url", "")) == playlist_url), None)
        step("cross-origin playlist detected with exact URL", item is not None,
             json.dumps(item or {}, ensure_ascii=False)[:200])
        if not item:
            return
        step("the detected item is classified as hls",
             str(item.get("kind") or "") == "hls", str(item.get("kind")))
        # Attribution is origin identity, not a string prefix: the extension
        # reports an origin-only pageUrl, so compare scheme/host/port from
        # urlsplit on both sides regardless of whether a path is present.
        step("detected item is attributed to the fixture page's origin",
             same_origin(item.get("pageUrl"), page_url) and not same_origin(item.get("pageUrl"), playlist_url),
             str(item.get("pageUrl")))

        # Exclude the page's earlier detection fetch from the save checks.
        pre_save_log_offset = len(media_log)
        save_reject_offset = len(rejected_log)

        accepted = await evaluate(popup_ws, """
          (() => new Promise(function (resolve) {
            chrome.runtime.sendMessage({
              type: 'ms-hls-download', url: %s, kind: 'hls', tabId: %d,
              title: 'referer gate E2E', pageUrl: %s
            }, function (response) {
              resolve(JSON.stringify({response: response || null, error: chrome.runtime.lastError ? chrome.runtime.lastError.message : null}));
            });
          }))()
        """ % (json.dumps(playlist_url), tab_id, json.dumps(item["pageUrl"])), timeout=60)
        step("hls save accepted", '"started":true' in str(accepted).replace(" ", ""), accepted)

        job = None
        deadline = time.time() + 150
        while time.time() < deadline:
            raw = await evaluate(popup_ws,
                "chrome.runtime.sendMessage({type:'ms-get-jobs'}).then(r => JSON.stringify(r))", timeout=20)
            try:
                jobs = (json.loads(raw) or {}).get("jobs") or []
            except Exception:
                jobs = []
            job = next((j for j in jobs if str(j.get("title") or "") == "referer gate E2E"), None)
            if job and job.get("status") in ("complete", "failed"):
                break
            await asyncio.sleep(1)
        step("hls job completed", bool(job and job.get("status") == "complete"),
             json.dumps(job or {}, ensure_ascii=False)[:250])
        if not job or job.get("status") != "complete":
            return

        post_save = media_log[pre_save_log_offset:]
        step("the gate served the playlist to a request carrying the page referer",
             (PLAYLIST_PATH, PAGE_ORIGIN[0]) in post_save, json.dumps(post_save))
        step("the gate served the .jpg segment to a request carrying the page referer",
             (SEGMENT_PATH, PAGE_ORIGIN[0]) in post_save, json.dumps(post_save))
        step("the save produced no referer rejection",
             len(rejected_log) == save_reject_offset,
             json.dumps(rejected_log[save_reject_offset:])[:200])

        rules = await evaluate(sw_ws,
            "chrome.declarativeNetRequest.getSessionRules().then(r => JSON.stringify(r))", timeout=20)
        try:
            parsed_rules = json.loads(rules) if rules else []
        except Exception:
            parsed_rules = []
        mine = [r for r in parsed_rules
                if any(h.get("header", "").lower() == "referer" and h.get("value") == PAGE_ORIGIN[0]
                       for h in ((r.get("action") or {}).get("requestHeaders") or []))]
        step("a session rule carries the page referer for the media host", bool(mine), json.dumps(rules)[:250])
        step("that rule is scoped to this extension's own requests",
             bool(mine) and ((mine[0].get("condition") or {}).get("initiatorDomains") == [extension_id]),
             json.dumps((mine[0] if mine else {}).get("condition") or {})[:200])

        downloads = await evaluate(sw_ws, "chrome.downloads.search({}).then(d => JSON.stringify(d))", timeout=20)
        try:
            entries = json.loads(downloads) if downloads else []
        except Exception:
            entries = []
        entry = next((d for d in entries if d.get("state") == "complete" and "referer gate E2E" in str(d.get("filename") or "")), None)
        step("saved file reported complete by chrome.downloads", entry is not None, json.dumps(entry or {})[:250])
        saved = os.path.join(download_dir, os.path.basename(str((entry or {}).get("filename") or ""))) if entry else None
        if saved and os.path.exists(saved):
            with open(saved, "rb") as handle:
                head = handle.read(16)
            size = os.path.getsize(saved)
            with open(saved, "rb") as handle:
                digest = hashlib.sha256(handle.read()).hexdigest()[:16]
            step("saved file is a real MP4", head[4:8] == b"ftyp" and size > 50000,
                 f"size={size} head={head!r} sha256={digest}")
            name = "saved MP4 carries video+audio and the segment's duration"
            try:
                streams, duration = ffprobe_stream_summary(ffprobe, saved)
                step(name, streams == {"video", "audio"} and 1.5 <= duration <= 2.6,
                     f"streams={sorted(streams)} duration={duration:.3f}s")
            except (KeyError, ValueError, subprocess.TimeoutExpired) as exc:
                step(name, False, str(exc))
        else:
            step("saved file exists on disk", False, str(saved))
        verdict["pass"] = all(s["ok"] for s in verdict["steps"])
    finally:
        for process in (brave,):
            if process.poll() is None:
                process.terminate()
            try:
                process.wait(timeout=10)
            except Exception:
                process.kill()
        page_server.shutdown()
        media_server.shutdown()
        log.close()
        if "--keep" not in sys.argv:
            shutil.rmtree(profile, ignore_errors=True)
            shutil.rmtree(harness, ignore_errors=True)
        else:
            print("kept:", profile, harness)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except SystemExit:
        raise
    except Exception:
        traceback.print_exc()
        print("REFERER GATE E2E:", json.dumps({"pass": False, "error": "exception"}, ensure_ascii=False))
        sys.exit(1)
    print("REFERER GATE E2E:", json.dumps({"pass": bool(verdict["pass"]),
                                           "steps": [{k: v for k, v in s.items() if k != "detail"} for s in verdict["steps"]]},
                                          ensure_ascii=False))
    sys.exit(0 if verdict["pass"] else 1)
