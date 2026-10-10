'use strict';
/* ------------------------------------------------------------------ *
 * AI — optional cloud assistance for quick-add, behind a provider
 * abstraction. Solstice is local-first: the DEFAULT and only always-on
 * path is the offline rule-based parser (js/nlp.js).
 *
 * Modes
 *   local     100% offline. No network calls, ever. (default)
 *   openrouter / gemini / mistral — explicitly enabled by the user.
 *
 * Privacy contract
 *   - Cloud mode transmits ONLY the user's quick-add sentence plus a
 *     tiny context header (today's date). No calendar contents, no
 *     events, no settings.
 *   - Exactly ONE model receives each request. There is no automatic
 *     rotation across providers or models; failures surface as a toast
 *     and Solstice falls back to offline parsing.
 *   - API keys live only in localStorage ('solstice.aikey.<provider>')
 *     or a gitignored js/aikey.local.json. Never committed, never sent
 *     anywhere except the chosen provider's endpoint.
 * ------------------------------------------------------------------ */
const AI = (() => {

  /* ---------------- provider registry ---------------- */

  const PROVIDERS = {
    none: { id: 'none', name: 'Local (offline)', cloud: false },
    local: { id: 'local', name: 'Local (offline)', cloud: false },
    openrouter: {
      id: 'openrouter', name: 'OpenRouter', cloud: true,
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      auth: key => ({ 'Authorization': 'Bearer ' + key }),
      /* Real, currently-served IDs verified against the live OpenRouter model
         catalog (https://openrouter.ai/api/v1/models) at the time of this
         change. The previous list referenced models that do not exist (e.g.
         'stealth/ox-alpha'), so any user who enabled cloud parsing hit a 400
         on their first request and silently fell back to the offline parser,
         never knowing cloud assist was broken. The default is a fast, low-cost
         reasoning model suited to this client's structured-parse/slot-search
         workload. NOTE: provider model availability is time-bounded; refresh
         against the catalog URL if a default ever 404s. */
      models: [
        'deepseek/deepseek-v4.1-flash',
        'anthropic/claude-sonnet-5.5',
        'google/gemini-3.8-flash',
        'mistralai/mistral-large-4-0',
        'openai/gpt-6-astra'
      ],
      defaultModel: 'deepseek/deepseek-v4.1-flash'
    },
    gemini: {
      id: 'gemini', name: 'Google Gemini', cloud: true,
      endpoint: model => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      models: ['gemini-2.0-flash', 'gemini-2.5-flash'],
      defaultModel: 'gemini-2.0-flash'
    },
    mistral: {
      id: 'mistral', name: 'Mistral', cloud: true,
      endpoint: 'https://api.mistral.ai/v1/chat/completions',
      models: ['mistral-small-latest', 'mistral-medium-latest'],
      defaultModel: 'mistral-small-latest'
    }
  };

  const MODE_STORE = 'solstice.aimode';
  const MODEL_STORE = 'solstice.aimodel';
  const LEGACY_KEY_STORE = 'solstice.aikey';
  const keyStore = p => 'solstice.aikey.' + p;
  let localKeyCache = undefined; // probed once from gitignored json file

  const lsGet = k => {
    try { return typeof localStorage !== 'undefined' ? localStorage.getItem(k) : null; }
    catch (e) { return null; }
  };
  const lsSet = (k, v) => {
    try { if (typeof localStorage !== 'undefined') v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) { /* private mode */ }
  };

  /* one-time migration of the pre-abstraction single key */
  function migrateLegacyKey() {
    if (lsGet('solstice.aimigrated')) return;
    const legacy = lsGet(LEGACY_KEY_STORE);
    if (legacy) lsSet(keyStore('openrouter'), legacy);
    lsSet(MODE_STORE, legacy ? 'openrouter' : 'local'); // preserve intent, now visible
    lsSet('solstice.aimigrated', '1');
  }
  migrateLegacyKey();

  /* ---------------- mode / keys ---------------- */


  function getMode() {
    const m = lsGet(MODE_STORE);
    return (m && PROVIDERS[m]) ? m : 'local';
  }
  function setMode(m) { if (PROVIDERS[m]) lsSet(MODE_STORE, m); }

  function getKey(pid) {
    const p = pid || getMode();
    if (!PROVIDERS[p] || !PROVIDERS[p].cloud) return null;
    return lsGet(keyStore(p)) || (p === getMode() ? localKeyCache : null) || null;
  }
  const setKey = (pid, k) => {
    if (!PROVIDERS[pid] || !PROVIDERS[pid].cloud) return;
    lsSet(keyStore(pid), (k || '').trim() || null);
  };

  /* fetch js/aikey.local.json once (gitignored dev convenience:
     {"provider":"openrouter","model":"…","key":"sk-or-…"} — all optional) */
  async function probeLocalKey() {
    if (localKeyCache !== undefined || typeof fetch !== 'function') return;
    try {
      const r = await fetch('js/aikey.local.json', { cache: 'no-store' });
      if (!r.ok) { localKeyCache = null; return; }
      const j = await r.json();
      localKeyCache = typeof j.key === 'string' && j.key.startsWith('sk-or-') ? j.key : null;
      if (j.provider && PROVIDERS[j.provider] && PROVIDERS[j.provider].cloud) setMode(j.provider);
      if (j.model && isAllowedModel(getMode(), j.model)) setModel(getMode(), j.model);
    } catch (e) { localKeyCache = null; }
  }

  function getModel(pid) {
    const p = pid || getMode();
    const prov = PROVIDERS[p];
    if (!prov || !prov.cloud) return null;
    const m = lsGet(MODEL_STORE + '.' + p);
    return (m && prov.models.includes(m)) ? m : prov.defaultModel;
  }
  const setModel = (pid, m) => {
    const prov = PROVIDERS[pid];
    if (prov && prov.cloud && prov.models.includes(m)) lsSet(MODEL_STORE + '.' + pid, m);
  };
  const isAllowedModel = (pid, m) =>
    !!(PROVIDERS[pid] && PROVIDERS[pid].models.includes(m));

  const isEnabled = () => {
    const m = getMode();
    return PROVIDERS[m].cloud && !!getKey(m);
  };

  /* Human-readable privacy line for Settings / docs. */
  function describeTransmission() {
    const m = getMode();
    if (!PROVIDERS[m].cloud) {
      return 'Local mode: 100% offline rule-based parsing. Nothing ever leaves this device.';
    }
    return `Cloud mode: your quick-add sentence plus today's date are sent to ` +
      `${PROVIDERS[m].name} (${getModel(m)}) over HTTPS. Your calendar, events and ` +
      `settings stay on this device. Your API key is stored only in this browser.`;
  }

  /* injectable for tests */
  let _fetch = (typeof fetch === 'function') ? fetch.bind(globalThis) : null;

  /* One completion via the ACTIVE provider's ACTIVE model.
     No fallback chain, no rotation: failures throw so callers can
     degrade to the offline parser. */
  async function chat(messages, opts = {}) {
    const pid = getMode();
    const prov = PROVIDERS[pid];
    if (!prov.cloud) throw new Error('ai: cloud mode not enabled');
    const key = getKey(pid);
    if (!key) throw new Error('ai: no key');
    const model = isAllowedModel(pid, opts.model) ? opts.model : getModel(pid);
    if (!_fetch) throw new Error('ai: no fetch');
    const timeoutMs = opts.timeoutMs ?? 20000;
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
      ? AbortSignal.timeout(timeoutMs) : undefined;

    let url = prov.endpoint, headers = { 'Content-Type': 'application/json' }, body;
    if (pid === 'gemini') {
      headers['x-goog-api-key'] = key;
      body = JSON.stringify({
        contents: messages.map(m2 => ({ role: m2.role === 'assistant' ? 'model' : 'user', parts: [{ text: m2.content }] })),
        generationConfig: { temperature: opts.temperature ?? 0, maxOutputTokens: opts.maxTokens ?? 400 }
      });
    } else {
      if (pid === 'openrouter') {
        headers['Authorization'] = 'Bearer ' + key;
        headers['HTTP-Referer'] = 'https://solstice.local';
        headers['X-Title'] = 'Solstice Calendar';
      } else { // mistral (OpenAI-compatible)
        headers['Authorization'] = 'Bearer ' + key;
      }
      body = JSON.stringify({ model, messages, max_tokens: opts.maxTokens ?? 400, temperature: opts.temperature ?? 0 });
    }
    void url; url = typeof url === 'function' ? url(model) : url;

    const res = await _fetch(url, { method: 'POST', headers, body, signal });
    if (!res.ok) throw new Error(`ai: HTTP ${res.status} (${prov.name})`);
    const j = await res.json();
    const content = extractContent(pid, j);
    if (!content.trim()) throw new Error('ai: empty response');
    return content;
  }

  function extractContent(pid, j) {
    if (pid === 'gemini') {
      const cands = j.candidates && j.candidates[0];
      const parts = cands && cands.content && cands.content.parts;
      return parts ? parts.map(p => p.text || '').join('') : '';
    }
    const c = j.choices && j.choices[0] && j.choices[0].message;
    return ((c && (c.content || '')) + ' ' + ((c && c.reasoning) || '')).trim();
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

  function validYmd(s) {
    if (typeof s !== 'string' || !YMD.test(s)) return false;
    const d = new Date(s + 'T00:00:00');
    return !isNaN(d.getTime()) && `${d.getFullYear()}-${U.pad2(d.getMonth() + 1)}-${U.pad2(d.getDate())}` === s;
  }

  /* ---------------- intent classification (cloud AI) ---------------- */

  /* Versioned taxonomy — must match Intent.TAXONOMY for consistency. */
  const TAXONOMY = [
    'create-event', 'update-event', 'delete-event',
    'query-calendar', 'find-time', 'plan-work', 'recurring-event',
    'create-task', 'reschedule', 'availability', 'other'
  ];

  /* Confidence threshold: above this, the classified intent is trusted
     and routed to a specialist parser instead of using the local NLP
     result directly. */
  const CONFIDENCE_THRESH = 0.8;

  /* In-memory cache of classify results: textHash -> { intent, confidence }.
     Only high-confidence, non-'other' results are cached. Never persisted,
     never synced — cleared on page reload. */
  const classifyCache = new Map();
  const CACHE_MAX = 64;

  function hashText(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  /* classifyIntent: send the quick-add sentence + today's date to the
     cloud provider. Returns { intent, confidence } or null on any failure.
     Never throws — callers fall back to local parsing on null. */
  async function classifyIntent(text, ctx) {
    if (!AI.isEnabled()) return null;

    const trimmed = text.trim();
    if (!trimmed) return null;

    const key = hashText(trimmed);
    const cached = classifyCache.get(key);
    if (cached) return cached;

    const sys =
      'You classify a single calendar quick-add command into one of these intents:\n' +
      TAXONOMY.join(', ') + '\n' +
      'Context: today is ' + ctx.today + '.\n' +
      'Reply with ONLY a JSON object: {"intent":"<one of the intents>","confidence":<0.0-1.0>}.\n' +
      'Do not pick "other" unless the request is truly unclassifiable or unrelated to calendar/task planning.\n' +
      'If the text only sets a preference with no actionable scheduling, pick "other".';

    try {
      const t0 = Date.now();
      const j = await AI.askJson(sys, trimmed, 300);
      const dt = Date.now() - t0;

      if (!j || typeof j !== 'object') throw new Error('malformed');
      const intent = String(j.intent || '').trim();
      const conf = Number(j.confidence);
      if (!TAXONOMY.includes(intent)) throw new Error('bad taxonomy node');
      if (!Number.isFinite(conf) || conf < 0 || conf > 1) throw new Error('bad confidence');

      const result = { intent, confidence: Math.round(conf * 1000) / 1000 };

      /* Safe caching: only cache above-threshold, non-'other' results */
      if (result.confidence >= CONFIDENCE_THRESH && result.intent !== 'other') {
        classifyCache.set(key, result);
        if (classifyCache.size > CACHE_MAX) {
          const firstKey = classifyCache.keys().next().value;
          classifyCache.delete(firstKey);
        }
      }

      recordClassification(result.intent, result.confidence, dt, false);
      return result;
    } catch (e) {
      /* Malformed response, timeout, network error → fall back silently */
      recordClassification('other', 0, 0, true);
      return null;
    }
  }

  /* ---------------- telemetry (on-device only) ---------------- */

  const metrics = {
    classifyCalls: 0,
    parseFailures: 0,
    expensiveCalls: 0,
    totalLatencyMs: 0,
    samples: []
  };

  const EXPENSIVE_MODEL_PAT = /gpt-4|o1|o3|claude-3-opus|gemini-1\.5-pro|large/i;

  function recordClassification(intent, confidence, latencyMs, failed) {
    metrics.classifyCalls++;
    if (failed) metrics.parseFailures++;
    metrics.totalLatencyMs += latencyMs;
    /* Track if the active model name looks expensive */
    try {
      const m = AI.getMode();
      if (m && m !== 'local') {
        const mdl = AI.getModel(m);
        if (mdl && EXPENSIVE_MODEL_PAT.test(mdl)) metrics.expensiveCalls++;
      }
    } catch (e) { /* noop */ }
    /* Store samples for accuracy computation (text-hash, intent, confidence, actual) */
    if (intent !== 'other' || failed) {
      metrics.samples.push({ intent, confidence, failed });
      if (metrics.samples.length > 1000) metrics.samples.shift();
    }
  }

  /* Record ground truth: was the classified intent actually correct?
     Called by the UI after user accepts/rejects a cloud-proposed change. */
  function recordGroundTruth(text, classifiedIntent, accepted) {
    const key = hashText(text.trim());
    const idx = metrics.samples.findIndex(s => s.key === key);
    if (idx >= 0) {
      metrics.samples[idx].accepted = accepted;
    } else {
      metrics.samples.push({ key, intent: classifiedIntent, accepted });
      if (metrics.samples.length > 1000) metrics.samples.shift();
    }
  }

  function telemetry() {
    const calls = metrics.classifyCalls;
    const avgLatency = calls > 0 ? Math.round(metrics.totalLatencyMs / calls) : 0;
    const falseRouteRate = calls > 0 ? Math.round((metrics.parseFailures / calls) * 10000) / 100 : 0;
    const expensiveRate = calls > 0 ? Math.round((metrics.expensiveCalls / calls) * 10000) / 100 : 0;
    /* Accuracy: among samples with ground truth, fraction accepted */
    const withTruth = metrics.samples.filter(s => 'accepted' in s);
    const accuracy = withTruth.length > 0
      ? Math.round((withTruth.filter(s => s.accepted).length / withTruth.length) * 10000) / 100
      : null;
    return {
      classifyCalls: calls,
      parseFailures: metrics.parseFailures,
      falseRouteRate,
      expensiveModelRate: expensiveRate,
      avgLatencyMs: avgLatency,
      cacheSize: classifyCache.size,
      accuracyRate: accuracy
    };
  }

  function resetTelemetry() {
    metrics.classifyCalls = 0;
    metrics.parseFailures = 0;
    metrics.expensiveCalls = 0;
    metrics.totalLatencyMs = 0;
    metrics.samples = [];
    classifyCache.clear();
  }

  function clearClassifyCache() {
    classifyCache.clear();
  }

  /* validate one field of an AI payload against our schema */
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

  /* shared: run prompt through active provider → parsed JSON | throws */
  async function askJson(sys, user, maxTokens) {
    if (getMode() === 'local') throw new Error('ai: cloud mode not enabled');
    const raw = await chat([
      { role: 'system', content: sys },
      { role: 'user', content: user }
    ], { maxTokens: maxTokens || 700 });
    const j = extractJson(raw);
    if (!j) throw new Error('ai: no JSON in response');
    return j;
  }

  const viaLabel = () => `${getMode()}:${getModel(getMode())}`;

  /* AI-enhanced EVENT parse. Local baseline merged with validated AI fields.
     Same shape as NLP.parse (+ .ai, .via), or throws when unavailable. */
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
    const j = await askJson(sys, text, 700);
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
    merged.via = viaLabel();
    return merged;
  }

  /* AI TASK parse: same merge-over-baseline strategy. */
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
    const j = await askJson(sys, text, 700);
    const merged = { title: text.trim(), estimatedDuration: 60, priority: 'med', energyLevel: 'medium' };
    if (typeof j.title === 'string' && j.title.trim()) merged.title = j.title.trim();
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
    merged.via = viaLabel();
    return merged;
  }

  return {
    PROVIDERS,
    getMode, setMode,
    getKey, setKey, isEnabled,
    getModel, setModel, isAllowedModel,
    cloudModels: pid => (PROVIDERS[pid || getMode()] && PROVIDERS[pid || getMode()].models) || [],
    describeTransmission, viaLabel,
    askJson,
    chat, parseEvent, parseTask, extractJson,
    classifyIntent,
    telemetry, resetTelemetry, clearClassifyCache,
    recordGroundTruth,
    TAXONOMY,
    CONFIDENCE_THRESH,
    _setFetch: f => { _fetch = f; },
    _probeLocalKey: probeLocalKey, _migrate: migrateLegacyKey
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["AI"] = AI; }
