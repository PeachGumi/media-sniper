'use strict';
/* Contract test: the Jobs view can show a thumbnail for a media job even
 * though jobKey is opaque (j<base36>), using ONLY stills the page already
 * produced and the worker already cached.
 *
 * After the integration the contract is:
 *  - ms-get-jobs normally carries no image bytes at all;
 *  - only a Jobs view that is visible sends `renderedThumbnails` (the opaque
 *    row ids that already have an image);
 *  - un-rendered cache hits ride along inside a 2 MiB per-response budget and
 *    the remainder arrives on a later poll;
 *  - itemKey stays private: never present in any jobs entry;
 *  - reading jobs never asks a frame for a thumbnail and never re-fetches
 *    media or frames;
 *  - a still that lands late attaches to the existing row, and survives row
 *    regeneration without ever being requested again.
 *
 * Part A drives the real background in a VM (thumbnails cache → ms-get-jobs).
 * Part B drives the real popup in a second VM bridged to that background.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { eq, ok, report } = require('./harness.js');
const L = require('../src/logic.js');

const logicSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'logic.js'), 'utf8');
const hostAccessSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'host-access.js'), 'utf8');
const bgSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'background.js'), 'utf8');
const popupSrc = fs.readFileSync(path.join(__dirname, '..', 'popup', 'popup.js'), 'utf8');

function flush() { return new Promise(function (r) { setImmediate(r); }); }

const MASTER_URL = 'https://cdn.example.com/hls/master.m3u8';
const rejectedThumbs = ['https://cdn.test/still.png', 'javascript:void(0)', 'data:image/svg+xml,<svg/>',
  'http://cdn.test/still.png', 'file:///still.png', 'chrome-extension://extid/still.png', 'data:image/png,raw'];
const MASTER_URL_B = 'https://cdn.example.com/hls/other/master.m3u8';
function masterUrl(n) { return 'https://cdn.example.com/hls/extra' + n + '/master.m3u8'; }

// ---------------------------------------------------------------------------
// background VM
// ---------------------------------------------------------------------------
function makeBackground(thumbAnswers) {
  const storageData = {};
  const listeners = { onMessage: [], onChanged: [], onRemoved: [], onActivated: [], onConnect: [] };
  const swFetchLog = [];
  const thumbAsks = []; // every tabs.sendMessage({type:'ms-thumbnail'}) the worker makes
  const chrome = {
    permissions: {
      contains: function () { return Promise.resolve(true); },
      request: function () { return Promise.resolve(true); },
      getAll: function () { return Promise.resolve({ origins: ['<all_urls>'], permissions: [] }); },
    },
    storage: {
      session: {
        get: function (k) {
          const out = {};
          (Array.isArray(k) ? k : [k]).forEach(function (key) { if (key in storageData) out[key] = storageData[key]; });
          return Promise.resolve(out);
        },
        set: function (obj) { Object.assign(storageData, obj); return Promise.resolve(); },
      },
      local: {
        get: function () { return Promise.resolve({}); },
        set: function () { return Promise.resolve(); },
      },
    },
    downloads: {
      onDeterminingFilename: { addListener: function () {}, removeListener: function () {}, hasListener: function () { return false; } },
      onChanged: { addListener: function (fn) { listeners.onChanged.push(fn); } },
      download: function (opts, cb) {
        const id = 1;
        if (cb) cb(id);
        return Promise.resolve(id);
      },
      search: function (query, cb) { if (cb) cb([]); return Promise.resolve([]); },
    },
    runtime: {
      lastError: null,
      onMessage: { addListener: function (fn) { listeners.onMessage.push(fn); } },
      onConnect: { addListener: function (fn) { listeners.onConnect.push(fn); } },
      sendMessage: function (msg) {
        if (msg && msg.type === 'ms-offscreen-hls-build') {
          const all = (msg.initUrl ? [msg.initUrl] : []).concat(msg.segments || []);
          const fetchOne = function (u) {
            return Promise.resolve()
              .then(function () { return chrome.__ctx.fetch(u, { credentials: 'include', headers: msg.headers || {} }); })
              .then(function (res) {
                if (!res.ok) throw new Error('http ' + res.status);
                return res.arrayBuffer();
              });
          };
          return Promise.all(all.map(fetchOne)).then(function (bufs) {
            let total = 0;
            bufs.forEach(function (b) { total += b.byteLength; });
            return { url: 'blob:chrome-extension://testextensionid/combined-' + total, size: total };
          }).catch(function (err) { return { error: String(err && err.message || err) }; });
        }
        if (msg && msg.type === 'ms-offscreen-ffmpeg-run') {
          chrome.__ffmpegDone = { jobId: msg.jobId, url: 'blob:chrome-extension://testextensionid/ffmpeg-remux', size: 5000, ext: msg.ext, partial: false };
          return Promise.resolve({ url: chrome.__ffmpegDone.url, size: chrome.__ffmpegDone.size, partial: false });
        }
        if (msg && msg.type === 'ms-offscreen-ffmpeg-status') {
          return Promise.resolve({ running: false, jobId: null, seconds: 3, bytes: 1234, done: chrome.__ffmpegDone || null });
        }
        if (msg && (msg.type === 'ms-offscreen-keepalive-acquire' || msg.type === 'ms-offscreen-keepalive-release' ||
            msg.type === 'ms-offscreen-revoke-url' || msg.type === 'ms-offscreen-ffmpeg-abort' ||
            msg.type === 'ms-offscreen-mux-local' || msg.type === 'ms-offscreen-dash-build' ||
            msg.type === 'ms-offscreen-fetch-blob')) {
          return Promise.resolve({ ok: true });
        }
        return Promise.resolve(undefined);
      },
    },
    offscreen: {
      hasDocument: function () { return Promise.resolve(true); },
      createDocument: function () { return Promise.resolve(); },
    },
    scripting: {
      executeScript: function () { return Promise.resolve([]); },
    },
    tabs: {
      onRemoved: { addListener: function (fn) { listeners.onRemoved.push(fn); } },
      onActivated: { addListener: function (fn) { listeners.onActivated.push(fn); } },
      query: function (q, cb) { cb([{ id: 1, url: 'https://site.example.com/watch' }]); },
      sendMessage: function (tabId, message, opts) {
        if (message && message.type === 'ms-thumbnail') {
          thumbAsks.push({ tabId: tabId, url: message.url });
          const answer = thumbAnswers[message.url] || null;
          return Promise.resolve(answer ? { thumb: answer.thumb, source: answer.source || 'poster' } : null);
        }
        return Promise.resolve({ ok: true });
      },
    },
    action: { setBadgeText: function () {} },
    webRequest: {
      onResponseStarted: { addListener: function () {} },
      onSendHeaders: { addListener: function () {} },
    },
    __listeners: listeners,
    __swFetchLog: swFetchLog,
    __thumbAsks: thumbAsks,
    __ffmpegDone: null,
  };
  const ctx = {
    chrome, console, URL, Promise, Date, Math, Blob, ArrayBuffer, Uint8Array,
    setTimeout: function () { return 0; },
    clearTimeout: function () {},
    fetch: function (url) {
      swFetchLog.push(String(url));
      if (String(url).indexOf('master.m3u8') >= 0) {
        return Promise.resolve({ ok: true, text: function () {
          return Promise.resolve('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nmedia.m3u8\n');
        } });
      }
      if (String(url).indexOf('media.m3u8') >= 0) {
        return Promise.resolve({ ok: true, text: function () {
          return Promise.resolve('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg0.ts\n#EXTINF:2.0,\nseg1.ts\n#EXT-X-ENDLIST\n');
        } });
      }
      if (/seg\d+\.ts$/.test(String(url))) {
        const buf = new ArrayBuffer(188);
        new Uint8Array(buf).fill(0x47);
        return Promise.resolve({ ok: true, arrayBuffer: function () { return Promise.resolve(buf); } });
      }
      return Promise.resolve({ ok: false, text: function () { return Promise.resolve(''); }, arrayBuffer: function () { return Promise.resolve(new ArrayBuffer(0)); } });
    },
    globalThis: null,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  chrome.__ctx = ctx;
  vm.runInContext(logicSrc, ctx);
  vm.runInContext(hostAccessSrc, ctx);
  vm.runInContext(bgSrc, ctx);
  return { chrome: chrome, ctx: ctx };
}

async function sendToBackground(bg, msg, sender) {
  const fn = bg.chrome.__listeners.onMessage[0];
  let response;
  let got = false;
  fn(msg, sender || {}, function (r) { response = r; got = true; });
  const deadline = Date.now() + 3000;
  while (!got && Date.now() < deadline) await flush();
  return response;
}

async function startJob(bg, url, title) {
  await sendToBackground(bg, {
    type: 'ms-report', tabId: 1,
    items: [{ url: url, kind: 'hls', title: title, pageUrl: 'https://site.example.com/watch', size: 9000000 }],
  });
  const started = await sendToBackground(bg, {
    type: 'ms-hls-download', tabId: 1, url: url, kind: 'hls', itemKey: L.itemKey(url),
    title: title, pageUrl: 'https://site.example.com/watch',
  });
  return started;
}

// ---------------------------------------------------------------------------
// popup VM (DOM fake mirrors popup-save-feedback.test.js)
// ---------------------------------------------------------------------------
function makeElement(tag, id) {
  const listeners = {};
  let textValue = '';
  const el = {
    tagName: String(tag).toUpperCase(), id: id || '', children: [], dataset: {}, value: '',
    title: '', className: '', disabled: false, hidden: false,
    classList: {
      add: function (name) {
        const parts = String(el.className || '').split(/\s+/).filter(Boolean);
        if (parts.indexOf(name) === -1) parts.push(name);
        el.className = parts.join(' ');
      },
      remove: function (name) {
        const parts = String(el.className || '').split(/\s+/).filter(function (part) { return part && part !== name; });
        el.className = parts.join(' ');
      },
      contains: function (name) { return String(el.className || '').split(/\s+/).indexOf(name) !== -1; },
    },
    appendChild: function (child) { return el.insertBefore(child, null); },
    insertBefore: function (child, before) {
      if (child === before) return child;
      child.remove();
      el.children.splice(before ? el.children.indexOf(before) : el.children.length, 0, child);
      child.parentElement = el;
      return child;
    },
    remove: function () {
      if (!el.parentElement) return;
      const siblings = el.parentElement.children;
      const index = siblings.indexOf(el);
      if (index !== -1) siblings.splice(index, 1);
      el.parentElement = null;
    },
    addEventListener: function (type, fn) { listeners[type] = fn; },
    dispatch: function (type) { if (listeners[type]) listeners[type]({ target: el, preventDefault: function () {} }); },
    setAttribute: function (name, value) { el[name] = String(value); },
    removeAttribute: function (name) { delete el[name]; },
    getAttribute: function (name) { return el[name]; },
    focus: function () {},
    querySelector: function () { return null; },
    contains: function (node) {
      if (node === el) return true;
      return (el.children || []).some(function (c) { return c.contains && c.contains(node); });
    },
    __listeners: listeners,
  };
  Object.defineProperty(el, 'textContent', {
    get: function () { return textValue; },
    set: function (value) { textValue = String(value); if (value === '') el.children = []; },
  });
  return el;
}

function makePopup(bridgeSendMessage) {
  const ids = ['status', 'count', 'list', 'mediaTab', 'jobsTab', 'mediaPanel', 'jobsPanel', 'jobsList', 'jobsCount', 'rescan', 'saveall', 'clear', 'ytdlp', 'options', 'destHint', 'accessSite', 'accessAll', 'accessClick', 'accessStatus'];
  const elements = {};
  ids.forEach(function (id) { elements[id] = makeElement('div', id); });
  // The real markup starts on the media view: jobsPanel is hidden until the tab.
  elements.jobsPanel.hidden = true;
  const chrome = {
    runtime: {
      lastError: null,
      sendMessage: function (msg, callback) {
        Promise.resolve(bridgeSendMessage(msg)).then(function (resp) {
          if (callback) callback(resp);
        });
      },
      openOptionsPage: function () {},
    },
    tabs: {
      query: function (_q, cb) { cb([{ id: 1, url: 'https://site.example.com/watch' }]); },
      sendMessage: function (_id, _msg, cb) { if (cb) cb({ ok: true }); },
    },
  };
  const document = {
    readyState: 'complete',
    querySelector: function (selector) { return selector[0] === '#' ? elements[selector.slice(1)] : null; },
    createElement: function (tag) { return makeElement(tag); },
    addEventListener: function () {},
    activeElement: null,
  };
  const ctx = {
    chrome, document, console, URL, Promise, Date, Math,
    setTimeout: function () { return 0; }, // dormant: no retry chains, no refresh loop
    setInterval: function () { return 0; },
    clearInterval: function () {},
    navigator: { clipboard: { writeText: function () { return Promise.resolve(); } } },
    MediaSniperI18n: { t: function (key, subs) { return subs && subs.length ? key + ':' + subs.join('|') : key; } },
    globalThis: null,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(logicSrc, ctx);
  vm.runInContext(hostAccessSrc, ctx);
  vm.runInContext(popupSrc, ctx);
  return { ctx: ctx, elements: elements, chrome: chrome };
}

function mediaJobs(resp) {
  return ((resp && resp.jobs) || []).filter(function (job) { return job.type === 'media'; });
}

(async function () {
  // -------------------------------------------------------------------------
  // Part A: background contract
  // -------------------------------------------------------------------------
  const thumbA = { thumb: 'data:image/jpeg;base64,THUMBA', source: 'poster' };
  const thumbAnswers = {};
  thumbAnswers[MASTER_URL] = thumbA;
  const bg = makeBackground(thumbAnswers);
  const itemKeyA = L.itemKey(MASTER_URL);

  const startedA = await startJob(bg, MASTER_URL, 'Feature video');
  ok(startedA && startedA.started, 'media job started');

  const thumbRequest = { type: 'ms-item-thumb', itemKey: itemKeyA, url: MASTER_URL, tabId: 1 };
  for (const rejected of rejectedThumbs) {
    thumbAnswers[MASTER_URL] = { thumb: rejected };
    const response = await sendToBackground(bg, thumbRequest);
    eq(response?.thumb, undefined, 'worker rejects ' + rejected);
    const job = mediaJobs(await sendToBackground(bg, { type: 'ms-get-jobs', renderedThumbnails: [] }))[0];
    eq(job?.thumb, undefined, 'Jobs does not forward ' + rejected);
  }
  thumbAnswers[MASTER_URL] = thumbA;

  // ms-get-jobs without renderedThumbnails (any hidden/unknown reader) carries
  // no image bytes even when the cache is warm.
  const warm = await sendToBackground(bg, { type: 'ms-item-thumb', itemKey: itemKeyA, url: MASTER_URL, tabId: 1 });
  eq(warm.thumb, thumbA.thumb, 'the page-produced still reaches the media-list caller');
  const asksAfterWarm = bg.chrome.__thumbAsks.length;
  ok(asksAfterWarm >= 1, 'the first media-list view asks the page for a still');

  const plain = await sendToBackground(bg, { type: 'ms-get-jobs' });
  const plainJob = mediaJobs(plain)[0];
  ok(plainJob, 'a media job is listed for a plain reader');
  ok(plainJob && !('thumb' in plainJob) && !('thumbSource' in plainJob),
    'ms-get-jobs without renderedThumbnails carries no image bytes');

  // identity: opaque jobKey, no itemKey, no raw media URL anywhere in the entry
  ok(typeof plainJob.jobKey === 'string' && /^j[0-9a-z]/.test(plainJob.jobKey) && !/^https?:/i.test(plainJob.jobKey),
    'jobKey stays the opaque public id (never a media URL): ' + plainJob.jobKey);
  ok(!('itemKey' in plainJob), 'itemKey stays private to the worker');
  const serialized = JSON.stringify(plainJob);
  ok(serialized.indexOf(MASTER_URL) === -1, 'no raw media URL leaks into jobs metadata');
  ok(!('itemUrl' in plainJob) && !('sourceUrl' in plainJob) && !('url' in plainJob),
    'jobs entries do not carry url/sourceUrl/itemUrl fields');

  // reading jobs never generates thumbnails and never fetches media or frames
  eq(bg.chrome.__thumbAsks.length, asksAfterWarm, 'reading jobs never asks a frame for a thumbnail');
  const fetchesAfterStart = bg.chrome.__swFetchLog.length;
  ok(fetchesAfterStart > 0, 'the job itself fetched playlists/segments (control)');
  const renderedEmpty = await sendToBackground(bg, { type: 'ms-get-jobs', renderedThumbnails: [] });
  const jobA = mediaJobs(renderedEmpty).find(function (job) { return job.id && job.thumb; });
  ok(jobA, 'a visible Jobs view with no rendered rows receives the cached still');
  eq(jobA && jobA.thumb, thumbA.thumb, 'the embedded still is the cached one');
  eq(jobA && jobA.thumbSource, thumbA.source, 'the thumbnail provenance travels with it');
  eq(bg.chrome.__swFetchLog.length, fetchesAfterStart, 'reading jobs never re-fetches media or frames');

  // no-replay: once the popup reports the row as rendered, the bytes stay home
  const rowIdA = mediaJobs(renderedEmpty)[0].id;
  const replay = await sendToBackground(bg, { type: 'ms-get-jobs', renderedThumbnails: [rowIdA] });
  const jobA2 = mediaJobs(replay)[0];
  ok(jobA2 && !('thumb' in jobA2), 'a row already holding the image is never re-sent its bytes (no-replay)');

  // cold → late cache: a job started before any still exists shows nothing,
  // and nothing is generated for it; once the page produces the still later,
  // the very next visible poll embeds it without any new frame request.
  await startJob(bg, MASTER_URL_B, 'Cold video');
  const coldSeen = await sendToBackground(bg, { type: 'ms-get-jobs', renderedThumbnails: [] });
  const coldJobs = mediaJobs(coldSeen);
  eq(coldJobs.length, 2, 'both media jobs are listed');
  const thumbsInCold = coldJobs.filter(function (job) { return job.thumb; }).length;
  eq(thumbsInCold, 1, 'only the already-warm job carries a still; nothing is invented for the cold job');
  eq(bg.chrome.__thumbAsks.length, asksAfterWarm, 'listing a cold job never generates a thumbnail');

  thumbAnswers[MASTER_URL_B] = { thumb: 'data:image/jpeg;base64,THUMBB', source: 'poster' };
  const warmB = await sendToBackground(bg, { type: 'ms-item-thumb', itemKey: L.itemKey(MASTER_URL_B), url: MASTER_URL_B, tabId: 1 });
  eq(warmB.thumb, 'data:image/jpeg;base64,THUMBB', 'the page still arrives for the cold item');
  const asksAfterWarmB = bg.chrome.__thumbAsks.length;
  const latePoll = await sendToBackground(bg, { type: 'ms-get-jobs', renderedThumbnails: [rowIdA] });
  const lateJobs = mediaJobs(latePoll);
  const lateWithThumb = lateJobs.filter(function (job) { return job.thumb; });
  eq(lateWithThumb.length, 1, 'the late cache hit is embedded for the still-unrendered row');
  eq(lateWithThumb[0] && lateWithThumb[0].thumb, 'data:image/jpeg;base64,THUMBB', 'the cold job receives its own late still');
  eq(bg.chrome.__thumbAsks.length, asksAfterWarmB, 'embedding the late hit asks no frame');
  const rowIds = {};
  lateJobs.forEach(function (job) { rowIds[job.thumb ? 'thumb' : 'plain'] = job.id; });

  // thumbnails never cross between jobs of one tab: each embedded still is the
  // one keyed to the job's own item
  const bothRendered = await sendToBackground(bg, { type: 'ms-get-jobs', renderedThumbnails: [] });
  const pair = mediaJobs(bothRendered);
  eq(pair.filter(function (job) { return job.thumb; }).length, 2, 'both warm jobs carry a still');
  ok(pair[0].thumb !== pair[1].thumb, 'sibling jobs never share one thumbnail (no cross-contamination)');

  // 2 MiB per-response budget: cache hits beyond the budget wait for later polls
  const bigThumbs = [];
  for (let i = 0; i < 4; i++) {
    const url = masterUrl(i);
    const filler = 'X'.repeat(590000 - 30) + i;
    const thumb = 'data:image/jpeg;base64,' + filler; // ~590k chars each, under MAX_THUMB_CHARS
    bigThumbs.push(thumb);
    thumbAnswers[url] = { thumb: thumb, source: 'poster' };
    // the item must be reported before the media-list warm, exactly like the
    // real flow: the worker only caches stills for items it knows
    await startJob(bg, url, 'Big video ' + i);
    await sendToBackground(bg, { type: 'ms-item-thumb', itemKey: L.itemKey(url), url: url, tabId: 1 });
  }
  const firstBatch = await sendToBackground(bg, { type: 'ms-get-jobs', renderedThumbnails: [rowIdA, rowIds.thumb].filter(Boolean) });
  const bigJobs = mediaJobs(firstBatch).filter(function (job) { return job.title && job.title.indexOf('Big video') === 0; });
  eq(bigJobs.length, 4, 'all four big jobs are listed');
  let embeddedBytes = 0;
  bigJobs.forEach(function (job) { embeddedBytes += (job.thumb || '').length; });
  ok(embeddedBytes <= 2 * 1024 * 1024, 'one response never exceeds the 2 MiB thumbnail budget: ' + embeddedBytes);
  const firstEmbedded = bigJobs.filter(function (job) { return job.thumb; }).length;
  ok(firstEmbedded >= 1 && firstEmbedded < 4, 'only the hits that fit the budget are embedded: ' + firstEmbedded + ' of 4');
  const secondBatch = await sendToBackground(bg, {
    type: 'ms-get-jobs',
    renderedThumbnails: mediaJobs(firstBatch).filter(function (job) { return job.thumb; }).map(function (job) { return job.id; }),
  });
  const bigJobs2 = mediaJobs(secondBatch).filter(function (job) { return job.title && job.title.indexOf('Big video') === 0; });
  const secondEmbedded = bigJobs2.filter(function (job) { return job.thumb; }).length;
  ok(firstEmbedded + secondEmbedded === 4, 'the over-budget remainder arrives on a later poll (' + firstEmbedded + '+' + secondEmbedded + ')');

  // every embedded still must be under the content-script size cap
  const capProbe = bigJobs.concat(bigJobs2).filter(function (job) { return job.thumb; });
  ok(capProbe.every(function (job) { return job.thumb.length <= 600000; }), 'every embedded still respects the inline-image size cap');
})().then(function () {
  return partB();
}).then(async function () {
  for (const thumb of rejectedThumbs.concat(['data:image/png;base64,AA==', 'blob:chrome-extension://extid/still'])) {
    const popup = makePopup(function (msg) {
      if (msg.type === 'ms-item-thumb') return { thumb };
      if (msg.type === 'ms-get-jobs') return { jobs: [{ id: 'thumbnail-probe', type: 'media', thumb }] };
    });
    popup.elements.jobsTab.dispatch('click');
    const img = makeElement('img');
    img.src = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
    const placeholder = img.src;
    popup.ctx.loadThumbnail({ url: MASTER_URL, tabId: 1 }, img);
    await flush();
    const row = popup.elements.jobsList.children[0];
    const jobImg = row?.children.find(function (child) { return child.tagName === 'IMG'; });
    const allowed = !rejectedThumbs.includes(thumb);
    eq(jobImg?.src, allowed ? thumb : undefined, 'Jobs image: ' + thumb);
    eq(img.src, allowed ? thumb : placeholder, 'Media image: ' + thumb);
  }
}).then(function () {
  report('jobs-thumbnail-contract');
}).catch(function (error) {
  console.error(error);
  process.exit(1);
});

// ---------------------------------------------------------------------------
// Part B: the real popup renders, keeps and never re-requests the still
// ---------------------------------------------------------------------------
async function partB() {
  const thumbA = { thumb: 'data:image/jpeg;base64,THUMBA', source: 'poster' };
  const thumbAnswers = {};
  thumbAnswers[MASTER_URL] = thumbA;
  const bg = makeBackground(thumbAnswers);
  const itemKeyA = L.itemKey(MASTER_URL);
  const getJobsMessages = [];
  async function bridge(msg) {
    if (msg && msg.type === 'ms-get-jobs') getJobsMessages.push(JSON.parse(JSON.stringify(msg)));
    return sendToBackground(bg, msg);
  }
  const popup = makePopup(bridge);

  await sendToBackground(bg, {
    type: 'ms-report', tabId: 1,
    items: [{ url: MASTER_URL, kind: 'hls', title: 'Feature video', pageUrl: 'https://site.example.com/watch', size: 9000000 }],
  });
  for (let i = 0; i < 6; i++) await flush();
  // the media list view warmed the cache exactly like the real popup does
  ok(bg.chrome.__thumbAsks.length >= 1, 'the media list view asks the page for the still');

  await sendToBackground(bg, {
    type: 'ms-hls-download', tabId: 1, url: MASTER_URL, kind: 'hls', itemKey: itemKeyA,
    title: 'Feature video', pageUrl: 'https://site.example.com/watch',
  });

  // media view (jobsPanel hidden): ms-get-jobs must not carry renderedThumbnails
  const mediaViewMessages = getJobsMessages.length;
  popup.ctx.loadJobs();
  for (let i = 0; i < 4; i++) await flush();
  const hiddenPoll = getJobsMessages[getJobsMessages.length - 1];
  ok(mediaViewMessages >= 0 && hiddenPoll && !('renderedThumbnails' in hiddenPoll),
    'a hidden Jobs view never sends renderedThumbnails (no image bytes in flight)');

  // switch to the Jobs view: the poll advertises an empty rendered set first
  popup.elements.jobsTab.dispatch('click');
  for (let i = 0; i < 8; i++) await flush();
  const firstVisiblePoll = getJobsMessages[getJobsMessages.length - 1];
  ok(firstVisiblePoll && Array.isArray(firstVisiblePoll.renderedThumbnails),
    'a visible Jobs view sends renderedThumbnails');
  eq(firstVisiblePoll && firstVisiblePoll.renderedThumbnails.length, 0, 'the first visible poll renders nothing yet');

  const jobRow = popup.elements.jobsList.children.find(function (child) {
    return String(child.className || '').split(/\s+/).indexOf('job') !== -1;
  });
  ok(jobRow, 'the jobs view renders the media job row');
  const img = jobRow && jobRow.children.find(function (child) {
    return String(child.className || '').split(/\s+/).indexOf('thumb') !== -1;
  });
  ok(img, 'the media job row has a thumbnail slot even though jobKey is opaque');
  eq(img && img.src, thumbA.thumb, 'the jobs view shows the still the page already produced');
  eq(img && img.dataset.source, 'poster', 'the thumbnail provenance reaches the row');

  // the advertised id is the opaque row id — never an itemKey or media URL
  popup.ctx.loadJobs();
  for (let i = 0; i < 6; i++) await flush();
  const steadyPoll = getJobsMessages[getJobsMessages.length - 1];
  eq(steadyPoll.renderedThumbnails.length, 1, 'the steady poll reports exactly the rows holding an image');
  const advertised = steadyPoll.renderedThumbnails[0];
  ok(/^media:j[0-9a-z]/.test(advertised), 'renderedThumbnails carries opaque row ids: ' + advertised);
  ok(advertised.indexOf('http') === -1 && advertised !== itemKeyA, 'renderedThumbnails never exposes item identity or media URLs');

  // row stability: repeated polls reuse the row and the same image element
  const rowsBefore = popup.elements.jobsList.children.length;
  const rowBefore = popup.elements.jobsList.children[0];
  popup.ctx.loadJobs();
  for (let i = 0; i < 6; i++) await flush();
  popup.ctx.loadJobs();
  for (let i = 0; i < 6; i++) await flush();
  eq(popup.elements.jobsList.children.length, rowsBefore, 'progress polls do not duplicate job rows');
  eq(popup.elements.jobsList.children[0] === rowBefore, true, 'progress polls reuse the same job row');
  const imgAgain = popup.elements.jobsList.children[0].children.find(function (child) {
    return String(child.className || '').split(/\s+/).indexOf('thumb') !== -1;
  });
  eq(imgAgain === img, true, 'the same image element survives progress polls');
  eq(imgAgain && imgAgain.src, thumbA.thumb, 'the still is never reloaded or replaced by later polls');

  // the worker never generated or re-fetched anything for the jobs view
  eq(bg.chrome.__thumbAsks.length >= 1, true, 'control: thumbnails came only from the media-list warm');
  const askUrls = {};
  bg.chrome.__thumbAsks.forEach(function (ask) { askUrls[ask.url] = (askUrls[ask.url] || 0) + 1; });
  eq(askUrls[MASTER_URL] || 0, 1, 'the page was asked exactly once; jobs rendering asks nothing');
}
