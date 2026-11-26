#!/usr/bin/env python3
"""Verify that browser E2E downloads are real, playable media.

"chrome.downloads state == complete" only proves bytes reached disk, not that
the artifact is a playable media file: the historical fixture inputs were
themselves undecodable dummies, so a byte-perfect save of garbage passed every
check. This module is the content-level gate used by run_e2e.py:

  1. every finished file in the download directory must parse with ffprobe
     and fully decode with ffmpeg (a save of unplayable bytes fails here even
     when the byte count looks right);
  2. the direct-save path is proven by byte identity with the fixture input
     (the server serves the fixture verbatim, so a correct direct download is
     bit-for-bit identical);
  3. the HLS libav-remux path is proven by the job-titled output carrying
     h264 video + aac audio with the expected short duration, fully decodable;
  4. the OPFS audio-concat path is proven by the job-titled output carrying
     an aac audio stream only, fully decodable.

Modes:
  e2e_media_verify.py DOWNLOAD_DIR --fixture-dir HLS_DIR
  e2e_media_verify.py --validate-fixtures HLS_DIR   (input quality gate)
  e2e_media_verify.py --selftest                    (RED/GREEN proof, no browser)
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HLS_JOB_TITLE = "E2E popup closed"
OPFS_JOB_TITLE = "E2E OPFS popup closed"

failures = []


def fail(msg):
    failures.append(msg)
    print("[FAIL]", msg, flush=True)


def ok(msg):
    print("[ok ]", msg, flush=True)


def run(cmd, timeout=60):
    return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)


def ffprobe_json(path):
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        raise RuntimeError("ffprobe is required for media verification (CI installs ffmpeg)")
    proc = run([
        ffprobe, "-v", "error", "-print_format", "json",
        "-show_entries", "format=duration,format_name:stream=codec_type,codec_name",
        path,
    ])
    if proc.returncode != 0:
        return None
    try:
        return json.loads(proc.stdout)
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None


def decodes_clean(path):
    """True when ffmpeg can decode the whole file without a single error."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg is required for media verification")
    proc = run([ffmpeg, "-v", "error", "-xerror", "-i", path, "-map", "0:v?", "-map", "0:a?", "-f", "null", "-"], timeout=120)
    return proc.returncode == 0


def streams(info):
    out = {"video": [], "audio": []}
    for s in (info or {}).get("streams", []):
        kind = s.get("codec_type")
        if kind in out:
            out[kind].append(s.get("codec_name") or "")
    return out


def duration(info):
    try:
        return float((info or {}).get("format", {}).get("duration") or 0)
    except (TypeError, ValueError):
        return 0.0


def require_playable(path, label):
    info = ffprobe_json(path)
    if info is None:
        fail(f"{label}: ffprobe cannot parse {os.path.basename(path)} — saved bytes are not playable media")
        return None
    if not decodes_clean(path):
        fail(f"{label}: {os.path.basename(path)} does not fully decode with ffmpeg")
        return None
    return info


def media_files(root):
    out = []
    for base, _dirs, names in os.walk(root):
        for name in sorted(names):
            if name.startswith(".") or name.endswith((".crdownload", ".download", ".part")):
                continue
            out.append(os.path.join(base, name))
    return out


def verify_downloads(download_dir, fixture_hls):
    """Full content gate for one browser run. Returns True when everything passes."""
    print(f"[verify] scanning {download_dir}", flush=True)
    files = media_files(download_dir)
    if not files:
        fail("no downloaded files found in the dedicated download directory")
        return False

    # Negative control for the historical false positive: nothing in the
    # download directory may be unparseable/undecodable, whatever its name.
    playable = {}
    for path in files:
        rel = os.path.relpath(path, download_dir)
        info = require_playable(path, rel)
        if info is not None:
            playable[path] = info
    if not playable:
        fail("no playable media among the downloaded files")
        return False

    # 1. direct save: byte identity with the fixture input the server served.
    clip_fixture = os.path.join(fixture_hls, "clip.mp4")
    with open(clip_fixture, "rb") as f:
        want = f.read()
    direct = None
    for path in playable:
        with open(path, "rb") as f:
            if f.read() == want:
                direct = path
                break
    if direct:
        info = playable[direct]
        st = streams(info)
        if st["video"] and st["audio"]:
            ok(f"direct save byte-identical to clip.mp4 and playable (v:{st['video'][0]} a:{st['audio'][0]}): {os.path.basename(direct)}")
        else:
            fail(f"direct save {os.path.basename(direct)} lacks expected video+audio streams: {st}")
    else:
        fail("no downloaded file is byte-identical to the served clip.mp4 — direct save unproven")

    # 2. HLS libav remux: job-titled mp4 with h264+aac around the 2s fixture.
    hls_hits = [p for p in playable
                if HLS_JOB_TITLE in os.path.basename(p) and OPFS_JOB_TITLE not in os.path.basename(p)]
    if not hls_hits:
        fail(f"no playable download carries the HLS job title {HLS_JOB_TITLE!r}")
    for path in hls_hits:
        info = playable[path]
        st = streams(info)
        dur = duration(info)
        fmt = info.get("format", {}).get("format_name", "").split(",")
        if "mp4" in fmt and st == {"video": ["h264"], "audio": ["aac"]} and 1.8 <= dur <= 2.3:
            ok(f"HLS remux playable h264/aac {dur:.2f}s: {os.path.basename(path)}")
        else:
            fail(f"HLS remux {os.path.basename(path)} wrong shape: streams={st} duration={dur:.2f}s")

    # 3. OPFS audio concat: job-titled output, audio-only aac, short duration.
    opfs_hits = [p for p in playable if OPFS_JOB_TITLE in os.path.basename(p)]
    if not opfs_hits:
        fail(f"no playable download carries the OPFS job title {OPFS_JOB_TITLE!r}")
    for path in opfs_hits:
        info = playable[path]
        st = streams(info)
        dur = duration(info)
        if st["audio"] and st["audio"][0] == "aac" and not st["video"] and 1.8 <= dur <= 2.3:
            ok(f"OPFS concat playable aac-only {dur:.2f}s: {os.path.basename(path)}")
        else:
            fail(f"OPFS concat {os.path.basename(path)} wrong shape: streams={st} duration={dur:.2f}s")

    if failures:
        print(f"DOWNLOAD VERIFY: FAIL ({len(failures)} problem(s))", flush=True)
        return False
    print("DOWNLOAD VERIFY: PASS", flush=True)
    return True


def validate_fixture_inputs(hls_dir):
    """Input quality gate: the fixture media itself must be playable.

    The original clip.mp4/audio.mp3 were undecodable dummies; every save test
    built on them proved nothing. Run this right after generating fixtures so
    the E2E fails fast at the input instead of passing on garbage.
    """
    bad = []
    expectations = [
        ("clip.mp4", True, True),
        ("audio.mp3", False, True),
        ("slowaudio.aac", False, True),
        ("seg0.ts", True, True),
    ]
    for name, want_video, want_audio in expectations:
        path = os.path.join(hls_dir, name)
        if not os.path.isfile(path):
            bad.append(f"fixture input missing: {name}")
            continue
        info = ffprobe_json(path)
        if info is None:
            bad.append(f"fixture input {name} is not parseable by ffprobe")
            continue
        st = streams(info)
        if bool(st["video"]) != want_video or bool(st["audio"]) != want_audio:
            bad.append(f"fixture input {name} has unexpected streams: {st}")
        if not decodes_clean(path):
            bad.append(f"fixture input {name} does not fully decode")
    for msg in bad:
        print("[FAIL] " + msg, flush=True)
    if bad:
        return False
    print("[ok ] fixture inputs are real playable media (clip/audio/aac/ts)", flush=True)
    return True


def generate_clip(path, seconds=2, vfreq=1000):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg is required to generate media")
    subprocess.run([
        ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
        "-f", "lavfi", "-i", f"sine=frequency={vfreq}:sample_rate=48000",
        "-t", str(seconds), "-c:v", "libx264", "-preset", "ultrafast",
        "-pix_fmt", "yuv420p", "-g", "48", "-c:a", "aac", "-b:a", "96k",
        path,
    ], check=True, timeout=60)


def generate_aac(path, seconds=2, freq=1500):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg is required to generate media")
    subprocess.run([
        ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", f"sine=frequency={freq}:sample_rate=48000",
        "-t", str(seconds), "-c:a", "aac", "-b:a", "96k", "-f", "adts",
        path,
    ], check=True, timeout=60)


def selftest():
    """RED/GREEN proof without a browser.

    RED: the historical false positive — byte-perfect copies of unplayable
    dummy inputs plus garbage job outputs must be rejected.
    GREEN: real ffmpeg-generated media shaped like the browser's output must
    pass. Exit 0 only when every expectation holds.
    """
    global failures
    results = []

    def case(name, build, expect_pass):
        global failures
        root = tempfile.mkdtemp(prefix="ms-verify-selftest-")
        try:
            dl = os.path.join(root, "dl")
            fix = os.path.join(root, "hls")
            os.makedirs(dl)
            os.makedirs(fix)
            build(dl, fix)
            # isolate the failure list: RED cases must not poison GREEN
            saved_failures = failures
            failures = []
            passed = verify_downloads(dl, fix)
            new_failures = len(failures)
            failures = saved_failures
            if expect_pass and passed:
                results.append((name, True, "GREEN passed as expected"))
            elif not expect_pass and not passed and new_failures > 0:
                results.append((name, True, "RED rejected as expected"))
            else:
                results.append((name, False, f"unexpected outcome pass={passed} expected_pass={expect_pass}"))
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def build_red_dummy(dl, fix):
        # The original fixture: ftyp header + zero padding, no moov atom. A
        # byte-perfect 'successful' download of it used to pass every check.
        dummy = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 4096
        with open(os.path.join(fix, "clip.mp4"), "wb") as f:
            f.write(dummy)
        with open(os.path.join(dl, "clip.mp4"), "wb") as f:
            f.write(dummy)
        with open(os.path.join(dl, HLS_JOB_TITLE + ".mp4"), "wb") as f:
            f.write(dummy)
        with open(os.path.join(dl, OPFS_JOB_TITLE + ".aac"), "wb") as f:
            f.write(b"ID3" + b"\x00" * 2048)

    def build_green(dl, fix):
        clip = os.path.join(fix, "clip.mp4")
        generate_clip(clip)
        # direct save: byte-identical copy, as the verbatim fixture server yields
        shutil.copy2(clip, os.path.join(dl, "clip.mp4"))
        # HLS remux output: remuxed pipeline output never matches the source
        # bytes bit-for-bit; a different tone keeps the byte-identity hit honest
        generate_clip(os.path.join(dl, HLS_JOB_TITLE + ".mp4"), seconds=2, vfreq=1200)
        # OPFS concat output: raw ADTS aac
        generate_aac(os.path.join(dl, OPFS_JOB_TITLE + ".aac"), seconds=2)

    def build_red_missing_job(dl, fix):
        clip = os.path.join(fix, "clip.mp4")
        generate_clip(clip)
        shutil.copy2(clip, os.path.join(dl, "clip.mp4"))
        # job outputs never arrived: 'complete' in the UI but nothing on disk

    case("RED dummy-bytes saves (the original false positive)", build_red_dummy, expect_pass=False)
    case("RED job outputs missing", build_red_missing_job, expect_pass=False)
    case("GREEN real media outputs", build_green, expect_pass=True)

    print("", flush=True)
    bad = [r for r in results if not r[1]]
    for name, passed, note in results:
        print(f"[{'ok ' if passed else 'FAIL'}] selftest {name}: {note}", flush=True)
    if bad:
        print("SELFTEST: FAIL", flush=True)
        return False
    print("SELFTEST: PASS (RED cases rejected, GREEN case accepted)", flush=True)
    return True


def main(argv):
    if "--selftest" in argv:
        return selftest()
    if "--validate-fixtures" in argv:
        idx = argv.index("--validate-fixtures")
        return validate_fixture_inputs(argv[idx + 1])
    if len(argv) < 2 or "--fixture-dir" not in argv:
        print(__doc__)
        return False
    download_dir = argv[1]
    fixture_hls = argv[argv.index("--fixture-dir") + 1]
    return verify_downloads(download_dir, fixture_hls)


if __name__ == "__main__":
    try:
        sys.exit(0 if main(sys.argv) else 1)
    except Exception as exc:
        print("VERIFY: FAIL", repr(exc), flush=True)
        sys.exit(1)
