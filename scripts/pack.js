'use strict';
/* Pack the extension into a zip (no external deps; shells out to zip if present). */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const out = path.join(root, 'media-sniper.zip');

const includes = [
  'manifest.json',
  'LICENSE',
  'LICENSE.libav',
  'THIRD_PARTY_NOTICES.md',
  'PRIVACY.md',
  'DISTRIBUTION.md',
  'SUPPORT.md',
  'docs/PERMISSIONS.md',
  'docs/MEMORY.md',
  '_locales/en/messages.json',
  '_locales/ja/messages.json',
  'src/logic.js',
  'src/page-metadata.js',
  'src/bridge.js',
  'src/content.js',
  'src/background-entry.js',
  'src/background-lifecycle.js',
  'src/navigation-refresh.js',
  'src/direct-media-guard.js',
  'src/site-access.js',
  'src/host-access.js',
  'src/referer-rules.js',
  'src/install.js',
  'src/security-bootstrap.js',
  'src/security-guard.js',
  'src/dash-inheritance.js',
  'src/background.js',
  'src/offscreen.html',
  'src/offscreen-policy.js',
  'src/offscreen-streaming.js',
  'src/offscreen.js',
  'src/youtube.js',
  // Historical import path is kept as a tiny compatibility shim only.
  'src/libav/libav-6.5.7.1-h264-aac-mp3.wasm.mjs',
  'src/libav/libav-6.10.9.0-media-sniper.wasm.mjs',
  'src/libav/libav-6.10.9.0-media-sniper.wasm.wasm',
  'src/libav/PROVENANCE.json',
  'popup/i18n.js',
  'popup/site-access-ui.js',
  'popup/access-refresh.js',
  'popup/popup.html',
  'popup/popup.js',
  'popup/rescan-controller.js',
  'popup/meta.js',
  'popup/options.html',
  'popup/options.js',
  'popup/onboarding.html',
  'popup/onboarding.js',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'icons/icon128.png',
];

// Clear the previous artifact before validating anything, but only when run
// as a CLI: at module scope this unlink meant a bare require() deleted
// media-sniper.zip without building anything.
if (require.main === module) {
  try { fs.unlinkSync(out); } catch (e) { /* ignore */ }
}

for (const f of includes) {
  const p = path.join(root, f);
  if (!fs.existsSync(p)) {
    console.error('missing: ' + f);
    process.exit(1);
  }
}

// Requiring this file from a test must not build a zip: the include list is the
// contract that test/pack-manifest.test.js checks against what the extension
// actually loads at runtime.
if (require.main !== module) {
  module.exports = { includes: includes };
  return;
}

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'media-sniper-pack-'));
const fixedTime = new Date('2000-01-01T00:00:00Z');

try {
  for (const f of includes) {
    const source = path.join(root, f);
    const target = path.join(stage, f);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    fs.chmodSync(target, 0o644);
    fs.utimesSync(target, fixedTime, fixedTime);
  }

  // Explicit files avoid directory entries; -X strips host UID/access-time
  // metadata. Fixed staging mtimes make content-identical trees byte-identical.
  execFileSync('zip', ['-X', '-q', out, ...includes], { cwd: stage, stdio: 'inherit' });
  console.log('packed ' + out);
} catch (e) {
  console.error('zip failed: ' + e.message);
  process.exit(1);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
