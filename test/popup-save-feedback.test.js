'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { eq, ok, report } = require('./harness.js');
const L = require('../src/logic.js');

const popupSrc = fs.readFileSync(path.join(__dirname, '..', 'popup', 'popup.js'), 'utf8');
const hostAccessSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'host-access.js'), 'utf8');

function makeElement(tag, id) {
  const listeners = {};
  const classes = new Set();
  let textValue = '';
  const el = {
    tagName: String(tag).toUpperCase(), id: id || '', children: [], dataset: {}, value: '',
    title: '', className: '', disabled: false,
    classList: {
      add: function (name) {
        const parts = String(el.className || '').split(/\s+/).filter(Boolean);
        if (parts.indexOf(name) === -1) parts.push(name);
        el.className = parts.join(' ');
        classes.add(name);
      },
      remove: function (name) {
        const parts = String(el.className || '').split(/\s+/).filter(function (part) { return part && part !== name; });
        el.className = parts.join(' ');
        classes.delete(name);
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
    querySelector: function (selector) {
      const wanted = String(selector).replace(/^button\./, '').replace(/^\./, '');
      return el.children.find(function (child) {
        return String(child.className || '').split(/\s+/).indexOf(wanted) !== -1;
      }) || null;
    },
    __listeners: listeners,
  };
  Object.defineProperty(el, 'textContent', {
    get: function () { return textValue; },
    set: function (value) { textValue = String(value); if (value === '') el.children = []; },
  });
  return el;
}

function flush() { return new Promise(function (resolve) { setImmediate(resolve); }); }
function allText(el) { return (el.textContent || '') + (el.children || []).map(allText).join(''); }

(async function () {
  const ids = ['status', 'count', 'list', 'mediaTab', 'jobsTab', 'mediaPanel', 'jobsPanel', 'jobsList', 'jobsCount', 'rescan', 'saveall', 'clear', 'ytdlp', 'options', 'destHint', 'accessSite', 'accessAll', 'accessClick', 'accessStatus'];
  const elements = {};
  ids.forEach(function (id) { elements[id] = makeElement('div', id); });
  // The real markup starts on the media view: jobsPanel is hidden until the tab.
  elements.jobsPanel.hidden = true;
  const item = { key: 'direct-1', url: 'https://cdn.example/video.mp4', kind: 'video', title: 'Direct video', size: 900000 };
  const hlsItem = { key: 'hls-1', url: 'https://cdn.example/master.m3u8', kind: 'hls', title: 'HLS video' };
  const ytItem = { key: 'yt-1', url: 'https://rr.example.googlevideo.com/video', audioUrl: 'https://rr.example.googlevideo.com/audio', kind: 'video', via: 'youtube', title: 'YouTube video' };
  const intervals = [];
  let now = 1000;
  let downloadCallback = null;
  let hlsCallback = null;
  let ytCallback = null;
  let stopCallback = null;
  let thumbnailRequests = 0;
  let hlsState = null;
  let holdHlsStatus = false;
  const pendingHlsStatus = [];
  let queueState = { id: 'queue-1', status: 'queued', filename: 'Direct video.mp4' };
  let jobsState = [{ id: 'foreign-job', type: 'download', status: 'started', tabId: 77, title: 'Other tab video', receivedBytes: 1024, totalBytes: 4096 }];
  let holdJobs = false;
  const jobCallbacks = [];
  // Mirrors the real worker's contract: image bytes ride along only when the
  // visible Jobs view asks, never for a row it already rendered, and only
  // inside the 2 MiB per-response budget. Keyed by the opaque row id.
  const thumbLibrary = {};
  const getJobsRequests = [];
  function embedThumbnails(message) {
    if (!('renderedThumbnails' in message)) return { jobs: jobsState };
    const rendered = new Set(message.renderedThumbnails || []);
    let budget = 2 * 1024 * 1024;
    return {
      jobs: jobsState.map(function (job) {
        const cached = thumbLibrary[job.id];
        if (!cached || rendered.has(job.id) || job.type !== 'media') return job;
        if (cached.thumb.length > budget) return job;
        budget -= cached.thumb.length;
        return Object.assign({}, job, { thumb: cached.thumb, thumbSource: cached.source });
      }),
    };
  }

  const chrome = {
    runtime: {
      lastError: null,
      sendMessage: function (message, callback) {
        if (message.type === 'ms-get-settings') callback({ rootFolder: '', minSizeKb: 500, blacklist: '' });
        else if (message.type === 'ms-get-items') callback({ items: [item, hlsItem, ytItem] });
        else if (message.type === 'ms-get-jobs') {
          getJobsRequests.push(JSON.parse(JSON.stringify(message)));
          if (holdJobs) jobCallbacks.push(function (resp) { callback(resp); });
          else callback(embedThumbnails(message));
        }
        else if (message.type === 'ms-download') downloadCallback = callback;
        else if (message.type === 'ms-hls-download') hlsCallback = callback;
        else if (message.type === 'ms-yt-mux-download') ytCallback = callback;
        else if (message.type === 'ms-hls-stop') stopCallback = callback;
        else if (message.type === 'ms-hls-status') {
          if (holdHlsStatus) pendingHlsStatus.push(callback);
          else callback(hlsState);
        }
        else if (message.type === 'ms-item-thumb') {
          thumbnailRequests++;
          callback({ thumb: chrome.__thumb || null, thumbSource: chrome.__thumb ? 'frame' : null });
        }
        else if (message.type === 'ms-queue-status') callback({ queue: [queueState] });
        else if (callback) callback({ ok: true });
      },
      openOptionsPage: function () {},
    },
    tabs: {
      query: function (_query, callback) { callback([{ id: 1, url: 'https://site.example/watch' }]); },
      sendMessage: function (_id, _message, callback) { if (callback) callback({ ok: true }); },
    },
  };
  const document = {
    readyState: 'complete',
    querySelector: function (selector) { return selector[0] === '#' ? elements[selector.slice(1)] : null; },
    createElement: function (tag) { return makeElement(tag); },
    addEventListener: function () {},
  };
  const ctx = {
    chrome, document, console, URL, Promise, Date: { now: function () { return now; } }, Math,
    setTimeout: function () {},
    setInterval: function (fn) { intervals.push(fn); return intervals.length; },
    clearInterval: function () {},
    navigator: { clipboard: { writeText: function () { return Promise.resolve(); } } },
    MediaSniperI18n: { t: function (key, subs) { return subs && subs.length ? key + ':' + subs.join('|') : key; } },
    MediaSniperLogic: L,
    globalThis: null,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  // A blocked media host needs the same helper the popup ships with.
  vm.runInContext(hostAccessSrc, ctx);
  vm.runInContext(popupSrc, ctx);
  await flush();

  // Host grants: the popup asks for the exact patterns a failed job reported.
  chrome.__grantAnswer = false;
  chrome.permissions = {
    granted: [],
    requestCalls: [],
    contains: function (opts) {
      return Promise.resolve(((opts && opts.origins) || []).every(function (o) { return chrome.permissions.granted.indexOf(o) !== -1; }));
    },
    request: function (opts) {
      const origins = (opts && opts.origins) || [];
      chrome.permissions.requestCalls.push(origins.slice());
      if (chrome.__grantAnswer) origins.forEach(function (o) {
        if (chrome.permissions.granted.indexOf(o) === -1) chrome.permissions.granted.push(o);
      });
      return Promise.resolve(!!chrome.__grantAnswer);
    },
  };
  const retryMessages = [];
  const retryAnswers = [];
  const originalSendMessage = chrome.runtime.sendMessage;
  chrome.runtime.sendMessage = function (message) {
    if (message && message.type === 'ms-retry-host-access') {
      retryMessages.push(message);
      const callback = arguments[1];
      if (callback) callback(retryAnswers.length ? retryAnswers.shift() : { started: true });
      return;
    }
    return originalSendMessage.apply(null, arguments);
  };
  let stopCalls = 0;
  const countingSendMessage = chrome.runtime.sendMessage;
  chrome.runtime.sendMessage = function (message) {
    if (message && message.type === 'ms-hls-stop') stopCalls++;
    return countingSendMessage.apply(null, arguments);
  };

  eq(elements.jobsList.children.length, 1, 'global jobs render separately from detected media');
  ok(allText(elements.jobsList.children[0]).indexOf('Other tab video') >= 0, 'job from another page tab is visible');
  ok(allText(elements.jobsList.children[0]).indexOf('downloadProgress:25|1.0 KB|4.0 KB') >= 0, 'global job card shows live progress');
  elements.jobsTab.dispatch('click');
  eq(elements.mediaPanel.hidden, true, 'Jobs tab hides the detected-video panel');
  eq(elements.jobsPanel.hidden, false, 'Jobs tab shows the global job panel');
  elements.mediaTab.dispatch('click');

  holdJobs = true;
  ctx.loadJobs();
  ctx.loadJobs();
  jobCallbacks[1]({ jobs: [{ id: 'new-progress', type: 'download', status: 'downloading', title: 'Newest progress', receivedBytes: 3072, totalBytes: 4096 }] });
  jobCallbacks[0]({ jobs: [{ id: 'old-progress', type: 'download', status: 'downloading', title: 'Stale progress', receivedBytes: 1024, totalBytes: 4096 }] });
  ok(allText(elements.jobsList).indexOf('Newest progress') >= 0 && allText(elements.jobsList).indexOf('Stale progress') < 0,
    'late global-job response cannot overwrite newer progress');
  holdJobs = false;

  jobsState = [{ id: 'ffmpeg-job', type: 'media', status: 'combining', mode: 'ffmpeg', tabId: 77,
    title: 'Converting video', seconds: 12, bytes: 2048, startedAt: 1000 }];
  elements.jobsTab.dispatch('click');
  ok(allText(elements.jobsList.children[0]).indexOf('ffmpegProgress:2.0 KB|0s') >= 0,
    'media card and global job use the same FFmpeg conversion status');

  // Before the muxer writes its first byte the job is still fetching segments:
  // the card must show that activity instead of a frozen 0 B.
  jobsState = [{ id: 'ffmpeg-fetching-job', type: 'media', status: 'combining', mode: 'ffmpeg', tabId: 77,
    title: 'Fetching video', bytes: 0, fetches: 9, fetchedBytes: 4194304, startedAt: 1000 }];
  elements.jobsTab.dispatch('click');
  ok(allText(elements.jobsList.children[0]).indexOf('mediaFetchingProgress:9|4.0 MB|0s') >= 0,
    'ffmpeg job without output yet reports the segment fetches it performed');

  jobsState = [{ id: 'failed-job', type: 'media', status: 'failed', tabId: 77,
    title: 'Failed video', error: 'conversion stopped' }];
  elements.jobsTab.dispatch('click');
  ok(allText(elements.jobsList.children[0]).indexOf('failedPrefix:conversion stopped') >= 0,
    'failed jobs remain visible with their final error');
  eq(elements.jobsList.children[0].children[2].hidden, true, 'failure does not show an indeterminate progress bar');

  jobsState = [{ id: 'fallback-job', type: 'download', status: 'fallback', tabId: 77,
    title: 'Authenticated retry' }];
  elements.jobsTab.dispatch('click');
  ok(allText(elements.jobsList.children[0]).indexOf('downloadInProgress') >= 0,
    'authenticated fallback is shown as active instead of waiting in queue');
  elements.mediaTab.dispatch('click');

  const row = elements.list.children[0];
  const info = row.children[1];
  const action = info.children.find(function (child) { return child.className === 'action-status'; });
  const actionProgress = info.children.find(function (child) { return child.className === 'action-progress'; });
  const save = row.children[3];
  ok(!!action, 'each media card has an inline action status');
  ok(!!actionProgress, 'each media card has an inline progress bar');
  eq(actionProgress.hidden, true, 'progress bar is hidden before saving');

  save.dispatch('click');
  eq(save.disabled, true, 'save disables immediately to prevent duplicate starts');
  eq(save.textContent, 'starting', 'save button immediately says starting');
  eq(action.textContent, 'startingDownload', 'card immediately shows that saving started');
  eq(elements.status.textContent, 'startingDownload', 'global status immediately announces saving');
  const activeRow = elements.list.children[0];
  const activeRowCount = elements.list.children.length;
  vm.runInContext('render()', ctx);
  ok(elements.list.children[0] === activeRow, 'rerender keeps the active save button');
  eq(elements.list.children.length, activeRowCount, 'rerender is deferred while a save is active');

  downloadCallback({ id: 'queue-1', queued: true });
  eq(save.textContent, 'queued', 'accepted direct download says queued');
  eq(action.textContent, 'queuedStatus', 'card shows queued state');

  queueState = { id: 'queue-1', status: 'started', filename: 'Direct video.mp4' };
  intervals[0]();
  eq(save.textContent, 'saving', 'started browser download says saving');
  eq(action.textContent, 'downloadInProgress', 'card shows started download as active');

  queueState = { id: 'queue-1', status: 'downloading', filename: 'Direct video.mp4', receivedBytes: 450000, totalBytes: 900000 };
  intervals[0]();
  eq(save.textContent, '50%', 'active browser download shows a real percentage');
  eq(action.textContent, 'downloadProgress:50|439.5 KB|878.9 KB', 'card shows received and total browser bytes');
  eq(actionProgress.value, 450000, 'browser progress bar reflects received bytes');
  eq(actionProgress.max, 900000, 'browser progress bar reflects total bytes');

  queueState = { id: 'queue-1', status: 'failed', filename: 'Direct video.mp4', error: 'NETWORK_FAILED' };
  intervals[0]();
  eq(save.disabled, false, 'failed download re-enables save');
  eq(save.textContent, 'save', 'failed download restores save label');
  eq(action.textContent, 'failedPrefix:NETWORK_FAILED', 'card shows the failure reason');
  ok(action.classList.contains('err'), 'failed card state is visually marked as an error');

  save.dispatch('click');
  downloadCallback({ id: 'queue-1', queued: true });
  queueState = { id: 'queue-1', status: 'complete', filename: 'Direct video.mp4' };
  intervals[1]();
  eq(save.disabled, false, 'completed download re-enables save');
  eq(action.textContent, 'savedFile:Direct video.mp4', 'card confirms the saved filename');
  ok(!action.classList.contains('err'), 'successful retry clears the previous error style');

  save.dispatch('click');
  downloadCallback({ id: 'queue-missing', queued: true });
  queueState = { id: 'some-other-entry', status: 'started', filename: 'Other.mp4' };
  intervals[2]();
  eq(save.disabled, false, 'missing queue entry re-enables save');
  eq(action.textContent, 'jobLost', 'missing queue entry reports a terminal error');
  ok(action.classList.contains('err'), 'missing queue entry is visually marked as an error');

  save.dispatch('click');
  downloadCallback({ id: 'queue-long', queued: true });
  queueState = { id: 'queue-long', status: 'queued', filename: 'Long video.mp4' };
  now += 31000;
  intervals[3]();
  queueState = { id: 'queue-long', status: 'complete', filename: 'Long video.mp4' };
  intervals[3]();
  eq(save.disabled, false, 'download completing after 30 seconds still restores save');
  eq(action.textContent, 'savedFile:Long video.mp4', 'long download still reports completion');

  const hlsRow = elements.list.children[1];
  const hlsInfo = hlsRow.children[1];
  const hlsAction = hlsInfo.children.find(function (child) { return child.className === 'action-status'; });
  const hlsSave = hlsRow.children[3];
  hlsSave.dispatch('click');
  eq(hlsSave.textContent, 'starting', 'HLS save also acknowledges the click immediately');
  eq(hlsAction.textContent, 'startingDownload', 'HLS card immediately shows starting state');
  hlsCallback({ queued: true, jobKey: 'hls-job' });
  eq(hlsSave.textContent, 'fetching', 'HLS acknowledgement changes to fetching');
  eq(hlsAction.textContent, 'hlsFetching', 'HLS card shows segment-fetch state');

  hlsState = { status: 'fetching', done: 3, total: 10, bytes: 3145728, elapsedSeconds: 12 };
  intervals[4]();
  eq(hlsSave.textContent, '30%', 'HLS fetch shows segment percentage');
  eq(hlsAction.textContent, 'segmentProgressDetail:3|10|3.0 MB|12s', 'HLS fetch proves activity with segments, bytes, and elapsed time');

  hlsState = { status: 'queued', elapsedSeconds: 7 };
  intervals[4]();
  eq(hlsAction.textContent, 'mediaQueued 7s', 'a job waiting for the converter shows the wait, not a conversion');

  hlsState = { status: 'combining', mode: 'ffmpeg', seconds: 30, bytes: 2097152, elapsedSeconds: 42 };
  intervals[4]();
  eq(hlsSave.textContent, '2.0 MB', 'ffmpeg phase shows produced bytes on the button');
  eq(hlsAction.textContent, 'ffmpegProgress:2.0 MB|42s', 'ffmpeg phase shows produced bytes and elapsed time');

  // The bundled libav build has no ffmpeg out-time API, so "media 0s" was a
  // permanent lie. While the muxer has written nothing, the honest report is
  // the segment fetching ffmpeg already performed.
  hlsState = { status: 'combining', mode: 'ffmpeg', bytes: 0, fetches: 12, fetchedBytes: 5242880, elapsedSeconds: 20 };
  intervals[4]();
  eq(hlsAction.textContent, 'mediaFetchingProgress:12|5.0 MB|20s', 'ffmpeg phase without output reports fetches and bytes fetched');
  eq(hlsSave.textContent, 'processing', 'no produced bytes yet keeps the generic processing label');

  hlsState = { status: 'combining', mode: 'ffmpeg', bytes: 0, fetches: 0, fetchedBytes: 0, elapsedSeconds: 8 };
  intervals[4]();
  eq(hlsAction.textContent, 'fetchingElapsed:8s', 'ffmpeg startup still proves elapsed time');

  hlsState = { status: 'combining', mode: 'concat', done: 3, total: 10, bytes: 3145728, elapsedSeconds: 12 };
  intervals[4]();
  eq(hlsSave.textContent, '30%', 'OPFS segment fetch shows percentage while combining');
  eq(hlsAction.textContent, 'segmentProgressDetail:3|10|3.0 MB|12s', 'OPFS segment fetch keeps byte and elapsed detail');
  hlsState = { status: 'combining', mode: 'concat', done: 10, total: 10, bytes: 10485760, elapsedSeconds: 18 };
  intervals[4]();
  eq(hlsSave.textContent, 'processing', 'completed segment fetch does not claim 100% while muxing still runs');

  hlsState = { status: 'recording', seconds: 3, bytes: 1024 };
  intervals[4]();
  eq(hlsSave.disabled, false, 'recording re-enables the button as a Stop control');
  eq(hlsSave.textContent, 'stop', 'recording changes the control to Stop');

  hlsState = { status: 'downloading' };
  intervals[4]();
  eq(hlsSave.disabled, true, 'leaving recording disables repeat starts during handoff');
  eq(hlsSave.dataset.recording, '', 'leaving recording clears the Stop mode');

  hlsState = { status: 'complete', filename: 'HLS video.mp4' };
  intervals[4]();

  hlsSave.dispatch('click');
  hlsCallback({ recording: true, jobKey: 'live-job' });
  eq(hlsSave.dataset.jobKey, 'live-job', 'recording keeps the accepted variant-specific job key');
  eq(hlsSave.dataset.recording, '1', 'recording response switches to Stop mode atomically');
  eq(hlsSave.disabled, false, 'recording response enables the Stop control');
  eq(hlsSave.textContent, 'stop', 'recording response immediately shows Stop');
  hlsSave.dispatch('click');
  eq(hlsSave.dataset.stopping, '1', 'Stop enters a distinct stopping state');
  const lateStopCallback = stopCallback;
  hlsState = { status: 'recording', seconds: 4, bytes: 2048 };
  intervals[5]();
  eq(hlsSave.disabled, true, 'recording poll cannot re-enable Stop during handoff');
  eq(hlsSave.textContent, 'stopping', 'recording poll preserves the stopping label');
  hlsState = { status: 'downloading' };
  intervals[5]();
  lateStopCallback({ ok: true });
  eq(hlsSave.disabled, true, 'late Stop response cannot re-enable after download handoff');
  eq(hlsSave.textContent, 'saving', 'late Stop response cannot overwrite newer download state');
  hlsState = { status: 'complete', filename: 'Live.mp4' };
  intervals[5]();

  hlsSave.dispatch('click');
  hlsCallback({ recording: true, jobKey: 'live-job-2' });
  hlsSave.dispatch('click');
  const failedStopCallback = stopCallback;
  if (stopCallback) stopCallback(null);
  else ok(false, 'recording response routes the next click to Stop');
  eq(hlsSave.disabled, false, 'failed stop re-enables the Stop control');
  eq(hlsSave.textContent, 'stop', 'failed stop restores the Stop label');
  eq(hlsSave.dataset.stopping, '', 'failed stop clears stopping state');

  hlsSave.dispatch('click');
  const retryStopCallback = stopCallback;
  failedStopCallback({ ok: false });
  eq(hlsSave.disabled, true, 'late response from an earlier Stop cannot override its retry');
  eq(hlsSave.textContent, 'stopping', 'late earlier Stop response preserves retry state');
  if (retryStopCallback) retryStopCallback({ ok: true });
  else ok(false, 'retry still routes through Stop');
  hlsState = null;
  if (intervals[6]) intervals[6]();
  else ok(false, 'retry retains HLS status polling');
  eq(hlsSave.disabled, false, 'lost HLS job re-enables save');
  eq(hlsSave.dataset.recording, '', 'lost HLS job clears stale Stop mode');
  eq(hlsSave.textContent, 'save', 'lost HLS job allows a clean retry');

  hlsSave.dispatch('click');
  hlsCallback({ queued: true, jobKey: 'old-job' });
  holdHlsStatus = true;
  intervals[7]();
  holdHlsStatus = false;
  hlsState = { status: 'complete', filename: 'Old.mp4' };
  intervals[7]();
  hlsSave.dispatch('click');
  hlsCallback({ queued: true, jobKey: 'new-job' });
  pendingHlsStatus[0]({ status: 'failed', error: 'OLD_FAILURE' });
  eq(hlsSave.disabled, true, 'late callback from an old attempt cannot reset a new save');
  eq(hlsSave.dataset.jobKey, 'new-job', 'late callback cannot clear the new job key');
  eq(hlsSave.textContent, 'fetching', 'late callback cannot overwrite the new operation state');

  holdHlsStatus = true;
  intervals[8]();
  intervals[8]();
  holdHlsStatus = false;
  pendingHlsStatus[2]({ status: 'downloading' });
  pendingHlsStatus[1]({ status: 'recording', seconds: 8, bytes: 4096 });
  eq(hlsSave.disabled, true, 'older recording poll cannot follow a newer downloading poll');
  eq(hlsSave.textContent, 'saving', 'out-of-order HLS polls preserve the newest state');

  hlsState = { status: 'complete', filename: 'New.mp4' };
  intervals[8]();
  const ytRow = elements.list.children[2];
  const ytSave = ytRow.children[3];
  const ytAction = ytRow.children[1].children.find(function (child) { return child.className === 'action-status'; });
  ytSave.dispatch('click');
  ytCallback({ queued: true, jobKey: 'yt-mux-job' });
  hlsState = { status: 'complete', filename: 'YouTube video.mp4' };
  intervals[9]();
  eq(ytSave.disabled, false, 'adaptive YouTube completion re-enables save');
  eq(ytAction.textContent, 'savedFile:YouTube video.mp4', 'adaptive YouTube completion is shown');

  save.dispatch('click');
  downloadCallback({ id: 'queue-clear', queued: true });
  vm.runInContext('items = []; render()', ctx);
  queueState = { id: 'queue-clear', status: 'complete', filename: 'Cleared.mp4' };
  intervals[10]();
  await flush();
  eq(elements.list.children.length, 1, 'deferred render replaces stale media rows after completion');
  eq(elements.list.children[0].className, 'empty', 'deferred render shows the updated empty state');

  ctx.testHlsItem = hlsItem;
  vm.runInContext("items = [Object.assign({}, testHlsItem, {url:'https://cdn.example/refreshed.m3u8'})]; activeJobs = [{jobKey:'resumed-job',itemKey:testHlsItem.key,sourceUrl:testHlsItem.url,status:'fetching'}]; render()", ctx);
  const resumedSave = elements.list.children[0].children[3];
  eq(resumedSave.dataset.jobKey, 'resumed-job', 'reopened popup reconnects to the active media job');
  eq(resumedSave.disabled, true, 'reopened popup keeps the active job from being started twice');
  eq(resumedSave.textContent, 'fetching', 'reopened popup immediately shows the active phase');
  ctx.testDashItems = [
    { key: 'dash-video', url: 'https://cdn.example/manifest.mpd', kind: 'dash', dashEntry: 0 },
    { key: 'dash-audio', url: 'https://cdn.example/manifest.mpd', kind: 'dash', dashEntry: 1 },
  ];
  vm.runInContext("activeSaveCount = 0; renderPending = false; items = testDashItems; activeJobs = [{jobKey:'dash-job-video',itemKey:'dash-video',sourceUrl:testDashItems[0].url,status:'fetching'},{jobKey:'dash-job-audio',itemKey:'dash-audio',sourceUrl:testDashItems[1].url,status:'fetching'}]; render()", ctx);
  eq(elements.list.children[0].children[3].dataset.jobKey, 'dash-job-video', 'DASH video reconnects to its own entry-qualified job');
  eq(elements.list.children[1].children[3].dataset.jobKey, 'dash-job-audio', 'DASH audio reconnects to its own entry-qualified job');
  hlsState = { status: 'complete', filename: 'Resumed.mp4' };
  ctx.testDirectItem = item;
  vm.runInContext("activeSaveCount = 0; renderPending = false; items = [testDirectItem]; activeJobs = []; activeDownloads = [{id:'resumed-direct',itemKey:testDirectItem.key,status:'started'}]; render()", ctx);
  const resumedDirectSave = elements.list.children[0].children[3];
  eq(resumedDirectSave.disabled, true, 'reopened popup reconnects to an active direct download');
  eq(resumedDirectSave.textContent, 'saving', 'reopened popup immediately shows direct download activity');

  // --- host access: a blocked media host becomes one click ------------------
  eq(vm.runInContext("hostsLabel(['https://a.example/*','https://b.example/*','https://c.example/*','https://d.example/*'])" , ctx),
    'a.example, b.example, c.example +1', 'host label lists hosts, not patterns');
  eq(vm.runInContext("hostsLabel(['https://only.example/*'])", ctx), 'only.example', 'host label for one host');

  const hostBox = makeElement('div');
  let grantedRuns = 0;
  const hostBtn = vm.runInContext('addHostAccessButton', ctx)(hostBox, ['https://media-cdn.example.net/*'], function () { grantedRuns++; });
  ok(hostBtn && hostBtn.className === 'host-access', 'blocked host renders a grant button');
  eq(allText(hostBtn), 'grantHosts', 'grant button carries the localized label');
  eq(vm.runInContext('addHostAccessButton', ctx)(hostBox, ['https://media-cdn.example.net/*'], null), null,
    'the same container never shows two grant buttons');

  hostBtn.dispatch('click');
  await flush(); await flush();
  eq(chrome.permissions.requestCalls.length, 1, 'clicking asks the browser for the blocked host');
  eq(chrome.permissions.requestCalls[0], ['https://media-cdn.example.net/*'], 'the exact pattern from the failure is requested');
  eq(grantedRuns, 0, 'a denied grant does not retry the save');
  eq(hostBtn.disabled, false, 'a denied grant re-enables the button');
  eq(elements.status.textContent, 'accessDenied', 'a denied grant says so');

  chrome.__grantAnswer = true;
  hostBtn.dispatch('click');
  await flush(); await flush();
  eq(grantedRuns, 1, 'a granted host retries the same save');
  eq(elements.status.textContent === 'hostAccessGranted', true, 'a granted host is acknowledged');

  // the Jobs view: a failed job that names the host it could not reach
  jobsState = [{
    id: 'media:blocked', jobKey: 'blocked-job', type: 'media', status: 'failed', tabId: 5,
    title: 'Blocked host video', error: '配信元へのアクセス許可がありません: media-cdn.example.net',
    needsHosts: ['https://media-cdn.example.net/*'],
  }];
  ctx.loadJobs();
  await flush(); await flush();
  const blockedJobRow = elements.jobsList.children[0];
  ok(allText(blockedJobRow).indexOf('hostAccessHint') >= 0, 'blocked-host job explains what is missing');
  const jobGrant = blockedJobRow.children.find(function (child) {
    return String(child.className || '').indexOf('host-access') !== -1;
  });
  ok(jobGrant, 'blocked-host job offers the grant button');
  jobGrant.dispatch('click');
  await flush(); await flush();
  eq(retryMessages.length, 1, 'granting from the jobs list retries that job');
  eq(retryMessages[0].jobKey, 'blocked-job', 'the retry targets the failed job');
  eq(chrome.permissions.requestCalls[chrome.permissions.requestCalls.length - 1], ['https://media-cdn.example.net/*'],
    'the jobs list requests the reported pattern');

  retryAnswers.push({ error: 'まだ許可されていません' });
  jobsState = [{
    id: 'media:blocked', jobKey: 'blocked-job', type: 'media', status: 'failed', tabId: 5,
    title: 'Blocked host video', error: '配信元へのアクセス許可がありません: media-cdn.example.net',
    needsHosts: ['https://media-cdn.example.net/*'],
  }];
  ctx.loadJobs();
  await flush(); await flush();
  const secondGrant = elements.jobsList.children[0].children.find(function (child) {
    return String(child.className || '').indexOf('host-access') !== -1;
  });
  secondGrant.dispatch('click');
  await flush(); await flush();
  eq(retryMessages.length, 2, 'a refused retry can be attempted again');
  ok(elements.status.textContent.indexOf('failedPrefix') === 0, 'a refused retry is reported: ' + elements.status.textContent);

  // --- a blocked-host fix survives a re-render and retries as a new save ----
  // render() wipes every row (textContent = '') while a save is active, and the
  // failure path clears the save operation. Both used to leave the row claiming
  // "retrying" while showing no progress and re-arming an operation that every
  // later response was dropped against.
  vm.runInContext("pendingHostFix = { itemKey: 'hls-1', jobKey: 'hls-1', patterns: ['https://media-cdn.example.net/*'] }", ctx);
  ctx.testHlsItem = hlsItem;
  vm.runInContext("activeSaveCount = 0; renderPending = false; items = [testHlsItem]; render()", ctx);
  const fixRow = elements.list.children[0];
  const fixSave = fixRow.children[3];
  const fixBtn = fixRow.children.find(function (child) {
    return String(child.className || '').indexOf('host-access') !== -1;
  });
  ok(fixBtn, 'a blocked host is offered again after a re-render');

  const intervalsBefore = intervals.length;
  retryAnswers.push({ started: true });
  fixBtn.dispatch('click');
  await flush(); await flush();
  eq(chrome.permissions.requestCalls[chrome.permissions.requestCalls.length - 1],
    ['https://media-cdn.example.net/*'], 'the retry asks for exactly the blocked host');
  eq(retryMessages[retryMessages.length - 1].jobKey, 'hls-1', 'the retry targets the failed job');
  eq(fixSave.dataset.operation !== '' && fixSave.dataset.operation != null, true,
    'the retry starts a fresh save operation');
  eq(fixSave.disabled, true, 'the retry marks the row busy again');
  eq(fixSave.dataset.jobKey, 'hls-1', 'the retry re-attaches the row to the job');
  ok(intervals.length > intervalsBefore, 'the retry re-arms progress polling');
  eq(vm.runInContext('pendingHostFix', ctx), null, 'the fix is consumed once it is retried');

  // a fresh save for the same item drops a stale fix instead of resurrecting it
  vm.runInContext("pendingHostFix = { itemKey: 'hls-1', jobKey: 'hls-1', patterns: ['https://ignored.example/*'] }", ctx);
  hlsCallback = null;
  vm.runInContext("activeSaveCount = 0; items = [testHlsItem]; render()", ctx);
  elements.list.children[0].children[3].dispatch('click');
  eq(vm.runInContext('pendingHostFix', ctx), null, 'starting a new save clears the old fix');

  // --- a media job row shows the still too ---------------------------------
  // The integrated contract: jobs rows never call ms-item-thumb. Image bytes
  // ride along inside ms-get-jobs responses, only while the Jobs view is
  // visible, only for rows that do not already hold them.
  thumbLibrary['media:jthumb1'] = { thumb: 'data:image/jpeg;base64,JOBS', source: 'poster' };
  elements.jobsTab.dispatch('click'); // the jobs view only renders while it is selected
  jobsState = [{
    id: 'media:jthumb1', jobKey: 'jthumb1', type: 'media', status: 'complete',
    tabId: 9, title: 'Thumbnailed job', filename: 'Thumbnailed job.mp4',
  }];
  ctx.loadJobs();
  await flush(); await flush();
  const jobRow = elements.jobsList.children[0];
  const jobImg = jobRow.children.find(function (child) {
    return String(child.className || '').indexOf('thumb') !== -1;
  });
  ok(jobImg, 'a media job row has a thumbnail slot');
  eq(jobImg && jobImg.src, 'data:image/jpeg;base64,JOBS', 'the job row shows the still the page produced');
  eq(jobImg && jobImg.dataset.source, 'poster', 'the thumbnail provenance reaches the row');

  // the visible poll advertised an empty rendered set first, and once the row
  // holds the image the next poll reports exactly that opaque row id
  ctx.loadJobs();
  await flush(); await flush();
  const thumbPolls = getJobsRequests.filter(function (msg) { return Array.isArray(msg.renderedThumbnails); });
  ok(thumbPolls.length >= 2, 'visible Jobs polls advertise their rendered thumbnails');
  ok(thumbPolls.some(function (msg) { return msg.renderedThumbnails.length === 0; }),
    'the first visible poll renders nothing yet');
  eq(thumbPolls[thumbPolls.length - 1].renderedThumbnails, ['media:jthumb1'],
    'renderedThumbnails carries the opaque row id, never an itemKey or media URL');

  // hidden view (media tab) sends no renderedThumbnails at all, so no bytes fly
  elements.mediaTab.dispatch('click');
  ctx.loadJobs();
  await flush(); await flush();
  const hiddenPoll = getJobsRequests[getJobsRequests.length - 1];
  ok(!('renderedThumbnails' in hiddenPoll), 'a hidden Jobs view never sends renderedThumbnails');
  elements.jobsTab.dispatch('click');

  // no-replay: the worker answers the rendered row without bytes, and the row
  // keeps the same image element without ever re-requesting it
  const requestsBeforeReplay = thumbnailRequests;
  ctx.loadJobs();
  await flush(); await flush();
  const imgAfterReplay = elements.jobsList.children[0].children.find(function (child) {
    return String(child.className || '').indexOf('thumb') !== -1;
  });
  eq(imgAfterReplay === jobImg, true, 'an unchanged row keeps the same image element across polls');
  eq(thumbnailRequests, requestsBeforeReplay, 'jobs rendering never calls ms-item-thumb');

  // cold → late cache: a job whose still only lands in the worker cache later
  // gains it on the existing row without any rebuild or new request
  jobsState = [jobsState[0], {
    id: 'media:jcold1', jobKey: 'jcold1', type: 'media', status: 'downloading',
    tabId: 9, title: 'Late thumb job', receivedBytes: 512, totalBytes: 2048,
  }];
  ctx.loadJobs();
  await flush(); await flush();
  const coldRow = elements.jobsList.children.find(function (child) {
    return child.dataset && child.dataset.jobId === 'media:jcold1';
  });
  ok(coldRow, 'the cold job renders its row');
  const coldHasEarlyThumb = coldRow.children.some(function (child) {
    return String(child.className || '').indexOf('thumb') !== -1;
  });
  eq(coldHasEarlyThumb, false, 'nothing is invented for a job the page never thumbnailed');
  thumbLibrary['media:jcold1'] = { thumb: 'data:image/jpeg;base64,LATE', source: 'frame' };
  ctx.loadJobs();
  await flush(); await flush();
  eq(elements.jobsList.children.indexOf(coldRow) !== -1, true, 'the late hit attaches to the same row');
  const lateImg = coldRow.children.find(function (child) {
    return String(child.className || '').indexOf('thumb') !== -1;
  });
  eq(lateImg && lateImg.src, 'data:image/jpeg;base64,LATE', 'the late cache hit lands on the existing row');
  eq(thumbnailRequests, requestsBeforeReplay, 'attaching the late hit never asks the page again');

  // row regeneration: a signature change rebuilds the row, but the still is
  // carried over as the very same element — never re-requested, never re-sent
  const rebuiltTabId = { id: 'media:jcold1', jobKey: 'jcold1', type: 'media', status: 'downloading',
    tabId: 10, title: 'Late thumb job', receivedBytes: 768, totalBytes: 2048 };
  jobsState = [jobsState[0], rebuiltTabId];
  ctx.loadJobs();
  await flush(); await flush();
  const rebuiltRow = elements.jobsList.children.find(function (child) {
    return child.dataset && child.dataset.jobId === 'media:jcold1';
  });
  ok(rebuiltRow !== coldRow, 'a signature change regenerates the row');
  const rebuiltImg = rebuiltRow.children.find(function (child) {
    return String(child.className || '').indexOf('thumb') !== -1;
  });
  eq(rebuiltImg === lateImg, true, 'row regeneration carries the same image element over');
  eq(rebuiltImg && rebuiltImg.src, 'data:image/jpeg;base64,LATE', 'the regenerated row keeps the still');
  eq(thumbnailRequests, requestsBeforeReplay, 'row regeneration never re-requests the still');
  jobsState = [jobsState[0]];

  jobsState = [{
    id: 'media:recording', jobKey: 'jlive1', type: 'media', status: 'recording',
    title: 'Live recording', live: true, seconds: 4, bytes: 1024, tabId: 9,
  }, jobsState[0]];
  ctx.loadJobs();
  const recordingRow = elements.jobsList.children[0];
  const stopJob = recordingRow.children[0].children[2];
  const requestsBeforePoll = thumbnailRequests;
  stopJob.dispatch('click');
  eq(stopJob.textContent, 'stopping', 'Jobs shows feedback before the stop request resolves');

  jobsState = [jobsState[1], { ...jobsState[0], seconds: 5 }];
  ctx.loadJobs();
  eq(elements.jobsList.children[1] === recordingRow, true, 'updated jobs can reorder without rebuilding their rows');
  eq(recordingRow.children[0].children[2] === stopJob, true, 'the same Stop control survives a progress poll');
  eq(stopJob.disabled, true, 'polling cannot re-enable a pending Stop');
  eq(thumbnailRequests, requestsBeforePoll, 'progress polls do not request the same job thumbnails again');
  ok(allText(recordingRow).indexOf('recordingStatus:5s') >= 0, 'the retained row still updates its progress');

  stopCallback({ ok: false, error: 'Unable to stop' });
  eq(stopJob.disabled, false, 'a rejected Stop can be retried');
  eq(elements.status.textContent, 'failedPrefix:Unable to stop', 'a rejected Stop explains what went wrong');

  // --- an acknowledged Stop stays stopped even when a stale poll re-arms it ---
  // stopLiveRecording answers {ok:true} as soon as the abort is sent, but the
  // job keeps live=true until ffmpeg finishes writing. Every jobs poll in that
  // window repeats the same recording snapshot, so the row is never rebuilt —
  // whatever the ack callback did to the button is what the user can click.
  jobsState = [{
    id: 'media:race-job', jobKey: 'race-job', type: 'media', status: 'recording',
    title: 'Ack race', live: true, seconds: 8, bytes: 4096, tabId: 9,
  }];
  ctx.loadJobs();
  const raceRow = elements.jobsList.children[0];
  const raceStop = raceRow.children[0].children[2];
  const callsBeforeRace = stopCalls;
  raceStop.dispatch('click');
  eq(stopCalls - callsBeforeRace, 1, 'the Jobs Stop click sends one stop request');
  const raceAck = stopCallback;
  raceStop.dispatch('click');
  eq(stopCalls - callsBeforeRace, 1, 'rapid re-click does not duplicate the stop request');
  raceAck({ ok: true });
  eq(raceStop.disabled, true, 'an acknowledged Stop is not re-armed');
  eq(raceStop.textContent, 'stopping', 'an acknowledged Stop keeps the stopping label');
  jobsState = [{ ...jobsState[0], seconds: 9 }]; // ffmpeg still finalizing: identical recording shape
  ctx.loadJobs();
  eq(raceRow.children[0].children[2] === raceStop, true, 'the finalization poll keeps the same row');
  eq(raceStop.disabled, true, 'a stale recording snapshot cannot re-enable an acknowledged Stop');
  eq(raceStop.textContent, 'stopping', 'a stale recording snapshot keeps the stopping label');
  raceStop.dispatch('click');
  eq(stopCalls - callsBeforeRace, 1, 'finalization cannot produce a second stop request');
  jobsState = [{ ...jobsState[0], status: 'complete', live: false, filename: 'Ack race.mp4' }];
  ctx.loadJobs();
  eq(elements.jobsList.children[0] !== raceRow, true, 'a finished live job rebuilds its row without the Stop control');
  eq(elements.jobsList.children[0].children[0].children.length, 2, 'a finished job drops the Stop control');

  // --- an explicit failure still re-arms for a retry; stale responses stay inert ---
  jobsState = [{
    id: 'media:retry-job', jobKey: 'retry-job', type: 'media', status: 'recording',
    title: 'Retry live', live: true, seconds: 3, bytes: 1024, tabId: 9,
  }];
  ctx.loadJobs();
  const retryStop = elements.jobsList.children[0].children[0].children[2];
  retryStop.dispatch('click');
  const firstRetryStopCallback = stopCallback;
  firstRetryStopCallback({ ok: false, error: 'not recording yet' });
  eq(retryStop.disabled, false, 'an explicitly rejected Stop re-arms for a retry');
  eq(retryStop.textContent, 'stop', 'a rejected retry restores the Stop label');
  retryStop.dispatch('click');
  const secondRetryStopCallback = stopCallback;
  eq(retryStop.disabled, true, 'the retried Stop is pending again');
  firstRetryStopCallback({ ok: true });
  eq(retryStop.disabled, true, 'a late response from the first attempt cannot override the retry');
  secondRetryStopCallback({ ok: true });
  eq(retryStop.disabled, true, 'an acknowledged retry stays stopped');
  // The very same ack used to re-arm the button inside this job, so a second
  // click reached the worker while ffmpeg was already finalizing and the
  // belated {ok:false} surfaced as an error for a stop that had succeeded.
  const callsBeforeDuplicate = stopCalls;
  jobsState = [{ ...jobsState[0], status: 'complete', live: false, filename: 'Retry live.mp4' }];
  ctx.loadJobs();
  secondRetryStopCallback({ ok: false, error: 'job is not recording' });
  eq(stopCalls - callsBeforeDuplicate, 0, 'the terminal job sends no extra stop requests');
  ok(elements.status.textContent.indexOf('failedPrefix:job is not recording') !== 0,
    'a belated duplicate-stop failure stays silent once the job finished');

  // --- a stop failure re-arms the CURRENT stop even across a row rebuild ---
  // ffmpeg finalization can flip job fields mid-stop (progress → host-failure
  // hints, title completion), which changes the row signature and rebuilds the
  // row while the stop request is in flight. The failure callback must re-arm
  // the stop control the user can actually see — the rebuilt one — and the
  // discarded row's control must stay inert.
  jobsState = [{
    id: 'media:rebuild-job', jobKey: 'rebuild-job', type: 'media', status: 'recording',
    title: 'Rebuilt live', live: true, seconds: 2, bytes: 512, tabId: 9,
  }];
  ctx.loadJobs();
  const preRebuildRow = elements.jobsList.children[0];
  const preRebuildStop = preRebuildRow.children[0].children[2];
  preRebuildStop.dispatch('click');
  eq(preRebuildStop.textContent, 'stopping', 'the in-flight stop shows feedback');
  const rebuildStopCallback = stopCallback;
  jobsState = [{ ...jobsState[0], title: 'Rebuilt live (renamed)' }]; // signature change → rebuild
  ctx.loadJobs();
  const rebuiltStopRow = elements.jobsList.children[0];
  ok(rebuiltStopRow !== preRebuildRow, 'the mid-stop progress poll regenerates the row');
  const rebuiltStop = rebuiltStopRow.children[0].children[2];
  ok(rebuiltStop !== preRebuildStop, 'the regenerated row carries its own Stop control');
  eq(rebuiltStop.disabled, true, 'the rebuilt Stop reflects the in-flight stop');
  eq(rebuiltStop.textContent, 'stopping', 'the rebuilt Stop keeps the stopping label');
  rebuildStopCallback({ ok: false, error: 'ffmpeg busy' });
  eq(rebuiltStop.disabled, false, 'a failed stop re-arms the rebuilt, current Stop control');
  eq(rebuiltStop.textContent, 'stop', 'the rebuilt Stop is clickable for a retry');
  eq(preRebuildStop.disabled, true, 'the discarded row control stays inert');
  rebuiltStop.dispatch('click');
  const rebuiltRetryCallback = stopCallback;
  rebuiltRetryCallback({ ok: true });
  eq(rebuiltStop.disabled, true, 'the retried rebuilt Stop stays stopped after ack');
  jobsState = [{ ...jobsState[0], status: 'complete', live: false, filename: 'Rebuilt live.mp4' }];
  ctx.loadJobs();

  jobsState = [];
  ctx.loadJobs();
  ctx.loadJobs();
  eq(elements.jobsList.children.length, 1, 'when the jobs expire, only one empty state remains');
  eq(elements.jobsList.children[0].textContent, 'emptyJobs', 'expired jobs restore the empty state');

  report('popup-save-feedback');
})().catch(function (error) {
  console.error(error);
  process.exit(1);
});
