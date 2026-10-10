'use strict';
/* AI provider abstraction tests: node tests/ai.js — no network.
   Covers modes (local default / opt-in cloud), per-provider routing
   and auth, single-model no-rotation behaviour, key migration,
   JSON extraction, schema-validated merges, and the transmission
   disclosure strings. */

require('../js/util.js');
require('../js/tz.js');
require('../js/recurrence.js');
require('../js/holidays.js');
require('../js/store.js');
require('../js/nlp.js');
require('../js/ai.js');
const U = globalThis.U, NLP = globalThis.NLP, AI = globalThis.AI;

let pass = 0, fail = 0;
function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every(k => deepEqual(a[k], b[k]));
}
function eq(actual, expected, label) {
  if (deepEqual(actual, expected)) pass++;
  else {
    fail++;
    console.error(`✗ ${label}\n   expected: ${JSON.stringify(expected)}\n   actual:   ${JSON.stringify(actual)}`);
  }
}
const ok = (cond, label) => { if (cond) pass++; else { fail++; console.error(`✗ ${label}`); } };

/* fresh localStorage per run */
const mem = {};
globalThis.localStorage = {
  getItem: k => (k in mem ? mem[k] : null),
  setItem: (k, v) => { mem[k] = String(v); },
  removeItem: k => { delete mem[k]; }
};

const CTX = { today: '2026-08-21', nowMin: 600, defaultDur: 60 };

function okResponse(content, capture) {
  return async (url, init) => {
    if (capture) capture.push({ url, init: JSON.parse(init.body), headers: init.headers });
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) };
  };
}

(async () => {

  /* ---------------- mode default & explicit enablement ---------------- */

  eq(AI.getMode(), 'local', 'default mode is local (offline)');
  ok(!AI.isEnabled(), 'disabled in local mode even before any key exists');

  {
    AI.setMode('openrouter');
    AI.setKey('openrouter', 'sk-or-v1-test');
    ok(AI.isEnabled(), 'enabled once cloud provider + key set');
    let calls = 0;
    AI._setFetch(async () => { calls++; return { ok: false, status: 500 }; });
    let err = null;
    try { await AI.chat([{ role: 'user', content: 'x' }], { timeoutMs: 50 }); } catch (e) { err = e; }
    eq(calls, 1, 'no rotation: exactly one network attempt');
    ok(err && /HTTP 500/.test(err.message), 'failure surfaces to caller (offline fallback happens there)');
  }

  {
    // local mode refuses cloud work even with a key present
    AI.setMode('local');
    let calls = 0;
    AI._setFetch(async () => { calls++; return { ok: true, status: 200, json: async () => ({}) }; });
    let err = null;
    try { await AI.chat([{ role: 'user', content: 'x' }]); } catch (e) { err = e; }
    ok(err && /cloud mode not enabled/.test(err.message), 'local mode never sends anything');
    eq(calls, 0, 'local mode: zero network calls');
  }

  /* ---------------- provider routing ---------------- */

  {
    AI.setMode('openrouter'); AI.setKey('openrouter', 'sk-or-v1-x');
    const seen = [];
    AI._setFetch(okResponse('{"title":"Ok"}', seen));
    await AI.chat([{ role: 'user', content: 'hi' }]);
    eq(seen[0].url, 'https://openrouter.ai/api/v1/chat/completions', 'openrouter endpoint');
    ok(seen[0].headers.Authorization === 'Bearer sk-or-v1-x', 'openrouter bearer auth');
    eq(seen[0].init.model, AI.getModel('openrouter'), 'selected model used verbatim');
  }
  {
    AI.setMode('gemini'); AI.setKey('gemini', 'g-key');
    const seen = [];
    AI._setFetch((url, init) => {
      seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({
        candidates: [{ content: { parts: [{ text: '{"title":"G"}' }] } }] }) });
    });
    const out = await AI.chat([{ role: 'user', content: 'hi' }]);
    ok(seen[0].url.includes('generativelanguage.googleapis.com') && seen[0].url.includes(':generateContent'),
      'gemini endpoint shape');
    ok(seen[0].headers['x-goog-api-key'] === 'g-key', 'gemini key header');
    eq(out.trim(), '{"title":"G"}', 'gemini candidates[] parsed');
  }
  {
    AI.setMode('mistral'); AI.setKey('mistral', 'm-key');
    const seen = [];
    AI._setFetch(okResponse('ok', seen));
    await AI.chat([{ role: 'user', content: 'hi' }]);
    ok(seen[0].url === 'https://api.mistral.ai/v1/chat/completions', 'mistral endpoint');
    ok(seen[0].headers.Authorization === 'Bearer m-key', 'mistral bearer auth');
    ok(!!seen[0].init.model && Array.isArray(seen[0].init.messages), 'mistral OpenAI-compatible body');
  }

  /* ---------------- cloud model configuration invariant ----------------
     Each cloud provider must expose a defaultModel that is itself one of its
     advertised models — otherwise getModel() silently falls back to a default
     that may not exist on the provider, and cloud parsing 400s on every
     request (the prior real bug: defaults like 'stealth/ox-alpha' that no
     OpenRouter catalog contains). The list is intentionally non-empty. */
  {
    const cloud = ['openrouter', 'gemini', 'mistral'].filter(pid => AI.PROVIDERS[pid].cloud);
    ok(cloud.length, 'at least one cloud provider is configured');
    for (const pid of cloud) {
      const p = AI.PROVIDERS[pid];
      ok(Array.isArray(p.models) && p.models.length, `provider ${pid} has a model list`);
      ok(typeof p.defaultModel === 'string' && p.defaultModel,
        `provider ${pid} has a defaultModel`);
      ok(p.models.indexOf(p.defaultModel) !== -1,
        `provider ${pid} defaultModel '${p.defaultModel}' is in its model list (not a stale/fictional id)`);
      ok(p.models.every(m => typeof m === 'string' && m),
        `provider ${pid} has no empty/whitespace model ids`);
    }
    /* the OpenRouter default specifically must be a real, served id matching the
       provider/name shape OpenRouter actually issues (the prior default
       'stealth/ox-alpha' was a placeholder that no catalog entry matches) */
    const orModels = AI.cloudModels('openrouter');
    ok(orModels.every(m => /^[^/]+\/[^:]+(:[^:]+)?$/.test(m)),
      'openrouter models use the real provider/name id shape, not placeholders');
    ok(/^[^/]+\/[^:]+(:[^:]+)?$/.test(AI.PROVIDERS.openrouter.defaultModel),
      'openrouter defaultModel is a provider-scoped id');
  }

  /* single model only — a disallowed/other-provider model is not rotated */
  {
    AI.setMode('openrouter');
    const seen = [];
    AI._setFetch(okResponse('fine', seen));
    await AI.chat([{ role: 'user', content: 'x' }], { model: 'mistral-small-latest' }); // not an openrouter id
    ok(!seen[0].init.model.includes('mistral'), 'no cross-provider rotation');
    eq(seen.length, 1, 'still exactly one attempt');
  }

  /* ---------------- key migration ---------------- */

  {
    // simulate pre-abstraction install
    delete mem['solstice.aimigrated'];
    mem['solstice.aikey'] = 'sk-or-v1-legacy';
    // re-run migration via internal path: flip flag off then touch getMode
    mem['solstice.aimigrated'] = '';
    delete mem['solstice.aikey.openrouter'];
    AI._migrate();
    eq(mem['solstice.aikey.openrouter'], 'sk-or-v1-legacy', 'legacy key migrated to openrouter');
    eq(mem['solstice.aimigrated'], '1', 'migration flag set');
  }

  /* ---------------- disclosure strings ---------------- */

  AI.setMode('local');
  ok(/offline/i.test(AI.describeTransmission()) && /Nothing/i.test(AI.describeTransmission()),
    'disclosure: local promises nothing leaves the device');
  AI.setMode('openrouter');
  const d = AI.describeTransmission();
  ok(/OpenRouter/.test(d) && /quick-add sentence/.test(d) && /today's date/.test(d),
    'disclosure: names provider + exactly what is transmitted');

  /* ---------------- transmission content (privacy contract) ----------------
     The disclosure string promises cloud parsing sends "your quick-add sentence
     plus today's date" only — never calendar contents, events, or settings.
     The disclosure test above asserts the prose; this block asserts the actual
     bytes: it captures the real request body issued by parseEvent / parseTask
     and proves, structurally, that:

       - today's date is present in the model prompt
       - the user's sentence is present in the model prompt, verbatim
       - NO other user calendar data leaks: no event titles, no task titles, no
         deadlines, no estimated durations, no project names, no settings values
       - the API key is sent ONLY in the Authorization header, never in the JSON
         body (a key in the body would be a credential leak to provider logs)
       Any future refactor that adds more user state to the prompt is caught
       here before it can ship. */
  {
    AI.setMode('openrouter');
    AI.setKey('openrouter', 'sk-or-privacy-test-key');
    const seen = [];
    AI._setFetch(okResponse('{"title":"Dentist"}', seen));
    const rich = { today: '2026-08-21', nowMin: 600, defaultDur: 60,
      /* deliberately rich: prove none of these cross the wire */
      events: [{ title: 'Secret Surgery', start: 540, end: 600 }],
      tasks: [{ title: 'Pay taxes', deadline: '2026-08-28', estimatedDuration: 120, project: 'Finance' }],
      settings: { dailyCapMinutes: 240, theme: 'dark' } };
    await AI.parseEvent('dentist tuesday 9am', rich);
    ok(seen.length === 1, 'exactly one request for one parse call (no batching/rotation)');
    const body = seen[0].init;
    const wire = JSON.stringify(body);

    ok(/\b2026-08-21\b/.test(wire), 'today\'s date transmitted');
    ok(wire.includes('dentist tuesday 9am'), 'sentence transmitted verbatim');
    ok(!wire.includes('Secret Surgery'), 'no event title leaked into prompt');
    ok(!wire.toLowerCase().includes('secret surgery'), 'no event content leaked (case-insensitive)');
    ok(!wire.includes('Pay taxes'), 'no task title leaked');
    ok(!wire.includes('Finance'), 'no project name leaked');
    ok(!wire.includes('dailyCapMinutes'), 'no settings key leaked');
    ok(!wire.includes('240'), 'no settings value leaked');
    ok(!body.model.includes('sk-or-privacy-test-key'), 'API key absent from body.model');
    ok(!wire.includes('sk-or-privacy-test-key'), 'API key absent from body entirely');
    ok(seen[0].headers.Authorization === 'Bearer sk-or-privacy-test-key',
      'API key present ONLY in Authorization header');

    /* same contract for task parsing */
    seen.length = 0;
    AI._setFetch(okResponse('{"title":"Biology","estimatedDuration":120,"deadline":"2026-08-28"}', seen));
    await AI.parseTask('bio revision by friday', rich);
    const wireT = JSON.stringify(seen[0].init);
    ok(/\b2026-08-21\b/.test(wireT), 'task parse: today transmitted');
    ok(wireT.includes('bio revision by friday'), 'task parse: sentence transmitted verbatim');
    ok(!wireT.includes('Pay taxes') && !wireT.includes('Finance'), 'task parse: no task/project leaked');
    ok(!wireT.includes('sk-or-privacy-test-key'), 'task parse: API key absent from body');
  }

  /* ---------------- parseEvent merge (unchanged semantics) ---------------- */

  {
    AI.setMode('openrouter'); AI.setKey('openrouter', 'k');
    AI._setFetch(async () => ({ ok: true, status: 200, json: async () => ({
      choices: [{ message: { content:
        'Reasoning first…\n{"title":"Dentist","date":"2026-08-28","start":840,"end":900,"recur":{"freq":"WEEKLY","interval":2,"byday":["we"]},"bogus":1}' } }] }) }));
    const p = await AI.parseEvent('dentist thing', CTX);
    eq(p.title, 'Dentist', 'merge: title');
    eq(p.recur.byday, ['WE'], 'merge: byday normalized');
    ok(p.ai === true && String(p.via).startsWith('openrouter:'), 'merge: via badge set');
    eq(p.summary.length > 0, true, 'merge: summary recomputed');
  }
  {
    // malformed JSON → throw; caller falls back to offline NLP
    AI._setFetch(async () => ({ ok: true, status: 200, json: async () => ({
      choices: [{ message: { content: 'cannot help with that' } }] }) }));
    let err = null;
    try { await AI.parseEvent('coffee tuesday 9am', CTX); } catch (e) { err = e; }
    ok(err && /no JSON/.test(err.message), 'unparsable response throws for fallback');
  }

  /* ---------------- parseTask quick check ---------------- */

  {
    AI._setFetch(async () => ({ ok: true, status: 200, json: async () => ({
      choices: [{ message: { content:
        '{"title":"Biology revision","deadline":"2026-08-28","estimatedDuration":120,"priority":"high","splittable":true,"minimumBlock":30,"maximumBlock":45,"energyLevel":"low"}' } }] }) }));
    const p = await AI.parseTask('bio revision by friday', CTX);
    eq(p.estimatedDuration, 120, 'task: duration extracted');
    eq(p.deadline, '2026-08-28', 'task: deadline parsed');
    ok(String(p.via).startsWith('openrouter:'), 'task: via badge');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
