'use strict';
const { eq, ok, report } = require('./harness.js');
const S = require('../src/security-guard.js');
const B = require('../src/security-bootstrap.js');

// Header capture is deliberately narrow. Arbitrary X-* headers often contain
// API/CSRF/session tokens unrelated to media and must not enter the media cache.
eq(S.captureAllowedName('Authorization'), true, 'capture Authorization');
eq(S.captureAllowedName('Referer'), true, 'capture Referer');
eq(S.captureAllowedName('Origin'), true, 'capture Origin');
eq(S.captureAllowedName('X-CSRF-Token'), false, 'do not capture arbitrary X-*');
eq(S.captureAllowedName('X-API-Key'), false, 'do not capture API keys');

// Replayed credentials are origin-bound and the internal origin marker never
// reaches the network.
{
  const headers = {
    Authorization: 'Bearer secret',
    Referer: 'https://page.example/watch',
    Origin: 'https://page.example',
    'X-CSRF-Token': 'csrf-secret',
    'X-Media-Sniper-Source-Origin': 'https://media.example',
  };
  const same = S.sanitizeHeadersForTargets(headers, ['https://media.example/video.mp4']);
  eq(same.Authorization, 'Bearer secret', 'same-origin Authorization preserved');
  eq(same['X-CSRF-Token'], 'csrf-secret', 'same-origin sensitive header preserved if explicitly supplied');
  eq(same['X-Media-Sniper-Source-Origin'], undefined, 'internal marker stripped');

  const cross = S.sanitizeHeadersForTargets(headers, ['https://cdn.other.example/video.mp4']);
  eq(cross.Authorization, undefined, 'cross-origin Authorization stripped');
  eq(cross['X-CSRF-Token'], undefined, 'cross-origin X-* stripped');
  eq(cross.Referer, undefined, 'cross-origin Referer stripped');
  eq(cross.Origin, undefined, 'cross-origin Origin stripped');

  const mixed = S.sanitizeHeadersForTargets(headers, [
    'https://media.example/a.ts',
    'https://cdn.other.example/b.ts',
  ]);
  eq(mixed.Authorization, undefined, 'shared header set fails closed if any target changes origin');
}

// Response promotion only treats actual media as media.
eq(S.responseLooksMedia({ statusCode: 200, url: 'https://a.example/api', responseHeaders: [{ name: 'Content-Type', value: 'application/json' }] }), false, 'JSON is not promoted');
eq(S.responseLooksMedia({ statusCode: 200, url: 'https://a.example/video', responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }] }), true, 'video MIME promoted');
eq(S.responseLooksMedia({ statusCode: 200, url: 'https://a.example/master.m3u8', responseHeaders: [] }), true, 'm3u8 URL promoted');
eq(S.responseLooksMedia({ statusCode: 403, url: 'https://a.example/video.mp4', responseHeaders: [] }), false, 'failed response not promoted');

// Page/content-script messages are untrusted and are normalized before the
// background pipeline sees them.
{
  const sender = {
    id: 'extid',
    url: 'https://site.example/frame',
    tab: { id: 9, url: 'https://site.example/watch' },
  };
  const n = S.normalizeInboundMessage({
    type: 'ms-report',
    tabId: 999,
    items: [{
      url: 'https://cdn.example/video.mp4',
      kind: 'video',
      via: 'element',
      pageUrl: 'https://attacker.invalid/fake',
      size: -100,
      duration: '12.5',
    }],
  }, sender, 'extid');
  ok(n.ok, 'valid content report accepted');
  eq(n.msg.tabId, undefined, 'content cannot choose a tab id');
  eq(n.msg.items.length, 1, 'one valid item preserved');
  eq(n.msg.items[0].pageUrl, 'https://site.example/frame', 'pageUrl comes from sender, not payload');
  eq(n.msg.items[0].size, 0, 'negative size normalized');
  eq(n.msg.items[0].duration, 12.5, 'duration normalized');

  const metadata = S.normalizeInboundMessage({
    type: 'ms-report',
    items: [{
      url: 'https://cdn.example/clip.mp4', kind: 'video', via: 'metadata',
      metadataSource: 'og', title: 'Clip', vimeoId: '123456789',
    }],
  }, sender, 'extid');
  ok(metadata.ok && metadata.msg.items.length === 1, 'generic metadata report accepted');
  eq(metadata.msg.items[0] && metadata.msg.items[0].metadataSource, 'og', 'metadata source preserved compactly');
  eq(metadata.msg.items[0] && metadata.msg.items[0].vimeoId, '123456789', 'bounded Vimeo identity preserved');
  const metadataHints = S.normalizeInboundMessage({
    type: 'ms-report',
    items: [
      { url: 'https://player.vimeo.com/video/123456789', kind: 'video', via: 'metadata', contentType: 'video/mp4' },
      { url: 'https://vimeo.com/13579', kind: 'video', via: 'metadata', contentType: 'video/mp4' },
      { url: 'https://site.example/player', kind: 'video', via: 'metadata' },
      { url: 'https://cdn.example/fake.mp4', kind: 'video', via: 'metadata', contentType: 'text/html' },
      { url: 'https://cdn.example/' + 'x'.repeat(5000) + '.mp4', kind: 'video', via: 'metadata' },
    ],
  }, sender, 'extid');
  eq(metadataHints.msg.items.length, 0, 'metadata-only/player/overlong hints rejected');
}

eq(S.sanitizeReportedItem({ url: 'https://cdn.test/clip.exe', kind: 'video', ext: 'exe' }).ext,
  null, 'reports discard unapproved extensions');
eq(S.sanitizeReportedItem({ url: 'https://cdn.test/clip', kind: 'video', ext: '3GP' }).ext,
  '3gp', 'reports preserve approved container suffixes');

// A content script/web page must never invoke privileged download operations.
{
  const contentSender = { id: 'extid', url: 'https://site.example/', tab: { id: 1, url: 'https://site.example/' } };
  const popupSender = { id: 'extid', url: 'chrome-extension://extid/popup/popup.html' };
  eq(S.normalizeInboundMessage({ type: 'ms-download', item: {} }, contentSender, 'extid').ok, false, 'content sender cannot download');
  eq(S.normalizeInboundMessage({ type: 'ms-download', item: {} }, popupSender, 'extid').ok, true, 'own popup may download');
  eq(S.normalizeInboundMessage({ type: 'ms-get-jobs' }, popupSender, 'extid').ok, true, 'own popup may read global jobs');
  eq(S.normalizeInboundMessage({ type: 'ms-get-jobs' }, contentSender, 'extid').ok, false, 'content sender cannot read global jobs');
  eq(S.normalizeInboundMessage({ type: 'ms-set-settings', settings: {} }, contentSender, 'extid').ok, false, 'content sender cannot change settings');
  eq(S.normalizeInboundMessage({ type: 'ms-select-quality', itemKey: 'master', variantKey: 'variant' }, popupSender, 'extid').ok, true, 'own popup may select quality');
}

// The YouTube adapter is accepted only from YouTube and only for its expected
// media hosts; a page cannot use the well-known marker to inject arbitrary URLs.
{
  const ytSender = { id: 'extid', url: 'https://www.youtube.com/watch?v=abc', tab: { id: 1, url: 'https://www.youtube.com/watch?v=abc' } };
  const good = S.normalizeInboundMessage({
    type: 'ms-report',
    items: [{ url: 'https://rr1---sn.example.googlevideo.com/videoplayback?itag=18', kind: 'video', via: 'youtube' }],
  }, ytSender, 'extid');
  eq(good.msg.items.length, 1, 'YouTube googlevideo item accepted');
  const bad = S.normalizeInboundMessage({
    type: 'ms-report',
    items: [{ url: 'https://evil.example/payload', kind: 'video', via: 'youtube' }],
  }, ytSender, 'extid');
  eq(bad.msg.items.length, 0, 'YouTube arbitrary host rejected');
  const badAudio = S.normalizeInboundMessage({
    type: 'ms-report',
    items: [{
      url: 'https://rr1---sn.example.googlevideo.com/videoplayback?itag=137',
      audioUrl: 'https://evil.example/audio.mp4', kind: 'video', via: 'youtube',
    }],
  }, ytSender, 'extid');
  eq(badAudio.msg.items.length, 0, 'YouTube audio URL outside YouTube/googlevideo rejected');
}

// Integration: prepare()/activate() must install the promotion listener before
// background's response listener, otherwise authenticated playlists race and
// miss their captured header on the first response.
{
  function fakeEvent() {
    const listeners = [];
    return {
      listeners,
      addListener: function (fn) { listeners.push(fn); },
    };
  }

  const sendHeadersEvent = fakeEvent();
  const responseEvent = fakeEvent();
  const runtimeEvent = fakeEvent();
  const storageChanged = fakeEvent();
  const fakeChrome = {
    runtime: {
      id: 'extid',
      onMessage: runtimeEvent,
      sendMessage: function (m) { return Promise.resolve(m); },
    },
    webRequest: {
      onSendHeaders: sendHeadersEvent,
      onResponseStarted: responseEvent,
    },
    storage: {
      local: { get: function () { return Promise.resolve({ blacklist: '' }); } },
      onChanged: storageChanged,
    },
  };

  const oldFetch = globalThis.fetch;
  globalThis.fetch = function () { return Promise.resolve({ ok: true }); };
  const fakeFetch = globalThis.fetch;
  let forwarded;
  globalThis.fetch = function (input, init) {
    forwarded = new Request(input, init);
    return fakeFetch();
  };

  B.install(fakeChrome);
  const rawAddListener = runtimeEvent.addListener;
  S.prepare(fakeChrome);
  eq(runtimeEvent.addListener, rawAddListener, 'prepare leaves runtime listener registration alone');

  let promoted = null;
  let backgroundSawPromotion = false;
  // Match background.js registration order: response listener first, then
  // send-headers listener.
  fakeChrome.webRequest.onResponseStarted.addListener(function () {
    backgroundSawPromotion = !!promoted;
  }, { urls: ['<all_urls>'] }, ['responseHeaders']);
  fakeChrome.webRequest.onSendHeaders.addListener(function (details) {
    promoted = details;
  }, { urls: ['<all_urls>'] }, ['requestHeaders']);

  let handledMessage = null;
  // Intentionally register a separately validated listener before the main one.
  fakeChrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (msg?.type !== 'ms-navigation') return false;
    sendResponse({ navigation: sender.id === fakeChrome.runtime.id && !!sender.tab && sender.frameId === 0 });
    return false;
  });
  const mainListener = S.wrapMainMessageListener(function (msg, _sender, sendResponse) {
    handledMessage = msg;
    sendResponse({ main: true });
    return true;
  }, fakeChrome.runtime.id);
  fakeChrome.runtime.onMessage.addListener(mainListener);

  S.activate(fakeChrome);
  eq(sendHeadersEvent.listeners.length, 1, 'one real request-header buffer listener installed');
  eq(responseEvent.listeners.length, 2, 'promotion + background response listeners installed');

  const req = {
    requestId: 'media-1',
    url: 'https://media.example/master.m3u8',
    requestHeaders: [
      { name: 'Authorization', value: 'Bearer media-secret' },
      { name: 'X-CSRF-Token', value: 'must-not-be-captured' },
    ],
  };
  const resp = {
    requestId: 'media-1',
    statusCode: 200,
    url: req.url,
    responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
  };
  sendHeadersEvent.listeners[0](req);
  responseEvent.listeners[0](resp); // security promotion
  responseEvent.listeners[1](resp); // background detector
  ok(!!promoted, 'media response promotes request headers');
  eq(promoted.requestHeaders.some(function (h) { return h.name.toLowerCase() === 'authorization'; }), true, 'Authorization promoted');
  eq(promoted.requestHeaders.some(function (h) { return h.name.toLowerCase() === 'x-csrf-token'; }), false, 'arbitrary X-* never promoted');
  eq(promoted.requestHeaders.some(function (h) { return h.name.toLowerCase() === S.META_SOURCE_ORIGIN; }), true, 'source origin metadata attached internally');
  eq(backgroundSawPromotion, true, 'promotion runs before background response handler');

  promoted = null;
  backgroundSawPromotion = false;
  const jsonReq = {
    requestId: 'api-1',
    url: 'https://media.example/api/me',
    requestHeaders: [{ name: 'Authorization', value: 'Bearer account-secret' }],
  };
  const jsonResp = {
    requestId: 'api-1', statusCode: 200, url: jsonReq.url,
    responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
  };
  sendHeadersEvent.listeners[0](jsonReq);
  responseEvent.listeners[0](jsonResp);
  responseEvent.listeners[1](jsonResp);
  eq(promoted, null, 'non-media Authorization never promoted');

  const contentSender = { id: 'extid', url: 'https://site.example/', tab: { id: 1, url: 'https://site.example/' } };
  function dispatch(msg, sender) {
    const replies = [];
    const returns = runtimeEvent.listeners.map(function (listener) {
      return listener(msg, sender, function (response) { replies.push(response); });
    });
    return { replies, returns };
  }
  const rejection = dispatch({ type: 'ms-download', item: {} }, contentSender);
  eq(handledMessage, null, 'rejected privileged content message never reaches background');
  eq(rejection.replies, [{ error: 'rejected by security policy' }], 'only the main guard replies to a rejected privileged message');

  const navigation = { type: 'ms-navigation', url: 'https://site.example/next' };
  eq(dispatch(navigation, { ...contentSender, frameId: 0 }).replies, [{ navigation: true }], 'only navigation replies to a valid navigation message');
  eq(dispatch(navigation, { ...contentSender, frameId: 1 }).replies, [{ navigation: false }], 'navigation retains its own sender rejection');
  eq(handledMessage, null, 'navigation never reaches the main handler');

  const popupSender = { id: 'extid', url: 'chrome-extension://extid/popup/popup.html', tab: { id: 2 } };
  eq(dispatch({ type: 'ms-queue-status' }, popupSender), { replies: [{ main: true }], returns: [false, true] },
    'only the main listener responds to the normalized extension tab sender and its return value is preserved');
  eq(handledMessage.type, 'ms-queue-status', 'trusted extension UI message reaches background');

  for (const type of ['ms-unknown', 'ms-navigation', 'ms-offscreen-fetch-blob']) {
    eq(S.normalizeInboundMessage({ type }, popupSender, 'extid').ok, false, type + ' is not handled by the main listener');
    let replied = false;
    eq(runtimeEvent.listeners[1]({ type }, popupSender, function () { replied = true; }), false, type + ' is ignored');
    eq(replied, false, type + ' does not get a competing reply');
    eq(handledMessage.type, 'ms-queue-status', type + ' never reaches the main handler');
  }

  const controller = new AbortController();
  const requestHeaders = { Authorization: 'Bearer fixture', [S.META_SOURCE_ORIGIN]: 'https://media.example' };
  const request = new Request('https://media.example/clip', {
    method: 'POST', body: 'fixture payload', signal: controller.signal, headers: requestHeaders,
  });
  const overrideRequest = request.clone();
  globalThis.fetch(request, { cache: 'no-store' });
  eq(forwarded.method, 'POST', 'Request method preserved');
  ok(!!forwarded.body && request.bodyUsed, 'Request body transferred to the forwarded Request');
  eq(forwarded.cache, 'no-store', 'unrelated init options preserved');
  eq(forwarded.headers.get('Authorization'), 'Bearer fixture', 'Request keeps same-origin Authorization');
  eq(forwarded.headers.has(S.META_SOURCE_ORIGIN), false, 'Request does not forward internal marker');
  controller.abort();
  eq(forwarded.signal.aborted, true, 'Request signal remains linked');
  globalThis.fetch(new Request('https://other.example/clip', { headers: requestHeaders }));
  eq(forwarded.headers.has('Authorization'), false, 'Request drops cross-origin Authorization');
  globalThis.fetch(overrideRequest, { headers: { Accept: 'video/mp4' } });
  eq(forwarded.headers.get('Accept'), 'video/mp4', 'explicit init.headers takes precedence');
  eq(forwarded.headers.has('Authorization'), false, 'explicit init does not inherit Request headers');

  globalThis.fetch = oldFetch;
}

  // A manifest a player never puts in the DOM arrives as page-data: the sender
  // is the content script of a real page, and the URL must still be a media file
  // or a manifest (never a segment).
  const pageSender = { id: 'extid', tab: { id: 4, url: 'https://page.example.com/watch' }, url: 'https://page.example.com/watch' };
  const pageDataOk = S.normalizeInboundMessage({
    type: 'ms-report',
    items: [{ url: 'https://media.example.net/master.m3u8?sig=1', kind: 'hls', via: 'page-data' }],
  }, pageSender, 'extid');
  eq(pageDataOk.ok, true, 'page-data report accepted from a content script');
  eq((pageDataOk.msg.items || []).length, 1, 'page-data manifest survives sanitising');
  const pageDataSeg = S.normalizeInboundMessage({
    type: 'ms-report',
    items: [{ url: 'https://media.example.net/v/seg0.ts', kind: 'video', via: 'page-data' }],
  }, pageSender, 'extid');
  eq((pageDataSeg.msg.items || []).length, 0, 'page-data segment is dropped');
  const pageDataJunk = S.normalizeInboundMessage({
    type: 'ms-report',
    items: [{ url: 'https://page.example.com/app.js', kind: 'video', via: 'page-data' }],
  }, pageSender, 'extid');
  eq((pageDataJunk.msg.items || []).length, 0, 'page-data non-media URL is dropped');

report('security-guard');
