'use strict';
/* ------------------------------------------------------------------ *
 * Store — data layer: IndexedDB persistence (via js/idb.js), calendars,
 * events, tasks, recurrence expansion, US holidays, snapshot undo/redo
 * (with durable history in the `history` object store), per-occurrence
 * overrides for recurring events, first-class task blocks.
 *
 * localStorage now holds ONLY tiny UI preferences (solstice.prefs) and
 * AI provider keys (solstice.aikey.*).
 *
 * Event model:
 *   { id, uid, calId, title, location, notes,
 *     date: 'YYYY-MM-DD',            // first day
 *     enddate: 'YYYY-MM-DD' | null,  // last day (null = single day)
 *     start: minutes|null,           // null = all-day
 *     end:   minutes|null,           // end <= start means "spills past midnight"
 *   recur: { freq:'D'|'W'|'M'|'Y', interval, byday:['MO'..,'-1FR'], count,
 *            until:{date}|{utc}|{ymd,min}, bymonth, bymonthday, wkst } | null,
 *     exdates: ['YYYY-MM-DD'],       // deleted occurrences
 *     rdates:  ['YYYY-MM-DD'],       // extra occurrences added to the set
 *     tz:      'Area/City' | unset,  // IANA zone; unset = floating local
 *     overrides: { 'YYYY-MM-DD': {date,start,end,title,...} }, // edited occurrences (keyed by slot)
 *     reminder: minutes|null }
 *
 * Persistence: the working set lives in memory; every transaction diffs
 * it against the last-persisted snapshot and writes only deltas to the
 * matching object stores inside one IndexedDB transaction. Coalesced +
 * fire-and-forget with Store.flush() for tests.
 * ------------------------------------------------------------------ */
const Store = (() => {

  const COLORS = [
    { n: 'Blue',    h: '#4263eb' }, { n: 'Teal',   h: '#0c8599' },
    { n: 'Green',   h: '#2f9e44' }, { n: 'Lime',   h: '#66a80f' },
    { n: 'Amber',   h: '#f08c00' }, { n: 'Orange', h: '#e8590c' },
    { n: 'Red',     h: '#c92a2a' }, { n: 'Pink',   h: '#e64980' },
    { n: 'Purple',  h: '#ae3ec9' }, { n: 'Violet', h: '#5f3dc4' },
    { n: 'Cyan',    h: '#1098ad' }, { n: 'Graphite', h: '#5c6773' }
  ];

  const HOLIDAY_CAL = { id: 'holidays', name: 'Holidays (US)', color: '#7a5195', visible: true, system: true };
  const TASKS_CAL = { id: 'tasks', name: 'Tasks', color: '#7048e8', visible: true, system: true };

  const DEFAULT_SETTINGS = {
    theme: 'system', weekStart: 0, time24: false, defaultDur: 60,
    hourH: 48, defaultView: 'week', showWeekNum: false, holidays: true,
    tasks: true, taskWindowStart: 8 * 60, taskWindowEnd: 21 * 60,
    dailyCapMinutes: 240, breakAfterMinutes: 90, breakMinutes: 15,
    displayTz: '', secondaryTz: '',
    holidayLocales: ['us'],
    onboardingDone: false,
    firstRunDone: false,
    /* §29 How Solstice repairs your plan.
     *  manual     — recommend only; the user reviews and chooses
     *  assisted   — propose a repair and ask for approval (the safe default)
     *  automatic  — apply the smallest safe repair itself, undoable
     * Recovery never mutates on its own regardless; this only gates whether a
     * proposed change is handed back or applied automatically. */
    repairAutonomy: 'assisted'
  };

  /** @type {any} */
  let db = null;               // { events, tasks, cals, settings, subs }
  let prefs = {};              // tiny UI prefs → localStorage solstice.prefs
  let firedReminders = new Set();
  /** @type {any} */
  let driver = null;           // IDB driver (idb | ls fallback)
  const undoStack = [];
  const redoStack = [];
  const listeners = [];
  const persistenceListeners = [];

  /* ---- first-class persistence state (durability contract) ----
     saved    : every change is durably committed; baseline is current
     saving   : an IndexedDB write is in flight
     unsaved  : there are changes in memory that have not yet committed
     error    : a write failed; the rows + history are RETAINED and will be
                retried with bounded exponential backoff. Nothing is dropped. */
  let persistenceState = 'saved';
  let persistenceError = null;
  let persistDirty = false;     // something is waiting to be written
  let persistRunning = false;   // the write loop is active
  let persistAttempt = 0;       // consecutive failed attempts (resets on success)
  let lastLabel = null;         // label for the history entry the next cycle writes
  let retryWakeup = null;       // resolves the current backoff sleep early
  let retryDelayOverride = null;
  const RETRY_BASE_MS = 300, RETRY_MAX_MS = 15000;

  function onChange(fn) { listeners.push(fn); }
  function onPersistenceChange(fn) { persistenceListeners.push(fn); }
  function notify() { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } }
  function notifyPersistence() {
    for (const fn of persistenceListeners) { try { fn(persistenceStatus()); } catch (e) { console.error(e); } }
  }

  /* ---------------- persistence ---------------- */

  function seed() {
    const cals = [
      { id: U.uid(), name: 'Personal', color: '#4263eb', visible: true },
      { id: U.uid(), name: 'Work',     color: '#e8590c', visible: true },
      { id: U.uid(), name: 'Family',   color: '#2f9e44', visible: true }
    ];
    return { events: [], tasks: [], cals, settings: { ...DEFAULT_SETTINGS } };
  }

  /* ---- prefs (localStorage: tiny UI preferences only) ---- */

  function loadPrefs() {
    try { return JSON.parse(localStorage.getItem(IDB.PREFS_KEY) || '{}') || {}; }
    catch (e) { return {}; }
  }
  function savePrefs() {
    try { localStorage.setItem(IDB.PREFS_KEY, JSON.stringify(prefs)); } catch (e) { /* noop */ }
  }

  /* ---- hydration ---- */

  /* §24 corrupted-data quarantine: detect → isolate → preserve valid data →
     report. Quarantined rows are SKIPPED (never written back, never wiped);
     the report is exposed via Store.integrityReport() so the UI/export path
     can tell the user exactly what was isolated and why. */
  const integrity = [];
  function quarantine(store, key, reason) {
    integrity.push({ store, key: key == null ? null : String(key), reason: String(reason || 'unparseable row'), at: Date.now() });
  }
  function integrityReport() { return { quarantined: integrity.slice() }; }

  /* Loads every row from the driver into memory. Used by init() AND by the
     §6 multi-tab rebase path, so a clean tab can adopt newer committed state
     without a full page reload. */
  async function hydrate() {
    const [ev, tk, ca, st, sb, rm, oc, pr] = await Promise.all(
      ['events', 'tasks', 'calendars', 'settings', 'scheduleBlocks', 'reminders', 'analytics', 'predictions']
        .map(s2 => driver.getAll(s2)));

    const blocksByTask = new Map();
    for (const b of sb) {
      if (!b || typeof b.taskId !== 'string' || !Number.isFinite(+b.i)) {
        quarantine('scheduleBlocks', b && (b.taskId + '|' + b.i), 'missing/garbage key fields');
        continue;
      }
      if (!blocksByTask.has(b.taskId)) blocksByTask.set(b.taskId, []);
      blocksByTask.get(b.taskId).push(b);
    }
    const subs = await driver.getAll('subscriptions');
    const syncRows = await driver.getAll('syncState');
    db = {
      events: [],
      tasks: [],
      cals: ca.length ? ca : seed().cals,
      outcomes: Array.isArray(oc) ? oc : [],
      predictions: Array.isArray(pr) ? pr.filter(p => p && p.id != null) : [],
      settings: {},
      subs: Array.isArray(subs) ? subs : [],
      syncState: {}
    };
    /* §24: hydrate row-by-row with quarantine — one malformed row must never
       crash boot, and must never trigger a database wipe. Bad rows are
       isolated and reported; every valid row loads normally. */
    for (const e of ev) {
      try {
        if (!e || typeof e.id !== 'string') { quarantine('events', e && e.id, 'missing id'); continue; }
        normalize(e);
        db.events.push(e);
      } catch (err2) { quarantine('events', e && e.id, err2 && err2.message); }
    }
    for (const row of tk) {
      try {
        if (!row || typeof row.id !== 'string') { quarantine('tasks', row && row.id, 'missing id'); continue; }
        const blocks = (blocksByTask.get(row.id) || [])
          .sort((a, b) => a.i - b.i)
          .map(b => {
            const blk = { date: b.date, start: b.start, end: b.end, done: !!b.done };
            // carry learning / session fields so a reload keeps history intact
            if (b.hour0 != null) blk.hour0 = b.hour0;
            if (b.reason) blk.reason = b.reason;
            if (b.moved) blk.moved = true;
            if (b.startedAt != null) blk.startedAt = b.startedAt;
            if (b.active) blk.active = true;
            if (b.runStart != null) blk.runStart = b.runStart;
            if (b.accruedMs != null) blk.accruedMs = b.accruedMs;
            if (b.pausedAt != null) blk.pausedAt = b.pausedAt;
            if (b.skipReason) blk.skipReason = b.skipReason;
            if (b.origin) blk.origin = b.origin;
            if (b.actualMin != null) blk.actualMin = b.actualMin;
            return blk;
          });
        db.tasks.push({ ...row, blocks });
      } catch (err2) { quarantine('tasks', row && row.id, err2 && err2.message); }
    }
    for (const row of st) {
      if (!row || row.key == null) continue;
      if (row.key === 'meta' || row.key === 'legacyImported') continue;
      db.settings[row.key] = row.value;
    }
    for (const row of syncRows) {
      if (!row || row.key == null) { quarantine('syncState', row && row.key, 'missing key'); continue; }
      db.syncState[row.key] = row.value;
    }
    prefs = loadPrefs();
    db.settings = { ...DEFAULT_SETTINGS, ...db.settings, ...prefs };
    if (!Array.isArray(db.events)) db.events = [];
    if (!Array.isArray(db.tasks)) db.tasks = [];
    firedReminders = new Set(rm.map(r => r.id));

    /* §7: a persisted ACTIVE run belongs to whichever tab is still alive and
       running it. Probe the other tabs; contested runs are banked as paused
       here (no phantom timers in tabs that did not start them), uncontested
       runs (same-tab reload) keep running. */
    const activeKeys = [];
    for (const t2 of db.tasks) (t2.blocks || []).forEach((b2, i2) => {
      if (b2.active && b2.runStart != null) activeKeys.push(t2.id + '|' + i2);
    });
    let contested = new Set();
    if (activeKeys.length) {
      // claims already learned via broadcast count immediately — the probe is
      // only for races the channel has not delivered yet
      for (const k of activeKeys) if (remoteRuns.has(k)) contested.add(k);
      if (contested.size < activeKeys.length) {
        const probed = await probeSessionOwnership(activeKeys);
        for (const k of probed) contested.add(k);
      }
    }
    if (contested.size) {
      const now = Date.now();
      for (const t2 of db.tasks) (t2.blocks || []).forEach((b2, i2) => {
        if (b2.active && b2.runStart != null && contested.has(t2.id + '|' + i2)) {
          b2.accruedMs = (b2.accruedMs || 0) + Math.max(0, now - b2.runStart);
          b2.active = false; b2.runStart = null; b2.pausedAt = now;
        }
      });
    }

    snapshotPersisted();
    /* Baseline equals the freshly hydrated memory, so the store starts in the
       `saved` state. Any mutation afterwards diffs against this snapshot and is
       retried until a real IndexedDB commit succeeds. */
    persistDirty = false;
    setState('saved');
    if (contested.size) save('Session banked from another tab');
    notify();
  }

  async function init() {
    driver = await IDB.init();
    try { knownRev = (await driver.getMeta()).rev || 0; } catch (e) { knownRev = 0; }
    initCrossTab();
    await hydrate();
  }

  /* ---------------- §6/§7 cross-tab coordination ---------------- */

  const tabId = 'tab-' + Math.random().toString(36).slice(2, 10);
  let knownRev = null;          // last revision this tab committed or adopted
  let staleDetected = false;    // a newer commit exists that this tab has not adopted
  /** @type {any} */
  let bc = null;
  const sessionListeners = [];
  const remoteRuns = new Map(); // blockKey -> owning tabId (live execution sessions)
  const remoteRunSeen = new Map(); // blockKey -> last heartbeat ts (claim liveness)
  const CLAIM_HEARTBEAT_MS = 10000;
  const CLAIM_TTL_MS = 30000;   // a claim older than this = owner crashed → reclaimable
  /* Test-only override for the liveness sweep. Production keeps the 30s TTL /
     10s heartbeat above; a crashed tab is genuinely only detectable after the
     real lease elapses. Tests that need to observe expiry inject a short
     interval instead of sleeping through half a minute of wall clock. */
  let claimTtlOverride = null;
  let claimSweepOverride = null;
  let holidayModuleMissing = false;   // one-shot warning, not a per-call log storm
  /** @type {any} */
  let hbIntervalHandle = null;   // live claim-liveness sweep, re-armed by test hooks

  /* Overrides are read with ?? not ||: a caller asking for a 0ms lease (expire
     immediately) must not silently get the 30s production TTL back, because 0
     is falsy. Non-finite/negative values are rejected rather than trusted — a
     negative TTL would expire every live claim on the next tick. */
  function effectiveTtl() {
    if (claimTtlOverride == null) return CLAIM_TTL_MS;
    const n = Number(claimTtlOverride);
    if (!Number.isFinite(n) || n < 0)
      throw new RangeError('Store._claims: ttlMs must be a finite number >= 0');
    return n;
  }
  function effectiveSweep() {
    if (claimSweepOverride == null) return CLAIM_HEARTBEAT_MS;
    const n = Number(claimSweepOverride);
    if (!Number.isFinite(n) || n <= 0)
      throw new RangeError('Store._claims: sweepMs must be a finite number > 0');
    return n;
  }

  /* Drop claims whose owner stopped heartbeating. Extracted from initCrossTab
     so the test hook can re-arm it at an injected cadence; production keeps the
     30s TTL / 10s sweep constants above. */
  function startClaimSweep() {
    const hbIv = setInterval(() => {
      const now = Date.now();
      const ttl = effectiveTtl();
      for (const [k, seen] of [...remoteRunSeen.entries()]) {
        if (now - seen > ttl) {
          remoteRuns.delete(k);
          remoteRunSeen.delete(k);
          for (const fn of sessionListeners) { try { fn({ kind: 'claim-expired', key: k }); } catch (err2) { console.error(err2); } }
        }
      }
      // heartbeat our own active runs so other tabs keep trusting our claims
      for (const t2 of db.tasks) (t2.blocks || []).forEach((b2, i2) => {
        if (b2.active && b2.runStart != null) bcPost({ type: 'session', kind: 'heartbeat', key: t2.id + '|' + i2, owner: tabId });
      });
    }, effectiveSweep());
    if (hbIv.unref) hbIv.unref();
    hbIntervalHandle = hbIv;
  }

  function bcPost(msg) { try { if (bc) bc.postMessage(msg); } catch (e) { /* channel closed */ } }

  function onSessionEvent(fn) { sessionListeners.push(fn); }

  function hasActiveLocalRun() {
    for (const t of db.tasks) for (const b of (t.blocks || []))
      if (b.active && b.runStart != null) return true;
    return false;
  }

  /* Adopt newer committed state from another tab. Only safe when this tab is
     clean; a dirty tab never silently rebases (and its writes will be
     rejected as stale by the revision check instead). */
  async function maybeRebase(remoteRev) {
    if (remoteRev != null && knownRev != null && remoteRev <= knownRev) return;
    if (remoteRev != null) {
      knownRev = Math.max(knownRev || 0, remoteRev);
    } else {
      // user/test-driven rebase: adopt whatever revision is actually on disk
      try { knownRev = (await driver.getMeta()).rev || 0; } catch (e) { /* keep current */ }
    }
    if (persistDirty || persistRunning || hasActiveLocalRun()) {
      staleDetected = true;
      notifyPersistence();
      return;                   // stop and warn — no silent overwrite either way
    }
    staleDetected = false;
    await hydrate();
    undoStack.length = 0; redoStack.length = 0; // snapshots reference pre-rebase state
    notify();
  }

  /* §7: ask every live tab whether it holds one of the given block sessions.
     Returns the subset held elsewhere — the calling tab must NOT adopt those
     as running timers. Resolves quickly (≤70ms) even with no responders. */
  function probeSessionOwnership(keys) {
    return new Promise(res => {
      if (!bc) { res(new Set()); return; }
      const found = new Set();
      const probeTag = ++probeSeq;
      const onMsg = e => {
        const m = e && e.data;
        if (m && m.type === 'session' && m.kind === 'held' && m.tag === probeTag && m.owner !== tabId) {
          for (const k of (m.keys || [])) found.add(k);
        }
      };
      bc.addEventListener('message', onMsg);
      bcPost({ type: 'session', kind: 'probe', keys, tag: probeTag, owner: tabId });
      setTimeout(() => { try { bc.removeEventListener("message", onMsg); } catch (e2) { /* closed */ } res(found); }, 250);
    });
  }

  function heldSessionKeys() {
    const keys = new Set();
    for (const k of remoteRuns.keys()) keys.add(k);
    for (const t2 of db.tasks) (t2.blocks || []).forEach((b2, i2) => {
      if (b2.active && b2.runStart != null) keys.add(t2.id + '|' + i2);
    });
    return [...keys];
  }

  let probeSeq = 0;

  function initCrossTab() {
    try { bc = new BroadcastChannel('solstice-sync'); } catch (e) { bc = null; }
    if (!bc) return;
    bc.onmessage = e => {
      const m = e && e.data;
      if (!m) return;
      if (m.type === 'commit' && typeof m.rev === 'number') {
        maybeRebase(m.rev).catch(err2 => console.error('rebase failed', err2));
      } else if (m.type === 'session') {
        if (m.kind === 'probe') {
          const mine = (m.keys || []).filter(k => heldSessionKeys().includes(k));
          if (mine.length) bcPost({ type: 'session', kind: 'held', keys: mine, tag: m.tag, owner: tabId });
        } else if (m.kind === 'heartbeat') {
          /* owner liveness (§7): refresh the claim's timestamp */
          if (m.owner !== tabId && remoteRuns.has(m.key)) {
            remoteRuns.set(m.key, m.owner);
            remoteRunSeen.set(m.key, Date.now());
          }
        } else if (m.kind === 'start' && m.owner !== tabId) {
          remoteRuns.set(m.key, m.owner);
          remoteRunSeen.set(m.key, Date.now());
          // single-owner rule: lowest tabId wins; a losing local run banks its time
          const [tid, idxStr] = String(m.key).split('|');
          const idx = Number(idxStr);
          const t = findTask(tid); const b = t && t.blocks[idx];
          if (b && b.active && m.owner < tabId) {
            pauseBlock(tid, idx);
            for (const fn of sessionListeners) { try { fn({ kind: 'conflict-yield', key: m.key }); } catch (err2) { console.error(err2); } }
          }
          for (const fn of sessionListeners) { try { fn({ kind: 'remote-start', key: m.key, owner: m.owner }); } catch (err2) { console.error(err2); } }
        } else if (m.kind === 'stop') {
          remoteRuns.delete(m.key);
          remoteRunSeen.delete(m.key);
          for (const fn of sessionListeners) { try { fn({ kind: 'remote-stop', key: m.key }); } catch (err2) { console.error(err2); } }
          // a remote pause/finish/close changes live state without necessarily
          // leaving a fresh commit behind (e.g. pagehide release): adopt it
          maybeRebase(null).catch(err2 => console.error('rebase after stop', err2));
        }
      }
    };
    /* owner liveness: a crashed tab stops heartbeating, so its claim expires
       and the block can be reclaimed instead of being locked forever. */
    startClaimSweep();

    /* §7: releasing on close — other tabs reclaim a closed tab's running
       block INSTANTLY instead of waiting out the claim TTL. (The elapsed
       time up to the last heartbeat stays banked via runStart on disk.) */
    const releaseClaimsOnExit = () => {
      try {
        for (const t2 of db.tasks) (t2.blocks || []).forEach((b2, i2) => {
          if (b2.active && b2.runStart != null) bcPost({ type: 'session', kind: 'stop', key: t2.id + '|' + i2 });
        });
      } catch (e) { /* db gone — nothing to release */ }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', releaseClaimsOnExit);
      window.addEventListener('beforeunload', releaseClaimsOnExit);
    }
  }

  /* ---- diff-based delta writer ---- */

  const PERSIST_STORES = [
    ['events', 'id'], ['tasks', 'id'], ['calendars', 'id'],
    ['settings', 'key'], ['reminders', 'id'],
    ['scheduleBlocks', 'taskId|i'], ['history', 'seq'],
    ['subscriptions', 'id'], ['analytics', 'id'], ['predictions', 'id'], ['syncState', 'key']
  ];

  function rowsOf(store) {
    switch (store) {
      case 'events': return db.events;
      case 'tasks': return db.tasks.map(({ blocks, ...rest }) => rest); // blocks live in scheduleBlocks
      case 'calendars': return db.cals;
      case 'reminders': return [...firedReminders].map(id => ({ id }));
      case 'scheduleBlocks': {
        const rows = [];
        for (const t of db.tasks) (t.blocks || []).forEach((b, i) => {
          const row = { taskId: t.id, i, date: b.date, start: b.start, end: b.end, done: !!b.done };
          if (b.hour0 != null) row.hour0 = b.hour0;
          if (b.reason) row.reason = b.reason;
          if (b.moved) row.moved = true;
          if (b.startedAt != null) row.startedAt = b.startedAt;
          if (b.active) row.active = true;
          if (b.runStart != null) row.runStart = b.runStart;
          if (b.accruedMs != null) row.accruedMs = b.accruedMs;
          if (b.pausedAt != null) row.pausedAt = b.pausedAt;
          if (b.skipReason) row.skipReason = b.skipReason;
          if (b.origin) row.origin = b.origin;
          if (b.actualMin != null) row.actualMin = b.actualMin;
          rows.push(row);
        });
        return rows;
      }
      case 'subscriptions': return db.subs || [];
      case 'analytics': return db.outcomes || [];
      case 'predictions': return db.predictions || [];
      case 'syncState':
        return Object.entries(db.syncState || {}).map(([key, value]) => ({ key, value }));
      case 'settings':
        return Object.entries(db.settings)
          .filter(([k]) => !IDB.UI_PREF_KEYS.includes(k))
          .map(([key, value]) => ({ key, value }));
      default: return [];
    }
  }
  const rowKey = (store, row) => store === 'scheduleBlocks'
    ? row.taskId + '|' + row.i
    : store === 'history' ? String(row.seq)
    : String(row[store === 'settings' || store === 'syncState' ? 'key' : 'id']);

/** @type {Map<string,Map<string,string>>} */
  let persisted = new Map(PERSIST_STORES.map(([s]) => [s, new Map()]));
  function snapshotPersisted() {
    persisted = new Map();
    for (const [s] of PERSIST_STORES) {
      const m = new Map();
      for (const r of s === 'history' ? [] : rowsOf(s)) m.set(rowKey(s, r), JSON.stringify(r));
      persisted.set(s, m);
    }
  }

  const historyQueue = [];
  let historySeq = 0;

  /* ---- test fault-injection hook: called with the ops of a write cycle;
     throw to make the cycle fail. Persists baseline only on success. ---- */
  let _fault = null;
  async function writeOps(ops) {
    if (_fault) await _fault(ops);
    const newRev = await driver.write(ops, knownRev != null ? knownRev : undefined);
    if (typeof newRev === 'number') knownRev = newRev;
  }

  /* Build the delta for the CURRENT cycle (does not advance the baseline). */
  function buildCycle(label) {
    const ops = [];
    const plan = [];        // [{store, key, json}]  keys we intend to put
    const planDels = [];    // [{store, key}]       keys we intend to delete
    for (const [s] of PERSIST_STORES) {
      if (s === 'history') continue;
      const prev = persisted.get(s) || new Map();
      const cur = new Map();
      const puts = [], dels = [];
      for (const r of rowsOf(s)) {
        const k = rowKey(s, r), j = JSON.stringify(r);
        cur.set(k, j);
        if (prev.get(k) !== j) { puts.push(JSON.parse(j)); plan.push({ store: s, key: k, json: j }); }
      }
      for (const k of prev.keys()) if (!cur.has(k)) { dels.push(k); planDels.push({ store: s, key: k }); }
      if (puts.length || dels.length) ops.push({ store: s, puts, dels });
    }
    const histEntries = label && historyQueue.length ? historyQueue.slice() : [];
    if (histEntries.length) ops.push({ store: 'history', puts: histEntries.map(h => ({ ...h })) });
    return { ops, plan, planDels, histCount: histEntries.length, dirty: ops.length > 0 };
  }

  /* Advance the baseline using the PRE-BUILT plan (re-verified against the
     current rows so a mid-flight edit is not swallowed). */
  function commitCycle(cycle) {
    const touched = new Set();
    for (const p of cycle.plan) touched.add(p.store);
    for (const d of cycle.planDels) touched.add(d.store);
    const current = new Map();   // store -> Map(key -> json) at success time
    for (const s of touched) {
      const m = new Map();
      for (const r of rowsOf(s)) m.set(rowKey(s, r), JSON.stringify(r));
      current.set(s, m);
    }
    for (const { store, key, json } of cycle.plan) {
      const m = persisted.get(store) || new Map();
      if ((current.get(store) || new Map()).get(key) === json) m.set(key, json);
      persisted.set(store, m);
    }
    for (const { store, key } of cycle.planDels) {
      if (!(current.get(store) || new Map()).has(key)) {
        const m = persisted.get(store) || new Map();
        m.delete(key);
        persisted.set(store, m);
      }
    }
    if (cycle.histCount) historyQueue.splice(0, cycle.histCount);
  }

  async function sleepBackoff() {
    const delay = (retryDelayOverride != null)
      ? retryDelayOverride
      : Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, persistAttempt - 1));
    await new Promise(res => { retryWakeup = res; setTimeout(res, delay); });
    retryWakeup = null;
  }

  async function runLoop() {
    if (persistRunning || !driver) return;
    persistRunning = true;
    try {
      for (;;) {
        const cycle = buildCycle(lastLabel);
        lastLabel = null;
        if (!cycle.dirty) {
          persistDirty = false;
          setState('saved');
          resolveFlush();
          break;
        }
        setState('saving');
        try {
          await writeOps(cycle.ops);
          commitCycle(cycle);
          persistAttempt = 0;
          persistenceError = null;
          staleDetected = false;
          bcPost({ type: 'commit', rev: knownRev });   // §6: other tabs rebase now
        } catch (e) {
          persistAttempt++;
          persistenceError = e;
          if (e && e.code === 'stale-rev') {
            /* §6: this tab drifted behind a newer commit. Do NOT retry and do
               NOT overwrite — surface the staleness and wait for the user. */
            staleDetected = true;
            persistDirty = true;
            setState('error');
            rejectFlush(e);
            break;                  // leave the loop; state stays retained
          }
          persistDirty = true;
          setState('error');
          rejectFlush(e);            // truthful: caller can await this
          await sleepBackoff();       // retain rows, retry safely in background
        }
      }
    } finally {
      persistRunning = false;
      /* A save() may have landed after we cleared dirty but before the loop
         exited; keep the loop honest by draining anything that arrived late.
         A stale tab must NOT spin-retry — it waits for rebase/reload. */
      if (persistDirty && !staleDetected && !persistRunning && driver) runLoop();
    }
  }

  /* ---- public persistence surface (§1, §4) ---- */

  /** @type {Array<{res:Function, rej:Function}>} */
  let flushWaiters = [];
  function setState(s) {
    if (persistenceState !== s) { persistenceState = s; notifyPersistence(); }
  }
  function persistenceStatus() {
    return { state: persistenceState, attempts: persistAttempt,
      error: persistenceError ? String(persistenceError) : null,
      stale: staleDetected, tabId,
      unsaved: !!persistDirty, busy: persistRunning };
  }
  function resolveFlush() {
    const waiters = flushWaiters; flushWaiters = [];
    for (const w of waiters) w.res();
  }
  function rejectFlush(e) {
    const waiters = flushWaiters; flushWaiters = [];
    for (const w of waiters) w.rej(err(e));
  }
  function err(e) {
    const x = /** @type {any} */ (new Error('Persistence failed: ' + (e && e.message || e)));
    x.name = 'PersistenceError';
    x.code = 'persist-failed';
    x.cause = e;
    return x;
  }
  /* Resolves when the CURRENT in-memory state is durably committed.
     Rejects (with a PersistenceError) the first time a write cannot be
     completed, so a caller can distinguish "memory updated" from
     "durably committed". A rejected flush still leaves every dirty row
     retained for the next flush()/retryPersistence(). */
  function flush() {
    if (!driver) return Promise.reject(err(new Error('no storage driver')));
    if (staleDetected) return Promise.reject(err(persistenceError || new Error('stale revision — reload to pick up the newer state')));
    if (persistenceState === 'saved' && !persistDirty) return Promise.resolve();
    return new Promise((res, rej) => {
      flushWaiters.push({ res, rej });
      persistDirty = true;
      if (persistenceState === 'saved') setState('unsaved');
      runLoop();
    });
  }
  /* Force an immediate retry of a failed write (user clicked "Retry").
     Refuses to retry when the failure is a stale-revision conflict: the only
     safe action there is to rebase/reload, never to overwrite newer data. */
  function retryPersistence() {
    if (staleDetected) return Promise.reject(err(persistenceError || new Error('stale revision — reload to pick up the newer state')));
    if (retryWakeup) retryWakeup();
    if (!persistRunning && driver && (persistDirty || persistenceError)) runLoop();
    return flush();
  }

  /* §6: adopt newer committed state from another tab (used automatically on
     remote commit when clean; exposed for a user-driven rebase). */
  function rebase() { return maybeRebase(null); }

  function save(label) {
    if (!driver) return;
    if (label) lastLabel = label;
    if (label) historyQueue.push({ seq: ++historySeq, ts: Date.now(), label, state: snap() });
    persistDirty = true;
    if (persistenceState === 'saved') setState('unsaved');
    runLoop();
  }

  /* ---------------- accessors ---------------- */

  const events    = () => db.events;
  const tasks     = () => db.tasks;
  const findTask  = id => db.tasks.find(t => t.id === id);
  const cals      = () => db.cals;
  const settings  = () => db.settings;
  const setSetting = (k, v) => {
    if (IDB.UI_PREF_KEYS.includes(k)) {
      prefs[k] = v; savePrefs(); db.settings[k] = v; // mirror for readers
    } else {
      db.settings[k] = v; save();
    }
    notify();
  };

  /* ---- §15 sync metadata (durable, in the syncState store; feeds the
     connector layer's per-remote-item maps, sync cursors and the offline
     mutation queue). Everything here participates in the normal durability
     pipeline (diff → IndexedDB write → revision guard → retry). ---- */
  const getSyncRow  = key => (db.syncState || {})[key];
  const allSyncRows = () => ({ ...(db.syncState || {}) });
  function setSyncRow(key, value) {
    if (!db.syncState) db.syncState = {};
    db.syncState[key] = value;
    save();
    notify();
  }
  function delSyncRow(key) {
    if (db.syncState && key in db.syncState) {
      delete db.syncState[key];
      save();
      notify();
    }
  }

  /* fired reminders (durable, in the reminders store) */
  const getFired = () => firedReminders;
  function markFired(id) {    if (firedReminders.has(id)) return;
    firedReminders.add(id);
    save();
  }
  const findEvent = id => db.events.find(e => e.id === id);
  const calById   = id => (id === 'holidays') ? HOLIDAY_CAL : (id === 'tasks') ? TASKS_CAL : db.cals.find(c => c.id === id);
  const allCals   = () => [...db.cals, HOLIDAY_CAL, TASKS_CAL];
  const visibleCalIds = () => {
    const ids = new Set(db.cals.filter(c => c.visible).map(c => c.id));
    if (db.settings.holidays) ids.add('holidays');
    if (db.settings.tasks !== false) ids.add('tasks');
    return ids;
  };
  const getData = () => JSON.parse(JSON.stringify({
    events: db.events, tasks: db.tasks, cals: db.cals, settings: db.settings,
    outcomes: db.outcomes || [], predictions: db.predictions || [], subs: db.subs || []
  }));

  /* ---------------- undo / redo (snapshot per user action) ---------------- */

  const snap = () => JSON.stringify({
    events: db.events, tasks: db.tasks, cals: db.cals, settings: db.settings,
    outcomes: db.outcomes || [], predictions: db.predictions || [], subs: db.subs || []
  });
  let txDepth = 0;
  function tx(label, fn) {
    /* Nested transactions must collapse into the outer user action; otherwise
       event operations inside applyChanges create multiple undo entries and
       one "undo" only rolls back half of the visible change. */
    if (txDepth > 0) return fn();
    txDepth++;
    const undoState = snap();
    let result;
    try {
      result = fn();
    } finally {
      txDepth--;
      const redoState = snap();
      if (undoState !== redoState) {
        undoStack.push({ label, undoState, redoState });
        if (undoStack.length > 80) undoStack.shift();
        redoStack.length = 0;
      }
      save(label);
      notify();
    }
    return result;
  }
  function undo() {
    const entry = undoStack.pop();
    if (!entry) return null;
    const restore = JSON.parse(entry.undoState);
    db.events = restore.events;
    db.tasks = restore.tasks || [];
    db.cals = restore.cals;
    db.settings = { ...DEFAULT_SETTINGS, ...(restore.settings || {}) };
    db.outcomes = restore.outcomes || [];
    db.predictions = restore.predictions || [];
    db.subs = restore.subs || [];
    redoStack.push(entry);
    save();
    notify();
    return entry.label;
  }
  function redo() {
    const entry = redoStack.pop();
    if (!entry) return null;
    const restore = JSON.parse(entry.redoState);
    db.events = restore.events;
    db.tasks = restore.tasks || [];
    db.cals = restore.cals;
    db.settings = { ...DEFAULT_SETTINGS, ...(restore.settings || {}) };
    db.outcomes = restore.outcomes || [];
    db.predictions = restore.predictions || [];
    db.subs = restore.subs || [];
    undoStack.push(entry);
    save();
    notify();
    return entry.label;
  }
  const canUndo = () => undoStack.length > 0;
  const canRedo = () => redoStack.length > 0;
  const lastUndoLabel = () => (undoStack.length ? undoStack[undoStack.length - 1].label : null);

  /* ---------------- calendar CRUD ---------------- */

  function addCal(name, color) {
    let created;
    tx('Calendar added', () => {
      created = { id: U.uid(), name, color, visible: true };
      db.cals.push(created);
    });
    return created;
  }
  function updateCal(id, patch) {
    tx('Calendar updated', () => {
      const c = db.cals.find(c => c.id === id);
      if (c && !c.readOnly && !c.system) Object.assign(c, patch);
    });
  }
  function setCalVisible(id, visible) { // visibility is a preference, not undoable
    if (id === 'holidays') { db.settings.holidays = visible; }
    else if (id === 'tasks') { db.settings.tasks = visible; }
    else { const c = db.cals.find(c => c.id === id); if (c) c.visible = visible; }
    save();
    notify();
  }
  function deleteCal(id) {
    tx('Calendar deleted', () => {
      const cal = db.cals.find(c => c.id === id);
      if (!cal || cal.readOnly || cal.system) return;
      const writable = db.cals.filter(c => !c.readOnly && !c.system);
      if (writable.length <= 1) return; // always keep one visible destination for local events
      db.cals = db.cals.filter(c => c.id !== id);
      db.events = db.events.filter(e => e.calId !== id);
    });
  }

  /* ---------------- event CRUD ---------------- */

  function normalize(ev) {
    ev.title = (ev.title || '').trim();
    ev.location = ev.location || '';
    ev.notes = ev.notes || '';
    if (!TZ.isValidZone(ev.tz)) delete ev.tz; // '' / undefined = floating local
    ev.exdates = [...new Set((ev.exdates || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
    ev.rdates = [...new Set((ev.rdates || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
    ev.overrides = ev.overrides || {};
    if (ev.start == null) {
      ev.end = null;
      if (!ev.enddate || ev.enddate < ev.date) ev.enddate = null;
    } else {
      if (ev.end == null) ev.end = ev.start + 60;
      if (ev.end <= ev.start) { // spills past midnight — needs a following enddate
        if (!ev.enddate || ev.enddate <= ev.date) ev.enddate = U.addDays(ev.date, 1);
      } else if (!ev.enddate || ev.enddate < ev.date) {
        ev.enddate = null;
      }
    }
    if (ev.recur) {
      const r = ev.recur;
      r.interval = Math.max(1, parseInt(r.interval, 10) || 1);
      if (!['D', 'W', 'M', 'Y'].includes(r.freq)) { ev.recur = null; }
      else {
        if (Array.isArray(r.byday)) {
          r.byday = r.byday.filter(b => /^[+-]?\d{0,2}(SU|MO|TU|WE|TH|FR|SA)$/i.test(String(b).trim()))
            .map(b => String(b).trim().toUpperCase());
          if (!r.byday.length) delete r.byday;
        }
        for (const k of ['bymonthday']) {
          if (Array.isArray(r[k])) {
            r[k] = r[k].filter(n => Number.isFinite(n) && n !== 0 && Math.abs(n) <= 31);
            if (!r[k].length) delete r[k];
          }
        }
        if (Array.isArray(r.bymonth)) {
          r.bymonth = r.bymonth.filter(n => n >= 1 && n <= 12);
          if (!r.bymonth.length) delete r.bymonth;
        }
        if (r.until != null) {
          // accept legacy 'YYYY-MM-DD' strings → { date }
          if (typeof r.until === 'string') r.until = /^\d{4}-\d{2}-\d{2}$/.test(r.until)
            ? { date: r.until } : Recur.parse('FREQ=DAILY;UNTIL=' + r.until)?.until || undefined;
        }
        if (r.until == null) delete r.until;
        if (!(r.count = parseInt(r.count, 10) || 0)) delete r.count;
        if (r.wkst && !/^(SU|MO|TU|WE|TH|FR|SA)$/.test(r.wkst)) delete r.wkst;
      }
    }
    return ev;
  }

  /* strictly monotonic stamp: two edits can never share an 'updated' value,
     which the sync layer uses to detect local edits vs adopted remote ones */
  let _lastStamp = 0;
  function stamp() { const n = Date.now(); _lastStamp = n > _lastStamp ? n : _lastStamp + 1; return _lastStamp; }

  function addEvent(ev) {
    ev.id = ev.id || U.uid();
    ev.uid = ev.uid || ev.id;
    ev.created = ev.created || Date.now();
    ev.updated = stamp();
    normalize(ev);
    tx('Event created', () => { db.events.push(ev); });
    return ev;
  }

  function updateEvent(id, patch) {
    tx('Event updated', () => {
      const ev = db.events.find(e => e.id === id);
      if (ev) { Object.assign(ev, patch, { updated: stamp() }); normalize(ev); }
    });
  }

  function replaceEvent(ev) { // full-object replace (keeps identity)
    tx('Event updated', () => {
      const i = db.events.findIndex(e => e.id === ev.id);
      ev.updated = Date.now();
      normalize(ev);
      if (i >= 0) db.events[i] = ev; else db.events.push(ev);
    });
  }

  function removeEvent(id) {
    tx('Event deleted', () => { db.events = db.events.filter(e => e.id !== id); });
  }

  /* delete / edit scope helpers for recurring events */

  function addException(id, date) {
    tx('Occurrence deleted', () => {
      const ev = db.events.find(e => e.id === id);
      if (ev && !ev.exdates.includes(date)) {
        ev.exdates.push(date);
        ev.exdates.sort();
        ev.updated = stamp();
      }
    });
  }

  /* Replace a single occurrence of a recurring series.
     patch: { date, start, end, title, location, notes, reminder } — any subset. */
  function addOverride(id, slotDate, patch) {
    tx('Occurrence updated', () => {
      const ev = db.events.find(e => e.id === id);
      if (!ev) return;
      ev.overrides = ev.overrides || {};
      ev.overrides[slotDate] = { ...(ev.overrides[slotDate] || {}), ...patch };
      if (Object.keys(ev.overrides[slotDate]).length === 0) delete ev.overrides[slotDate];
      ev.updated = stamp();
    });
  }

  /* Cut a series at `date` (first occurrence of the tail): base keeps only
     occurrences before `date`; returns the new tail event. */
  function splitAt(id, date) {
    const ev = db.events.find(e => e.id === id);
    if (!ev || !ev.recur) return null;
    const tail = JSON.parse(JSON.stringify(ev));
    const originalCount = Number.isFinite(+tail.recur.count) ? +tail.recur.count : null;
    const beforeDate = U.addDays(date, -1);
    const generatedBefore = originalCount != null
      ? Recur.expand(tail.recur, ev.date, ev.date, beforeDate, {
          tz: TZ.zoneOf(ev), startMin: ev.start
        }).length
      : 0;
    if (originalCount != null && generatedBefore >= originalCount) return null;

    tail.id = U.uid(); tail.uid = U.uid();
    tail.date = date;
    tail.created = Date.now();
    // weekly-with-byday anchored so `date` isn't a listed day → add its dow
    if (ev.recur.freq === 'W' && ev.recur.byday && ev.recur.byday.length) {
      const d = U.BYDAY[U.dowOf(date)];
      const plain = tail.recur.byday.filter(b => !/[+-]?\d/.test(b.slice(0, -2)));
      if (!plain.includes(d)) tail.recur.byday = [...tail.recur.byday, d];
    }
    if (originalCount != null) tail.recur.count = Math.max(1, originalCount - generatedBefore);
    tail.enddate = ev.enddate ? U.addDays(tail.date, U.diffDays(ev.date, ev.enddate)) : null;
    tx('Series split', () => {
      // The base uses a structured inclusive boundary. Raw strings are only
      // tolerated during legacy normalization, not by the recurrence engine.
      ev.recur.until = { date: beforeDate };
      if (ev.recur.count != null) delete ev.recur.count;
      ev.updated = stamp();
      tail.updated = stamp();

      // overrides and exdates on/after the split point move to the tail
      const ovBase = {}, ovTail = {};
      for (const [k, v] of Object.entries(ev.overrides || {})) {
        (k >= date ? ovTail : ovBase)[k] = v;
      }
      ev.overrides = ovBase;
      tail.overrides = ovTail;
      const exBase = [], exTail = [];
      for (const k of ev.exdates || []) ((k >= date ? exTail : exBase).push(k));
      ev.exdates = exBase;
      tail.exdates = exTail;
      ev.updated = stamp();
      tail.updated = stamp();
      db.events.push(tail);
    });
    return tail;
  }

  const YMD = /^\d{4}-\d{2}-\d{2}$/;

  /* Restore one imported event into a valid, renderable row.
     Returns null when the row is unsalvageable (no usable date), in which case
     the caller quarantines it: a row we cannot place must be REPORTED, not
     stored-but-invisible. */
  function restoreEvent(raw, cals) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const ev = { ...raw };
    if (!YMD.test(String(ev.date || ''))) return null;   // unplaceable -> quarantine
    if (!ev.id) ev.id = U.uid();
    if (!ev.uid) ev.uid = ev.id;
    /* A row whose calId no longer exists would be filtered out of every normal
       expand() — stored, but invisible in week/month views, which is exactly
       the silent loss this path is being hardened against. Attach it to a real
       visible calendar instead of inventing an id no calendar carries. */
    if (!ev.calId || !(cals || []).some(c => c.id === ev.calId)) ev.calId = defaultCalId(cals);
    ev.created = ev.created || Date.now();
    ev.updated = ev.updated || ev.created;
    return normalize(ev);
  }

  /* first visible calendar, else the first calendar, else '' (no calendars) */
  function defaultCalId(cals) {
    const list = cals || [];
    const vis = list.find(c => c.visible !== false);
    return (vis || list[0] || {}).id || '';
  }

  function restoreTask(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const t = { ...raw };
    if (!t.id) t.id = U.uid();
    if (!t.uid) t.uid = t.id;
    return normalizeTask(t);
  }

  /* Replace the whole dataset (backup restore).

     Imported rows are normalised rather than trusted verbatim. A restore is the
     one path where arbitrary/external JSON enters the store, and a row missing
     `id` or `date` is otherwise stored but never rendered and never exported —
     silent data loss in a local-first app that has no other copy. Salvageable
     rows are normalised into valid, visible events; unsalvageable ones are
     quarantined and surfaced through integrityReport() exactly like corrupted
     at-rest rows (§24), so nothing disappears without a trace. */
  function replaceData(data) {
    const src = (data && typeof data === 'object') ? data : {};
    const inEvents = Array.isArray(src.events) ? src.events : [];
    const inTasks = Array.isArray(src.tasks) ? src.tasks : [];
    /* Resolve the calendar set BEFORE normalising rows: a restored event whose
       calId no longer exists must be re-attached to one of the calendars this
       restore is actually installing, not to whatever happened to be loaded. */
    const nextCals = Array.isArray(src.cals) && src.cals.length ? src.cals : seed().cals;
    const keptEvents = [], keptTasks = [];
    let dropped = 0;
    for (const raw of inEvents) {
      const ev = restoreEvent(raw, nextCals);
      if (ev) keptEvents.push(ev);
      else { dropped++; quarantine('events', (raw && raw.id) || null, 'unrestorable event row (missing/invalid date) on restore'); }
    }
    for (const raw of inTasks) {
      const t = restoreTask(raw);
      if (t) keptTasks.push(t);
      else { dropped++; quarantine('tasks', (raw && raw.id) || null, 'unrestorable task row on restore'); }
    }
    tx('Data restored', () => {
      db.events = keptEvents;
      db.tasks = keptTasks;
      db.cals = nextCals;
      db.settings = { ...DEFAULT_SETTINGS, ...(src.settings || {}) };
      db.outcomes = Array.isArray(src.outcomes) ? src.outcomes : [];
      db.predictions = Array.isArray(src.predictions) ? src.predictions : [];
      db.subs = Array.isArray(src.subs) ? src.subs : [];
    });
    return { restored: keptEvents.length + keptTasks.length, quarantined: dropped };
  }

  /* ---------------- tasks ---------------- */

  function normalizeTask(t) {
    t.id = t.id || U.uid();
    t.uid = t.uid || t.id;
    t.title = (t.title || '').trim() || '(untitled task)';
    t.project = (t.project || '').trim();
    t.location = (t.location || '').trim();
    const ymd = s => /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
    t.deadline = ymd(t.deadline);
    t.earliestStart = ymd(t.earliestStart) || null;
    t.estimatedDuration = Math.max(5, parseInt(t.estimatedDuration, 10) || 60);
    if (!['high', 'med', 'low'].includes(t.priority)) t.priority = 'med';
    if (!['high', 'medium', 'low'].includes(t.energyLevel)) t.energyLevel = 'medium';
    t.splittable = t.splittable !== false;
    if (!['protected', 'movable'].includes(t.flexibility)) t.flexibility = 'movable';
    t.minimumBlock = Math.max(5, parseInt(t.minimumBlock, 10) || 25);
    const rawMaximumBlock = parseInt(t.maximumBlock, 10);
    t.maximumBlock = Number.isFinite(rawMaximumBlock) && rawMaximumBlock > 0
      ? Math.max(t.minimumBlock, rawMaximumBlock)
      : Math.max(t.minimumBlock, t.estimatedDuration);
    t.schedulingMode = t.schedulingMode === 'manual' ? 'manual' : 'auto';
    t.dependencies = [...new Set((t.dependencies || []).filter(x => typeof x === 'string'))]
      .filter(x => x !== t.id && !!findTask(x)); // self + unknown ids dropped
    if (Array.isArray(t.preferredTimes)) {
      t.preferredTimes = t.preferredTimes
        .filter(p => p && Number.isFinite(+p.f) && Number.isFinite(+p.t) && +p.t > +p.f)
        .map(p => ({ f: Math.round(+p.f), t: Math.round(+p.t) }));
      if (!t.preferredTimes.length) delete t.preferredTimes;
    } else if (t.preferredTimes != null) {
      delete t.preferredTimes;
    }
    t.blocks = (t.blocks || []).filter(b => b && ymd(b.date) &&
      Number.isFinite(+b.start) && Number.isFinite(+b.end) && +b.end > +b.start)
      .map(b => {
        const blk = { date: b.date, start: +b.start, end: +b.end, done: !!b.done };
        if (b.hour0 != null) blk.hour0 = b.hour0;
        if (b.reason) blk.reason = b.reason;
        if (b.moved) blk.moved = true;
        if (b.startedAt != null) blk.startedAt = b.startedAt;
        if (b.active) blk.active = true;
        if (b.runStart != null) blk.runStart = b.runStart;
        if (b.accruedMs != null) blk.accruedMs = b.accruedMs;
        if (b.pausedAt != null) blk.pausedAt = b.pausedAt;
        if (b.skipReason) blk.skipReason = b.skipReason;
        if (b.origin) blk.origin = b.origin;
        if (b.actualMin != null) blk.actualMin = b.actualMin;
        return blk;
      })
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.start - b.start));
    t.completed = !!t.completed;
    t.notes = t.notes || '';
    return t;
  }

  function addTask(t) {
    normalizeTask(t);
    t.createdAt = Date.now();
    t.updatedAt = Date.now();
    tx('Task created', () => { db.tasks.push(t); });
    return t;
  }

  function updateTask(id, patch) {
    tx('Task updated', () => {
      const t = findTask(id);
      if (!t) return;
      Object.assign(t, patch, { updatedAt: Date.now() });
      normalizeTask(t);
    });
  }

  function removeTask(id) {
    const t = findTask(id);
    if (t) (t.blocks || []).forEach((b, i) => {
      if (b.active || remoteRuns.has(id + '|' + i)) bcPost({ type: 'session', kind: 'stop', key: id + '|' + i });
    });
    tx('Task deleted', () => {
      db.tasks = db.tasks.filter(t2 => t2.id !== id);
      // dangling dependencies cleaned lazily by normalize on next edit
    });
  }

  /* Total GENUINE actual minutes across a task's blocks (reports/timers
     only) — never allocation. Returns null if no block has a real actual. */
  function sumGenuineActual(t) {
    let sum = 0, any = false;
    for (const b of (t.blocks || [])) {
      if (Number.isFinite(+b.actualMin) && +b.actualMin > 0) { sum += +b.actualMin; any = true; }
    }
    return any ? sum : null;
  }

  function setTaskCompleted(id, completed, actualMin, source) {
    tx(completed ? 'Task completed' : 'Task reopened', () => {
      const t = findTask(id);
      if (!t) return;
      t.completed = !!completed;
      t.completedAt = completed ? Date.now() : null;
      for (const b of t.blocks || []) b.done = !!completed;
      // planning analytics: record the outcome + settle the backtest
      if (completed) { const oc = recordOutcome(t, actualMin); settleLedger(id, actualMin, source, true, oc); }
    });
  }

  /* One outcome row per completed run of a task — feeds calibration.
     actualMin is only set from a GENUINE signal (user report or the
     Start timer); allocation (placedMin) is recorded separately and is
     never treated as effort. */
  function recordOutcome(t, actualMin) {
    const blocks = (t.blocks || []).map(b => ({
      date: b.date, start: b.start, end: b.end,
      hour0: b.hour0 != null ? b.hour0 : Math.floor(b.start / 60),
      moved: !!b.moved
    }));
    const placedMin = blocks.reduce((n, b) => n + (b.end - b.start), 0);
    const lastPred = [...(db.predictions || [])].reverse()
      .find(p => p.taskId === t.id);
    db.outcomes.push({
      id: 'out:' + t.id + ':' + (t.completedAt || Date.now()),
      taskId: t.id, title: t.title, project: t.project || '',
      plannedMin: t.estimatedDuration || 0,
      placedMin,
      actualMin: actualMin != null ? Math.max(1, Math.round(actualMin)) : null,
      reschedules: t.rescheduleCount || 0,
      deadlineMet: !t.deadline || U.today() <= t.deadline,
      predictedRobustness: lastPred ? lastPred.predictedRobustness : null,
      completedAt: Date.now(),
      completed: true,
      blocks
    });
    return db.outcomes[db.outcomes.length - 1];
  }

  /* Join a completion back to its stored prediction (backtest). Only a
     genuine actual is written; a null actual leaves the row open. */
  function settleLedger(taskId, actualMin, source, completed, outcome) {
    /* §1/§2: with the linked outcome, use the ONE production settlement path
       inside the SAME transaction — outcome persisted and prediction settled
       atomically; a failure aborts both together. */
    if (outcome) {
      const t2 = findTask(taskId);
      settlePredictionForOutcome(outcome, {
        actualMin: actualMin != null ? Math.max(1, Math.round(actualMin)) : null,
        source: source || (actualMin != null ? 'report' : null),
        completed: !!completed,
        reschedules: t2 ? (t2.rescheduleCount || 0) : null,
        deadlineMet: t2 ? (!t2.deadline || U.today() <= t2.deadline) : true,
        overrun: null
      });
      return;
    }
    if (!globalThis.Ledger || !Ledger.settle) return;
    if (actualMin == null) { // no genuine duration yet, but completion is known
      settlePrediction(taskId, { actualMin: null, completed: !!completed, source: source || null });
      return;
    }
    const t = findTask(taskId);
    Ledger.settle(taskId, {
      actualMin, source: source || 'report', completed: !!completed,
      reschedules: t ? (t.rescheduleCount || 0) : null,
      deadlineMet: t ? (!t.deadline || U.today() <= t.deadline) : true
    });
  }

  function toggleTaskBlock(id, idx) {
    return completeBlock(id, idx, null);
  }

  /* ---- execution sessions (genuine elapsed time only) ---------------
     A block accumulates REAL running time across Start → Pause → Resume →
     Finish. `accruedMs` holds completed runs; `runStart` marks an open run.
     Nothing is ever fabricated: without a started session there is no actual.
     runStart/accruedMs persist, so reload / device interruption resumes the
     same session rather than resetting it. */
  function sessionMs(b) {
    const acc = b.accruedMs || 0;
    const open = (b.active && b.runStart != null) ? (Date.now() - b.runStart) : 0;
    return acc + Math.max(0, open);
  }
  function hasTiming(b) {
    return b.startedAt != null || (b.accruedMs || 0) > 0 || (b.active && b.runStart != null);
  }
  function sessionState(id, idx) {
    const t = findTask(id); const b = t && t.blocks[idx];
    if (!b) return null;
    const ms = sessionMs(b);
    return {
      started: hasTiming(b), running: !!b.active, paused: hasTiming(b) && !b.active,
      done: !!b.done, accruedMin: Math.round((b.accruedMs || 0) / 60000),
      totalMin: Math.round(ms / 60000), ms
    };
  }

  /* Start (or first-start) a session. §7: only one tab may own the active
     run for a block — a start while another tab holds the session is refused. */
  function startBlock(id, idx) {
    const t = findTask(id);
    if (!t || !t.blocks[idx]) return null;
    const key = id + '|' + idx;
    const holder = remoteRuns.get(key);
    if (holder && holder !== tabId) {
      for (const fn of sessionListeners) { try { fn({ kind: 'conflict', key, holder }); } catch (e2) { console.error(e2); } }
      return null;
    }
    const b = t.blocks[idx];
    if (b.done || b.active) return null;
    tx('Session started', () => {
      const now = Date.now();
      if (b.startedAt == null) b.startedAt = now;
      b.runStart = now; b.active = true; b.pausedAt = null;
      if (b.accruedMs == null) b.accruedMs = 0;
      b.moved = b.moved || false;
      if (b.hour0 == null) b.hour0 = Math.floor(b.start / 60);
    });
    bcPost({ type: 'session', kind: 'start', key, owner: tabId });
    return { startedAt: b.startedAt, runStart: b.runStart };
  }

  /* Pause an open run, banking its elapsed time. */
  function pauseBlock(id, idx) {
    const t = findTask(id); const b = t && t.blocks[idx];
    if (!b || !b.active || b.runStart == null) return null;
    tx('Session paused', () => {
      b.accruedMs = (b.accruedMs || 0) + (Date.now() - b.runStart);
      b.runStart = null; b.active = false; b.pausedAt = Date.now();
    });
    bcPost({ type: 'session', kind: 'stop', key: id + '|' + idx });
    return { accruedMin: Math.round((b.accruedMs || 0) / 60000) };
  }

  /* Resume a paused session (or start one that has accrued time). */
  function resumeBlock(id, idx) {
    const t = findTask(id); const b = t && t.blocks[idx];
    if (!b || b.done || b.active) return null;
    if (b.startedAt == null) return startBlock(id, idx);
    tx('Session resumed', () => { b.runStart = Date.now(); b.active = true; b.pausedAt = null; });
    bcPost({ type: 'session', kind: 'start', key: id + '|' + idx, owner: tabId });
    return { runStart: b.runStart };
  }

  /* Measured GENUINE elapsed minutes for a session, or null if never started. */
  function measuredMinutes(id, idx) {
    const t = findTask(id);
    const b = t && t.blocks[idx];
    if (!b || !hasTiming(b)) return null;
    return Math.max(1, Math.round(sessionMs(b) / 60000));
  }

  function stopBlock(id, idx, reportMin) {
    const t = findTask(id);
    if (!t || !t.blocks[idx]) return null;
    const b = t.blocks[idx];
    const measured = measuredMinutes(id, idx);
    const actual = reportMin != null ? Math.max(1, Math.round(reportMin))
      : (measured != null ? measured : null);
    const source = reportMin != null ? 'report' : (measured != null ? 'timer' : null);
    return { b, actual, source };
  }

  /* Complete a specific block, optionally with a user-reported actual
     duration. If actualMin > planned duration, the caller can then
     call proposeOverrunRepair() to get cascade move proposals.
     One undoable transaction for the completion itself. */
  function completeBlock(id, idx, actualMin, source) {
    const t = findTask(id);
    if (!t || !t.blocks[idx]) return null;
    const b = t.blocks[idx];
    const nowDone = !b.done;
    const planned = b.end - b.start;
    const measured = (hasTiming(b) && actualMin == null)
      ? Math.max(1, Math.round(sessionMs(b) / 60000)) : null;
    const genuineActual = actualMin != null ? actualMin
      : (b.actualMin != null ? b.actualMin : measured);
    const actual = genuineActual != null ? Math.max(1, Math.round(genuineActual)) : planned;
    const effSource = actualMin != null ? (source || 'report')
      : (measured != null ? 'timer' : (source || null));
    tx(nowDone ? 'Block completed' : 'Block reopened', () => {
      b.done = nowDone;
      if (genuineActual != null) b.actualMin = actual;
      b.active = false; b.runStart = null;   // stop the clock on completion
      if ((t.blocks || []).length && t.blocks.every(x => x.done)) {
        t.completed = true;
        t.completedAt = Date.now();
        const total = sumGenuineActual(t);
        const oc = recordOutcome(t, total);
        settleLedger(id, total, effSource, true, oc);
      } else if (t.completed) {
        t.completed = false; t.completedAt = null;
      }
    });
    bcPost({ type: 'session', kind: 'stop', key: id + '|' + idx }); // §7: no other tab keeps showing a running timer
    return {
      done: nowDone,
      plannedDur: planned,
      actualDur: genuineActual != null ? actual : planned,
      genuineActual: genuineActual != null ? actual : null,
      source: effSource,
      overrun: nowDone ? Math.max(0, (genuineActual != null ? actual : planned) - planned) : 0,
      taskCompleted: t.completed
    };
  }

  /* Skip / abandon a session with an optional reason. Does NOT fabricate an
     actual duration — the block is unscheduled so its minutes return to the
     debt pool for the next plan; the reason is recorded on the task. */
  function skipBlock(id, idx, reason) {
    const t = findTask(id);
    if (!t || !t.blocks[idx]) return null;
    tx('Session skipped', () => {
      t.blocks.splice(idx, 1);
      t.skipReason = (reason || 'skipped');
      t.lastSkippedAt = Date.now();
      if (t.completed && (t.blocks || []).some(b => !b.done)) { t.completed = false; t.completedAt = null; }
      t.updatedAt = Date.now();
    });
    return { skipped: true, reason: t.skipReason };
  }

  /* Self-repair: given that a block overran by `overrun` minutes,
     propose minimal shifts for downstream blocks on the same day.
     Pure — returns changes without mutating anything.
     The initiating block's own resize is included as the first change. */
  function proposeOverrunRepair(taskId, blockIdx, overrun) {
    if (overrun <= 0) return [];
    const t = findTask(taskId);
    if (!t || !t.blocks[blockIdx]) return [];
    const b = t.blocks[blockIdx];
    const newEnd = b.start + overrun + (b.end - b.start);

    /* collect all pending blocks on same date, sorted by start time */
    const dayBlocks = [];
    for (const other of db.tasks) {
      (other.blocks || []).forEach((ob, oidx) => {
        if (ob.done || ob.date !== b.date) return;
        if (other.id === taskId && oidx === blockIdx) return; // skip self
        dayBlocks.push({ taskId: other.id, idx: oidx, title: other.title, date: ob.date,
          start: ob.start, end: ob.end });
      });
    }
    dayBlocks.push({ taskId, idx: blockIdx, title: t.title, date: b.date,
      start: b.start, end: newEnd }); // extended version of self
    dayBlocks.sort((a, b2) => a.start - b2.start);

    /* walk chronologically and push overlapping blocks forward */
    const changes = [];
    let cursor = 0;
    for (const blk of dayBlocks) {
      const st = Math.max(blk.start, cursor);
      if (st > blk.start) {
        changes.push({
          kind: blk.taskId === taskId && blk.idx === blockIdx ? 'resize' : 'move',
          taskId: blk.taskId, idx: blk.idx,
          from: { date: blk.date, start: blk.start, end: blk.end },
          to: { date: blk.date, start: st, end: st + (blk.end - blk.start) },
          label: `${blk.title} · ${U.fmtTimeShort(blk.start)} → ${U.fmtTimeShort(st)}`
        });
      }
      cursor = st + (blk.end - blk.start);
    }
    return changes;
  }

  function moveTaskBlock(id, idx, patch) {
    tx('Block moved', () => {
      const t = findTask(id);
      const b = t && t.blocks[idx];
      if (!b) return;
      const date = /^\d{4}-\d{2}-\d{2}$/.test(patch.date) ? patch.date : b.date;
      const start = Math.max(0, Math.min(1439, parseInt(patch.start, 10)));
      const end = Math.max(start + 5, Math.min(1439, parseInt(patch.end, 10)));
      Object.assign(b, { date, start, end, done: false, moved: true });
      delete b.origin;
      if (b.hour0 == null) b.hour0 = Math.floor(start / 60);
      t.rescheduleCount = (t.rescheduleCount || 0) + 1;
      t.completed = false; t.completedAt = null;
      t.updatedAt = Date.now();
    });
  }

  function removeTaskBlock(id, idx) {
    tx('Block removed', () => {
      const t = findTask(id);
      if (t && t.blocks[idx]) {
        t.blocks.splice(idx, 1);
        if (t.completed && (t.blocks || []).some(b => !b.done)) {
          t.completed = false; t.completedAt = null;
        }
        t.updatedAt = Date.now();
      }
    });
  }

  /* ---- planning core -------------------------------------------------
     computePlan builds the hypothetical schedule WITHOUT writing.
     Flexibility policy:
       protected — done AND future blocks are kept; the engine fills the
                   deficit around them, may extend past scope to deadline
       movable   — pending blocks regenerate fresh every plan
     applyTaskPlan commits a computed plan inside one undoable tx. */

  function keptBlocksForTarget(t, today) {
    return (t.blocks || []).filter(b =>
      b.done || (t.flexibility === 'protected' && b.date >= today && b.origin !== 'plan')
    ).map(b => ({ ...b }));
  }

  function hypotheticalTasksForPlan(targetIds, today) {
    return db.tasks.map(t => {
      if (!targetIds.has(t.id) || t.completed || t.schedulingMode !== 'auto') {
        return JSON.parse(JSON.stringify(t));
      }
      return { ...JSON.parse(JSON.stringify(t)), blocks: keptBlocksForTarget(t, today) };
    });
  }

  function plannedTargetForTask(t, learned, fb) {
    const est = t.estimatedDuration || 0;
    if (t.schedulingMode !== 'auto' || t.completed || !fb) return est;
    return Math.max(est, Learning.plannedDurationMin(t, learned));
  }

  function preplanState(ids, opts = {}) {
    const today = U.today();
    const days = opts.days || (opts.scope === 'day'
      ? [today]
      : Array.from({ length: 7 }, (_, i) => U.addDays(today, i)));
    const toYmd = days[days.length - 1];
    const targets = db.tasks.filter(t =>
      (!ids || ids.includes(t.id)) &&
      !t.completed && t.schedulingMode === 'auto');
    const learned = (globalThis.Learning && Learning.profile(db.outcomes || [])) || null;
    const fb = learned && learned.ready ? learned : null;
    const targetIds = new Set(targets.map(t => t.id));
    const hypoTasks = hypotheticalTasksForPlan(targetIds, today);
    const sharedNow = opts.now || planningNow();
    let built = null, depStart = null, effDaily = null, states = null;
    try {
      if (globalThis.Planning && globalThis.Learning) {
        const gProf = learned || Learning.profile(db.outcomes || []);
        states = buildDayStates(days, gProf, { tasks: hypoTasks }, sharedNow);
        if (states) {
          built = Planning.build({ today, days, window: states.window, dailyCap: states.dailyCap,
            now: sharedNow, occupancyByDay: states.occ, reliabilityByDay: states.reliabilityByDay,
            tasks: states.demand.map(t => ({ id: t.id, deadline: t.deadline, earliestStart: t.earliestStart,
              dependencies: t.dependencies, expectedMin: t.planned, satisfiedMin: t.satisfied,
              lastEnd: t.lastEnd })) });
          depStart = {}; for (const [id, g] of built.earliestStartByTask) if (g) depStart[id] = g;
          effDaily = {}; for (const d of days) if (built.dayState[d]) effDaily[d] = Math.round(built.dayState[d].reliable);
        }
      }
    } catch (e) { built = null; depStart = null; effDaily = null; }
    const globalState = new Map();
    for (const t2 of hypoTasks) {
      const blocks = t2.blocks || [];
      const doneMin = blocks.filter(b => b.done).reduce((n, b) => n + b.end - b.start, 0);
      const pending = blocks.filter(b => !b.done);
      const placedMin = pending.reduce((n, b) => n + b.end - b.start, 0);
      const planned = plannedTargetForTask(t2, learned, fb);
      const owed = t2.completed ? 0 : Math.max(0, planned - doneMin - placedMin);
      let lastEnd = null;
      for (const b of pending) {
        if (!lastEnd || b.date > lastEnd.date || (b.date === lastEnd.date && b.end > lastEnd.min))
          lastEnd = { date: b.date, min: b.end };
      }
      globalState.set(t2.id, {
        completed: t2.completed,
        title: t2.title,
        estimatedDuration: t2.estimatedDuration,
        scheduledMin: placedMin,
        owedMin: owed,
        lastEnd
      });
    }
    const busy = busySegmentsForScheduling(today, toYmd, targetIds, [], hypoTasks);
    const initialTaskLoad = new Map();
    const initialTaskSegments = new Map();
    for (const t of hypoTasks) {
      for (const b of t.blocks || []) {
        if (b.date < today || b.date > toYmd || b.end <= b.start) continue;
        initialTaskLoad.set(b.date, (initialTaskLoad.get(b.date) || 0) + (b.end - b.start));
        initialTaskSegments.set(b.date, [...(initialTaskSegments.get(b.date) || []), { s: b.start, e: b.end }]);
      }
    }
    for (const segs of initialTaskSegments.values()) segs.sort((a, b) => a.s - b.s || a.e - b.e);
    return { today, days, toYmd, targets, targetIds, hypoTasks, learned, fb,
      sharedNow, states, built, depStart, effDaily, globalState, busy, initialTaskLoad, initialTaskSegments };
  }

  function computePlan(ids, opts = {}) {
    const preplan = preplanState(ids, opts);
    const { today, days, toYmd, learned, fb } = preplan;
    const targets = db.tasks.filter(t =>
      (!ids || ids.includes(t.id)) &&
      !t.completed && t.schedulingMode === 'auto');
    const planIn = targets.map(t => {
      const kept = keptBlocksForTarget(t, today);
      const doneMin = kept.reduce((n, b) => n + (b.end - b.start), 0);
      // snapshot of what this task's PENDING blocks look like right now
      const oldPending = (t.blocks || [])
        .map((b, i) => ({ ...b, idx: i }))
        .filter(b => !b.done);
      const c = JSON.parse(JSON.stringify(t));
      c.blocks = []; c.doneMinutes = doneMin; c._kept = kept; c._oldPending = oldPending;
      // §4: schedule the authoritative planned duration (conservative floor at
      // the raw estimate; only longer evidence extends it). The SAME value the
      // shared Planning model uses → scheduler ⇄ planning can't diverge.
      if (fb) { const pd = Learning.plannedDurationMin(t, learned); if (pd > (t.estimatedDuration || 0)) c._plannedTarget = pd; }
      return c;
    });

    const { busy, depStart, effDaily, sharedNow, globalState, initialTaskLoad, initialTaskSegments } = preplan;
    const s = db.settings;
    const res = Scheduler.buildPlan(
      planIn.map(({ _kept, ...rest }) => rest),
      busy,
      {
        today,
        days,
        globalState,
        dayWindow: { start: s.taskWindowStart ?? 8 * 60, end: s.taskWindowEnd || 21 * 60 },
        holidays: s.holidays ? new Set(holidaysRange(today, toYmd)) : null,
        caps: {
          dailyCap: s.dailyCapMinutes > 0 ? s.dailyCapMinutes : Infinity,
          breakAfter: s.breakAfterMinutes > 0 ? s.breakAfterMinutes : Infinity,
          breakMin: Math.max(0, s.breakMinutes || 0)
        },
        initialTaskLoad,
        initialTaskSegments,
        now: sharedNow,
        depStartByTask: depStart,
        effectiveDailyCap: effDaily,
        // only fed when the profile is `ready`; otherwise null = unchanged behavior
        hourReliability: fb ? fb.hourReliability : null,
        prefChunk: fb ? fb.prefChunk : null,
        // §19 just-in-time: deadline tail buffer, also gated on a `ready`
        // profile so an unlearned app keeps scheduling to the deadline itself.
        deadlineBufferFor: fb ? (t => Learning.deadlineBufferMin(t, learned)) : null
      });

    return { planIn, res, days, profile: learned, preplan };
  }

  let planSeq = 0;
  function scheduleTasks(ids, opts = {}) {
    const { planIn, res, days } = computePlan(ids, opts);
    /* §30: plan provenance — which external-calendar freshness produced this
       plan? Persisted so later staleness failures are auditable. */
    try {
      if (globalThis.Sync) {
        const worst = globalThis.Sync.worstFreshness();
        planSeq++;
        setSyncRow('planprov:' + planSeq, {
          planId: 'plan-' + planSeq, planVersion: planSeq, at: Date.now(),
          externalCalendarFreshnessAtPlan: worst ? {
            provider: worst.provider, state: worst.state,
            lastSuccessAt: worst.lastSuccessAt || null
          } : { state: 'disconnected' }
        });
      }
    } catch (e) { /* provenance is best-effort */ }
    if (!planIn.length) return [];
    /* A plan the engine declared impossible (e.g. a dependency cycle makes
       buildPlan early-return without placements for the non-cycle tasks) must
       NEVER be committed — otherwise every task missing from `res` is rewritten
       to an empty block list and its scheduled work silently vanishes. Treat
       the whole batch as a no-op and tell the caller why. */
    const cycleBlocked = !!(res._feasibility &&
      (res._feasibility.blockers || []).some(b => /Dependency cycle/i.test(b)));
    if (cycleBlocked) {
      console.warn('scheduleTasks skipped (dependency cycle):',
        res._feasibility.blockers.join('; '));
      return [];
    }
    tx(opts.scope === 'day' ? 'Day planned' : 'Week planned', () => {
      for (const p of planIn) {
        const t = findTask(p.id);
        if (!t) continue;
        if (!res.has(p.id)) continue;   // planner returned nothing for this id → keep its blocks
        const r = res.get(p.id) ||
          { blocks: [], unscheduled: 0 };
        t.blocks = [...p._kept, ...r.blocks.map(b => ({ ...b, origin: 'plan' }))];
        t.unscheduled = Math.max(0, r.unscheduled || 0);
        t.updatedAt = Date.now();
      }
      /* P0: validate the produced schedule */
      const allBlocks = [];
      for (const t2 of db.tasks) {
        for (const b2 of (t2.blocks||[])) allBlocks.push({ ...b2, taskId: t2.id });
      }
      const vResult = validateSchedule(allBlocks, {});
      if (!vResult.valid) {
        console.error('Scheduler emitted invalid schedule:',
          vResult.violations.map(v => v.message));
      }
    });
    // backtest: record what we *predicted* for this plan so completions can
    // settle it later (never using allocation as the "actual").
    recordPlanPredictions(planIn, res, days);
    return planIn.map(p => {
      const r = res.get(p.id) || { blocks: [], unscheduled: 0 };
      return { id: p.id, scheduled: r.blocks.length, unscheduled: Math.max(0, r.unscheduled || 0) };
    });
  }

  /* Snapshot the predicted robustness + expected duration for every task
     this plan placed. Guarded so it never breaks a plan if modules are
     not loaded (e.g. minimal test harnesses). */
  function recordPlanPredictions(planIn, res, days) {
    try {
      if (!globalThis.Ledger || !globalThis.Learning) return;
      const rb = planRobustness(days);
      if (rb.score == null) return;
      const prof = rb.profile || Learning.profile(db.outcomes || []);
      const entries = [];
      for (const p of planIn) {
        const t = findTask(p.id);
        if (!t) continue;
        const r = res.get(p.id) || { blocks: [] };
        const scheduledMin = (r.blocks || []).reduce((n, b) => n + (b.end - b.start), 0);
        entries.push({
          task: t, predictedRobustness: rb.score,
          expectedMin: Learning.expectedDurationMin(t, prof), scheduledMin
        });
      }
      if (entries.length) Ledger.recordForPlan(entries, { persist: true });
    } catch (e) { /* predictions must never block scheduling */ }
  }

  /* Diff a computed plan against current state → change records:
     move   {taskId,idx,from:{date,start,end},to}
     resize {taskId,idx,from,to}            (same date+start, other end)
     add    {taskId,block}
     remove {taskId,idx,block}
     Unchanged blocks produce no record. */
  function diffPlan(planIn, res) {
    const changes = [];
    for (const p of planIn) {
      if (!res.has(p.id)) continue;    // planner gave no result → never diff into a wipe
      const r = res.get(p.id) || { blocks: [] };
      const oldList = [...p._oldPending].sort(cmpBlock);
      const newList = [...r.blocks].sort(cmpBlock);
      const n = Math.max(oldList.length, newList.length);
      for (let i = 0; i < n; i++) {
        const o = oldList[i], w = newList[i];
        if (o && !w) { changes.push({ kind: 'remove', taskId: p.id, idx: o.idx, block: blk(o) }); continue; }
        if (!o && w) { changes.push({ kind: 'add', taskId: p.id, block: blk(w) }); continue; }
        if (o.date === w.date && o.start === w.start && o.end === w.end) continue; // unchanged
        if (o.date === w.date && o.start === w.start) {
          changes.push({ kind: 'resize', taskId: p.id, idx: o.idx, from: blk(o), to: blk(w) });
        } else {
          changes.push({ kind: 'move', taskId: p.id, idx: o.idx, from: blk(o), to: blk(w) });
        }
      }
    }
    return changes;

  function cmpBlock(a, b) {
    return U.cmp(a.date, b.date) || (a.start - b.start) || (a.end - b.end);
    }
    function blk(b) { return { date: b.date, start: b.start, end: b.end }; }
  }

  /* Plan without writing; returns reviewable changes. */
  function proposeSchedule(ids, opts = {}) {
    const { planIn, res } = computePlan(ids, opts);
    return diffPlan(planIn, res);
  }

  /* Apply explicit change records in one undoable transaction.
     Supported kinds:
       task:  move | resize | add | remove               (taskId, idx)
       event: event_move   {eventId, from:{date}, to:{date,start,end,enddate},
                           scope:'this'|'all'}
              event_exdate {eventId, date}                 (recurring only)
       note changes are display-only and skipped here. */
  function applyChanges(changes, opts = {}) {
    if (!changes || !changes.length) return 0;

    /* P0: simulate mutations on a copy, validate before committing.  The
       simulation must use the same per-task bottom-up order as the real
       transaction below, otherwise remove+move lists can validate a different
       final state than the one that is actually stored. */
    const simTasks = JSON.parse(JSON.stringify(db.tasks));
    const simById = new Map(simTasks.map(t2 => [t2.id, t2]));
    const simByTask = new Map();
    for (const c of changes) {
      if (!c.taskId) continue;
      if (!simByTask.has(c.taskId)) simByTask.set(c.taskId, []);
      simByTask.get(c.taskId).push(c);
    }
    for (const [taskId, list] of simByTask) {
      const st = simById.get(taskId);
      if (!st) continue;
      list.sort((a, b) => (b.idx ?? -1) - (a.idx ?? -1));
      for (const c of list) {
        switch (c.kind) {
          case 'remove':
            if (st.blocks[c.idx]) st.blocks.splice(c.idx, 1);
            break;
          case 'move': case 'resize': {
            const b = st.blocks[c.idx];
            if (b) { Object.assign(b, c.to); }
            break;
          }
          case 'add':
            st.blocks.push({ ...c.block, done: false });
            st.blocks.sort((a, b2) => U.cmp(a.date, b2.date) || a.start - b2.start);
            break;
          case 'task_create':
            /* creation is fine in simulation — just won't affect block validation */
            break;
        }
      }
    }
    const simBlocks = simTasks.flatMap(t2 =>
      (t2.blocks||[]).map(b2 => ({ date:b2.date, start:b2.start, end:b2.end, done:b2.done, taskId:t2.id }))
    );
    const preCheck = validateSchedule(simBlocks, { proposedBlocks: simBlocks });
    if (!preCheck.valid) {
      /* An unrelated historical invalid state must not permanently wedge every
         future apply. Only reject changes that make the schedule WORSE: compare
         violation counts per rule/task/date before and after. */
      const currentBlocks = db.tasks.flatMap(t2 =>
        (t2.blocks||[]).map(b2 => ({ date:b2.date, start:b2.start, end:b2.end, done:b2.done, taskId:t2.id }))
      );
      const violationKey = v => `${v.rule}|${v.taskId||''}|${v.date||''}`;
      const baseline = new Map();
      for (const v of validateSchedule(currentBlocks, {}).violations) {
        const k = violationKey(v);
        baseline.set(k, (baseline.get(k) || 0) + 1);
      }
      const newViolations = [];
      for (const v of preCheck.violations) {
        const k = violationKey(v);
        const left = baseline.get(k) || 0;
        if (left > 0) baseline.set(k, left - 1);
        else newViolations.push(v);
      }
      if (newViolations.length) {
        console.warn('applyChanges rejected:', newViolations.map(v2 => v2.message));
        return -1;
      }
    }
    tx('Schedule updated', () => {
      // group per task so index-removals don't invalidate later indices
      const byTask = new Map();
      for (const c of changes) {
        if (!c.taskId) continue;
        if (!byTask.has(c.taskId)) byTask.set(c.taskId, []);
        byTask.get(c.taskId).push(c);
      }
      for (const [taskId, list] of byTask) {
        const t = findTask(taskId);
        if (!t) continue;
        // removals & moves reference original indices — process bottom-up
        list.sort((a, b) => (b.idx ?? -1) - (a.idx ?? -1));
        for (const c of list) {
          switch (c.kind) {
            case 'remove':
              if (t.blocks[c.idx]) t.blocks.splice(c.idx, 1);
              t.rescheduleCount = (t.rescheduleCount || 0) + 1; // analytics
              break;
              case 'move': case 'resize': {
              const b = t.blocks[c.idx];
              if (b) {
                Object.assign(b, c.to, { moved: true });
                delete b.origin;
                if (!b.done) {
                  if (b.active && b.runStart != null) {
                    b.accruedMs = (b.accruedMs || 0) + Math.max(0, Date.now() - b.runStart);
                    b.pausedAt = Date.now();
                  }
                  b.active = false;
                  delete b.runStart;
                }
              }
              t.rescheduleCount = (t.rescheduleCount || 0) + 1; // analytics
              break;
            }
            case 'add':
              t.blocks.push({ ...c.block, done: false });
              t.blocks.sort((a, b2) => U.cmp(a.date, b2.date) || a.start - b2.start);
              break;
          }
        }
        if ((t.blocks || []).length && t.blocks.every(b => b.done)) {
          t.completed = true; t.completedAt = Date.now();
        } else if (t.completed) {
          t.completed = false; t.completedAt = null;
        }
        t.updatedAt = Date.now();
      }
      // event operations (assistant + future flows)
      for (const c of changes) {
        if (c.kind === 'event_move') {
          if (c.eventId === '__create__' && c.create) {
            addEvent({ ...c.create, calId: (db.cals[0] && db.cals[0].id) });
            continue;
          }
          const ev = findEvent(c.eventId);
          if (!ev || isReadOnlyEvent(c.eventId)) continue;
          const to = c.to || {};
          if (ev.recur && c.scope === 'this' && c.from && c.from.date) {
            addOverride(ev.id, c.from.date, {
              date: to.date,
              start: ev.start != null ? to.start : null,
              end: ev.end != null ? to.end : null
            });
          } else {
            replaceEvent({ ...ev,
              date: to.date,
              start: ev.start != null ? to.start : null,
              end: ev.end != null ? to.end : null,
              enddate: to.enddate || null
            });
          }
        } else if (c.kind === 'event_exdate') {
          const ev = findEvent(c.eventId);
          if (ev && !isReadOnlyEvent(c.eventId) && ev.recur) addException(ev.id, c.date);
        } else if (c.kind === 'event_delete') {
          if (!isReadOnlyEvent(c.eventId)) db.events = db.events.filter(e => e.id !== c.eventId);
        } else if (c.kind === 'event_create') {
          addEvent({
            title: c.title, date: c.date, enddate: c.enddate,
            start: c.start, end: c.end, allDay: c.allDay,
            recur: c.recur, location: c.location, notes: c.notes,
            calId: c.calId || (db.cals[0] && db.cals[0].id),
            reminder: c.reminder ?? null, tz: c.tz || ''
          });
        } else if (c.kind === 'task_create') {
          const nt = normalizeTask({
            title: c.title, project: c.project, deadline: c.deadline,
            estimatedDuration: c.estimatedDuration, priority: c.priority,
            splittable: c.splittable !== false, minimumBlock: c.minimumBlock,
            maximumBlock: c.maximumBlock, energyLevel: c.energyLevel,
            notes: c.notes, calId: c.calId,
            schedulingMode: 'auto', flexibility: 'movable'
          });
          db.tasks.push(nt);
          try { scheduleTasks([nt.id], { scope: 'week' }); } catch (e) { /* noop — scheduling is best-effort */ }
        }
      }
    });
    // after a committed repair/plan, re-predict the touched tasks so the
    // new robustness can be backtested against what actually happens
    if (opts.record !== false) recordTouchedPredictions(changes);
    return changes.filter(c => c.kind !== 'note').length;
  }

  function recordTouchedPredictions(changes) {
    try {
      if (!globalThis.Ledger || !globalThis.Learning) return;
      const ids = [...new Set((changes || []).filter(c => c.taskId).map(c => c.taskId))];
      if (!ids.length) return;
      const rb = planRobustness();
      if (rb.score == null) return;
      const prof = rb.profile || Learning.profile(db.outcomes || []);
      const entries = [];
      for (const id of ids) {
        const t = findTask(id);
        if (!t || t.completed) continue;
        const scheduledMin = (t.blocks || []).filter(b => !b.done)
          .reduce((n, b) => n + (b.end - b.start), 0);
        entries.push({ task: t, predictedRobustness: rb.score,
          expectedMin: Learning.expectedDurationMin(t, prof), scheduledMin });
      }
      if (entries.length) Ledger.recordForPlan(entries, { persist: true });
    } catch (e) { /* never block an apply on predictions */ }
  }

  /* ---------------- subscriptions (read-only ICS feeds) ---------------- */

  function normalizeSub(s) {
    s.id = s.id || U.uid();
    s.name = (s.name || '').trim() || 'Subscribed calendar';
    s.url = String(s.url || '').trim();
    if (!/^https?:\/\//i.test(s.url) && !s.url.startsWith('/')) s.url = '';
    s.color = /^#[0-9a-fA-F]{6}$/.test(s.color || '') ? s.color : '#5c6773';
    const allowed = [15, 60, 360, 720, 1440, 10080, 0]; // minutes; 0 = manual only
    s.refreshMinutes = allowed.includes(parseInt(s.refreshMinutes, 10))
      ? parseInt(s.refreshMinutes, 10) : 1440;
    s.enabled = s.enabled !== false;
    s.lastFetched = s.lastFetched || 0;
    s.lastStatus = s.lastStatus || '';
    s.etag = s.etag || null;
    return s;
  }

  const subCalId = subId2 => 'sub:' + subId2;
  function isReadOnlyEvent(id) {
    const ev = findEvent(id);
    return !!(ev && ev.subId);
  }
  const isReadOnlyCal = calId => String(calId || '').startsWith('sub:');

  function getSubs() { return db.subs; }
  function getSub(id) { return (db.subs || []).find(s3 => s3.id === id); }

  function ensureSubCalendar(s3) {
    const id = subCalId(s3.id);
    let cal = db.cals.find(c2 => c2.id === id);
    if (!cal) {
      cal = { id, name: s3.name, color: s3.color, visible: true, system: true, readOnly: true };
      db.cals.push(cal);
    } else {
      cal.name = s3.name;
      cal.color = s3.color;
      cal.system = true;
      cal.readOnly = true;
    }
    return cal;
  }

  function addSub(fields) {
    const s3 = normalizeSub({ ...fields, id: U.uid() });
    db.subs.push(s3);
    ensureSubCalendar(s3);
    save('Subscription added');
    notify();
    return s3;
  }

  function updateSub(id, patch) {
    let out = null;
    tx('Subscription updated', () => {
      const s3 = getSub(id);
      if (!s3) return;
      Object.assign(s3, normalizeSub({ ...s3, ...patch, id }));
      ensureSubCalendar(s3);
      out = s3;
    });
    return out;
  }

  function removeSub(id) {
    tx('Subscription removed', () => {
      db.subs = db.subs.filter(s3 => s3.id !== id);
      db.events = db.events.filter(e => e.subId !== id);
      db.cals = db.cals.filter(c2 => c2.id !== subCalId(id));
    });
  }

  /* Replace all events of a subscription with a freshly parsed set.
     One undoable transaction. statusInfo: {etag,lastStatus}. */
  function replaceSubscriptionEvents(subId, parsedEvents, statusInfo) {
    const s3 = getSub(subId);
    if (!s3) return 0;
    tx('Subscription refreshed', () => {
      ensureSubCalendar(s3);
      db.events = db.events.filter(e => e.subId !== subId);
      const calId = subCalId(subId);
      parsedEvents.forEach((e, i) => {
        // Feed UIDs are not guaranteed to be unique (malformed or merged feeds
        // can repeat one). Use the row position as the local key so two events
        // can never collapse onto the same id, and keep any provider UID as
        // metadata for debugging.
        const feedUid = e.uid;
        e.id = subId + ':' + i;
        e.uid = feedUid || e.id;
        e.calId = calId;
        e.subId = subId;
        db.events.push(normalize(e));
      });
      Object.assign(s3, statusInfo || {});
      s3.lastFetched = Date.now();
      if (!s3.lastStatus || statusInfo && statusInfo.lastStatus) {
        s3.lastStatus = (statusInfo && statusInfo.lastStatus) || 'ok';
      } else {
        s3.lastStatus = 'ok';
      }
    });
    return parsedEvents.length;
  }

  function setSubStatus(subId, patch) {
    const s3 = getSub(subId);
    if (!s3) return;
    Object.assign(s3, patch, { lastFetched: Date.now() });
    save();
    notify();
  }

  /* ---- central schedule validator (P0) -------------------------------
     Checks every hard constraint. Returns { valid, violations[] }.
     Called after initial planning, replanning, overrun repair,
     and any drag-induced change. */
  function validateSchedule(blocks, context) {
    void context;
    const violations = [];
    if (!blocks || !blocks.length) return { valid: true, violations, capViolations: [] };
    const pendingBlocks = blocks.filter(b => !b.done);
    if (!pendingBlocks.length) return { valid: true, violations, capViolations: [] };
    const tasksById2 = new Map(db.tasks.map(t2 => [t2.id, t2]));
    const s = db.settings;
    const cap = s.dailyCapMinutes > 0 ? s.dailyCapMinutes : Infinity;
    let minDate = pendingBlocks[0].date, maxDate = pendingBlocks[0].date;
    for (const b of pendingBlocks) {
      if (!b.date) continue;
      if (U.cmp(b.date, minDate) < 0) minDate = b.date;
      if (U.cmp(b.date, maxDate) > 0) maxDate = b.date;
    }

    /* fixed event collisions use the same recurrence expansion as the planner;
       checking only the base event date misses weekly meetings and multi-day
       occurrences. Done blocks are historical, so pending work is what the
       validator can actually reject. */
    const fixedSegs = [];
    if (minDate && maxDate) {
      for (const occ of expand(U.addDays(minDate, -1), U.addDays(maxDate, 1), { all: true })) {
        if (occ.isTask || occ.isHoliday || occ.start == null) continue;
        let ss = occ.start, dd = occ.date;
        while (ss >= 1440) { ss -= 1440; dd = U.addDays(dd, 1); }
        const ee = Math.min(1440, occ.end > occ.start ? occ.end : 1440);
        if (ee > ss) fixedSegs.push({ date: dd, start: ss, end: ee });
        if (occ.end <= occ.start) {
          fixedSegs.push({ date: U.addDays(occ.date, 1), start: 0, end: Math.min(1440, occ.end) });
        }
      }
    }

    const byDateAll = new Map();
    for (const b of blocks) {
      if (!b.date) continue;
      if (!byDateAll.has(b.date)) byDateAll.set(b.date, []);
      byDateAll.get(b.date).push(b);
    }

    /* per-pending hard placement checks */
    for (const b of pendingBlocks) {
      const t = tasksById2.get(b.taskId);
      const label = t ? t.title : b.taskId;
      const len = b.end - b.start;

      /* min block */
      if (t && len < (t.minimumBlock || 5)) {
        violations.push({ rule: 'min-block', taskId: b.taskId, date: b.date, message:
          `${label}: block ${len}m < minimumBlock ${t.minimumBlock}m` });
      }
      /* max block */
      if (t && t.maximumBlock && len > t.maximumBlock) {
        violations.push({ rule: 'max-block', taskId: b.taskId, date: b.date, message:
          `${label}: block ${len}m > maximumBlock ${t.maximumBlock}m` });
      }
      /* deadline */
      if (t && t.deadline && b.date > t.deadline) {
        violations.push({ rule: 'deadline', taskId: b.taskId, date: b.date, message:
          `${label}: scheduled ${b.date} after deadline ${t.deadline}` });
      }
      /* earliest start */
      if (t && t.earliestStart && b.date < t.earliestStart) {
        violations.push({ rule: 'earliest-start', taskId: b.taskId, date: b.date, message:
          `${label}: scheduled ${b.date} before earliestStart ${t.earliestStart}` });
      }
      /* holiday prohibition */
      if (s.holidays && b.date && holidaysFor(Number(b.date.slice(0, 4)))
          .some(h => h.date === b.date)) {
        violations.push({ rule: 'holiday', taskId: b.taskId, date: b.date, message:
          `${label}: scheduled on holiday ${b.date}` });
      }
      /* §1 task-window bounds: no future task work where the planner may not book */
      if (b.start < (s.taskWindowStart ?? 8 * 60) || b.end > (s.taskWindowEnd || 21 * 60)) {
        violations.push({ rule: 'window-bounds', taskId: b.taskId, date: b.date, message:
          `${label}: block ${U.fmtTimeShort(b.start)}–${U.fmtTimeShort(b.end)} lies outside the task window` });
      }
      /* fixed event collision */
      for (const seg of fixedSegs) {
        if (b.date === seg.date && b.start < seg.end && seg.start < b.end) {
          violations.push({ rule: 'fixed-collision', taskId: b.taskId, date: b.date, message:
            `${label}: overlaps fixed commitment on ${b.date}` });
        }
      }
      /* daily cap */
      void cap; // checked at aggregate level below
    }

    /* any task block — including a historical done block — may make a pending
       block impossible. The pending block is the only one that can be moved,
       so it is the source of the violation. */
    const overlapSeen = new Set();
    for (const b of pendingBlocks) {
      for (const other of byDateAll.get(b.date) || []) {
        if (other === b) continue;
        if (b.start < other.end && other.start < b.end) {
          const x = { taskId: b.taskId, start: b.start, end: b.end };
          const y = { taskId: other.taskId, start: other.start, end: other.end };
          const order = U.cmp(x.taskId, y.taskId) || (x.start - y.start) || (x.end - y.end);
          const pairKey = order <= 0 ? JSON.stringify([b.date, x, y]) : JSON.stringify([b.date, y, x]);
          if (overlapSeen.has(pairKey)) continue;
          overlapSeen.add(pairKey);
          violations.push({ rule: 'task-overlap', taskId: b.taskId, date: b.date, message:
            `Pending work overlaps ${other.taskId} on ${b.date}` });
        }
      }
    }

    /* §1 duplicate blocks: the same task booked twice at the identical slot
       (merge would hide this from capacity math; validation must not). */
    const byDateTask = new Map();
    for (const b of pendingBlocks) {
      const key = b.date + '|' + b.taskId;
      if (!byDateTask.has(key)) byDateTask.set(key, []);
      byDateTask.get(key).push(b);
    }
    const dupSeen = new Set();
    for (const [key, list] of byDateTask) {
      const slots = new Map();
      for (const b of list) {
        const slot = `${b.start}|${b.end}`;
        if (slots.has(slot)) {
          const dupKey = key + '|' + slot;
          if (!dupSeen.has(dupKey)) {
            dupSeen.add(dupKey);
            const t = tasksById2.get(b.taskId);
            violations.push({ rule: 'duplicate-block', taskId: b.taskId, date: b.date, message:
              `${t ? t.title : b.taskId}: duplicate block on ${b.date} ${U.fmtTimeShort(b.start)}–${U.fmtTimeShort(b.end)}` });
          }
        } else slots.set(slot, b);
      }
    }

    /* Daily task-work cap — reported as SOFT capViolations (not a hard rule,
       so an over-cap day is flagged for the monitor/recovery but a legitimate
       apply is never rejected). The cap binds FUTURE task work only: done
       history and meetings do not consume tomorrow's bookable cap. */
    const capViolations = [];
    if (cap !== Infinity) {
      const byDateCap = new Map();
      for (const b of pendingBlocks) {
        const arr = byDateCap.get(b.date) || [];
        arr.push(b); byDateCap.set(b.date, arr);
      }
      for (const [date, list] of byDateCap) {
        const totalTask = list.reduce((n, b) => n + Math.max(0, b.end - b.start), 0);
        if (totalTask > cap + 1) capViolations.push({ date, totalTask, cap });
      }
    }

    /* dependency order: pending work must start after the latest known
       completion point of each prerequisite, whether that prerequisite is
       done or still scheduled. Judge the PROPOSED layout when given one, so
       a move that would CREATE an inversion is rejected by the P0 gate. */
    const blocksByTaskForOrder = new Map();
    for (const b of (context && context.proposedBlocks ? context.proposedBlocks : blocks)) {
      if (!b.taskId) continue;
      if (!blocksByTaskForOrder.has(b.taskId)) blocksByTaskForOrder.set(b.taskId, []);
      blocksByTaskForOrder.get(b.taskId).push(b);
    }
    for (const t of db.tasks) {
      const myPending = (blocksByTaskForOrder.get(t.id) || []).filter(b => !b.done)
        .sort((a, b) => U.cmp(a.date, b.date) || a.start - b.start);
      if (!myPending.length) continue;
      const firstMy = myPending[0];
      for (const dep of t.dependencies || []) {
        const depTask = tasksById2.get(dep);
        if (!depTask) continue;
        const depLast = (blocksByTaskForOrder.get(dep) || [])
          .filter(b => b.date && b.end > b.start)
          .sort((a, b) => U.cmp(a.date, b.date) || a.end - b.end)
          .pop();
        if (!depLast) continue;
        if (U.cmp(firstMy.date, depLast.date) < 0 ||
            (firstMy.date === depLast.date && firstMy.start < depLast.end)) {
          violations.push({ rule: 'dependency-order', taskId: t.id, date: firstMy.date, message:
            `${t.title} starts before dependency ${depTask.title} completes` });
        }
      }
    }

    return { valid: violations.length === 0, violations, capViolations,
      hard: violations.length === 0 };
  }

  /* Task blocks that overlap fixed events, holidays or each other. */
  function findConflicts() {
    const today = U.today();
    const toYmd = U.addDays(today, 365);
    const segsByDate = new Map();
    for (const occ of expand(U.addDays(today, -1), toYmd, { all: true })) {
      if (occ.isTask) continue;
      if (occ.isHoliday) { push(occ.date, 0, 1440, occ.title); continue; }
      if (occ.start == null) continue;
      let s = occ.start, d = occ.date;
      while (s >= 1440) { s -= 1440; d = U.addDays(d, 1); }
      push(d, s, Math.min(1440, occ.end > occ.start ? occ.end : 1440), occ.title);
      if (occ.end <= occ.start) push(U.addDays(occ.date, 1), 0, Math.min(1440, occ.end), occ.title);
    }
    function push(d, s, e, title) { segsByDate.set(d, [...(segsByDate.get(d) || []), { s, e, title }]); }

    const out = [];
    const seen = new Set();
    const report = (t, blockIdx, reason) => {
      const key = t.id + '|' + blockIdx;
      if (!seen.has(key)) { seen.add(key); out.push({ taskId: t.id, blockIdx, reason }); }
    };
    for (const t of db.tasks) {
      (t.blocks || []).forEach((b, blockIdx) => {
        if (b.done) return;
        for (const o of segsByDate.get(b.date) || []) {
          if (b.start < o.e && o.s < b.end) { report(t, blockIdx, o.title || 'event'); break; }
        }
      });
    }
    // block-vs-block overlaps
    for (let i = 0; i < db.tasks.length; i++) {
      for (let j = i; j < db.tasks.length; j++) {
        const A = db.tasks[i], B = db.tasks[j];
        for (const a of (A.blocks || []).map((b, idx) => ({ b, idx }))) {
          if (a.b.done) continue;
          for (const c of (B.blocks || []).map((b, idx) => ({ b, idx }))) {
            if (c.b.done || (i === j && a.idx === c.idx)) continue;
            if (a.b.date === c.b.date && a.b.start < c.b.end && c.b.start < a.b.end) {
              report(A, a.idx, B.title);
              if (i !== j) report(B, c.idx, A.title);
            }
          }
        }
      }
    }
    return out;
  }

  /* Minimal-shift fix for the "Maths overruns → cascade" case.
     Keeps the earliest block in each overlapping chain, shifts later
     ones to the next free window. Returns move changes only. */
  function proposeConflictFix() {
    const pending = [];
    for (const t of db.tasks) {
      (t.blocks || []).forEach((b, idx) => {
        if (!b.done) pending.push({ taskId: t.id, idx, title: t.title, block: b, task: t });
      });
    }
    pending.sort((a, b) => U.cmp(a.block.date, b.block.date) || a.block.start - b.block.start);
    if (!pending.length) return [];

    const s = db.settings;
    const dayWindow = { start: s.taskWindowStart ?? 480, end: s.taskWindowEnd || 1260 };
    const caps = {
      dailyCap: s.dailyCapMinutes > 0 ? s.dailyCapMinutes : Infinity,
      breakAfter: s.breakAfterMinutes > 0 ? s.breakAfterMinutes : Infinity,
      breakMin: Math.max(0, s.breakMinutes || 0)
    };
    const holidays = s.holidays ? new Set(holidaysRange(U.today(), U.addDays(U.today(), 365))) : null;

    // busy from fixed events/holidays (no task blocks yet)
    const busyByDate = new Map();
    for (const occ of expand(U.addDays(U.today(), -1), U.addDays(U.today(), 365), { all: true })) {
      if (occ.isTask) continue;
      if (occ.isHoliday) {
        busyByDate.set(occ.date, [...(busyByDate.get(occ.date) || []), { s: 0, e: 1440 }]);
        continue;
      }
      if (occ.start == null) continue;
      let ss = occ.start, d = occ.date;
      while (ss >= 1440) { ss -= 1440; d = U.addDays(d, 1); }
      busyByDate.set(d, [...(busyByDate.get(d) || []), { s: ss, e: Math.min(1440, occ.end > occ.start ? occ.end : 1440) }]);
      if (occ.end <= occ.start) {
        const d2 = U.addDays(occ.date, 1);
        busyByDate.set(d2, [...(busyByDate.get(d2) || []), { s: 0, e: Math.min(1440, occ.end) }]);
      }
    }

    const changes = [];
    /** @type {Map<string,{s:number,e:number}[]>} */
    const placedByDate = new Map(); // kept/placed timeline per day

    /* The authoritative task-work load per day, in Planning's sense: placed
       TASK blocks only. busyByDate deliberately holds fixed meetings and
       holidays alone, so it cannot stand in for this — see nextFreeSlot. */
    const taskLoadOn = d => (placedByDate.get(d) || []).reduce((n, s) => n + (s.e - s.s), 0);

    function overlapsBusy(b) {
      for (const seg of busyByDate.get(b.date) || []) if (b.start < seg.e && seg.s < b.end) return true;
      for (const seg of placedByDate.get(b.date) || []) if (b.start < seg.e && seg.s < b.end) return true;
      return false;
    }

    for (const p of pending) {
      const b = p.block;
      const dur = b.end - b.start;
      if (!overlapsBusy(b)) {
        // keep as-is, add to placed timeline
        placedByDate.set(b.date, [...(placedByDate.get(b.date) || []), { s: b.start, e: b.end }]);
        continue;
      }
      // find next free slot at or after original start, cascading to later days
      let finalSlot = Scheduler.nextFreeSlot(p.task, dur, b.date, b.start, busyByDate, dayWindow, holidays, caps, taskLoadOn);
      if (finalSlot) {
        // nextFreeSlot only knew busyByDate; also avoid already-placed blocks on that date
        let probeDate = finalSlot.date, probeStart = finalSlot.start;
        for (let attempts = 0; attempts < 20; attempts++) {
          let clashSeg = /** @type {any} */ (null);
          for (const seg of placedByDate.get(probeDate) || []) {
            if (probeStart < seg.e && seg.s < probeStart + dur) { clashSeg = seg; break; }
          }
          if (!clashSeg) break;
          probeStart = clashSeg.e;
          // find next free window at or after the clash end on same or later days
          const nxt = Scheduler.nextFreeSlot(p.task, dur, probeDate, probeStart, busyByDate, dayWindow, holidays, caps, taskLoadOn);
          if (!nxt) { finalSlot = null; break; }
          probeDate = nxt.date; probeStart = nxt.start;
          finalSlot = nxt;
        }
      }
      if (finalSlot) {
        changes.push({
          kind: 'move', taskId: p.taskId, idx: p.idx,
          from: { date: b.date, start: b.start, end: b.end },
          to: { date: finalSlot.date, start: finalSlot.start, end: finalSlot.end },
          label: `${p.title} · ${U.fmtTimeShort(b.start)} → ${U.fmtTimeShort(finalSlot.start)}`
        });
        placedByDate.set(finalSlot.date, [...(placedByDate.get(finalSlot.date) || []), { s: finalSlot.start, e: finalSlot.end }]);
        // also keep the moved block's new position as busy for subsequent blocks
        busyByDate.set(finalSlot.date, [...(busyByDate.get(finalSlot.date) || []), { s: finalSlot.start, e: finalSlot.end }]);
      }
    }
    return changes;
  }

  /* "I didn't finish this" → drop that block's minutes back into debt
     and propose where they could go before the deadline.
     Nothing is written: returns reviewable changes. */
  function proposeNotFinished(taskId, blockIdx) {
    const t = findTask(taskId);
    const b = t && (t.blocks || [])[blockIdx];
    if (!t || !b) return [];
    const removal = [{ kind: 'remove', taskId, idx: blockIdx,
      block: { date: b.date, start: b.start, end: b.end } }];
    // simulate removal so the planner sees the freed debt
    t.blocks.splice(blockIdx, 1);
    let changes = [];
    try { changes = proposeSchedule([taskId], { scope: 'week' }).filter(c => c.kind === 'add'); }
    finally { t.blocks.splice(blockIdx, 0, b); } // restore regardless
    return [...removal, ...changes];
  }

  /* like busySegments but drops PENDING blocks of target tasks (they are
     being replaced); done/future-kept blocks of targets stay as busy */
  function busySegmentsForScheduling(fromYmd, toYmd, targetIds, planIn, taskList) {
    const segs = [];
    for (const occ of expand(fromYmd, toYmd, { all: true })) {
      if (occ.isHoliday) { segs.push({ date: occ.date, s: 0, e: 1440 }); continue; }
      if (occ.isTask) continue;
      if (occ.start == null) continue;
      let s = occ.start, d = occ.date;
      while (s >= 1440) { s -= 1440; d = U.addDays(d, 1); }
      segs.push({ date: d, s, e: Math.min(1440, occ.end > occ.start ? occ.end : 1440) });
      if (occ.end <= occ.start) segs.push({ date: U.addDays(occ.date, 1), s: 0, e: Math.min(1440, occ.end) });
    }
    if (!taskList) {
      for (const t of db.tasks) {
        for (const b of t.blocks || []) {
          if (b.date < fromYmd || b.date > toYmd) continue;
          if (targetIds.has(t.id)) {
            const p = planIn.find(x => x.id === t.id);
            const isKept = p && p._kept.some(k => k.date === b.date && k.start === b.start && k.end === b.end);
            if (!isKept) continue; // replaced pending block → free the time
          }
          segs.push({ date: b.date, s: b.start, e: Math.min(1440, b.end) });
        }
      }
    }
    return segs;
  }

  function holidaysRange(fromYmd, toYmd) {
    const out = [];
    for (let y = +fromYmd.slice(0, 4); y <= +toYmd.slice(0, 4); y++) {
      for (const h of holidaysFor(y)) if (h.date >= fromYmd && h.date <= toYmd) out.push(h.date);
    }
    return out;
  }

  /* ---------------- recurrence expansion ---------------- */

  /* effective span (in days, ≥0) of an event occurrence */
  function spanDays(ev) {
    return ev.enddate ? Math.max(0, U.diffDays(ev.date, ev.enddate)) : 0;
  }

  function makeOcc(ev, date, isRec) {
    const occ = {
      key: ev.id + '|' + date,
      id: ev.id, ev,
      title: ev.title || '(untitled)',
      location: ev.location, notes: ev.notes,
      calId: ev.calId, reminder: ev.reminder,
      reminders: Array.isArray(ev.reminders) && ev.reminders.length ? ev.reminders.slice() : undefined,
      date,
      enddate: ev.enddate ? U.addDays(date, spanDays(ev)) : date,
      start: ev.start, end: ev.end,
      recur: ev.recur || null,
      isRec, isHoliday: ev.calId === 'holidays',
      baseDate: date, isOverride: false
    };
    const ov = ev.overrides && ev.overrides[date];
    if (ov) {
      const has = key => Object.prototype.hasOwnProperty.call(ov, key);
      occ.isOverride = true;
      if (ov.date && ov.date !== date) occ.date = ov.date;
      if (has('start')) occ.start = ov.start;
      if (has('end')) occ.end = ov.end;
      if (ov.title != null) occ.title = ov.title;
      if (ov.location != null) occ.location = ov.location;
      if (ov.notes != null) occ.notes = ov.notes;
      if (has('reminder')) occ.reminder = ov.reminder;

      // Missing fields inherit from the series. Explicit null is meaningful:
      // start:null converts this occurrence to all-day, while an omitted start
      // must never do so for title/location-only edits.
      if (occ.start == null) {
        occ.start = null;
        occ.end = null;
        if (has('enddate')) {
          occ.enddate = ov.enddate && ov.enddate >= occ.date ? ov.enddate : occ.date;
        } else {
          occ.enddate = ev.enddate ? U.addDays(occ.date, spanDays(ev)) : occ.date;
        }
      } else if (has('enddate')) {
        occ.enddate = ov.enddate && ov.enddate >= occ.date ? ov.enddate : occ.date;
      } else {
        const spills = occ.end <= occ.start;
        const natural = U.diffDays(date, ev.enddate || date); // day offset of stored end
        occ.enddate = U.addDays(occ.date, spills ? 1 : Math.max(0, natural));
      }
    }
    return occ;
  }

  /* Expand events overlapping [fromYmd, toYmd] (inclusive). */
  function expand(fromYmd, toYmd, opts = {}) {
    const vis = opts.all ? null : visibleCalIds();
    const out = [];
    for (const ev of db.events) {
      if (vis && !vis.has(ev.calId)) continue;
      if (opts.text) {
        const t = opts.text.toLowerCase();
        const hay = `${ev.title} ${ev.location} ${ev.notes}`.toLowerCase();
        if (!hay.includes(t)) continue;
      }
      expandOne(ev, fromYmd, toYmd, null, out);
    }
    if (db.settings.tasks !== false) {
      const taskFrom = U.addDays(fromYmd, -1);
      for (const t of db.tasks) {
        if (vis && !vis.has('tasks')) break;
        if (opts.text) {
          const hay = `${t.title} ${t.project}`.toLowerCase();
          if (!hay.includes(opts.text)) continue;
        }
        for (let i = 0; i < (t.blocks || []).length; i++) {
          const b = t.blocks[i];
          if (b.date > toYmd || b.date < taskFrom) continue;
          const occ = {
            key: 'task|' + t.id + '|' + i,
            id: t.id, ev: null,
            title: t.title,
            location: '', notes: '',
            calId: 'tasks', reminder: null,
            date: b.date, enddate: b.date,
            start: b.start, end: b.end,
            recur: null, isRec: false, isHoliday: false,
            isTask: true, done: !!b.done, blockIdx: i,
            project: t.project || '',
            baseDate: b.date, isOverride: false
          };
          out.push(occ);
        }
      }
    }
    if (!opts.text && db.settings.holidays) {
      const y0 = Number(fromYmd.slice(0, 4)), y1 = Number(toYmd.slice(0, 4));
      const hol = [];
      for (let y = y0; y <= y1; y++) hol.push(...holidaysFor(y));
      for (const h of hol) {
        if (h.date < fromYmd || h.date > toYmd) continue;
        out.push({
          key: 'hol|' + h.date, id: 'hol-' + h.date, ev: null,
          title: h.name, location: '', notes: '',
          calId: 'holidays', reminder: null,
          date: h.date, enddate: h.date, start: null, end: null,
          recur: null, isRec: false, isHoliday: true,
          baseDate: h.date, isOverride: false
        });
      }
    }
    out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.start ?? -1) - (b.start ?? -1)));
    return out;
  }

  /* Occurrence dates of a recurring event overlapping the scan window,
     computed by the hardened engine. Returns slot dates ascending,
     EXDATEs removed, RDATEs merged in, COUNT/UNTIL honored. */
  function recurSlots(ev, scanFrom, toYmd) {
    const dates = Recur.expand(ev.recur, ev.date, scanFrom, toYmd, { tz: TZ.zoneOf(ev), startMin: ev.start });
    if (!(ev.rdates && ev.rdates.length) && !(ev.exdates && ev.exdates.length)) return dates;
    const set = new Set(dates);
    for (const rd of ev.rdates || []) if (rd >= scanFrom && rd <= toYmd) set.add(rd);
    for (const ex of ev.exdates || []) set.delete(ex);
    return [...set].sort(U.cmp);
  }

  function effectiveOccEnd(occ) {
    // makeOcc already folds an override's own overnight/spanning semantics
    // into enddate. Base occurrences still need the legacy spill adjustment.
    if (occ.isOverride) return occ.enddate;
    if (occ.start != null && occ.end != null && occ.end <= occ.start) {
      return U.addDays(occ.enddate, 1);
    }
    return occ.enddate;
  }

  function recurringScanMargins(ev) {
    let back = spanDays(ev) + (ev.start != null && ev.end != null && ev.end <= ev.start ? 1 : 0);
    let forward = 0;
    for (const slot of Object.keys(ev.overrides || {})) {
      const occ = makeOcc(ev, slot, true);
      const occEnd = effectiveOccEnd(occ);
      // Slot before the visible window but moved/extended into it.
      back = Math.max(back, Math.max(0, U.diffDays(slot, occEnd)));
      // Slot after the visible window but moved backwards into it.
      forward = Math.max(forward, Math.max(0, U.diffDays(occ.date, slot)));
    }
    return { back, forward };
  }

  function expandOne(ev, fromYmd, toYmd, horizon, out) {
    if (!ev.recur) {
      /* Cheap range reject before allocating an occurrence: most one-off
         events sit outside the visible window. */
      if (ev.date > toYmd) return;
      const evEnd = ev.enddate || ev.date;
      if (evEnd < fromYmd) {
        const spills = ev.start != null && ev.end != null && ev.end <= ev.start;
        if (!spills || U.addDays(evEnd, 1) < fromYmd) return;
      }
      const occ = makeOcc(ev, ev.date, false);
      const occEnd = effectiveOccEnd(occ);
      if (occEnd >= fromYmd && occ.date <= toYmd) out.push(occ);
      return;
    }
    // The recurrence engine works on ORIGINAL slot dates. Detached overrides
    // can move those slots across the requested window in either direction,
    // so widen both scan edges enough to recover every overlapping override.
    const { back, forward } = recurringScanMargins(ev);
    const scanFrom = U.addDays(fromYmd, -back);
    const scanTo = U.addDays(toYmd, forward);
    for (const d of recurSlots(ev, scanFrom, scanTo)) {
      const occ = makeOcc(ev, d, true);
      const occEnd = effectiveOccEnd(occ);
      if (occEnd >= fromYmd && occ.date <= toYmd) out.push(occ);
    }
  }

  /* Find a single occurrence by base event id + occurrence slot date. */
  function occurrenceOf(evId, date) {
    const ev = findEvent(evId);
    if (!ev || !date) return null;
    if (!ev.recur) return date === ev.date ? makeOcc(ev, ev.date, false) : null;
    // date is a recurrence slot, not an arbitrary display date. Verify it
    // belongs to the series (and is not excluded) before constructing it.
    if (!recurSlots(ev, date, date).includes(date)) return null;
    return makeOcc(ev, date, true);
  }

  /* ---------------- US federal holidays (computed, any year) ----------------
     The date maths lives in js/holidays.js (a self-contained, pure domain);
     Store composes and re-exports it so the public Store API is unchanged.
     The global is read lazily (never captured at load) so the module keeps
     working whether the page or a Node suite loaded holidays.js first.

     Degrades to "no holidays" rather than throwing: holidays are an optional
     enrichment, and a load-order slip must never take hydration, capacity
     maths or the scheduler down with it. The original inline implementation
     could not fail this way, so this preserves that tolerance. */
  const holidaysFor = year => {
    const H = globalThis["Holidays"];
    if (!H || typeof H.holidaysFor !== 'function') {
      if (!holidayModuleMissing) {
        holidayModuleMissing = true;
        console.error('Store: holidays module unavailable; treating all days as working days');
      }
      return [];
    }
    /* Locale-aware selection (default: US). `holidaysForLocales` returns the
       VERY SAME array as `Holidays.holidaysFor` for the US-only selection, so
       the identity contract callers rely on holds either way. */
    const ids = (db && db.settings && db.settings.holidayLocales) || ['us'];
    if (typeof H.holidaysForLocales !== 'function') return H.holidaysFor(year);
    return H.holidaysForLocales(year, ids);
  };

  /* ---------------- prediction ledger (backtest) -------------------- */

  const predictions = () => db.predictions || [];
  function addPrediction(row) {
    if (!db.predictions) db.predictions = [];
    // only one open prediction per task at a time — a re-plan supersedes it
    for (const p of db.predictions)
      if (p.taskId === row.taskId && !p.settled && !p.superseded) p.superseded = true;
    db.predictions.push(row);
    save();
    return row;
  }
  function findOpenPrediction(taskId) {
    const list = db.predictions || [];
    for (let i = list.length - 1; i >= 0; i--)
      if (list[i].taskId === taskId && !list[i].settled && !list[i].superseded) return list[i];
    return null;
  }
  /* ---- §1/§3: THE production prediction-settlement path ----
     Selection rule (documented, tested):
       1. only predictions for outcome.taskId;
       2. ignore superseded and already-settled rows;
       3. ignore predictions created AFTER the outcome (no time travel);
       4. of the survivors, settle the NEWEST one (latest replan reflects the
          plan actually in force at completion);
       5. settle EXACTLY ONE prediction — idempotent by outcome id, so
          repeated calls / reloads never duplicate evidence.
     Every settled prediction ends with settledByOutcomeId = outcome.id, so
     Ledger and Calibration consume the same settled relationship (§13). */
  function settlePredictionForOutcome(outcome, facts) {
    facts = facts || {};
    if (!outcome || !outcome.taskId) return null;
    const oid = outcome.id || null;
    // §4 idempotence: this outcome already settled a prediction -> done
    const already = (db.predictions || []).find(p => p && p.settled && p.settledByOutcomeId === oid);
    if (already) return already;
    const candidates = (db.predictions || []).filter(p => p && p.taskId === outcome.taskId &&
      !p.settled && !p.superseded &&
      (!p.createdAt || !outcome.completedAt || p.createdAt <= outcome.completedAt));
    if (!candidates.length) return null;
    const target = candidates.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
    target.settled = true;
    target.settledByOutcomeId = oid;
    target.settledAt = Date.now();
    if (facts.actualMin != null) target.actualMin = facts.actualMin;
    if (facts.source) target.source = facts.source;
    target.completed = !!facts.completed;
    if (facts.reschedules != null) target.reschedules = facts.reschedules;
    if (facts.overrun != null) target.overrun = facts.overrun;
    if (facts.deadlineMet != null) target.deadlineMet = !!facts.deadlineMet;
    return target;
  }

  /* compatibility wrapper kept for legacy callers (Ledger null-actual path);
     settlement AUTHORITY lives in settlePredictionForOutcome above. */
  function settlePrediction(taskId, facts) {
    const p = findOpenPrediction(taskId);
    if (!p) return null;
    p.settled = true;
    if (facts.actualMin != null) p.actualMin = facts.actualMin;
    if (facts.source) p.source = facts.source;
    p.completed = !!facts.completed;
    if (facts.reschedules != null) p.reschedules = facts.reschedules;
    if (facts.overrun != null) p.overrun = facts.overrun;
    if (facts.deadlineMet != null) p.deadlineMet = !!facts.deadlineMet;
    p.settledAt = Date.now();
    return p;
  }

  /* ---- shared planning state (single source of scheduling truth) ------
     One pass builds per-day occupancy (fixed / protected / movable / done)
     and per-task expected-vs-satisfied effort, then Planning turns it into
     authoritative day states. horizonModel (robustness) AND monitorStatus
     (feasibility) BOTH consume it, so the scheduler, monitor and robustness
     can never disagree about what fits. */
  function buildDayStates(daysList, prof, override, now) {
    if (!globalThis.Planning) return null;
    const s = db.settings, today = U.today();
    const window = { start: s.taskWindowStart ?? 8 * 60, end: s.taskWindowEnd || 21 * 60 };
    const dailyCap = s.dailyCapMinutes > 0 ? s.dailyCapMinutes : Infinity;
    const lastDay = daysList[daysList.length - 1] || today;
    const taskList = (override && override.tasks) || db.tasks;

    const occ = {};
    const ensure = d => occ[d] || (occ[d] = { fixed: [], protected: [], movable: [], done: [] });
    // fixed calendar occupancy (events + holidays) — reduces wall clock only
    for (const o of expand(today, lastDay, { all: true })) {
      if (o.isTask) continue;
      if (o.isHoliday) { ensure(o.date).fixed.push({ s: window.start, e: window.end }); continue; }
      if (o.start == null) continue;
      ensure(o.date).fixed.push({ s: o.start, e: o.end });
    }

    // scheduled work that a (possibly new) conflict displaces becomes debt,
    // not satisfied capacity — so a new event correctly creates infeasibility.
    const conflictKeys = override ? new Set() : new Set((findConflicts() || []).map(c => c.taskId + '|' + c.blockIdx));
    const demand = [];
    const blockDatesById = new Map();
    for (const t of taskList) {
      if (t.completed) continue;
      let satisfied = 0;
      let actualDone = 0;                 // genuine completed effort
      const blockDates = [];
      let lastEnd = null;                 // {date, minute}: latest scheduled/pending block end
      (t.blocks || []).forEach((b, i) => {
        if (b.date < today || b.date > lastDay) return;
        const len = Math.max(0, b.end - b.start);
        if (b.done) {
          ensure(b.date).done.push({ s: b.start, e: b.end });
          satisfied += len;
          if (Number.isFinite(+b.actualMin)) actualDone += +b.actualMin;
          if (!lastEnd || b.date > lastEnd.date || (b.date === lastEnd.date && b.end > lastEnd.minute))
            lastEnd = { date: b.date, minute: b.end };
          return;
        }
        if (conflictKeys.has(t.id + '|' + i)) return;         // displaced → debt
        (t.flexibility === 'protected' ? ensure(b.date).protected : ensure(b.date).movable)
          .push({ s: b.start, e: b.end });
        satisfied += len; blockDates.push(b.date);
        if (!lastEnd || b.date > lastEnd.date || (b.date === lastEnd.date && b.end > lastEnd.minute))
          lastEnd = { date: b.date, minute: b.end };
      });
      blockDatesById.set(t.id, blockDates);
      const expected = Learning.expectedDurationMin(t, prof);       // statistical view (robustness)
      const planned = Learning.plannedDurationMin(t, prof);          // §4 authoritative scheduled duration
      demand.push({
        id: t.id, title: t.title, deadline: t.deadline, earliestStart: t.earliestStart,
        dependencies: t.dependencies || [], expected, planned, satisfied,
        placedMin: satisfied, estimate: t.estimatedDuration || planned, weight: 1,
        lastEnd, actualDone
      });
    }

    const reliabilityByDay = {};
    for (const d of daysList) {
      const context = globalThis.Learning
        ? Learning.reliabilityContext(d, taskList, window, prof)
        : null;
      reliabilityByDay[d] = reliabilityFactor(d, prof, context);
    }
    const dayState = {};
    for (const d of daysList) {
      const nowMinute = (now && now.date === d) ? now.minute : null;   // §2 exclude elapsed time
      dayState[d] = Planning.dayCapacity(occ[d] || {}, window, dailyCap, reliabilityByDay[d], nowMinute);
    }
    return { today, daysList, window, dailyCap, occ, reliabilityByDay, dayState, demand, blockDatesById, now: now || null };
  }

  /* A robustness model derived from the shared day states (capacity =
     remaining task budget, fixed = merged event occupancy, so overlapping
     events are counted once and meetings never eat the task cap). Deadline
     safety is judged by each task's PREDICTED completion INSTANT from the
     shared engine, not just the date a block happens to sit on. */
  function horizonModel(days, profile, now, pre) {
    if (!globalThis.Learning) return null;
    const prof = profile || Learning.profile(db.outcomes || []);
    const states = (pre && pre.states) || buildDayStates(days, prof, null, now || planningNow());
    if (!states) return null;
    const { dayState, demand, blockDatesById, window, dailyCap } = states;
    // one shared pass: predicted completion instants + dependency gates
    const built = (pre && pre.built) || Planning.build({ today: states.today, days, window, dailyCap,
      occupancyByDay: states.occ, reliabilityByDay: states.reliabilityByDay, now: states.now,
      tasks: demand.map(t => ({ id: t.id, title: t.title, deadline: t.deadline,
        earliestStart: t.earliestStart, dependencies: t.dependencies,
        expectedMin: t.planned, satisfiedMin: t.satisfied, lastEnd: t.lastEnd })) });
    const finish = built.gates;
    const tasks = demand.map(t => {
      const blockDates = blockDatesById.get(t.id) || [];
      const comp = finish.get(t.id);
      let deadlineSafe;
      if (!t.deadline) deadlineSafe = comp !== null;          // unfinished chain task isn't "safe"
      else if (comp) deadlineSafe = comp.date <= t.deadline;   // chronologically-latest finish day
      else deadlineSafe = false;                               // cannot finish by its window
      return {
        id: t.id, title: t.title, deadline: t.deadline, estimate: t.estimate,
        placedMin: t.placedMin, blockDates, lastDate: (comp ? comp.date : blockDates.slice().sort().pop()) || null,
        finishMinute: comp ? comp.minute : null, weight: 1, deadlineSafe
      };
    });
    let capacity = 0;
    const fixedByDate = new Map();
    for (const d of days) {
      const st = dayState[d]; if (!st) continue;
      capacity += st.taskBudget;
      if (st.fixedMin > 0) fixedByDate.set(d, [{ s: window.start, e: window.start + st.fixedMin }]);
    }
    const total = demand.reduce((n, t) => n + t.estimate, 0);
    return { days, window, capacity, fixedByDate, tasks, total, dayState, completionBy: finish };
  }

  /* Current plan-robustness (0–100) + calibration-gated probability. */
  function planRobustness(days, pre) {
    if (!globalThis.Learning) return { score: null, probability: null, calibrated: false };
    const prof = (pre && pre.profile) || Learning.profile(db.outcomes || []);
    const daysList = days || Array.from({ length: 7 }, (_, i) => U.addDays(U.today(), i));
    const model = horizonModel(daysList, prof, pre && pre.now, pre);
    const calib = globalThis.Ledger ? Ledger.calibration(db.predictions || []) : null;
    const r = Learning.robustnessOf(model, prof, calib);
    return { score: r.score, probability: r.probability, calibrated: r.calibrated,
      estimateLabel: r.estimateLabel, mature: r.mature, intervalLow: r.intervalLow,
      intervalHigh: r.intervalHigh, confidence: r.confidence, drivers: r.drivers,
      /* §23 headroom, straight from the authoritative model — the UI quotes
         these instead of inventing a buffer of its own. */
      need: r.need, capacity: r.capacity, bufferMin: r.bufferMin, coverage: r.coverage,
      model, profile: prof };
  }

  /* learned reliability discount for a day (neutral 1 when no data). */
  function reliabilityFactor(date, prof, context) {
    if (!prof || !globalThis.Learning) return 1;
    return Learning.dayReliability(date, prof, context || null);
  }

  /* §2 — the single "now" every engine must share: exact date + minute.
     One place reads the clock, so scheduler, planning, monitor, robustness
     and recovery never disagree about what counts as elapsed. */
  function planningNow() {
    const n = U.nowMin();
    return { date: U.today(), minute: n };
  }

  /* Forward feasibility — one authoritative Planning.build pass: the SAME
     per-day capacity, forward-aware dependency gates and EDF reserve that
     recovery will later use, so nothing can disagree. */
  function monitorStatus(days, nowIn) {
    if (!globalThis.Learning || !globalThis.Monitor || !globalThis.Planning) return null;
    const today = U.today();
    const now = nowIn || planningNow();
    const prof = Learning.profile(db.outcomes || []);

    let daysList = (days || Array.from({ length: 7 }, (_, i) => U.addDays(today, i))).slice();
    let maxDl = daysList[daysList.length - 1] || today;
    for (const t of db.tasks) if (!t.completed && t.deadline && t.deadline > maxDl) maxDl = t.deadline;
    if (maxDl > (daysList[daysList.length - 1] || today)) {
      daysList = [];
      for (let d = today, guard = 0; U.cmp(d, maxDl) <= 0 && guard < 45; d = U.addDays(d, 1), guard++) daysList.push(d);
    }

    const states = buildDayStates(daysList, prof, null, now);
    if (!states) return null;
    const { window, dailyCap } = states;

    const tasks = states.demand.map(t => ({
      id: t.id, title: t.title, deadline: t.deadline, earliestStart: t.earliestStart,
      dependencies: t.dependencies, expectedMin: t.planned, satisfiedMin: t.satisfied,
      lastEnd: t.lastEnd
    }));
    const built = Planning.build({ today, days: daysList, window, dailyCap, tasks,
      occupancyByDay: states.occ, reliabilityByDay: states.reliabilityByDay, now: states.now });

    const overbook = Planning.overbookFromStates(states.occ, window, daysList);
    /* Reuse the day states and forward pass just built above — the robustness
       model is the same computation, so recomputing it doubled monitor cost. */
    const rb = planRobustness(daysList, { states, built, profile: prof, now });

    const merged = [...overbook.map(o => ({ kind: 'overbooked', date: o.date, deadline: o.date,
      taskIds: [], titles: [], needMin: Math.round(o.loadMin), reliableMin: Math.round(o.capMin),
      deficitMin: Math.max(0, Math.round(o.loadMin - o.capMin)),
      outOfWindow: !!o.outOfWindow, severity: 'high' })), ...built.risks]
      .sort((a, b) => b.deficitMin - a.deficitMin);
    const top = merged[0] || null;
    const analysis = { ok: merged.length === 0, robustness: rb.score, risks: merged, top,
      headline: Monitor.headline(top) };

    return { analysis, robustness: rb, profile: prof, daysList, window, dailyCap,
      dayState: built.dayState, demand: states.demand, gates: built.gates };
  }

  /* A recovery context whose validate / deficit / robustness hooks ALL route
     back through the shared Planning model + authoritative validator, so a
     repair the UI can show is a repair applyChanges() will accept. */
  function simulatedTasks(moves) {
    const clone = db.tasks.filter(t => !t.completed).map(t => ({
      id: t.id, title: t.title, project: t.project, deadline: t.deadline,
      earliestStart: t.earliestStart, flexibility: t.flexibility,
      estimatedDuration: t.estimatedDuration, dependencies: t.dependencies || [],
      completed: t.completed,
      blocks: (t.blocks || []).map(b => ({ date: b.date, start: b.start, end: b.end, done: !!b.done }))
    }));
    const byId = new Map(clone.map(t => [t.id, t]));
    for (const c of (moves || [])) {
      const t = byId.get(c.taskId); if (!t) continue;
      if (c.kind === 'remove') { t.blocks.splice(c.idx, 1); continue; }
      if (c.kind === 'add') { t.blocks.push({ ...c.block, done: false }); continue; }
      const b = t.blocks[c.idx]; if (b) Object.assign(b, c.to);
    }
    return clone;
  }
  function repairContext(days, profIn, nowIn) {
    if (!globalThis.Planning || !globalThis.Learning || !globalThis.Monitor) return null;
    const s = db.settings, today = U.today();
    const now = nowIn || planningNow();     // §2 single shared now
    const prof = profIn || Learning.profile(db.outcomes || []);
    let daysList = (days || Array.from({ length: 7 }, (_, i) => U.addDays(today, i))).slice();
    let maxDl = daysList[daysList.length - 1] || today;
    for (const t of db.tasks) if (!t.completed && t.deadline && t.deadline > maxDl) maxDl = t.deadline;
    if (maxDl > (daysList[daysList.length - 1] || today)) {
      daysList = [];
      for (let d = today, guard = 0; U.cmp(d, maxDl) <= 0 && guard < 45; d = U.addDays(d, 1), guard++) daysList.push(d);
    }
    const window = { start: s.taskWindowStart ?? 8 * 60, end: s.taskWindowEnd || 21 * 60 };
    const fixedByDate = new Map();
    for (const o of expand(today, maxDl, { all: true })) {
      if (o.isTask) continue;
      if (o.isHoliday) { fixedByDate.set(o.date, [...(fixedByDate.get(o.date) || []), { s: window.start, e: window.end }]); continue; }
      if (o.start == null) continue;
      fixedByDate.set(o.date, [...(fixedByDate.get(o.date) || []), { s: o.start, e: o.end }]);
    }
    const baseTasks = db.tasks.filter(t => !t.completed).map(t => ({
      id: t.id, title: t.title, deadline: t.deadline, flexibility: t.flexibility,
      estimatedDuration: t.estimatedDuration, dependencies: t.dependencies || [],
      blocks: (t.blocks || []).map((b, idx) => ({ date: b.date, start: b.start, end: b.end, done: !!b.done, idx }))
    }));

    const totalDeficit = states => states.risks
      ? states.risks.reduce((n, r) => n + (r.deficitMin || 0), 0) : 0;
    const buildFor = tasks => {
      const states = buildDayStates(daysList, prof, { tasks }, now);
      if (!states) return null;
      return Planning.build({ today, days: daysList, window, dailyCap: states.dailyCap,
        occupancyByDay: states.occ, reliabilityByDay: states.reliabilityByDay, now: states.now,
        tasks: states.demand.map(t => ({ id: t.id, title: t.title, deadline: t.deadline,
          earliestStart: t.earliestStart, dependencies: t.dependencies, expectedMin: t.planned,
          satisfiedMin: t.satisfied, lastEnd: t.lastEnd })) });
    };
    const robustnessFor = tasks => {
      const states = buildDayStates(daysList, prof, { tasks }, now);
      if (!states) return null;
      const m = modelFromStates(daysList, states, prof);
      return Learning.robustnessOf(m, prof, null).score;
    };
    // §1 dependency instants: each task's earliest legal START comes straight
    // from the shared model (prereq completions + now + earliestStart).
    const compOf = buildFor(baseTasks) || {};
    const earliest = compOf.earliestStartByTask || new Map();
    const taskGates = {};
    for (const [id, g] of earliest) if (g) taskGates[id] = g;
    const reliabilityByDay = {};
    for (const d of daysList) {
      reliabilityByDay[d] = reliabilityFactor(d, prof,
        globalThis.Learning ? Learning.reliabilityContext(d, baseTasks, window, prof) : null);
    }

    /* §30 holiday agreement. validateSchedule REJECTS a block placed on a
       holiday (when the holidays setting is on), but this context used to tell
       Recovery `holidays: null` — so Recovery happily proposed a move onto a
       holiday and the user's Apply came back "Repair failed validation —
       nothing changed". The engine that proposes must see the same constraints
       as the validator that gates it, so the horizon's holidays are supplied
       here exactly as validation computes them. */
    const holidaySet = s.holidays
      ? new Set(holidaysRange(today, maxDl))
      : null;

    return {
      today, now, nowMin: now.minute, days: daysList, tasks: baseTasks, fixedByDate,
      dayWindow: window, holidays: holidaySet, profile: prof, taskGates, reliabilityByDay,
      caps: { dailyCap: s.dailyCapMinutes > 0 ? s.dailyCapMinutes : Infinity },
      // authoritative hooks:
      validate(moves) {
        const sim = simulatedTasks(moves);
        const allBlocks = sim.flatMap(t => t.blocks.map(b => ({ ...b, taskId: t.id })));
        const v = validateSchedule(allBlocks, {});
        return { valid: v.valid, capViolations: v.capViolations };
      },
      deficit(moves) { const built = buildFor(simulatedTasks(moves)); return built ? totalDeficit(built) : null; },
      robustness(moves) { return robustnessFor(simulatedTasks(moves)); }
    };
  }
  /* robustness model straight from a buildDayStates result (shared fields) */
  function modelFromStates(daysList, states, prof) {
    const { dayState, demand, blockDatesById, window } = states;
    const tasks = demand.map(t => {
      const blockDates = blockDatesById.get(t.id) || [];
      const lastDate = blockDates.slice().sort().pop() || null;
      return { id: t.id, title: t.title, deadline: t.deadline, estimate: t.estimate,
        placedMin: t.placedMin, blockDates, lastDate, weight: 1,
        deadlineSafe: !t.deadline || (lastDate ? lastDate <= t.deadline : true) };
    });
    let capacity = 0; const fixedByDate = new Map();
    for (const d of daysList) {
      const st = dayState[d]; if (!st) continue;
      capacity += st.taskBudget;
      if (st.fixedMin > 0) fixedByDate.set(d, [{ s: window.start, e: window.start + st.fixedMin }]);
    }
    return { days: daysList, window, capacity, fixedByDate, tasks, total: demand.reduce((n, t) => n + t.estimate, 0), dayState };
  }

  /* async boot: hydrate from IndexedDB (or LS fallback) */
  const ready = init().then(async () => {
    notify();
  });

  return {
    COLORS, HOLIDAY_CAL,
    events, cals, settings, setSetting, findEvent, calById, allCals, visibleCalIds, getData,
    onChange,
    persistenceStatus, retryPersistence, onPersistenceChange, rebase, onSessionEvent, hasActiveSession: hasActiveLocalRun,
    latestPlanProvenance: () => { const keys = Object.keys(db.syncState || {}).filter(k => k.startsWith('planprov:')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })); return keys.length ? db.syncState[keys[keys.length - 1]] : null; },
    getSyncRow, allSyncRows, setSyncRow, delSyncRow, integrityReport,
    tx, undo, redo, canUndo, canRedo, lastUndoLabel,
    addCal, updateCal, setCalVisible, deleteCal,
    addEvent, updateEvent, replaceEvent, removeEvent,
    addException, addOverride, splitAt, replaceData,
    normalize, expand, occurrenceOf, holidaysFor,
    TASKS_CAL,
    outcomes: () => db.outcomes || [],
    predictions, addPrediction, findOpenPrediction, settlePrediction, settlePredictionForOutcome, planRobustness, horizonModel, monitorStatus, repairContext, planningNow,
    tasks, findTask, normalizeTask,
    addTask, updateTask, removeTask, setTaskCompleted,
    toggleTaskBlock, completeBlock, startBlock, pauseBlock, resumeBlock, stopBlock, measuredMinutes, sessionState, skipBlock, sumGenuineActual,
    proposeOverrunRepair, moveTaskBlock, removeTaskBlock, scheduleTasks, recordOutcome,
    computePlan, preplanState, plannedTargetForTask, proposeSchedule, applyChanges, findConflicts, proposeConflictFix, proposeNotFinished,
    validateSchedule,
    getSubs, getSub, addSub, updateSub, removeSub, replaceSubscriptionEvents,
    setSubStatus, isReadOnlyEvent, isReadOnlyCal, subCalId,
    init, ready, flush, getFired, markFired,
    /* test-only hooks: deterministic persistence fault injection */
    _persistence: {
      setFault(fn) { _fault = fn; },
      setRetryDelay(ms) { retryDelayOverride = ms; },
      reset() { _fault = null; retryDelayOverride = null; persistAttempt = 0; persistenceError = null; staleDetected = false; }
    },
    /* test-only hook: shrink the cross-tab session lease so a crashed-owner
       reclaim can be proven deterministically and in milliseconds. Passing null
       for both restores the production 30s TTL / 10s sweep. */
    _claims: {
      setTiming({ ttlMs = null, sweepMs = null } = {}) {
        // Validate eagerly: a bad value must fail at the call site, not later
        // inside an interval tick where the stack no longer points at the cause.
        claimTtlOverride = ttlMs; claimSweepOverride = sweepMs;
        effectiveTtl(); effectiveSweep();
        if (hbIntervalHandle) { clearInterval(hbIntervalHandle); hbIntervalHandle = null; }
        if (claimTtlOverride != null || claimSweepOverride != null) startClaimSweep();
      },
      reset() { this.setTiming({ ttlMs: null, sweepMs: null }); },
      get ttlMs() { return effectiveTtl(); }
    }
  };
})();

if (typeof globalThis !== "undefined") { const _g = /** @type {any} */ (globalThis); _g["Store"] = Store; }
