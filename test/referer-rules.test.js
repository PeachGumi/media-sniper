'use strict';
/* Referer replay rules: what value is chosen, and what rule is installed. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { eq, ok, report } = require('./harness.js');

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'referer-rules.js'), 'utf8');

function load(chrome) {
  const context = vm.createContext({ console, URL, Set, Map, Object, Array, String, Math, Promise, globalThis: null, module: { exports: {} }, exports: {} });
  context.globalThis = context;
  if (chrome) context.chrome = chrome;
  vm.runInContext(source, context, { filename: 'referer-rules.js' });
  return context.MediaSniperRefererRules;
}

function fakeChrome(opts) {
  opts = opts || {};
  const calls = [];
  let rules = [];
  const chrome = {
    runtime: { id: 'abcdefghijklmnopabcdefghijklmnop' },
    declarativeNetRequest: {
      async updateSessionRules(update) {
        calls.push(update);
        if (opts.rejectInitiator && (update.addRules || []).some((r) => r.condition.initiatorDomains)) {
          throw new Error('initiatorDomains not allowed');
        }
        const remove = new Set(update.removeRuleIds || []);
        rules = rules.filter((r) => !remove.has(r.id));
        rules = rules.concat(update.addRules || []);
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
    eq(R.ruleIdFor('cdn.example'), R.ruleIdFor('cdn.example'), 'rule id is stable per host');
    ok(R.ruleIdFor('cdn.example') !== R.ruleIdFor('cdn.other.example'), 'different hosts get different ids');
  }

  // --- a Chrome that refuses initiatorDomains still gets the header --------
  {
    const fake = fakeChrome({ rejectInitiator: true });
    const R = load(fake.chrome);
    eq(await R.ensure(R.entriesFor(['https://cdn.example/a.m3u8'], 'https://player.example/embed', null)),
      ['cdn.example'], 'rule installed without the scope');
    const rule = fake.rules()[0];
    eq(rule.condition.initiatorDomains, undefined, 'scope dropped after rejection');
    eq(rule.action.requestHeaders[0].value, 'https://player.example/', 'referer still set');
    eq(rule.id, fake.calls[fake.calls.length - 1].removeRuleIds[0], 'the failed rule id is removed first');
  }

  // --- no declarativeNetRequest API (permission missing) -------------------
  {
    const R = load({ runtime: { id: 'x' } });
    eq(await R.ensure(R.entriesFor(['https://cdn.example/a.m3u8'], 'https://player.example/embed', null)),
      [], 'no API, no rule');
    eq(R.snapshot(), {}, 'nothing remembered');
  }

  report('referer-rules');
})();
