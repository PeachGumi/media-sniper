'use strict';
/* Referer replay rules: what value is chosen, and what rule is installed. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { eq, ok, report } = require('./harness.js');

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'referer-rules.js'), 'utf8');

function load(chrome, clock = Date, hasActiveWork = () => false, warnings = []) {
  const logger = { ...console, warn: (...args) => warnings.push(args.map(String).join(' ')) };
  const context = vm.createContext({ console: logger, URL, Date: clock, MediaSniperLifecycle: { hasActiveWork }, Set, Map, Object, Array, String, Math, Promise, globalThis: null, module: { exports: {} }, exports: {} });
  context.globalThis = context;
  if (chrome) context.chrome = chrome;
  vm.runInContext(source, context, { filename: 'referer-rules.js' });
  return context.MediaSniperRefererRules;
}

function fakeChrome(opts) {
  opts = opts || {};
  const calls = [];
  let rules = [];
  const store = {};
  const chrome = {
    runtime: { id: 'abcdefghijklmnopabcdefghijklmnop' },
    storage: { session: {
      async get(key) { return { [key]: store[key] }; },
      async set(values) { Object.assign(store, structuredClone(values)); },
    } },
    declarativeNetRequest: {
      async updateSessionRules(update) {
        calls.push(update);
        if (opts.rejectInitiator && (update.addRules || []).some((r) => r.condition.initiatorDomains)) {
          throw new Error('initiatorDomains not allowed: ' + update.addRules[0].action.requestHeaders[0].value);
        }
        const remove = new Set(update.removeRuleIds || []);
        const next = rules.filter((r) => !remove.has(r.id)).concat(update.addRules || []);
        if (new Set(next.map((r) => r.id)).size !== next.length) throw new Error('duplicate ID');
        rules = next;
        return undefined;
      },
      async getSessionRules() { return rules.slice(); },
    },
  };
  return { chrome, calls, rules: () => rules };
}

(async () => {
  // --- value selection -----------------------------------------------------
  {
    const R = load(fakeChrome().chrome);
    eq(R.derivedReferer('https://cdn.example/media/master.m3u8', 'https://player.example/embed/1'),
      'https://player.example/', 'cross-origin media gets the frame origin');
    eq(R.derivedReferer('https://player.example/media/master.m3u8', 'https://player.example/embed/1?x=2#frag'),
      'https://player.example/embed/1?x=2', 'same-origin media keeps the full URL, minus the fragment');
    eq(R.derivedReferer('https://cdn.example/a.m3u8', 'about:blank'), null, 'no page origin, no referer');
    // The player's own request to that host is what the CDN accepted, so it wins
    // over anything we could derive.
    eq(R.refererFor('https://cdn.example/a.m3u8', 'https://player.example/embed/1',
      [{ name: 'Referer', value: 'https://cdn.example/signed/referer' }]),
      'https://cdn.example/signed/referer', 'captured Referer wins');
    // Capture is per host: another host's referer must not leak onto this one.
    const R2 = load(fakeChrome().chrome);
    R2.rememberPlayerHeaders('https://other.example/x.m3u8', [{ name: 'Referer', value: 'https://elsewhere.example/' }]);
    eq(R2.refererFor('https://cdn.example/a.m3u8', 'https://player.example/embed/1', null),
      'https://player.example/', 'capture of another host is not reused');
    R2.rememberPlayerHeaders('https://cdn.example/a.m3u8', [{ name: 'Referer', value: 'https://player.example/' }]);
    eq(R2.refererFor('https://cdn.example/a.m3u8', null, null), 'https://player.example/', 'same-host capture reused without a page URL');
    eq(R2.originFor('https://cdn.example/a.m3u8', [{ name: 'Origin', value: 'https://player.example' }]),
      'https://player.example', 'captured Origin is replayed');
    eq(R2.originFor('https://cdn.example/a.m3u8', [{ name: 'Origin', value: 'https://cdn.example' }]),
      null, 'Origin of the media host itself is not replayed');
    eq(R2.originFor('https://cdn.example/a.m3u8', null), null, 'no captured Origin, no Origin header');
  }

  // --- rule installation ---------------------------------------------------
  {
    const fake = fakeChrome();
    const R = load(fake.chrome);
    const applied = await R.ensure(R.entriesFor(
      ['https://cdn.example/media/master.m3u8', 'https://cdn.example/media/index.m3u8'],
      'https://player.example/embed/1', null));
    eq(applied, ['cdn.example'], 'one rule for both URLs of the same host');
    const rules = fake.rules();
    eq(rules.length, 1, 'exactly one rule installed');
    const rule = rules[0];
    eq(rule.action.type, 'modifyHeaders', 'modifyHeaders action');
    eq(rule.action.requestHeaders, [{ header: 'referer', operation: 'set', value: 'https://player.example/' }],
      'referer set to the frame origin');
    eq(rule.condition.urlFilter, '||cdn.example^', 'host-scoped urlFilter');
    eq(rule.condition.initiatorDomains, ['abcdefghijklmnopabcdefghijklmnop'], 'scoped to our own requests');
    ok(rule.condition.resourceTypes.indexOf('media') >= 0 && rule.condition.resourceTypes.indexOf('xmlhttprequest') >= 0,
      'media resource types covered');

    const before = fake.calls.length;
    eq(await R.ensure(R.entriesFor(['https://cdn.example/other.m3u8'], 'https://player.example/embed/1', null)),
      ['cdn.example'], 'same host and value already installed');
    eq(fake.calls.length, before, 'no second rule for an unchanged host');

    eq(await R.ensure(R.entriesFor(['https://cdn.example/a.m3u8'], 'https://player2.example/embed', null)),
      ['cdn.example'], 'a different referer reuses the host');
    eq(fake.rules().length, 1, 'rule replaced, not duplicated');
    eq(fake.rules()[0].action.requestHeaders[0].value, 'https://player2.example/', 'new referer applied');
    eq(R.snapshot()['cdn.example'].referer, 'https://player2.example/', 'snapshot tracks the current value');

    // A URL whose only source of truth is missing gets no rule at all.
    eq(await R.ensure(R.entriesFor(['https://nohost.example/a.m3u8'], null, null)), [], 'nothing to replay, no rule');
    eq(fake.rules().length, 1, 'still one rule');

    eq(await R.ensure(R.entriesFor(['blob:https://player.example/abc'], 'https://player.example/', null)),
      [], 'blob URLs are skipped');
  }

  {
    const fake = fakeChrome({ rejectInitiator: true });
    const warnings = [];
    const R = load(fake.chrome, Date, undefined, warnings);
    const entries = R.entriesFor(['https://cdn.example/a.m3u8'], null,
      { Referer: 'https://player.example/embed?token=private-referer' });
    eq(await R.ensure(entries), [], 'scoped registration rejection fails closed');
    eq(fake.rules(), [], 'no fallback rule installed');
    eq(fake.calls.length, 1, 'only scoped registration attempted');
    ok(/cdn\.example.*DNR update failed/i.test(warnings[0]), 'scoped update failure warns with host and reason');
    ok(!/https?:|private-referer/i.test(warnings.join(' ')), 'scoped update warning omits sensitive error details');
    delete fake.chrome.runtime.id;
    eq(await R.ensure(entries), [], 'missing extension ID fails closed');
    eq(fake.calls.length, 1, 'missing ID does not attempt registration');
    ok(/cdn\.example.*extension ID unavailable/i.test(warnings[1]), 'missing ID warns separately for the same host');
  }

  {
    const fake = fakeChrome();
    const R = load(fake.chrome);
    // These hosts both produced ID 1374128646 under the old FNV allocator.
    const entries = R.entriesFor(['https://1l74k9t.example/a', 'https://qdpgr0.example/a'], 'https://player.example/');
    await Promise.all(entries.map((entry) => R.ensure(entry)));
    const ids = fake.rules().map((r) => r.id);
    eq(new Set(ids).size, 2, 'concurrent registration preserves both formerly colliding hosts');
    await load(fake.chrome).ensure(entries);
    eq(fake.rules().map((r) => r.id), ids, 'worker restart reuses existing host IDs');
    await fake.chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ids[0]] });
    eq(await R.ensure(entries[0]), ['1l74k9t.example'], 'externally removed rule is restored');
    eq(fake.rules().length, 2, 'reconciled DNR has both rules again');
  }

  {
    const fake = fakeChrome();
    let now = 1_000_000;
    let busy = false;
    const warnings = [];
    const boot = () => load(fake.chrome, { now: () => now }, () => busy, warnings);
    const first = boot();
    const add = (R, host) => R.ensure({ url: 'https://' + host + '/a', pageUrl: 'https://player.example/' });
    await add(first, 'old.example');
    now += first.RULE_TTL_MS;
    busy = true;
    const R = boot();
    await R.cleanup();
    eq(fake.rules().length, 1, 'active work protects scoped rules after restart');
    busy = false;
    await add(R, 'fresh.example');
    eq(Object.keys(R.snapshot()), ['fresh.example'], 'addition expires old timestamp across restart');
    const added = [];
    for (let i = 0; i < R.MAX_SESSION_RULES; i++) {
      now++;
      added.push(add(R, 'host' + i + '.example'));
    }
    await Promise.all(added);
    eq(fake.rules().length, R.MAX_SESSION_RULES, 'cumulative cap enforced across calls');
    ok(!R.snapshot()['fresh.example'], 'least recently used rule evicted');
    busy = true;
    const overflow = {
      url: 'https://overflow.example/private-media.m3u8?token=media-token',
      headers: { Referer: 'https://player.example/embed?token=referer-token' },
    };
    eq(await R.ensure(overflow), [], 'capacity rejection does not evict rules during active work');
    eq(fake.rules().length, 128, 'active rules retained at capacity');
    ok(/overflow\.example.*rule limit reached/i.test(warnings[0]), 'capacity rejection warns with host and reason');
    ok(!/https?:|private-media|media-token|referer-token|player\.example/i.test(warnings.join(' ')),
      'capacity warning omits URLs, query values and the Referer');
    await R.ensure(overflow);
    now += 59_999;
    await R.ensure(overflow);
    eq(warnings.length, 1, 'repeated capacity warnings for the same host are suppressed during cooldown');
    now++;
    await R.ensure(overflow);
    eq(warnings.length, 2, 'capacity warning can reappear after cooldown');
    R.reset();
    await R.ensure(overflow);
    eq(warnings.length, 3, 'reset clears the warning cooldown');
  }

  {
    const fake = fakeChrome();
    const R = load(fake.chrome);
    await R.ensure({ url: 'https://seed.example/a', pageUrl: 'https://player.example/' });
    const seed = fake.rules()[0];
    await fake.chrome.declarativeNetRequest.updateSessionRules({
      addRules: Array.from({ length: R.MAX_SESSION_RULES + 1 }, (_, i) => ({
        ...seed, id: seed.id + i + 1,
        condition: { ...seed.condition, urlFilter: '||surplus' + i + '.example^' },
      })),
    });
    eq(await load(fake.chrome).cleanup(), 2, 'cleanup trims pre-existing surplus rules');
    eq(fake.rules().length, R.MAX_SESSION_RULES, 'remaining rules obey cumulative cap');
  }

  {
    const fake = fakeChrome();
    const warnings = [];
    const R = load(fake.chrome, Date, () => true, warnings);
    const dnr = fake.chrome.declarativeNetRequest;
    await dnr.updateSessionRules({ addRules: Array.from({ length: 1000 }, (_, i) => ({
      id: 2_000_000 + i, priority: 1, action: { type: 'allow' },
      condition: { initiatorDomains: [fake.chrome.runtime.id] },
    })) });
    eq(await R.ensure({ url: 'https://cdn.example/a', pageUrl: 'https://player.example/' }), [],
      'no free ID in the owned range means no registration');
    eq(fake.calls.length, 1, 'ID exhaustion does not mutate session rules');
    ok(/cdn\.example.*no free rule ID/i.test(warnings[0]), 'ID exhaustion warns with host and reason');
  }

  // --- no declarativeNetRequest API (permission missing) -------------------
  {
    const R = load({ runtime: { id: 'x' } });
    eq(await R.ensure(R.entriesFor(['https://cdn.example/a.m3u8'], 'https://player.example/embed', null)),
      [], 'no API, no rule');
    eq(R.snapshot(), {}, 'nothing remembered');
  }

  report('referer-rules');
})().catch((err) => { console.error(err); process.exitCode = 1; });
