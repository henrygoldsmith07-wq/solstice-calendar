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
      models: [
        'stealth/ox-alpha',
        'z-ai/glm-5.2:free',
        'nvidia/nemotron-3-ultra-550b-a55b:free',
        'nvidia/nemotron-3-super-120b-a12b:free',
        'google/gemma-4-31b-it:free',
        'liquid/lfm-2.5-2.6b:free'
      ],
      defaultModel: 'stealth/ox-alpha'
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

  const cloudIds = () => Object.keys(PROVIDERS).filter(p => PROVIDERS[p].cloud);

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
    return !isNaN(d) && `${d.getFullYear()}-${U.pad2(d.getMonth() + 1)}-${U.pad2(d.getDate())}` === s;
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
    _setFetch: f => { _fetch = f; },
    _probeLocalKey: probeLocalKey, _migrate: migrateLegacyKey
  };
})();

if (typeof globalThis !== 'undefined') globalThis.AI = AI;
