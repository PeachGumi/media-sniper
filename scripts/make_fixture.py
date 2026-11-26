#!/usr/bin/env python3
"""Create a tiny HLS fixture: master + media playlist + fake .ts segments."""
import os

out = "test/fixture/hls"
os.makedirs(out, exist_ok=True)

master = """#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
media.m3u8
"""

media_lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:2"]
for i in range(8):
    seg = f"seg{i}.ts"
    # fake TS segment: real downloads test the pipeline, content doesn't matter
    with open(os.path.join(out, seg), "wb") as f:
        f.write(b"\x47" + bytes([i]) * 187)  # 188-byte TS sync byte
    media_lines.append("#EXTINF:2.000,")
    media_lines.append(seg)
media_lines.append("#EXT-X-ENDLIST")

with open(os.path.join(out, "master.m3u8"), "w") as f:
    f.write(master)
with open(os.path.join(out, "media.m3u8"), "w") as f:
    f.write("\n".join(media_lines) + "\n")

# plain mp4-ish page asset: serve an existing real mp4 if we have one, else tiny file
page = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>MediaSniper test page</title></head>
<body>
<h1>test page</h1>
<video id="v1" src="clip.mp4" controls width="320"></video>
<video id="v2" src="hls/master.m3u8" controls width="320"></video>
<audio id="a1" src="audio.mp3" controls></audio>
</body></html>
"""
with open(os.path.join(out, "index.html"), "w") as f:
    f.write(page)

# Media files must be real playable media: the original stand-ins (an ftyp
# header with zero padding, a bare ID3 header) made every download test a
# false positive because even byte-perfect saves were unplayable. Generating
# them needs ffmpeg, exactly like the HLS fixtures in run_e2e.py.
import shutil
import subprocess

ffmpeg = shutil.which("ffmpeg")
if not ffmpeg:
    raise SystemExit("ffmpeg is required to generate playable fixture media")

subprocess.run([
    ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
    "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000",
    "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "48",
    "-c:a", "aac", "-b:a", "96k",
    os.path.join(out, "clip.mp4"),
], check=True)
subprocess.run([
    ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000",
    "-t", "2", "-c:a", "libmp3lame", "-b:a", "96k",
    os.path.join(out, "audio.mp3"),
], check=True)

print("fixture written to", out)
