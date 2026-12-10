'use strict';

const $ = (s) => document.querySelector(s);
const t = (key, subs) => MediaSniperI18n.t(key, subs);

function isAllowedThumbnailUrl(url) {
  return typeof url === 'string' && /^(?:data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,[a-z0-9+/]+={0,2}|blob:[^\s]+)$/i.test(url);
}

let tabId = null;
let pageUrl = null;
let items = [];
let activeJobs = [];
let activeDownloads = [];
let jobs = [];
let jobsRequestSequence = 0;
const jobRows = new Map();
let emptyJobsRow = null;
// Keep Stop disabled through finalization, even if progress still says recording.
// The attempt identity makes late callbacks from an older click inert.
const stoppingJobs = new Map();
const hlsTimers = new Map();
let saveOperationSequence = 0;
let activeSaveCount = 0;
// A failed save that needs a host grant. Kept outside the row because render()
// rebuilds every row (textContent = ''), which used to drop the button while
// the status text stayed behind.
let pendingHostFix = null; // { itemKey, jobKey, patterns }
let renderPending = false;

function L() { return globalThis.MediaSniperLogic; }

function setStatus(text, isErr) {
  const el = $('#status');
  el.textContent = text || '';
  el.className = isErr ? 'err' : '';
}

function shortUrl(u) {
  try {
    const x = new URL(u);
    const p = x.pathname.length > 34 ? x.pathname.slice(0, 34) + '…' : x.pathname;
    return x.hostname.replace(/^www\./, '') + p;
  } catch (e) { return u; }
}

function formatBytes(n) { return L().formatBytes(n); }

function fmtDuration(sec) {
  const s = Math.round(sec);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 60) return r ? m + 'm' + r + 's' : m + 'm';
  const h = Math.floor(m / 60);
  return h + 'h' + (m % 60) + 'm';
}

function switchView(view) {
  const showJobs = view === 'jobs';
  $('#mediaPanel').hidden = showJobs;
  $('#jobsPanel').hidden = !showJobs;
  $('#mediaTab').classList[showJobs ? 'remove' : 'add']('active');
  $('#jobsTab').classList[showJobs ? 'add' : 'remove']('active');
  if (showJobs) loadJobs();
}

function ffmpegPhaseText(elapsedSeconds, job) {
  const elapsed = fmtDuration(elapsedSeconds || 0);
  // Bytes are the muxer output actually written to disk. Before the first
  // write, ffmpeg is still fetching/parsing segments: report those requests so
  // a long job never looks frozen at "0 B".
  if (job.bytes > 0) return t('ffmpegProgress', [formatBytes(job.bytes), elapsed]);
  if (job.fetches > 0) return t('mediaFetchingProgress', [String(job.fetches), formatBytes(job.fetchedBytes || 0), elapsed]);
  return t('fetchingElapsed', [elapsed]);
}

function jobProgress(job) {
  const elapsed = job.startedAt ? fmtDuration((Date.now() - job.startedAt) / 1000) : '0s';
  if (job.status === 'failed') {
    return { text: t('failedPrefix', [job.error || 'unknown error']), value: 0, max: 0 };
  }
  if (job.status === 'complete') {
    return { text: t('savedFile', [job.filename || job.title || 'Media']), value: 1, max: 1 };
  }
  if (job.status === 'recording') {
    return { text: t('recordingStatus', [fmtDuration(job.seconds || 0), formatBytes(job.bytes || 0)]), value: 0, max: 0 };
  }
  if (job.status === 'combining' && job.mode === 'ffmpeg') {
    return { text: ffmpegPhaseText(job.startedAt ? (Date.now() - job.startedAt) / 1000 : 0, job), value: 0, max: 0 };
  }
  if (job.status === 'fetching' || (job.status === 'combining' && job.total && job.done < job.total)) {
    if (job.total) return {
      text: t('segmentProgressDetail', [String(job.done || 0), String(job.total), formatBytes(job.bytes || 0), elapsed]),
      value: job.done || 0, max: job.total,
    };
    return { text: t('fetchingElapsed', [elapsed]), value: 0, max: 0 };
  }
  if (job.status === 'combining') {
    return { text: t('finalizingProgress', [formatBytes(job.bytes || 0), elapsed]), value: 0, max: 0 };
  }
  if (job.status === 'started' || job.status === 'downloading' || job.status === 'fallback') {
    if (job.totalBytes) {
      const percent = Math.max(0, Math.min(100, Math.round(((job.receivedBytes || 0) / job.totalBytes) * 100)));
      return { text: t('downloadProgress', [String(percent), formatBytes(job.receivedBytes || 0), formatBytes(job.totalBytes)]), value: job.receivedBytes || 0, max: job.totalBytes };
    }
    return { text: t('downloadInProgress'), value: 0, max: 0 };
  }
  return { text: t('queuedStatus'), value: 0, max: 0 };
}

function createJobRow(job, needsHosts) {
  const row = document.createElement('div');
  row.className = 'job';
  row.dataset.jobId = job.id;
  const head = document.createElement('div');
  head.className = 'job-head';
  const badge = document.createElement('span');
  badge.className = 'badge ' + (job.type === 'media' ? 'hls' : 'video');
  badge.textContent = job.type === 'media' ? 'JOB' : 'DL';
  const info = document.createElement('div');
  info.className = 'info';
  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = job.title || job.filename || 'Media';
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = t('jobTab', [String(job.tabId == null ? '?' : job.tabId)]);
  info.appendChild(name);
  info.appendChild(meta);
  head.appendChild(badge);
  head.appendChild(info);
  let stop = null;
  if (job.live) {
    stop = document.createElement('button');
    const stoppingNow = stoppingJobs.get(job.id);
    stop.textContent = stoppingNow ? t('stopping') : t('stop');
    stop.disabled = !!stoppingNow;
    stop.addEventListener('click', function () {
      const existing = stoppingJobs.get(job.id);
      // The one intentional re-arm is an explicit stop failure; a second click
      // before it resolves is noise, and so is a click while an ack is pending.
      if (existing && existing.jobKey === job.jobKey) return;
      const entry = { jobKey: job.jobKey };
      stoppingJobs.set(job.id, entry);
      stop.disabled = true;
      stop.textContent = t('stopping');
      chrome.runtime.sendMessage({ type: 'ms-hls-stop', jobKey: job.jobKey }, function (resp) {
        const error = chrome.runtime.lastError;
        loadJobs();
        const current = stoppingJobs.get(job.id);
        if (current !== entry) return; // superseded retry or already-finished job
        if (!error && resp?.ok === true) return;
        stoppingJobs.delete(job.id);
        const currentStop = jobRows.get(job.id)?.stop;
        if (!currentStop) return;
        currentStop.disabled = false;
        currentStop.textContent = t('stop');
        setStatus(t('failedPrefix', [resp?.error || error?.message || t('noResponse')]), true);
      });
    });
    head.appendChild(stop);
  }
  const state = document.createElement('div');
  state.className = 'job-state';
  const progress = document.createElement('progress');
  progress.className = 'action-progress';
  progress.setAttribute('aria-label', name.textContent);
  row.appendChild(head);
  row.appendChild(state);
  row.appendChild(progress);
  if (needsHosts) {
    addHostAccessButton(row, needsHosts, function () {
      retryJobHostAccess(job.jobKey, loadJobs);
    });
  }
  return { row, state, progress, stop, thumb: null };
}

function renderJobs() {
  const list = $('#jobsList');
  const count = $('#jobsCount');
  const countText = jobs.length ? String(jobs.length) : '';
  if (count.textContent !== countText) count.textContent = countText;

  const ids = new Set(jobs.map(job => job.id));
  for (const [id, entry] of jobRows) {
    if (ids.has(id)) continue;
    entry.row.remove();
    jobRows.delete(id);
    stoppingJobs.delete(id);
  }
  if (!jobs.length) {
    if (!emptyJobsRow) {
      emptyJobsRow = document.createElement('div');
      emptyJobsRow.className = 'empty';
      emptyJobsRow.textContent = t('emptyJobs');
      list.appendChild(emptyJobsRow);
    }
    return;
  }
  if (emptyJobsRow) {
    emptyJobsRow.remove();
    emptyJobsRow = null;
  }

  const focused = document.activeElement;
  jobs.forEach(function (job, index) {
    if (!job.live) stoppingJobs.delete(job.id);
    const failed = job.status === 'failed';
    const needsHosts = failed && job.needsHosts?.length ? job.needsHosts : null;
    // Progress polls must not replace a focused control or restart thumbnail loading.
    const signature = JSON.stringify([
      job.type, job.title || job.filename, job.tabId, job.jobKey, Boolean(job.live), needsHosts,
    ]);
    let entry = jobRows.get(job.id);
    if (entry?.signature !== signature) {
      const thumb = entry?.thumb;
      if (entry) entry.row.remove();
      entry = { ...createJobRow(job, needsHosts), signature };
      if (thumb) {
        entry.thumb = thumb;
        entry.row.appendChild(thumb);
      }
      jobRows.set(job.id, entry);
    }

    // A still can arrive on a later poll without rebuilding the row or reloading it.
    if (!entry.thumb && isAllowedThumbnailUrl(job.thumb)) {
      const thumb = document.createElement('img');
      thumb.className = 'thumb';
      thumb.alt = '';
      thumb.src = job.thumb;
      if (job.thumbSource) thumb.dataset.source = job.thumbSource;
      entry.thumb = thumb;
      entry.row.appendChild(thumb);
    }

    const progressState = jobProgress(job);
    const text = needsHosts
      ? progressState.text + ' ' + t('hostAccessHint', [hostsLabel(needsHosts)])
      : progressState.text;
    if (entry.state.textContent !== text) entry.state.textContent = text;
    entry.state.className = failed ? 'job-state err' : 'job-state';
    setActionProgress({ _actionProgressEl: entry.progress }, progressState.value, progressState.max, !failed);

    const before = list.children[index] || null;
    if (entry.row !== before) {
      if (entry.row.parentElement === list && typeof list.moveBefore === 'function') {
        list.moveBefore(entry.row, before);
      } else {
        list.insertBefore(entry.row, before);
      }
    }
  });
  if (focused && document.activeElement !== focused && list.contains(focused)) {
    focused.focus({ preventScroll: true });
  }
}

function loadJobs() {
  const sequence = ++jobsRequestSequence;
  const message = { type: 'ms-get-jobs' };
  if (!$('#jobsPanel').hidden) {
    message.renderedThumbnails = Array.from(jobRows.keys()).filter(id => jobRows.get(id).thumb);
  }
  chrome.runtime.sendMessage(message, function (resp) {
    if (sequence !== jobsRequestSequence || chrome.runtime.lastError || !resp) return;
    jobs = resp.jobs || [];
    renderJobs();
  });
}

function scheduleJobRefresh() {
  setTimeout(function refresh() {
    loadJobs();
    scheduleJobRefresh();
  }, 700);
}

function labelFor(item) {
  switch (item.kind) {
    case 'video': return t('video');
    case 'hls': return 'HLS';
    case 'hls-audio': return t('audioHls');
    case 'audio': return t('audio');
    case 'dash': return 'DASH';
    case 'ts': return 'TS';
    default: return item.kind || '?';
  }
}

function selectedQuality(item) {
  if (!item || item.kind !== 'hls' || !item.variants || !item.variants.length) return null;
  return L().selectedHlsVariant(item);
}

function qualitySelector(item) {
  const source = item && item.kind === 'hls' && Array.isArray(item.variants) ? item.variants : [];
  if (!source.length) return null;
  const limit = Number(L().MAX_HLS_VARIANTS) || 128;
  const variants = source.slice(0, limit);
  const boundedItem = Object.assign({}, item, { variants: variants });
  const select = document.createElement('select');
  select.className = 'quality';
  select.setAttribute('aria-label', 'Quality');
  const current = selectedQuality(boundedItem);
  if (current) item.selectedVariantKey = L().hlsVariantKey(current);
  for (const variant of variants) {
    const option = document.createElement('option');
    option.value = L().hlsVariantKey(variant);
    option.textContent = L().hlsVariantLabel(variant);
    if (current && option.value === L().hlsVariantKey(current)) option.selected = true;
    select.appendChild(option);
  }
  if (current) select.value = L().hlsVariantKey(current);
  select.addEventListener('change', () => {
    const variant = L().selectHlsVariant(item, select.value);
    if (!variant) return;
    item.selectedVariantKey = L().hlsVariantKey(variant);
    chrome.runtime.sendMessage({
      type: 'ms-select-quality', tabId: tabId, itemKey: item.key, itemUrl: item.url,
      variantKey: item.selectedVariantKey,
    }, () => { void chrome.runtime.lastError; });
  });
  return select;
}

function resetSaveButton(btn) {
  if (btn.dataset.activeSave === '1') {
    btn.dataset.activeSave = '';
    activeSaveCount = Math.max(0, activeSaveCount - 1);
    if (activeSaveCount === 0 && renderPending) Promise.resolve().then(flushDeferredRender);
  }
  btn.classList.remove('busy');
  btn.disabled = false;
  btn.setAttribute('aria-busy', 'false');
  btn.dataset.recording = '';
  btn.dataset.stopping = '';
  btn.dataset.jobKey = '';
  btn.dataset.operation = '';
  btn.dataset.stopAttempt = '';
  setActionProgress(btn, 0, 0, false);
  btn.textContent = t('save');
}

function setActionStatus(btn, text, isErr) {
  const el = btn && btn._actionStatusEl;
  if (!el) return;
  el.textContent = text || '';
  if (isErr) el.classList.add('err');
  else el.classList.remove('err');
}

function setActionProgress(btn, value, max, active) {
  const el = btn && btn._actionProgressEl;
  if (!el) return;
  el.hidden = !active;
  if (!active) {
    el.value = 0;
    el.max = 1;
    return;
  }
  if (Number(max) > 0) {
    el.max = Number(max);
    el.value = Math.max(0, Math.min(Number(value) || 0, el.max));
  } else {
    el.removeAttribute('value');
  }
}

function beginSave(btn) {
  const operation = String(++saveOperationSequence);
  btn.classList.add('busy');
  btn.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  btn.textContent = t('starting');
  btn.dataset.operation = operation;
  btn.dataset.activeSave = '1';
  btn.dataset.stopAttempt = '0';
  activeSaveCount++;
  btn.dataset.stopping = '';
  btn.dataset.jobKey = '';
  setActionStatus(btn, t('startingDownload'));
  setActionProgress(btn, 0, 0, true);
  setStatus(t('startingDownload'));
  return operation;
}

function isCurrentSave(btn, operation) {
  return btn.dataset.operation === operation;
}

function reconnectActiveJob(item, btn) {
  const job = activeJobs.find(function (candidate) {
    return candidate && (candidate.itemKey ? candidate.itemKey === item.key : candidate.sourceUrl === item.url);
  });
  if (!job) {
    const download = activeDownloads.find(function (candidate) {
      return candidate && (candidate.itemKey ? candidate.itemKey === item.key : candidate.sourceUrl === item.url);
    });
    if (!download) return;
    const operation = beginSave(btn);
    btn.textContent = t('saving');
    setActionStatus(btn, t('downloadInProgress'));
    watchQueueEntry(download.id, btn, item.via === 'youtube', operation);
    return;
  }
  const operation = beginSave(btn);
  btn.dataset.jobKey = job.jobKey;
  if (job.status === 'recording') {
    btn.dataset.recording = '1';
    btn.disabled = false;
    btn.textContent = t('stop');
  } else if (job.status === 'queued') {
    btn.textContent = t('saving');
    setActionStatus(btn, t('mediaQueued'));
  } else if (job.status === 'fetching') {
    btn.textContent = t('fetching');
    setActionStatus(btn, item.kind === 'dash' ? t('dashFetching') : t('hlsFetching'));
  } else {
    btn.textContent = t('processing');
    setActionStatus(btn, t('ffmpegStatus', ['']));
  }
  pollHls(Object.assign({}, item, { jobKey: job.jobKey }), btn, operation);
}

function flushDeferredRender() {
  if (activeSaveCount > 0 || !renderPending) return;
  renderPending = false;
  render();
}

function render() {
  const list = $('#list');
  if (activeSaveCount > 0) {
    renderPending = true;
    return;
  }
  list.textContent = '';
  $('#count').textContent = items.length ? t('detectedCount', [String(items.length)]) : '';
  if (!items.length) {
    const d = document.createElement('div');
    d.className = 'empty';
    d.textContent = t('emptyMedia');
    list.appendChild(d);
    return;
  }
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'item';
    row.dataset.key = item.key;

    const badge = document.createElement('span');
    badge.className = 'badge ' + item.kind;
    badge.textContent = labelFor(item);

    // View-only: the page produces the thumbnail, so it arrives after the row.
    // Appended last and positioned with CSS `order` so the row's child order
    // (badge, info, copy, save) stays as the rest of the popup expects.
    const thumb = document.createElement('img');
    thumb.className = 'thumb';
    thumb.alt = '';
    thumb.src = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
    loadThumbnail(item, thumb);

    const info = document.createElement('div');
    info.className = 'info';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = item.title || shortUrl(item.url);
    name.title = item.url;
    const meta = document.createElement('div');
    meta.className = 'meta';
    const bits = [];
    if (item.size) bits.push(formatBytes(item.size));
    if (item.duration) bits.push(fmtDuration(item.duration));
    if (item.via) bits.push(item.via);
    meta.textContent = bits.join(' · ') || item.contentType || '';
    info.appendChild(name);
    info.appendChild(meta);
    const quality = qualitySelector(item);
    if (quality) info.appendChild(quality);

    const action = document.createElement('div');
    action.classList.add('action-status');
    action.setAttribute('role', 'status');
    action.setAttribute('aria-live', 'polite');
    info.appendChild(action);

    const actionProgress = document.createElement('progress');
    actionProgress.className = 'action-progress';
    actionProgress.hidden = true;
    actionProgress.max = 1;
    actionProgress.value = 0;
    info.appendChild(actionProgress);

    const dl = document.createElement('button');
    dl.className = 'dl';
    dl.textContent = t('save');
    dl._actionStatusEl = action;
    dl._actionProgressEl = actionProgress;
    dl.addEventListener('click', () => save(item, dl));

    const copy = document.createElement('button');
    copy.textContent = 'URL';
    copy.title = t('copyUrl');
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(item.url);
        copy.textContent = '✓';
        setTimeout(() => { copy.textContent = 'URL'; }, 900);
      } catch (e) {
        setStatus(t('copyFailed'), true);
      }
    });

    row.appendChild(badge);
    row.appendChild(info);
    row.appendChild(copy);
    row.appendChild(dl);
    row.appendChild(thumb);
    list.appendChild(row);
    applyHostFix(row, item, dl);
    reconnectActiveJob(item, dl);
  }
}

// ---------------------------------------------------------------------------
// Host access. VDH ships host_permissions: ['<all_urls>']; Media Sniper asks
// for site access at runtime, so media on a second origin (a CDN, a separate
// media host) is unreachable until that host is granted. A job that dies on
// such a host carries the patterns, and the popup turns them into one click:
// grant, then rerun the same job.
// ---------------------------------------------------------------------------
function hostsLabel(patterns) {
  const api = globalThis.MediaSniperHostAccess;
  const hosts = api ? api.hostsFor(patterns) : (patterns || []).map(String);
  if (!hosts.length) return String(patterns || '');
  return hosts.slice(0, 3).join(', ') + (hosts.length > 3 ? ' +' + (hosts.length - 3) : '');
}

function addHostAccessButton(container, patterns, onGranted) {
  if (!container || !patterns || !patterns.length) return null;
  if (container.querySelector && container.querySelector('button.host-access')) return null;
  const btn = document.createElement('button');
  btn.className = 'host-access';
  btn.textContent = t('grantHosts');
  btn.title = t('hostAccessHint', [hostsLabel(patterns)]);
  btn.addEventListener('click', async function () {
    btn.disabled = true;
    try {
      const granted = await chrome.permissions.request({ origins: patterns.slice() });
      if (!granted) {
        setStatus(t('accessDenied'), true);
        btn.disabled = false;
        return;
      }
      setStatus(t('hostAccessGranted'));
      if (typeof onGranted === 'function') onGranted();
    } catch (e) {
      setStatus(t('accessFailed'), true);
      btn.disabled = false;
    }
  });
  container.appendChild(btn);
  return btn;
}

function retryJobHostAccess(jobKey, after) {
  chrome.runtime.sendMessage({ type: 'ms-retry-host-access', jobKey: jobKey }, function (resp) {
    if (chrome.runtime.lastError || !resp) {
      setStatus(t('noResponse'), true);
      return;
    }
    if (resp.error) {
      setStatus(t('failedPrefix', [String(resp.error)]), true);
      return;
    }
    setStatus(t('hostAccessRetrying'));
    if (typeof after === 'function') after();
    else loadJobs();
  });
}

// The grant button belongs to a failed item, not to one DOM node: after a save
// fails with a blocked host, the row (re)build re-applies it.
function applyHostFix(row, item, btn) {
  if (!pendingHostFix || !row || !item || pendingHostFix.itemKey !== item.key) return;
  addHostAccessButton(row, pendingHostFix.patterns, function () {
    // Retrying is a new save as far as the popup is concerned: the old
    // operation was cleared when the row failed, and reusing it made every
    // status response be dropped as stale.
    const operation = beginSave(btn);
    const jobKey = pendingHostFix.jobKey || item.jobKey || item.url;
    pendingHostFix = null;
    retryJobHostAccess(jobKey, function () {
      btn.dataset.jobKey = jobKey;
      pollHls(Object.assign({}, item, { jobKey: jobKey }), btn, operation);
    });
  });
}

// A player often appears (and only then sets its poster) a moment after the
// popup opens, and the worker only caches hits, so a single attempt left the row
// on the placeholder forever. Retry a couple of times before giving up.
const THUMB_RETRY_DELAYS = [1500, 4000, 8000];

function loadThumbnail(item, img, attempt) {
  if (!item || !img) return;
  const tries = attempt || 0;
  chrome.runtime.sendMessage({ type: 'ms-item-thumb', itemKey: item.key || null, url: item.url, tabId: item.tabId }, function (resp) {
    if (chrome.runtime.lastError || !isAllowedThumbnailUrl(resp?.thumb)) {
      if (tries < THUMB_RETRY_DELAYS.length) {
        setTimeout(function () { loadThumbnail(item, img, tries + 1); }, THUMB_RETRY_DELAYS[tries]);
        return;
      }
      img.classList.add('empty');
      return;
    }
    img.src = resp.thumb;
    img.classList.remove('empty');
    if (resp.thumbSource) img.dataset.source = resp.thumbSource;
  });
}

function save(item, btn) {
  if (btn.dataset.stopping === '1') return;
  if (pendingHostFix && pendingHostFix.itemKey === item.key) pendingHostFix = null;
  if (btn.dataset.recording === '1') {
    const operation = btn.dataset.operation;
    const jobKey = btn.dataset.jobKey || item.jobKey || null;
    const stopAttempt = String((Number(btn.dataset.stopAttempt) || 0) + 1);
    btn.dataset.stopAttempt = stopAttempt;
    btn.disabled = true;
    btn.dataset.stopping = '1';
    btn.textContent = t('stopping');
    setActionStatus(btn, t('stoppingRecording'));
    chrome.runtime.sendMessage({ type: 'ms-hls-stop', url: item.url, jobKey: jobKey }, (resp) => {
      if (!isCurrentSave(btn, operation) || btn.dataset.jobKey !== (jobKey || '') ||
          btn.dataset.stopping !== '1' || btn.dataset.stopAttempt !== stopAttempt) return;
      if (chrome.runtime.lastError || !resp || resp.ok === false) {
        setStatus(t('stopFailed'), true);
        setActionStatus(btn, t('stopFailed'), true);
        btn.disabled = false;
        btn.dataset.stopping = '';
        btn.textContent = t('stop');
        return;
      }
      btn.textContent = t('stopping');
      setStatus(t('stoppingRecording'));
    });
    return;
  }

  const operation = beginSave(btn);

  if (item.kind === 'hls' || item.kind === 'hls-audio' || item.kind === 'dash') {
    const variant = selectedQuality(item);
    chrome.runtime.sendMessage(
      {
        type: 'ms-hls-download', url: item.url, kind: item.kind, itemKey: item.key || null, tabId: tabId, title: item.title, pageUrl: pageUrl,
        dashEntry: item.dashEntry != null ? item.dashEntry : null, dashType: item.dashType || null,
        variantUrl: variant ? variant.url : null,
        variantKey: variant ? L().hlsVariantKey(variant) : null,
        audioUrl: variant ? (variant.audioUrl || null) : (item.audioUrl || null),
      },
      (resp) => {
        if (!isCurrentSave(btn, operation)) return;
        if (chrome.runtime.lastError || !resp) {
          const error = chrome.runtime.lastError ? chrome.runtime.lastError.message : t('noResponse');
          setStatus(t('errorPrefix', [error]), true);
          setActionStatus(btn, t('errorPrefix', [error]), true);
          resetSaveButton(btn);
          return;
        }
        if (resp && resp.error) {
          const message = t('failedPrefix', [String(resp.error)]);
          setStatus(message, true);
          setActionStatus(btn, message, true);
          resetSaveButton(btn);
          return;
        }
        if (resp && resp.alreadyRunning) {
          setStatus(t('alreadyRunning'));
          setActionStatus(btn, t('alreadyRunning'));
          resetSaveButton(btn);
          return;
        }
        if (resp && resp.recording) {
          setStatus(t('recordingStarted'));
          setActionStatus(btn, t('recordingStarted'));
          btn.dataset.recording = '1';
          btn.dataset.jobKey = resp.jobKey || item.url;
          btn.disabled = false;
          btn.textContent = t('stop');
          pollHls(Object.assign({}, item, { jobKey: resp.jobKey || item.url }), btn, operation);
          return;
        }
        const fetching = item.kind === 'dash' ? t('dashFetching') : t('hlsFetching');
        setStatus(fetching);
        setActionStatus(btn, fetching);
        btn.textContent = t('fetching');
        btn.dataset.jobKey = resp.jobKey || item.url;
        pollHls(Object.assign({}, item, { jobKey: resp.jobKey || item.url }), btn, operation);
      }
    );
    return;
  }

  if (item.via === 'youtube' && item.audioUrl) {
    chrome.runtime.sendMessage({ type: 'ms-yt-mux-download', item: item, tabId: tabId }, (resp) => {
      if (!isCurrentSave(btn, operation)) return;
      if (chrome.runtime.lastError || !resp) {
        const error = chrome.runtime.lastError ? chrome.runtime.lastError.message : t('noResponse');
        setStatus(t('errorPrefix', [error]), true);
        setActionStatus(btn, t('errorPrefix', [error]), true);
        resetSaveButton(btn);
        return;
      }
      if (resp && resp.error) {
        const message = t('failedPrefix', [String(resp.error)]);
        setStatus(message, true);
        setActionStatus(btn, message, true);
        resetSaveButton(btn);
        return;
      }
      if (resp && resp.alreadyRunning) {
        setStatus(t('muxRunning'));
        setActionStatus(btn, t('muxRunning'));
        resetSaveButton(btn);
        return;
      }
      btn.textContent = t('muxing');
      setStatus(t('muxStatus'));
      setActionStatus(btn, t('muxStatus'));
      btn.dataset.jobKey = resp.jobKey || '';
      pollHls({ key: resp.jobKey, jobKey: resp.jobKey, url: resp.jobKey, dashEntry: null }, btn, operation);
    });
    return;
  }

  const msg = item.url.indexOf('blob:') === 0
    ? { type: 'ms-download-blob', url: item.url, kind: item.kind, ext: item.ext, title: item.title, pageUrl: pageUrl, size: item.size, tabId: tabId }
    : { type: 'ms-download', item: item, tabId: tabId };

  chrome.runtime.sendMessage(msg, (resp) => {
    if (!isCurrentSave(btn, operation)) return;
    if (chrome.runtime.lastError || !resp) {
      const error = chrome.runtime.lastError ? chrome.runtime.lastError.message : t('noResponse');
      setStatus(t('errorPrefix', [error]), true);
      setActionStatus(btn, t('errorPrefix', [error]), true);
      resetSaveButton(btn);
      return;
    }
    if (resp && resp.error) {
      setStatus(t('failedPrefix', [String(resp.error)]), true);
      setActionStatus(btn, t('failedPrefix', [String(resp.error)]), true);
      resetSaveButton(btn);
      return;
    }
    btn.textContent = t('queued');
    setActionStatus(btn, t('queuedStatus'));
    watchQueueEntry(resp.id, btn, item.via === 'youtube', operation);
  });
}

function watchQueueEntry(entryId, btn, isYoutube, operation) {
  const started = Date.now();
  let requestedStatus = 0;
  let appliedStatus = 0;
  const timer = setInterval(() => {
    const request = ++requestedStatus;
    chrome.runtime.sendMessage({ type: 'ms-queue-status' }, (qs) => {
      if (!isCurrentSave(btn, operation) || request < appliedStatus) return;
      appliedStatus = request;
      if (chrome.runtime.lastError || !qs) {
        clearInterval(timer);
        resetSaveButton(btn);
        setStatus(t('jobLost'), true);
        setActionStatus(btn, t('jobLost'), true);
        return;
      }
      const e = (qs.queue || []).find((x) => x.id === entryId);
      if (!e) {
        clearInterval(timer);
        resetSaveButton(btn);
        setStatus(t('jobLost'), true);
        setActionStatus(btn, t('jobLost'), true);
        return;
      }

      if (e.status === 'complete') {
        clearInterval(timer);
        resetSaveButton(btn);
        const saved = t('savedFile', [e.filename || '']);
        setStatus(saved);
        setActionStatus(btn, saved);
      } else if (e.status === 'failed') {
        clearInterval(timer);
        resetSaveButton(btn);
        const forbidden = /FORBIDDEN|403|UNAUTHORIZED|http 403|http 401/i.test(e.error || '');
        const failed = forbidden && isYoutube ? t('youtubeDenied') : t('failedPrefix', [e.error || 'unknown']);
        setStatus(failed, true);
        setActionStatus(btn, failed, true);
      } else if (e.status === 'fallback') {
        btn.textContent = t('retrying');
        setStatus(t('cdnRetry'));
        setActionStatus(btn, t('cdnRetry'));
      } else if (e.status === 'started' || e.status === 'downloading') {
        const received = Number(e.receivedBytes) || 0;
        const total = Number(e.totalBytes) || 0;
        if (total > 0) {
          const percent = Math.max(0, Math.min(100, Math.round((received / total) * 100)));
          const progress = t('downloadProgress', [String(percent), formatBytes(received), formatBytes(total)]);
          btn.textContent = percent + '%';
          setStatus(progress);
          setActionStatus(btn, progress);
          setActionProgress(btn, received, total, true);
        } else {
          btn.textContent = t('saving');
          setStatus(t('downloadInProgress'));
          setActionStatus(btn, t('downloadInProgress'));
          setActionProgress(btn, 0, 0, true);
        }
      } else if (Date.now() - started > 30000) {
        btn.textContent = t('saving');
        setStatus(t('downloadInProgress'));
        setActionStatus(btn, t('downloadInProgress'));
      }
    });
  }, 1000);
}

function pollHls(item, btn, operation) {
  const started = Date.now();
  let requestedStatus = 0;
  let appliedStatus = 0;
  const timer = setInterval(() => {
    const request = ++requestedStatus;
    chrome.runtime.sendMessage({
      type: 'ms-hls-status', jobKey: item.jobKey || null,
      url: item.url,
      dashEntry: item.dashEntry != null ? item.dashEntry : null,
    }, (job) => {
      if (!isCurrentSave(btn, operation) || btn.dataset.jobKey !== (item.jobKey || '') || request < appliedStatus) return;
      appliedStatus = request;
      if (chrome.runtime.lastError || !job) {
        clearInterval(timer);
        resetSaveButton(btn);
        setStatus(t('jobLost'), true);
        setActionStatus(btn, t('jobLost'), true);
        return;
      }

      if (job.status === 'recording') {
        btn.dataset.recording = '1';
        if (btn.dataset.stopping === '1') return;
        btn.disabled = false;
        btn.textContent = t('stop');
        const recording = t('recordingStatus', [fmtDuration(job.seconds), formatBytes(job.bytes)]);
        setStatus(recording);
        setActionStatus(btn, recording);
        return;
      }

      btn.dataset.recording = '';
      btn.dataset.stopping = '';
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      if (job.status === 'queued') {
        btn.textContent = t('saving');
        const waiting = t('mediaQueued') + ' ' + fmtDuration(job.elapsedSeconds || 0);
        setStatus(waiting);
        setActionStatus(btn, waiting);
        setActionProgress(btn, 0, 0, true);
      } else if (job.status === 'fetching' && job.total) {
        const percent = Math.max(0, Math.min(100, Math.round((job.done / job.total) * 100)));
        btn.textContent = percent + '%';
        const progress = t('segmentProgressDetail', [String(job.done), String(job.total), formatBytes(job.bytes || 0), fmtDuration(job.elapsedSeconds || 0)]);
        setStatus(progress);
        setActionStatus(btn, progress);
        setActionProgress(btn, job.done, job.total, true);
      } else if (job.status === 'fetching') {
        btn.textContent = t('fetching');
        const progress = t('fetchingElapsed', [fmtDuration(job.elapsedSeconds || 0)]);
        setStatus(progress);
        setActionStatus(btn, progress);
        setActionProgress(btn, 0, 0, true);
      } else if (job.status === 'combining' && job.total && job.done < job.total) {
        btn.textContent = Math.round((job.done / job.total) * 100) + '%';
        const progress = t('segmentProgressDetail', [String(job.done), String(job.total), formatBytes(job.bytes || 0), fmtDuration(job.elapsedSeconds || 0)]);
        setStatus(progress);
        setActionStatus(btn, progress);
        setActionProgress(btn, job.done, job.total, true);
      } else if (job.status === 'combining' && job.mode === 'ffmpeg') {
        const processing = ffmpegPhaseText(job.elapsedSeconds, job);
        btn.textContent = job.bytes ? formatBytes(job.bytes) : t('processing');
        setStatus(processing);
        setActionStatus(btn, processing);
        setActionProgress(btn, 0, 0, true);
      } else if (job.status === 'combining') {
        btn.textContent = t('processing');
        const processing = t('finalizingProgress', [formatBytes(job.bytes || 0), fmtDuration(job.elapsedSeconds || 0)]);
        setStatus(processing);
        setActionStatus(btn, processing);
        setActionProgress(btn, 0, 0, true);
      } else if (job.status === 'downloading') {
        const received = Number(job.receivedBytes) || 0;
        const total = Number(job.totalBytes) || 0;
        if (total > 0) {
          const percent = Math.max(0, Math.min(100, Math.round((received / total) * 100)));
          const progress = t('downloadProgress', [String(percent), formatBytes(received), formatBytes(total)]);
          btn.textContent = percent + '%';
          setStatus(progress);
          setActionStatus(btn, progress);
          setActionProgress(btn, received, total, true);
        } else {
          btn.textContent = t('saving');
          setStatus(t('combinedSaving'));
          setActionStatus(btn, t('combinedSaving'));
          setActionProgress(btn, 0, 0, true);
        }
      } else if (job.status === 'complete') {
        clearInterval(timer);
        resetSaveButton(btn);
        const saved = t('savedFile', [job.filename || '']);
        setStatus(saved);
        setActionStatus(btn, saved);
      } else if (job.status === 'failed') {
        clearInterval(timer);
        resetSaveButton(btn);
        const failed = t('failedPrefix', [job.error || 'unknown']);
        setStatus(failed, true);
        setActionStatus(btn, failed, true);
        // The media host is not granted yet; offer the grant and rerun this job.
        if (job.needsHosts && job.needsHosts.length) {
          const hint = failed + ' ' + t('hostAccessHint', [hostsLabel(job.needsHosts)]);
          setActionStatus(btn, hint, true);
          pendingHostFix = {
            itemKey: item.key,
            jobKey: item.jobKey || item.url,
            patterns: job.needsHosts.slice(),
          };
          applyHostFix(btn.parentNode, item, btn);
        } else {
          pendingHostFix = null;
        }
      } else if (Date.now() - started > 30 * 60 * 1000) {
        clearInterval(timer);
        resetSaveButton(btn);
        setStatus(t('timeout'), true);
        setActionStatus(btn, t('timeout'), true);
      }
    });
  }, 700);

  const prev = hlsTimers.get(item.key);
  if (prev) clearInterval(prev);
  hlsTimers.set(item.key, timer);
}

function selectedQualityMap() {
  const selections = {};
  for (const item of items) {
    const variant = selectedQuality(item);
    if (variant && item.key) selections[item.key] = L().hlsVariantKey(variant);
  }
  return selections;
}

let settings = { rootFolder: '', minSizeKb: 500, blacklist: '' };

function loadSettings(cb) {
  chrome.runtime.sendMessage({ type: 'ms-get-settings' }, (s) => {
    if (!chrome.runtime.lastError && s) settings = s;
    if ($('#destHint')) {
      $('#destHint').textContent = settings.rootFolder
        ? t('destFolder', [settings.rootFolder])
        : t('destRoot');
    }
    if (cb) cb();
  });
}

function load() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const currentTab = tabs[0];
    if (!currentTab) return;
    tabId = currentTab.id;
    pageUrl = currentTab.url;
    chrome.runtime.sendMessage({ type: 'ms-get-items', tabId: tabId }, (resp) => {
      if (chrome.runtime.lastError || !resp) {
        setStatus(t('backgroundUnavailable'), true);
        return;
      }
      items = resp.items || [];
      activeJobs = resp.activeJobs || [];
      activeDownloads = resp.activeDownloads || [];
      render();
    });
  });
}

$('#mediaTab').addEventListener('click', () => switchView('media'));
$('#jobsTab').addEventListener('click', () => switchView('jobs'));

$('#rescan').addEventListener('click', () => {
  if (tabId == null) return;
  chrome.tabs.sendMessage(tabId, { type: 'ms-scan' }, () => { void chrome.runtime.lastError; });
  setStatus(t('scanning'));
  const before = items.length;
  let polls = 0;
  const timer = setInterval(() => {
    polls++;
    load();
    if (polls >= 6 || items.length > before) clearInterval(timer);
  }, 500);
});

$('#clear').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'ms-clear', tabId: tabId }, () => {
    items = [];
    render();
    setStatus(t('cleared'));
  });
});

$('#ytdlp').addEventListener('click', async () => {
  if (!pageUrl || pageUrl.indexOf('http') !== 0) {
    setStatus(t('tabUnsupported'), true);
    return;
  }
  const cmd = L().ytDlpCommand(pageUrl);
  try {
    await navigator.clipboard.writeText(cmd);
    setStatus(t('copied', [cmd]));
  } catch (e) {
    setStatus(t('copyFailed'), true);
  }
});

$('#saveall').addEventListener('click', () => {
  if (!items.length) {
    setStatus(t('noItems'));
    return;
  }
  const btn = $('#saveall');
  btn.classList.add('busy');
  btn.disabled = true;
  btn.textContent = t('starting');
  setStatus(t('startingDownload'));
  chrome.runtime.sendMessage({ type: 'ms-download-all', tabId: tabId, selections: selectedQualityMap() }, (resp) => {
    btn.classList.remove('busy');
    btn.disabled = false;
    btn.textContent = t('saveAll');
    if (chrome.runtime.lastError || !resp) {
      const err = chrome.runtime.lastError ? chrome.runtime.lastError.message : t('noResponse');
      setStatus(t('errorPrefix', [err]), true);
      return;
    }
    const parts = [];
    if (resp.queued) parts.push(t('queuedCount', [String(resp.queued)]));
    if (resp.skipped) parts.push(t('skippedCount', [String(resp.skipped)]));
    if (resp.deferred) parts.push(t('deferredCount', [String(resp.deferred)]));
    setStatus(parts.length ? parts.join(' · ') : t('noSavable'));
  });
});

$('#options').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

function initialize() {
  loadSettings(load);
  loadJobs();
  scheduleJobRefresh();
}

document.addEventListener('DOMContentLoaded', initialize);
if (document.readyState !== 'loading') initialize();
