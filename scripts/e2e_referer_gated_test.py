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

Verified here:
  1. the gate really rejects a bare request (control fetch from the worker: 403);
  2. the real popup -> worker HLS path completes and writes a real MP4;
  3. the media server saw the playlist AND the segment with the page's Referer,
     i.e. the value came from the rule, not from the page;
  4. the session rule that did it is scoped to this extension;
  5. the download completes even though every segment is served as .jpg.

Run directly, or through scripts/run_e2e.py with MEDIA_SNIPER_E2E_REFERER=1.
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


def make_harness():
    dst = tempfile.mkdtemp(prefix="media-sniper-referer-harness-")
    shutil.rmtree(dst)
    shutil.copytree(REPO_ROOT, dst, ignore=shutil.ignore_patterns(".git", ".venv", "node_modules", "media-sniper.zip"))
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


PAGE_HTML = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Referer gate fixture</title></head>
<body><h1>referer gate</h1>
<video id="v" src="MEDIA_PLAYLIST" controls width="320"></video>
</body></html>
"""


class PageHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?")[0] == "/hls/refgate.html":
            body = PAGE_HTML.replace("MEDIA_PLAYLIST", f"http://127.0.0.1:{MEDIA_PORT[0]}/hls/refgate/index.m3u8").encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_error(404)

    def log_message(self, *args):
        pass


class MediaHandler(BaseHTTPRequestHandler):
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
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path.endswith("index.m3u8"):
            body = b"#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2.000000,\nseg-1-f1-v1-a1.jpg\n#EXT-X-ENDLIST\n"
            self.send_response(200)
            self.send_header("Content-Type", "application/vnd.apple.mpegurl")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path.endswith("seg-1-f1-v1-a1.jpg"):
            # Masked extension, TS bytes below it - exactly what the CDN serves.
            with open(SEGMENT_FILE, "rb") as handle:
                body = handle.read()
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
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


async def main():
    if not os.path.exists(SEGMENT_FILE):
        raise SystemExit(f"fixture segment missing: {SEGMENT_FILE}")
    browser = find_browser()
    if not browser:
        raise SystemExit("no Chromium browser found")

    page_server = start_server(PageHandler)
    media_server = start_server(MediaHandler)
    PAGE_PORT[0] = page_server.server_address[1]
    MEDIA_PORT[0] = media_server.server_address[1]
    PAGE_ORIGIN[0] = f"http://127.0.0.1:{PAGE_PORT[0]}/"
    page_url = f"http://127.0.0.1:{PAGE_PORT[0]}/hls/refgate.html"
    playlist_url = f"http://127.0.0.1:{MEDIA_PORT[0]}/hls/refgate/index.m3u8"
    segment_url = f"http://127.0.0.1:{MEDIA_PORT[0]}/hls/refgate/seg-1-f1-v1-a1.jpg"

    # The gate itself, before any browser is involved: this is what makes the
    # rest of the test meaningful.
    code_no_ref, _ = probe(MEDIA_PORT[0], "/hls/refgate/index.m3u8")
    code_wrong_ref, _ = probe(MEDIA_PORT[0], "/hls/refgate/index.m3u8", referer=f"http://127.0.0.1:{MEDIA_PORT[0]}/")
    code_ok, body = probe(MEDIA_PORT[0], "/hls/refgate/index.m3u8", referer=PAGE_ORIGIN[0])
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
        tab_id = await evaluate(sw_ws, "chrome.tabs.query({active:true,currentWindow:true}).then(t => t[0] && t[0].id)", timeout=20)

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
            if any(str(item.get("url", "")).startswith(playlist_url) for item in detected):
                break
            await asyncio.sleep(0.5)
        item = next((i for i in detected if str(i.get("url", "")).startswith(playlist_url)), None)
        step("cross-origin playlist detected", item is not None,
             json.dumps(item or {}, ensure_ascii=False)[:200])
        if not item:
            return
        step("detected item carries the frame that reported it",
             str(item.get("pageUrl") or "").startswith(page_url), str(item.get("pageUrl")))

        # Control: the worker's own request, before any rule exists. This is the
        # 403 the user saw on the live site.
        control = await evaluate(sw_ws,
            "(async () => { try { const r = await fetch(%s, {cache:'reload'}); return String(r.status); } catch (e) { return 'ERR ' + e.message; } })()"
            % json.dumps(playlist_url), timeout=30)
        step("the extension's own bare request is refused by the gate", control == "403", f"status={control}")
        step("that refusal really came from the referer check",
             any(path == "/hls/refgate/index.m3u8" and referer != PAGE_ORIGIN[0] for path, referer in rejected_log),
             json.dumps(rejected_log[:3]))

        accepted = await evaluate(popup_ws, """
          (() => new Promise(function (resolve) {
            chrome.runtime.sendMessage({
              type: 'ms-hls-download', url: %s, kind: 'hls', tabId: %d,
              title: 'referer gate E2E', pageUrl: %s
            }, function (response) {
              resolve(JSON.stringify({response: response || null, error: chrome.runtime.lastError ? chrome.runtime.lastError.message : null}));
            });
          }))()
        """ % (json.dumps(playlist_url), tab_id, json.dumps(page_url)), timeout=60)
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

        served = {(path, referer) for path, referer in media_log if referer == PAGE_ORIGIN[0]}
        step("the gate served the playlist to a request carrying the page referer",
             any(path == "/hls/refgate/index.m3u8" for path, _ in served), json.dumps(sorted(served))[:250])
        step("the gate served the .jpg segment to a request carrying the page referer",
             any(path.endswith("seg-1-f1-v1-a1.jpg") for path, _ in served), json.dumps(sorted(served))[:250])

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
            step("saved file is a real MP4", head[4:8] == b"ftyp" and size > 50000,
                 f"size={size} head={head!r} sha256={hashlib.sha256(open(saved,'rb').read()).hexdigest()[:16]}")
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
