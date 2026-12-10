'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { eq, ok, report } = require('./harness.js');

const contentSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'content.js'), 'utf8');
const injected = [];
const messages = [];
const windowHandlers = [];
const timers = [];
const chrome = {
  runtime: {
    getURL: function (file) { return 'chrome-extension://extid/' + file; },
    lastError: null,
    sendMessage: function (message, callback) {
      messages.push(message);
      if (callback) callback({ ok: true });
    },
    onMessage: { addListener: function () {} },
  },
};
const document = {
  head: { appendChild: function (script) { injected.push(script.src); } },
  documentElement: { appendChild: function (script) { injected.push(script.src); } },
  createElement: function () { return { async: true, src: '', onload: null, remove: function () {} }; },
  addEventListener: function () {},
};
const ctx = {
  console,
  chrome,
  document,
  location: { href: 'https://site.test/watch/1', hostname: 'site.test', origin: 'https://site.test' },
  setTimeout: function (fn) { timers.push(fn); return timers.length; },
  setInterval: function () { return 1; },
  clearInterval: function () {},
  window: null,
  globalThis: null,
};
ctx.window = ctx;
ctx.top = ctx;
ctx.globalThis = ctx;
ctx.addEventListener = function (type, fn) { if (type === 'message') windowHandlers.push(fn); };
vm.createContext(ctx);
vm.runInContext(contentSrc, ctx, { filename: 'content.js' });

eq(injected, [
  'chrome-extension://extid/src/logic.js',
  'chrome-extension://extid/src/page-metadata.js',
  'chrome-extension://extid/src/bridge.js',
], 'content injects logic, metadata adapter, then bridge');

const mediaHandler = windowHandlers[0];
ok(typeof mediaHandler === 'function', 'content installs bridge relay');
function bridgeEvent(data) {
  // The production relay only accepts same-window, same-origin messages.
  // In a vm context the `window` object inside the sandbox is not identical
  // to the sandbox itself, so take the inner reference for the event source.
  return { data: data, source: vm.runInContext('window', ctx), origin: ctx.location.origin };
}

mediaHandler(bridgeEvent({
  source: 'media-sniper-bridge', type: 'media',
  url: 'https://cdn.test/clip.mp4', kind: 'video', contentType: 'video/mp4',
  size: 0, via: 'metadata', title: 'Metadata title', metadataSource: 'og', vimeoId: '123456789',
}));
const flush = timers[timers.length - 1];
ok(typeof flush === 'function', 'content queues bridge reports');
flush();
const reportMessage = messages.find((m) => m.type === 'ms-report');
ok(!!reportMessage, 'content forwards metadata report to background');
eq(reportMessage && reportMessage.items[0], {
  url: 'https://cdn.test/clip.mp4', kind: 'video', contentType: 'video/mp4',
  size: 0, via: 'metadata', pageUrl: undefined, duration: undefined,
  title: 'Metadata title', metadataSource: 'og', vimeoId: '123456789',
}, 'content keeps compact metadata fields');
ok(!reportMessage || reportMessage.items[0].raw === undefined, 'content does not forward raw JSON');

// A buffered report belongs to the URL where it was collected, not whichever
// SPA route happens to be active when the batching timer runs.
mediaHandler(bridgeEvent({
  source: 'media-sniper-bridge', type: 'media',
  url: 'https://cdn.test/stale.mp4', kind: 'video', via: 'element',
}));
ctx.location.href = 'https://site.test/watch/2';
const beforeNavigation = messages.length;
timers[timers.length - 1]();
eq(messages.slice(beforeNavigation).some((m) => m.type === 'ms-report'), false,
  'old-route buffered media is discarded after SPA navigation');
mediaHandler(bridgeEvent({
  source: 'media-sniper-bridge', type: 'media',
  url: 'https://cdn.test/current.mp4', kind: 'video', via: 'element',
}));
timers[timers.length - 1]();
const afterNavigation = messages.slice(beforeNavigation);
const navIndex = afterNavigation.findIndex((m) => m.type === 'ms-navigation');
const reportIndex = afterNavigation.findIndex((m) => m.type === 'ms-report');
ok(navIndex >= 0 && reportIndex > navIndex, 'new route is reset before its first media batch');
eq(afterNavigation[reportIndex] && afterNavigation[reportIndex].items.map((it) => it.url),
  ['https://cdn.test/current.mp4'], 'only current-route media is reported');

// A page-world script can observe the bridge marker and forge it, so forged
// messages from another origin or another frame must never be relayed.
const forged = {
  source: 'media-sniper-bridge', type: 'media',
  url: 'https://cdn.test/forged.mp4', kind: 'video', via: 'element',
};
const beforeForgery = messages.length;
mediaHandler({ data: forged, source: vm.runInContext('window', ctx), origin: 'https://evil.example' });
mediaHandler({ data: forged, source: {}, origin: ctx.location.origin });
mediaHandler({ data: forged });
timers[timers.length - 1] && timers[timers.length - 1]();
eq(messages.slice(beforeForgery).filter((m) => m.type === 'ms-report')
  .flatMap((m) => m.items).some((it) => it.url === 'https://cdn.test/forged.mp4'),
  false, 'cross-origin or cross-frame forged bridge messages are rejected');
mediaHandler({ data: forged, source: vm.runInContext('window', ctx), origin: undefined });
mediaHandler({ data: forged, source: null, origin: ctx.location.origin });
timers[timers.length - 1] && timers[timers.length - 1]();
eq(messages.slice(beforeForgery).some((m) => m.type === 'ms-report'
  && m.items.some((it) => it.url === 'https://cdn.test/forged.mp4')), false,
  'no report is sent for messages missing source or origin');

report('page-metadata-content');
