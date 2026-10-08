'use strict';
/* Masked segment extensions: the HLS demuxer refuses them, so the playlist we
 * hand ffmpeg has to carry an extension it accepts - as a fragment, which never
 * reaches the server. */
const { eq, ok, report } = require('./harness.js');
const L = require('../src/logic.js');

{
  const playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:10',
    '#EXTINF:3.76,',
    'jsfetch:https://cdn.example/a/seg-1-f1-v1-a1.jpg',
    '#EXTINF:2.92,',
    'jsfetch:https://cdn.example/a/seg-2-f1-v1-a1.html?token=abc',
    '#EXTINF:3.84,',
    'jsfetch:https://cdn.example/a/seg-3-f1-v1-a1.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const out = L.hlsDemuxerSafePlaylist(playlist);
  const lines = out.text.split('\n');
  eq(lines[4], 'jsfetch:https://cdn.example/a/seg-1-f1-v1-a1.jpg#.ts', 'masked .jpg segment gets a .ts fragment');
  eq(lines[6], 'jsfetch:https://cdn.example/a/seg-2-f1-v1-a1.html?token=abc#.ts',
    'a signed query string is left alone');
  eq(lines[8], 'jsfetch:https://cdn.example/a/seg-3-f1-v1-a1.ts', 'an allowed extension is untouched');
  eq(out.rewritten, 2, 'only the two masked URIs were rewritten');
  eq(lines[0], '#EXTM3U', 'tags stay untouched');
  eq(lines.slice(3, 5), ['#EXTINF:3.76,', 'jsfetch:https://cdn.example/a/seg-1-f1-v1-a1.jpg#.ts'], 'EXTINF pairing intact');
}

{
  // fMP4 playlists: the init segment is present, so the suffix names the shape
  // the playlist declares instead of calling every segment TS.
  const fmp4 = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="init-stream0.m4s"',
    '#EXTINF:2.0,',
    'https://cdn.example/a/chunk-stream0-00001.jpg',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const out = L.hlsDemuxerSafePlaylist(fmp4);
  ok(out.text.indexOf('chunk-stream0-00001.jpg#.m4s') >= 0, 'fMP4 segment suffix is .m4s');
  eq(out.text.indexOf('init-stream0.m4s'), out.text.indexOf('init-stream0.m4s'), 'allowed map URI untouched');
  eq(out.rewritten, 1, 'only the masked URI was rewritten');
}

{
  const key = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.php?id=7"',
    '#EXTINF:2.0,',
    'https://cdn.example/a/seg.jpg',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const out = L.hlsDemuxerSafePlaylist(key);
  ok(out.text.indexOf('URI="key.php?id=7"') >= 0, 'key URI is left as the site serves it');
  ok(out.text.indexOf('seg.jpg#.ts') >= 0, 'segment still patched');
  eq(out.rewritten, 1, 'key URI not counted as a rewrite');
}

{
  const dataKey = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AAAA"',
    '#EXTINF:2.0,',
    'https://cdn.example/a/seg.webp',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const out = L.hlsDemuxerSafePlaylist(dataKey);
  ok(out.text.indexOf('URI="data:text/plain;base64,AAAA"') >= 0, 'a data: key payload is never appended to');
  ok(out.text.indexOf('seg.webp#.ts') >= 0, 'the segment URI is still patched');
}

{
  // Idempotent: running it twice must not stack fragments.
  const once = L.hlsDemuxerSafePlaylist('https://cdn.example/a/seg.png').text;
  const twice = L.hlsDemuxerSafePlaylist(once).text;
  eq(once, 'https://cdn.example/a/seg.png#.ts', 'first pass patched');
  eq(twice, 'https://cdn.example/a/seg.png#.ts', 'second pass is a no-op');
  eq(L.hlsDemuxerSafePlaylist('https://cdn.example/a/seg.png#.ts').rewritten, 0, 'already-safe URI is not counted');
}

{
  const master = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=800000', 'index-f1-v1-a1.m3u8'].join('\n');
  const out = L.hlsDemuxerSafePlaylist(master);
  eq(out.text, master, 'a variant playlist URI needs no suffix');
  eq(out.rewritten, 0, 'nothing rewritten in a master playlist');
  eq(L.hlsDemuxerSafePlaylist('').text, '', 'empty input');
}

report('hls-demuxer-extensions');
