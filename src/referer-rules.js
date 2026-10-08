/* Media Sniper: give our own media requests the player's Referer.
 *
 * WHY this exists at all: a hotlink-protected CDN decides by Referer. hianime's
 * stream host (fetch.nexabloom.top) serves a playlist only to a request that
 * carries exactly `Referer: https://megaplay.buzz/` - the embed player's own
 * origin - and answers 403 to everything else (verified with curl: the correct
 * referer is 200, the page's own origin, a wrong host and no referer are all
 * 403). The page's player passes because its request is made *from* that
 * origin.
 *
 * Our request is not: the worker/offscreen fetch has no referrer, and both
 * revisions of the "replay the captured headers" idea that libav/offscreen
 * carry cannot work for this header - `Referer` and `Origin` are forbidden
 * fetch() header names, so a value put in `headers` is dropped by Chrome, which
 * then sends an empty `Referer` and the CDN answers 403 (measured: the SW's own
 * request goes out as `Referer: ""`).
 *
 * declarativeNetRequest runs *after* fetch has built the request, so a session
 * rule is the one mechanism that can put the value on the wire. Measured on the
 * live site: plain fetch 403 -> same fetch with a session rule installed 200 ->
 * rule removed 403 again (cache forced with `cache: 'reload'` so nothing came
 * from the HTTP cache).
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

  // host -> {referer, origin, id}. Kept across calls because a rule is
  // session-scoped: re-installing the same value would be wasted work.
  const installed = new Map();
  // host -> captured player headers ([{name, value}]), filled by background.js
  // for every request the player itself made.
  const hostHeaders = new Map();

  function dnrApi() {
    try {
      const c = typeof chrome !== 'undefined' ? chrome : null;
      const api = c && c.declarativeNetRequest;
      if (!api || typeof api.updateSessionRules !== 'function') return null;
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

  // Stable per-host rule id, so a worker restart re-installs the same rule
  // instead of leaving the old one behind.
  function ruleIdFor(host) {
    let hash = 2166136261;
    for (let i = 0; i < host.length; i++) {
      hash ^= host.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return 1 + (Math.abs(hash) % 2147483000);
  }

  function ruleFor(host, values, extensionId) {
    const requestHeaders = [{ header: 'referer', operation: 'set', value: values.referer }];
    if (values.origin) requestHeaders.push({ header: 'origin', operation: 'set', value: values.origin });
    const condition = { urlFilter: '||' + host + '^', resourceTypes: RESOURCE_TYPES };
    if (extensionId) condition.initiatorDomains = [extensionId];
    return {
      id: ruleIdFor(host),
      priority: 1,
      action: { type: 'modifyHeaders', requestHeaders: requestHeaders },
      condition: condition,
    };
  }

  function extensionId() {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) return chrome.runtime.id;
    } catch (e) { /* no runtime */ }
    return null;
  }

  async function addRule(api, rule) {
    try {
      await api.updateSessionRules({ removeRuleIds: [rule.id], addRules: [rule] });
      return true;
    } catch (e) {
      // A rule Chrome refuses as a whole (an unsupported condition member, an
      // older Chrome that does not know initiatorDomains for our own requests):
      // retry without the scope instead of losing the header.
      if (!rule.condition.initiatorDomains) return false;
      const wide = Object.assign({}, rule, { condition: Object.assign({}, rule.condition) });
      delete wide.condition.initiatorDomains;
      try {
        await api.updateSessionRules({ removeRuleIds: [rule.id], addRules: [wide] });
        return true;
      } catch (e2) { return false; }
    }
  }

  // entries: [{url, pageUrl, headers}] - the media URLs about to be fetched.
  // Returns the hosts a rule now exists for (empty when nothing was needed).
  async function ensure(entries) {
    const api = dnrApi();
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
    const applied = [];
    for (const [host, values] of wanted) {
      const current = installed.get(host);
      if (current && current.referer === values.referer && current.origin === values.origin) {
        applied.push(host);
        continue;
      }
      // Without the API (permission not granted, non-DNR browser) the header
      // simply cannot be set - remember nothing, the fetch behaves as before.
      if (!api) continue;
      const rule = ruleFor(host, values, extensionId());
      if (await addRule(api, rule)) {
        installed.set(host, { referer: values.referer, origin: values.origin, id: rule.id });
        applied.push(host);
      }
    }
    return applied;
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
    installed.forEach(function (v, host) { out[host] = v; });
    return out;
  }

  function reset() {
    installed.clear();
    hostHeaders.clear();
  }

  const api = {
    ensure: ensure,
    entriesFor: entriesFor,
    rememberPlayerHeaders: rememberPlayerHeaders,
    refererFor: refererFor,
    originFor: originFor,
    derivedReferer: derivedReferer,
    hostOf: hostOf,
    ruleFor: ruleFor,
    ruleIdFor: ruleIdFor,
    snapshot: snapshot,
    reset: reset,
  };
  if (typeof globalThis !== 'undefined') globalThis.MediaSniperRefererRules = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
