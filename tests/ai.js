'use strict';
/* AI layer tests: node tests/ai.js — no network. Mocks fetch and
   localStorage; covers allowlist enforcement, model rotation on 429,
   hard-stop on auth errors, JSON extraction from reasoning-style
   output, schema validation of the merge, and offline fallback shape. */

require('../js/util.js');
require('../js/tz.js');
require('../js/recurrence.js');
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

/* minimal localStorage stub */
const mem = {};
globalThis.localStorage = {
  getItem: k => (k in mem ? mem[k] : null),
  setItem: (k, v) => { mem[k] = String(v); },
  removeItem: k => { delete mem[k]; }
};

const CTX = { today: '2026-08-21', nowMin: 600, defaultDur: 60 }; // Friday

/* ---------------- tests ---------------- */

(async () => {
  {
    let calls = 0;
    AI._setFetch(async () => { calls++; return { ok: false, status: 500 }; });
    let err = null;
    try { await AI.chat([{ role: 'user', content: 'hi' }]); } catch (e) { err = e; }
    ok(err && err.message.includes('no key'), 'no key → explicit error');
    eq(calls, 0, 'no key → zero network calls');
  }

  /* allowlist enforcement: disallowed model never reaches the wire,
     request falls through to the allowed default chain */
  {
    const seen = [];
    AI.setKey('sk-or-v1-test');
    AI._setFetch(async (url, init) => {
      const body = JSON.parse(init.body);
      seen.push(body.model);
      ok(AI.isAllowed(body.model), `wire model is allowlisted (${body.model})`);
      return okResponse('{"title":"Ok","date":"2026-08-22"}');
    });
    await AI.chat([{ role: 'user', content: 'x' }], { model: 'openai/gpt-4o' }); // NOT in allowlist
    ok(seen.length >= 1 && AI.isAllowed(seen[0]), 'disallowed model param ignored');
  }

  /* rotation on 429 → next fallback succeeds */
  {
    const seen = [];
    AI._setFetch(async (url, init) => {
      const body = JSON.parse(init.body);
      seen.push(body.model);
      if (seen.length === 1) return { ok: false, status: 429 };
      return okResponse('fine');
    });
    const out = await AI.chat([{ role: 'user', content: 'x' }]);
    eq(out, 'fine', 'rotation returns first successful response');
    eq(seen.length, 2, 'exactly one retry after 429');
  }

  /* per-model payment/forbidden blocks skip ahead, not abort */
  {
    let calls = 0;
    AI._setFetch(async () => {
      calls++;
      return { ok: false, status: calls === 1 ? 402 : 403 };
    });
    let err = null;
    try { await AI.chat([{ role: 'user', content: 'x' }]); } catch (e) { err = e; }
    ok(calls > 2, '402/403 keep rotating through the chain');
    ok(err && /HTTP 403/.test(err.message), 'chain exhaustion surfaces last error');
  }

  /* fallback chain is the full intelligence-ranked order */
  eq(AI.chatModels(), [
    'stealth/ox-alpha',
    'z-ai/glm-5.2:free',
    'nvidia/nemotron-3-ultra-550b-a55b:free',
    'nvidia/nemotron-3-super-120b-a12b:free',
    'google/gemma-4-31b-it:free',
    'thinkingmachines/inkling:free',
    'poolside/laguna-s-2.1:free',
    'google/gemma-4-26b-a4b-it:free',
    'nvidia/nemotron-3.5-lightning:free',
    'thinkingmachines/inkling-small:free',
    'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
    'nvidia/nemotron-3-nano-30b-a3b:free',
    'dots-studio/dots-3-note-preview:free',
    'cohere/north-mini-code:free',
    'poolside/laguna-xs-2.1:free',
    'liquid/lfm-2.5-2.6b:free'
  ], 'fallback chain = intelligence ranking (best first)');
  eq(AI.DEFAULT_MODEL, 'stealth/ox-alpha', 'default model is top-ranked');

  /* hard stop on 401 (bad key) — no pointless retries */
  {
    let calls = 0;
    AI._setFetch(async () => { calls++; return { ok: false, status: 401 }; });
    let err = null;
    try { await AI.chat([{ role: 'user', content: 'x' }]); } catch (e) { err = e; }
    ok(err && /HTTP 401/.test(err.message), '401 surfaces as error');
    eq(calls, 1, '401 stops the chain immediately');
  }

  /* ---------------- extractJson ---------------- */

  eq(AI.extractJson('We need to reply with exactly "OK". No — wait, output:\n{"a":1}'),
    { a: 1 }, 'extractJson skips reasoning preamble');
  eq(AI.extractJson('```json\n{"a":{"b":"brace } inside"}}\n```'),
    { a: { b: 'brace } inside' } }, 'extractJson handles fences + braces in strings');
  eq(AI.extractJson('no json here'), null, 'extractJson null on absence');

  /* ---------------- parseEvent merge + schema sanity ---------------- */

  {
    AI._setFetch(async () => okResponse(
      'Sure! Here is the event:\n{"title":"Dentist","date":"2026-08-28","start":840,"end":900,' +
      '"recur":{"freq":"WEEKLY","interval":2,"byday":["we","FR"]},"location":"Dr White",' +
      '"notes":"bring x-ray","bogus":{"x":1},"date":"2026-13-99"}'
    ));
    const p = await AI.parseEvent('dentist thing', CTX);
    eq(p.title, 'Dentist', 'merge: title from AI');
    eq(p.location, 'Dr White', 'merge: location from AI');
    eq(p.recur, { freq: 'W', interval: 2, byday: ['WE', 'FR'] },
      'merge: WEEKLY→W mapped, byday uppercased/deduped, junk dropped');
    ok(p.ai === true && p.ok && typeof p.summary === 'string' && p.summary.length > 0,
      'merge: ai flag + recomputed summary');
    // duplicate "date" key: last wins in JSON.parse → invalid date rejected…
    // (JSON.parse keeps the LAST occurrence: "2026-13-99") → falls back to base date
    eq(p.date, CTX.today, 'merge: invalid AI date falls back to local parse');
  }
  {
    AI._setFetch(async () => okResponse(
      '{"title":"","start":9999,"allDay":true,"end":-5}'
    ));
    const base = NLP.parse('Lunch with Sam tomorrow 12:30pm for 1h', CTX);
    const p = await AI.parseEvent('Lunch with Sam tomorrow 12:30pm for 1h', CTX);
    eq(p.allDay, true, 'merge: valid allDay accepted');
    eq(p.start, null, 'merge: allDay forces times to null');
    ok(p.title !== '' && p.date === base.date && p.summary.length > 0,
      'merge: empty title/junk start rejected, baseline preserved');
  }
  {
    // malformed JSON → throws; caller keeps local result
    AI._setFetch(async () => okResponse('I cannot do that.'));
    let err = null;
    try { await AI.parseEvent('coffee tuesday 9am', CTX); } catch (e) { err = e; }
    ok(err && /no JSON/.test(err.message), 'parseEvent throws when no JSON found');
  }

  /* prompt context sanity: system message carries today + schema */
  {
    let sysMsg = '';
    AI._setFetch(async (url, init) => {
      const body = JSON.parse(init.body);
      sysMsg = body.messages[0].content;
      return okResponse('{"title":"T"}');
    });
    await AI.parseEvent('x', CTX);
    ok(sysMsg.includes('2026-08-21') && sysMsg.includes('Friday') && sysMsg.includes('YYYY-MM-DD'),
      'prompt embeds today + weekday + schema');
  }

  /* settings round-trip */
  {
    AI.setModel(AI.ALLOWED['GLM 5.2 (free)']);
    eq(AI.selectedModel(), AI.ALLOWED['GLM 5.2 (free)'], 'model selection persists');
    AI.setModel('openai/gpt-4o');
    eq(AI.selectedModel(), AI.ALLOWED['GLM 5.2 (free)'], 'disallowed selection ignored');
    AI.setKey('');
    ok(!AI.isEnabled(), 'clearing key disables AI');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);

})().catch(e => { console.error(e); process.exit(1); });

function okResponse(content) {
  return {
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content } }] })
  };
}
