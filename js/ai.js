'use strict';
/* ------------------------------------------------------------------ *
 * AI — OpenRouter-powered natural-language quick-add ("CalendarAI").
 *
 * Security model:
 *   - The API key lives ONLY in localStorage ('solstice.aikey') or an
 *     optional gitignored local file (js/aikey.local.json → {"key":…}).
 *     It is never committed and never sent anywhere except OpenRouter.
 *   - Model requests are restricted to the user-approved allowlist
 *     below; anything else is rejected before a network call.
 *   - Every AI path degrades silently to the offline NLP parser.
 * ------------------------------------------------------------------ */
const AI = (() => {

  /* user-approved models (display name → OpenRouter id) */
  const ALLOWED = {
    'Ox Alpha': 'stealth/ox-alpha',
    'Dots3-Note Preview (free)': 'dots-studio/dots-3-note-preview:free',
    'LFM2.5-2.6B (free)': 'liquid/lfm-2.5-2.6b:free',
    'Nemotron 3.5 Lightning (free)': 'nvidia/nemotron-3.5-lightning:free',
    'Inkling Small (free)': 'thinkingmachines/inkling-small:free',
    'S2.1 Pro Free (free)': null,
    'Laguna S 2.1 (free)': 'poolside/laguna-s-2.1:free',
    'Laguna XS 2.1 (free)': 'poolside/laguna-xs-2.1:free',
    'Inkling (free)': 'thinkingmachines/inkling:free',
    'North Mini Code (free)': 'cohere/north-mini-code:free',
    'GLM 5.2 (free)': 'z-ai/glm-5.2:free',
    'Gemma 4 26B A4B (free)': 'google/gemma-4-26b-a4b-it:free',
    'Gemma 4 31B (free)': 'google/gemma-4-31b-it:free',
    'Nemotron 3 Ultra (free)': 'nvidia/nemotron-3-ultra-550b-a55b:free',
    'Nemotron 3 Nano Omni (free)': 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
    'Nemotron 3 Nano 30B A3B (free)': 'nvidia/nemotron-3-nano-30b-a3b:free',
    'Nemotron Nano 12B 2 VL (free)': null,
    'Nemotron Nano 9B V2 (free)': null,
    'Nemotron 3 Super (free)': 'nvidia/nemotron-3-super-120b-a12b:free'
  };
  /* Chat-capable subset ranked by intelligence (best first).
     Verified live: ox-alpha answers correctly and isn't bound by the
     free-pool daily quota; free variants below rotate when their shared
     50/day allowance is exhausted. Non-chat models (embeddings, rerank,
     TTS, safety) and unresolvable ids are excluded from the chain. */
  const CHAT_FALLBACKS = [
    ALLOWED['Ox Alpha'],                              // stealth frontier preview
    ALLOWED['GLM 5.2 (free)'],                        // Z.ai flagship line
    ALLOWED['Nemotron 3 Ultra (free)'],               // 550B MoE flagship
    ALLOWED['Nemotron 3 Super (free)'],               // 120B mid-flagship
    ALLOWED['Gemma 4 31B (free)'],                    // dense 31B generalist
    ALLOWED['Inkling (free)'],                        // Thinking Machines full
    ALLOWED['Laguna S 2.1 (free)'],                   // Poolside S-tier
    ALLOWED['Gemma 4 26B A4B (free)'],                // small-active MoE
    ALLOWED['Nemotron 3.5 Lightning (free)'],         // speed-distilled
    ALLOWED['Inkling Small (free)'],
    ALLOWED['Nemotron 3 Nano Omni (free)'],           // reasoning-trained nano
    ALLOWED['Nemotron 3 Nano 30B A3B (free)'],
    ALLOWED['Dots3-Note Preview (free)'],             // niche preview
    ALLOWED['North Mini Code (free)'],                // mini code model
    ALLOWED['Laguna XS 2.1 (free)'],
    ALLOWED['LFM2.5-2.6B (free)']                     // edge-size
  ];
  const DEFAULT_MODEL = CHAT_FALLBACKS[0];

  const KEY_STORE = 'solstice.aikey';
  const MODEL_STORE = 'solstice.aimodel';
  let localKeyCache = undefined; // probed once from gitignored json file

  const lsGet = k => {
    try { return typeof localStorage !== 'undefined' ? localStorage.getItem(k) : null; }
    catch (e) { return null; }
  };
  const lsSet = (k, v) => {
    try { if (typeof localStorage !== 'undefined') v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) { /* private mode */ }
  };

  function getKey() {
    return lsGet(KEY_STORE) || localKeyCache || null;
  }

  /* fetch js/aikey.local.json once (gitignored dev convenience) */
  async function probeLocalKey() {
    if (localKeyCache !== undefined || typeof fetch !== 'function') return;
    try {
      const r = await fetch('js/aikey.local.json', { cache: 'no-store' });
      if (!r.ok) { localKeyCache = null; return; }
      const j = await r.json();
      localKeyCache = typeof j.key === 'string' && j.key.startsWith('sk-or-') ? j.key : null;
    } catch (e) { localKeyCache = null; }
  }

  const setKey = k => lsSet(KEY_STORE, (k || '').trim() || null);
  const isAllowed = id => !!id && Object.values(ALLOWED).includes(id);
  const selectedModel = () => {
    const m = lsGet(MODEL_STORE);
    return isAllowed(m) ? m : DEFAULT_MODEL;
  };
  const setModel = id => { if (isAllowed(id)) lsSet(MODEL_STORE, id); };
  const isEnabled = () => !!getKey();
  const chatModels = () => CHAT_FALLBACKS.filter(Boolean);

  /* injectable for tests */
  let _fetch = (typeof fetch === 'function') ? fetch.bind(globalThis) : null;

  /* One completion. Walks the intelligence-ranked chain; only a bad
     key (401) aborts everything else — per-model failures skip ahead. */
  async function chat(messages, opts = {}) {
    const key = getKey();
    if (!key) throw new Error('ai: no key');
    const wanted = isAllowed(opts.model) ? opts.model : selectedModel();
    const chain = [...new Set([wanted, ...chatFallbacks(wanted)])];
    const timeoutMs = opts.timeoutMs ?? 20000;
    let lastErr = new Error('ai: no attempt');
    for (const model of chain) {
      try {
        if (!_fetch) throw new Error('ai: no fetch');
        const res = await _fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer ' + key,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://solstice.local',
            'X-Title': 'Solstice Calendar'
          },
          body: JSON.stringify({ model, messages, max_tokens: opts.maxTokens ?? 400, temperature: opts.temperature ?? 0 }),
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined
        });
        if (!res.ok) {
          const e = new Error('ai: HTTP ' + res.status);
          if (res.status === 401) { e.fatal = true; throw e; }  // bad key → stop everything
          lastErr = e;                                          // 429/5xx quota/upstream, or
          continue;                                             // per-model block (402/403/404) → next model
        }
        const j = await res.json();
        const c = j.choices && j.choices[0] && j.choices[0].message;
        const content = ((c && (c.content || '')) + ' ' + ((c && c.reasoning) || '')).trim();
        if (!content) { lastErr = new Error('ai: empty response'); continue; }
        return content;
      } catch (e) { lastErr = e; if (e && e.fatal) break; }
    }
    throw lastErr;
  }
  function chatFallbacks(wanted) {
    return CHAT_FALLBACKS.filter(m => m !== wanted);
  }

  /* first balanced JSON object in arbitrary text (reasoning models
     often prepend chain-of-thought or wrap in fences) */
  function extractJson(text) {
    const s = String(text);
    let depth = 0, start = -1, inStr = false, esc = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') { if (depth === 0) start = i; depth++; }
      else if (ch === '}') {
        depth--;
        if (depth === 0 && start >= 0) {
          try { return JSON.parse(s.slice(start, i + 1)); } catch (e) { start = -1; }
        }
      }
    }
    return null;
  }

  const YMD = /^\d{4}-\d{2}-\d{2}$/;

  /* real calendar-date check (regex alone accepts 2026-13-99) */
  function validYmd(s) {
    if (typeof s !== 'string' || !YMD.test(s)) return false;
    const d = new Date(s + 'T00:00:00');
    return !isNaN(d) && `${d.getFullYear()}-${U.pad2(d.getMonth() + 1)}-${U.pad2(d.getDate())}` === s;
  }

  /* validate one field of the AI payload against our schema */
  function saneField(k, v) {
    switch (k) {
      case 'title': case 'location': case 'notes':
        return typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : undefined;
      case 'date': case 'enddate':
        return validYmd(v) ? v : undefined;
      case 'start': case 'end':
        return Number.isInteger(v) && v >= 0 && v <= 1439 ? v : undefined;
      case 'allDay':
        return typeof v === 'boolean' ? v : undefined;
      case 'recur': {
        if (!v || typeof v !== 'object') return undefined;
        const freq = { DAILY: 'D', WEEKLY: 'W', MONTHLY: 'M', YEARLY: 'Y' }[v.freq] ||
                     ({ D: 'D', W: 'W', M: 'M', Y: 'Y' })[v.freq];
        if (!freq) return undefined;
        const out = {
          freq,
          interval: Number.isInteger(v.interval) && v.interval > 0 && v.interval <= 99 ? v.interval : 1
        };
        if (Array.isArray(v.byday)) {
          const days = [...new Set(v.byday)]
            .map(d => String(d).slice(0, 2).toUpperCase())
            .filter(d => ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'].includes(d));
          if (days.length) out.byday = days;
        }
        if (Number.isInteger(v.count) && v.count > 0 && v.count <= 999) out.count = v.count;
        if (validYmd(v.until)) out.until = v.until;
        return out;
      }
      default: return undefined;
    }
  }

  /* AI-enhanced parse: local NLP result as baseline, AI fields merged on top.
     Resolves to the same shape as NLP.parse (+ .ai = true), or throws when
     the AI layer is unavailable — callers fall back to `base`. */
  async function parseEvent(text, ctx) {
    const base = NLP.parse(text, ctx);
    const dow = U.DOWS[new Date(ctx.today + 'T00:00').getDay()];
    const sys =
      'You convert one line of natural language into a single calendar event as JSON.\n' +
      'Context: today is ' + ctx.today + ' (' + dow + '). Reply with ONLY a JSON object, no prose.\n' +
      'Schema (omit a key entirely when not derivable, use null never):\n' +
      '{"title":"string", "date":"YYYY-MM-DD", "enddate":"YYYY-MM-DD|omit", ' +
      '"start":<minutes 0-1439>, "end":<minutes>, "allDay":<bool>, ' +
      '"recur":{"freq":"DAILY|WEEKLY|MONTHLY|YEARLY","interval":int,"byday":["MO"...],"count":int,"until":"YYYY-MM-DD"|omit}, ' +
      '"location":"string", "notes":"string"}\n' +
      'Rules: times must honor AM/PM and ranges ("2-3pm" → 840/900); relative days resolve against today; ' +
      'recurring phrases like "every weekday" become recur with byday; keep the title clean (strip dates, times, "every …").';
    const raw = await chat([
      { role: 'system', content: sys },
      { role: 'user', content: text }
    ], { maxTokens: 700 }); // reasoning models spend tokens on CoT before the JSON
    const j = extractJson(raw);
    if (!j) throw new Error('ai: no JSON in response');
    const merged = { ...base };
    for (const k of ['title', 'location', 'notes', 'date', 'enddate', 'start', 'end', 'allDay']) {
      const v = saneField(k, j[k]);
      if (v !== undefined) merged[k] = v;
    }
    const recur = saneField('recur', j.recur);
    if (recur) merged.recur = recur;
    if (merged.allDay) { merged.start = null; merged.end = null; }
    else {
      if (merged.start == null && !merged.recur) merged.start = base.start;
      if (merged.end == null && merged.start != null) merged.end = Math.min(1439, merged.start + (ctx.defaultDur || 60));
    }
    if (!merged.date) merged.date = base.date;
    merged.ok = !!merged.title;
    merged.summary = NLP.summarize(merged);
    merged.ai = true;
    return merged;
  }

  /* AI task parse: same merge-over-baseline strategy as parseEvent. */
  async function parseTask(text, ctx) {
    const sys =
      'You convert one line of natural language into a single TASK (something to do, not a fixed appointment) as JSON.\n' +
      'Context: today is ' + ctx.today + '. Reply with ONLY a JSON object, no prose.\n' +
      'Schema (omit keys that are not derivable):\n' +
      '{"title":"string", "project":"string|omit", "deadline":"YYYY-MM-DD|omit", ' +
      '"estimatedDuration":<minutes int>, "priority":"high|med|low", "splittable":bool, ' +
      '"minimumBlock":<minutes>, "maximumBlock":<minutes>, "energyLevel":"high|medium|low"}\n' +
      'Rules: "by Friday" → deadline; "2 hours" → 120; study/practice/writing tasks are usually splittable with 25-45 min blocks; ' +
      '"deep work"/"gym" style effort hints map to energyLevel; keep title clean of dates/durations.';
    const raw = await chat([
      { role: 'system', content: sys },
      { role: 'user', content: text }
    ], { maxTokens: 700 });
    const j = extractJson(raw);
    if (!j) throw new Error('ai: no JSON in response');
    const merged = { title: text.trim(), estimatedDuration: 60, priority: 'med', energyLevel: 'medium' };
    const v = k => saneField(k, j[k]);
    if (v('title')) merged.title = j.title.trim();
    if (typeof j.project === 'string' && j.project.trim()) merged.project = j.project.trim().slice(0, 60);
    if (validYmd(j.deadline)) merged.deadline = j.deadline;
    if (Number.isInteger(j.estimatedDuration) && j.estimatedDuration >= 5 && j.estimatedDuration <= 6000) {
      merged.estimatedDuration = j.estimatedDuration;
    }
    if (['high', 'med', 'low'].includes(j.priority)) merged.priority = j.priority;
    if (typeof j.splittable === 'boolean') merged.splittable = j.splittable;
    if (Number.isInteger(j.minimumBlock) && j.minimumBlock >= 5 && j.minimumBlock <= 480) merged.minimumBlock = j.minimumBlock;
    if (Number.isInteger(j.maximumBlock) && j.maximumBlock >= 5 && j.maximumBlock <= 6000) merged.maximumBlock = j.maximumBlock;
    if (['high', 'medium', 'low'].includes(j.energyLevel)) merged.energyLevel = j.energyLevel;
    if (typeof j.notes === 'string' && j.notes.trim()) merged.notes = j.notes.trim().slice(0, 300);
    return merged;
  }

  return {
    ALLOWED, DEFAULT_MODEL,
    getKey, setKey, isEnabled,
    selectedModel, setModel, isAllowed, chatModels,
    chat, parseEvent, parseTask, extractJson,
    _setFetch: f => { _fetch = f; },
    _probeLocalKey: probeLocalKey
  };
})();

if (typeof globalThis !== 'undefined') globalThis.AI = AI;
