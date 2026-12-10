/* Media Sniper: give our own media requests the player's Referer.
 *
 * Some streaming CDNs validate the Referer sent by the embedded player.
 * Fetch cannot set this header directly, but declarativeNetRequest can apply
 * the captured value to extension-initiated media requests.
 *
 * The rule is scoped three ways so it cannot touch the page's own traffic:
 *   - one host (the media host),
 *   - `initiatorDomains: [our extension id]`, which DNR does match for
 *     extension-initiated requests (measured),
 *   - the media resource types.
 * Referer/Origin are only ever taken from a request the *player* made to that
 * same host, or derived from the frame that reported the media - never from the
 * top page, which is what a hotlink check would reject anyway.
 */
'use strict';

const MediaSniperRefererRules = (function () {
  const RESOURCE_TYPES = ['xmlhttprequest', 'media', 'other'];
  const MAX_HOSTS = 40;
  const HOST_INDEX_MAX = 400;

  const RULE_ID_START = 2_000_000;
  const RULE_ID_END = RULE_ID_START + 999;
  const MAX_SESSION_RULES = 128;
  const RULE_TTL_MS = 30 * 60 * 1000;
  const TIMES_KEY = 'msRefererRuleTimes';
  const WARN_COOLDOWN_MS = 60_000;

  const warnedUntil = new Map();
  const installed = new Map(); // host -> {referer, origin, id, at}
  let pending = Promise.resolve();
  let timesLoaded = false;
  // host -> captured player headers ([{name, value}]), filled by background.js
  // for every request the player itself made.
  const hostHeaders = new Map();

  function warnSkipped(host, reason) {
    const key = host + ' ' + reason;
    const now = Date.now();
    if (now < warnedUntil.get(key)) return;
    for (const [expiredKey, until] of warnedUntil) {
      if (now >= until) warnedUntil.delete(expiredKey);
    }
    warnedUntil.set(key, now + WARN_COOLDOWN_MS);
    console.warn(`[Media Sniper] Referer rule skipped for ${host}: ${reason}`);
  }

  function dnrApi() {
    try {
      const c = typeof chrome !== 'undefined' ? chrome : null;
      const api = c && c.declarativeNetRequest;
      if (!api || typeof api.updateSessionRules !== 'function' || typeof api.getSessionRules !== 'function') return null;
      return api;
    } catch (e) { return null; }
  }

  function parseUrl(value) {
    try {
      const u = new URL(String(value || ''));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return u;
    } catch (e) { return null; }
  }

  function hostOf(value) {
    const u = parseUrl(value);
    return u ? u.hostname.toLowerCase() : null;
  }

  function headerEntries(headers) {
    if (!headers) return [];
    if (Array.isArray(headers)) {
      // webRequest hands background.js [{name, value}]; this module's own
      // host index stores [name, value] pairs. Both shapes appear here.
      return headers.map(function (h) {
        if (Array.isArray(h)) return [String(h[0] || ''), String(h[1] || '')];
        return [String((h && h.name) || ''), String((h && h.value) || '')];
      });
    }
    return Object.keys(headers).map(function (name) { return [name, String(headers[name])]; });
  }

  function headerValue(headers, wanted) {
    const target = String(wanted).toLowerCase();
    for (const [name, value] of headerEntries(headers)) {
      if (String(name).toLowerCase() === target && value) return value;
    }
    return null;
  }

  // The player's own request to this host is the ground truth: it is exactly
  // what the CDN accepts. Only same-host captures count, so a referer the page
  // used for a different service can never be attached to this one.
  function rememberPlayerHeaders(url, headers) {
    const host = hostOf(url);
    if (!host) return;
    const keep = headerEntries(headers).filter(function ([name]) {
      const n = String(name).toLowerCase();
      return n === 'referer' || n === 'origin';
    });
    if (!keep.length) return;
    const existing = hostHeaders.get(host);
    if (existing) {
      for (const entry of keep) {
        if (!existing.some(function (e) { return e[0].toLowerCase() === entry[0].toLowerCase(); })) existing.push(entry);
      }
      return;
    }
    if (hostHeaders.size >= HOST_INDEX_MAX) hostHeaders.delete(hostHeaders.keys().next().value);
    hostHeaders.set(host, keep);
  }

  // What the frame's own request would have sent: the origin (with the trailing
  // slash the browser uses) when the media lives on another origin, the full
  // URL when it does not.
  function derivedReferer(mediaUrl, pageUrl) {
    const page = parseUrl(pageUrl);
    if (!page) return null;
    const target = parseUrl(mediaUrl);
    if (!target || target.origin === page.origin) {
      const same = page.href.split('#')[0];
      return same || null;
    }
    return page.origin + '/';
  }

  function refererFor(mediaUrl, pageUrl, sentHeaders) {
    const captured = headerValue(sentHeaders, 'referer') ||
      headerValue(hostHeaders.get(hostOf(mediaUrl) || ''), 'referer');
    if (captured && parseUrl(captured)) return captured;
    return derivedReferer(mediaUrl, pageUrl);
  }

  // Origin is only replayed when the player itself sent one (adding an Origin
  // where the player sent none would change what the server sees), and never
  // when it is the media host's own origin.
  function originFor(mediaUrl, sentHeaders) {
    const target = parseUrl(mediaUrl);
    const captured = headerValue(sentHeaders, 'origin') ||
      headerValue(hostHeaders.get(hostOf(mediaUrl) || ''), 'origin');
    if (!captured) return null;
    const originUrl = parseUrl(captured);
    if (!originUrl) return null;
    if (target && originUrl.origin === target.origin) return null;
    return originUrl.origin;
  }

  // The old allocator had no reserved range. Match both its ID and its rule
  // shape before treating a rule outside the reserved range as ours.
  function legacyId(host) {
    let hash = 2166136261;
    for (let i = 0; i < host.length; i++) hash = Math.imul(hash ^ host.charCodeAt(i), 16777619);
    return 1 + (Math.abs(hash) % 2147483000);
  }

  function ownedId(id) {
    return id >= RULE_ID_START && id <= RULE_ID_END;
  }

  function ruleHost(rule) {
    const match = /^\|\|([^|^]+)\^$/.exec(rule.condition?.urlFilter || '');
    if (!match || hostOf('https://' + match[1]) !== match[1]) return null;
    const types = rule.condition.resourceTypes || [];
    const headers = rule.action?.requestHeaders || [];
    if (rule.priority !== 1 || rule.action?.type !== 'modifyHeaders' ||
        types.length !== RESOURCE_TYPES.length || !RESOURCE_TYPES.every((type) => types.includes(type)) ||
        ![1, 2].includes(headers.length) || headers[0].header !== 'referer' ||
        headers.some((h) => h.operation !== 'set') || (headers[1] && headers[1].header !== 'origin')) return null;
    return match[1];
  }

  function ruleFor(id, host, values, extensionId) {
    const requestHeaders = [{ header: 'referer', operation: 'set', value: values.referer }];
    if (values.origin) requestHeaders.push({ header: 'origin', operation: 'set', value: values.origin });
    return {
      id: id,
      priority: 1,
      action: { type: 'modifyHeaders', requestHeaders: requestHeaders },
      condition: { urlFilter: '||' + host + '^', resourceTypes: RESOURCE_TYPES, initiatorDomains: [extensionId] },
    };
  }

  function extensionId() {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) return chrome.runtime.id;
    } catch (e) { /* no runtime */ }
    return null;
  }

  function serialize(task) {
    const result = pending.then(task);
    pending = result.catch(function () {});
    return result;
  }

  async function loadTimes() {
    if (timesLoaded) return {};
    try {
      const result = await chrome.storage?.session?.get(TIMES_KEY);
      return result?.[TIMES_KEY] || {};
    } catch (_) { return {}; }
  }

  async function saveTimes() {
    const times = {};
    for (const [host, entry] of installed) times[entry.id] = { host, at: entry.at };
    try { await chrome.storage?.session?.set({ [TIMES_KEY]: times }); } catch (_) { /* DNR remains authoritative */ }
  }

  function hasActiveWork() {
    return globalThis.MediaSniperLifecycle?.hasActiveWork?.() || false;
  }

  function isScoped(rule, ownId) {
    const domains = rule.condition?.initiatorDomains;
    // With no runtime ID, remove known wide rules but leave existing scoped
    // rules untouched until we can verify which initiator owns them.
    return domains?.length === 1 && !!domains[0] && (!ownId || domains[0] === ownId);
  }

  async function reconcile(api, ownId, wanted) {
    const rules = await api.getSessionRules();
    const times = await loadTimes();
    const now = Date.now();
    const busy = hasActiveWork();
    const remove = [];
    const next = new Map();
    for (const rule of rules) {
      const host = ruleHost(rule);
      if (!ownedId(rule.id) && (!host || rule.id !== legacyId(host))) continue;
      if (!isScoped(rule, ownId)) { remove.push(rule.id); continue; }
      if (!host) { if (!busy && ownId) remove.push(rule.id); continue; }
      const headers = rule.action.requestHeaders;
      const saved = times[rule.id];
      const current = installed.get(host);
      const at = current?.id === rule.id ? current.at :
        (saved?.host === host && Number.isFinite(saved.at) ? saved.at : now);
      if (!busy && ownId && now - at >= RULE_TTL_MS) { remove.push(rule.id); continue; }
      // Prefer the allocated rule if both generations exist for one host.
      const existing = next.get(host);
      if (existing && !ownedId(rule.id)) { if (!busy) remove.push(rule.id); continue; }
      if (existing && !busy) remove.push(existing.id);
      next.set(host, { referer: headers[0].value, origin: headers[1]?.value || null, id: rule.id, at });
    }
    if (!busy && ownId && next.size > MAX_SESSION_RULES) {
      const excess = oldestRules(next, wanted).slice(0, next.size - MAX_SESSION_RULES);
      for (const [host, entry] of excess) { next.delete(host); remove.push(entry.id); }
    }
    if (remove.length) await api.updateSessionRules({ removeRuleIds: remove });
    timesLoaded = true;
    installed.clear();
    for (const [host, entry] of next) installed.set(host, entry);
    const removed = new Set(remove);
    return { occupied: new Set(rules.filter((rule) => !removed.has(rule.id)).map((rule) => rule.id)), removed: remove.length };
  }

  function oldestRules(entries, wanted) {
    return Array.from(entries).filter(([host]) => !wanted.has(host)).sort((a, b) => a[1].at - b[1].at);
  }

  function availableId(occupied) {
    for (let id = RULE_ID_START; id <= RULE_ID_END; id++) if (!occupied.has(id)) return id;
    return null;
  }

  async function addRule(api, rule, removeRuleIds) {
    try {
      await api.updateSessionRules({ removeRuleIds, addRules: [rule] });
      return true;
    } catch (_) { return false; }
  }

  async function applyWanted(api, ownId, wanted, occupied) {
    const applied = [];
    for (const [host, values] of wanted) {
      const current = installed.get(host);
      if (current && current.referer === values.referer && current.origin === values.origin) {
        current.at = Date.now();
        applied.push(host);
        continue;
      }
      const atCapacity = !current && installed.size >= MAX_SESSION_RULES;
      const victim = atCapacity && !hasActiveWork() ? oldestRules(installed, wanted)[0] : null;
      if (atCapacity && !victim) {
        warnSkipped(host, 'session rule limit reached; no rule can be evicted');
        continue;
      }
      const id = (current && ownedId(current.id) ? current.id : availableId(occupied)) ?? victim?.[1].id;
      if (id == null || !ownedId(id)) {
        warnSkipped(host, 'no free rule ID in the owned range');
        continue;
      }
      const removedId = current?.id ?? victim?.[1].id;
      if (!await addRule(api, ruleFor(id, host, values, ownId), removedId == null ? [] : [removedId])) {
        warnSkipped(host, 'scoped DNR update failed');
        continue;
      }
      if (victim) installed.delete(victim[0]);
      occupied.delete(removedId);
      occupied.add(id);
      installed.set(host, { ...values, id, at: Date.now() });
      applied.push(host);
    }
    return applied;
  }

  // Remove stale owned rules only. Returns the number successfully removed.
  function cleanup() {
    return serialize(async function () {
      const api = dnrApi();
      if (!api) return 0;
      const result = await reconcile(api, extensionId(), new Set());
      await saveTimes();
      return result.removed;
    }).catch(function () { return 0; });
  }

  // entries: [{url, pageUrl, headers}] - media URLs about to be fetched.
  // Returns hosts with a successfully installed or reused scoped rule.
  function ensure(entries) {
    const list = Array.isArray(entries) ? entries : [entries];
    const wanted = new Map(); // host -> values
    for (const entry of list) {
      if (!entry) continue;
      if (wanted.size >= MAX_HOSTS) break;
      const host = hostOf(entry.url);
      if (!host || wanted.has(host)) continue;
      const referer = refererFor(entry.url, entry.pageUrl, entry.headers);
      if (!referer) continue;
      wanted.set(host, { referer: referer, origin: originFor(entry.url, entry.headers) });
    }
    return serialize(async function () {
      const api = dnrApi();
      if (!api || !wanted.size) return [];
      const ownId = extensionId();
      if (!ownId) {
        for (const host of wanted.keys()) warnSkipped(host, 'extension ID unavailable');
      }
      const result = await reconcile(api, ownId, wanted);
      const applied = ownId ? await applyWanted(api, ownId, wanted, result.occupied) : [];
      await saveTimes();
      return applied;
    }).catch(function () { return []; });
  }

  // Convenience for the job paths: every URL the job will fetch, deduped per
  // host by this module, captured headers supplied by URL first.
  function entriesFor(urls, pageUrl, headers) {
    return (urls || []).filter(Boolean).map(function (url) {
      return { url: url, pageUrl: pageUrl || null, headers: headers || null };
    });
  }

  function snapshot() {
    const out = {};
    installed.forEach(function ({ referer, origin, id }, host) {
      Object.defineProperty(out, host, { value: { referer, origin, id }, enumerable: true });
    });
    return out;
  }

  function reset() {
    installed.clear();
    timesLoaded = false;
    hostHeaders.clear();
    warnedUntil.clear();
  }

  const api = {
    ensure: ensure,
    entriesFor: entriesFor,
    rememberPlayerHeaders: rememberPlayerHeaders,
    refererFor: refererFor,
    originFor: originFor,
    derivedReferer: derivedReferer,
    hostOf: hostOf,
    cleanup: cleanup,
    MAX_SESSION_RULES: MAX_SESSION_RULES,
    RULE_TTL_MS: RULE_TTL_MS,
    snapshot: snapshot,
    reset: reset,
  };
  if (typeof globalThis !== 'undefined') globalThis.MediaSniperRefererRules = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
