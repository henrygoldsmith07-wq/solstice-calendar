'use strict';
/* ------------------------------------------------------------------ *
 * IDB — storage layer for Solstice.
 *
 * Primary driver: IndexedDB, database `solstice`, schemaVersion 4.
 * Fallback driver: a single localStorage blob (`solstice.idb`) with the
 * same logical stores — used where IndexedDB is unavailable (file://,
 * very old browsers, jsdom). Both drivers share the same data-shape
 * migrations; structural migrations (object stores/indexes) are
 * inherently IndexedDB-only.
 *
 * Object stores
 *   events(id) · tasks(id) · calendars(id) · settings(key)
 *   reminders(id) · scheduleBlocks([taskId,i]) · syncState(key)
 *   history(seq, autoIncrement) · subscriptions(id) · analytics(id)
 *   predictions(id)
 *
 * Version ladder (real migrations, each step idempotent):
 *   v1 → v2  legacy localStorage import: solstice.v1 blob split into
 *            events/tasks/calendars + task.blocks moved into
 *            scheduleBlocks rows + solstice.fired → reminders +
 *            UI prefs copied back to solstice.prefs. Legacy keys are
 *            removed only after a fully successful transaction.
 *   v2 → v3  scheduleBlocks gets a by-date index; settings defaults
 *            backfilled (planner caps/breaks).
 *   v3 → v4  syncState store added; history compaction capped at 200;
 *            meta.schemaVersion stamped.
 *   v4 → v5  subscriptions store for read-only ICS URL feeds.
 *   v5 → v6  analytics store: per-task planning outcomes feeding
 *            scheduler calibration (estimates, hours, chunk lengths).
 *   v6 → v7  predictions store: the backtest ledger — predicted
 *            robustness/duration vs settled actual outcomes, used to
 *            calibrate a true probability once enough history exists.
 * Fresh databases run every step sequentially on empty stores.
 * ------------------------------------------------------------------ */
const IDB = (() => {

  const NAME = 'solstice';
  const VERSION = 7;
  const LS_FALLBACK = 'solstice.idb';
  const LEGACY_BLOB = 'solstice.v1';
  const LEGACY_FIRED = 'solstice.fired';
  const PREFS_KEY = 'solstice.prefs';

  const UI_PREF_KEYS = ['theme', 'time24', 'hourH', 'showWeekNum', 'defaultView', 'displayTz', 'secondaryTz'];

  const hasIDB = () => typeof indexedDB !== 'undefined' && !!indexedDB.open;

  /* ---------------- tiny promise helpers ---------------- */


  function openIDB() {
    return new Promise((res, rej) => {
      const rq = indexedDB.open(NAME, VERSION);
      rq.onupgradeneeded = ev => {
        try { migrateStructure(rq.result, rq.transaction, ev.oldVersion); }
        catch (e) { rq.transaction.abort(); rej(e); }
      };
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    });
  }

  function ensureCore(db, tx) {
    if (!db.objectStoreNames.contains('events')) db.createObjectStore('events', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('calendars')) db.createObjectStore('calendars', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('tasks')) db.createObjectStore('tasks', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
    if (!db.objectStoreNames.contains('reminders')) db.createObjectStore('reminders', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('scheduleBlocks'))
      db.createObjectStore('scheduleBlocks', { keyPath: ['taskId', 'i'] });
  }

  /* Structural migration steps — executed inside onupgradeneeded. */
  function migrateStructure(db, tx, oldVersion) {
    // v1 → v2 : core stores (+ legacy data import below, same transaction)
    ensureCore(db, tx);
    if (oldVersion < 2) {
      const imported = importLegacyRows();
      for (const e of imported.events) tx.objectStore('events').put(e);
      for (const c of imported.calendars) tx.objectStore('calendars').put(c);
      for (const t of imported.tasks) tx.objectStore('tasks').put(t);
      for (const b of imported.blocks) tx.objectStore('scheduleBlocks').put(b);
      for (const r of imported.reminders) tx.objectStore('reminders').put(r);
      for (const [k, v] of Object.entries(imported.settings))
        tx.objectStore('settings').put({ key: k, value: v });
      tx.objectStore('settings').put({ key: 'legacyImported', value: true });
      if (tx.addEventListener) tx.addEventListener('complete', finishLegacyRemoval);
      else tx.oncomplete = finishLegacyRemoval;
    }
    // v2 → v3 : date index on blocks + planner default backfill
    if (oldVersion < 3) {
      const sb = tx.objectStore('scheduleBlocks');
      if (!sb.indexNames.contains('byDate')) sb.createIndex('byDate', 'date');
      const st = tx.objectStore('settings');
      [['dailyCapMinutes', 240], ['breakAfterMinutes', 90], ['breakMinutes', 15]]
        .forEach(([k, v]) => {
          const g = st.get(k);
          g.onsuccess = () => { if (g.result === undefined) st.put({ key: k, value: v }); };
        });
    }
    // v3 → v4 : syncState + durable history + version stamp
    if (oldVersion < 4) {
      if (!db.objectStoreNames.contains('syncState')) db.createObjectStore('syncState', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('history'))
        db.createObjectStore('history', { keyPath: 'seq', autoIncrement: true });
      compactHistory(tx);
    }
    // v4 → v5 : subscriptions store (read-only ICS URL feeds)
    if (!db.objectStoreNames.contains('subscriptions'))
      db.createObjectStore('subscriptions', { keyPath: 'id' });
    if (!db.objectStoreNames.contains('analytics'))
      db.createObjectStore('analytics', { keyPath: 'id' });
    // v6 → v7 : predictions store — the backtest ledger (predicted vs actual)
    if (!db.objectStoreNames.contains('predictions'))
      db.createObjectStore('predictions', { keyPath: 'id' });
    tx.objectStore('settings').put({ key: 'meta', value: { schemaVersion: VERSION } });
  }

  function compactHistory(tx) {
    const h = tx.objectStore('history');
    const all = h.getAll();
    all.onsuccess = () => {
      const rows = (all.result || []).sort((a, b) => a.seq - b.seq);
      if (rows.length <= 200) return;
      for (const r of rows.slice(0, rows.length - 200)) h.delete(r.seq);
    };
  }

  /* ---------------- legacy v1 data extraction (shared by drivers) ------- */

  function readLS(k) {
    try { return typeof localStorage !== 'undefined' ? localStorage.getItem(k) : null; }
    catch (e) { return null; }
  }

  function importLegacyRows() {
    let blob = null;
    try { blob = JSON.parse(readLS(LEGACY_BLOB) || 'null'); } catch (e) { blob = null; }
    let fired = [];
    try { fired = JSON.parse(readLS(LEGACY_FIRED) || '[]'); } catch (e) { fired = []; }

    const events = Array.isArray(blob && blob.events) ? blob.events : [];
    const cals = Array.isArray(blob && blob.cals) ? blob.cals : [];
    const rawTasks = Array.isArray(blob && blob.tasks) ? blob.tasks : [];
    const settingsIn = (blob && blob.settings) || {};

    const tasks = [], blocks = [];
    rawTasks.forEach(t => {
      const copy = { ...t };
      delete copy.blocks;
      tasks.push(copy);
      (t.blocks || []).forEach((b, i) => blocks.push({
        id: `${t.id}|${i}`, taskId: t.id, i,
        date: b.date, start: b.start, end: b.end, done: !!b.done
      }));
    });
    // UI prefs are pulled OUT of the IDB-bound settings
    const idbSettings = {};
    for (const [k, v] of Object.entries(settingsIn)) {
      if (!UI_PREF_KEYS.includes(k)) idbSettings[k] = v;
    }

    // UI prefs go back to localStorage under their own tiny key
    const prefs = {};
    UI_PREF_KEYS.forEach(k => { if (settingsIn[k] !== undefined) prefs[k] = settingsIn[k]; });
    try { if (Object.keys(prefs).length && typeof localStorage !== 'undefined') localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) { /* noop */ }

    return {
      events, calendars: cals, tasks, blocks,
      reminders: (fired || []).map(id => ({ id })),
      settings: idbSettings, prefs
    };
  }

  function finishLegacyRemoval() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(LEGACY_BLOB);
        localStorage.removeItem(LEGACY_FIRED);
      }
    } catch (e) { /* noop */ }
  }

  /* ---------------- localStorage fallback driver ---------------- */

  function lsDriver() {
    const loadBlob = () => {
      try { return JSON.parse(readLS(LS_FALLBACK) || 'null') || null; } catch (e) { return null; }
    };
    const saveBlob = b => {
      localStorage.setItem(LS_FALLBACK, JSON.stringify(b));
    };
    /** @type {{meta:any, stores:any}} */
    /** @type {{meta:any, stores:any}} */ let blob = loadBlob() || { meta: {}, stores: {} };

    function ensure(name, target = blob) {
      if (!target.stores[name]) target.stores[name] = {};
      return target.stores[name];
    }
    const keyOf = (name, row) =>
      name === 'scheduleBlocks' ? row.taskId + '|' + row.i
        : name === 'history' ? row.seq
        : row[(name === 'settings' || name === 'syncState') ? 'key' : 'id'];

    // one-shot legacy v1 import (same shared extractor as the IDB path)
    if (!blob.meta.legacyImported && readLS(LEGACY_BLOB)) {
      const imp = importLegacyRows();
      const byStore = {
        events: imp.events, calendars: imp.calendars, tasks: imp.tasks,
        reminders: imp.reminders, scheduleBlocks: imp.blocks
      };
      for (const [name, rows] of Object.entries(byStore)) {
        const st = ensure(name);
        rows.forEach(row => { st[keyOf(name, row)] = row; });
      }
      for (const [k, v] of Object.entries(imp.settings)) ensure('settings')[k] = { key: k, value: v };
      blob.meta.legacyImported = true;
      saveBlob(blob);
      finishLegacyRemoval();
    }

    return Promise.resolve({
      mode: 'ls',
      async getAll(name) {
        return Object.values(ensure(name)).map(r => JSON.parse(JSON.stringify(r)));
      },
      /* §6 multi-tab: optimistic revision check. `expectRev` must match the
         stored rev or the write is rejected (code 'stale-rev') instead of
         silently last-write-winning. On success the rev is bumped atomically
         with the data and the new rev is returned. */
      async write(ops, expectRev) {
        if ((blob.meta.rev || 0) !== (expectRev != null ? expectRev : (blob.meta.rev || 0))) {
          const e = /** @type {any} */ (new Error('stale revision: another tab committed newer state'));
          e.code = 'stale-rev'; throw e;
        }
        const next = JSON.parse(JSON.stringify(blob));
        for (const op of ops) {
          const st = ensure(op.store, next);
          for (const k of op.dels || []) delete st[k];
          for (const row of op.puts || []) st[keyOf(op.store, row)] = JSON.parse(JSON.stringify(row));
        }
        next.meta = { ...next.meta, rev: (next.meta.rev || 0) + 1 };
        saveBlob(next);
        blob = next;
        return blob.meta.rev;
      },
      async getMeta() { return JSON.parse(JSON.stringify(blob.meta || {})); },
      async setMeta(patch) {
        const next = JSON.parse(JSON.stringify({ ...blob, meta: { ...blob.meta, ...patch } }));
        saveBlob(next);
        blob = next;
      }
    });
  }

  /* ---------------- IndexedDB driver ---------------- */

  function idbDriver(db) {
    /* scheduleBlocks uses an array keyPath ([taskId, i]) while the Store's
       diff layer addresses rows with 'taskId|i' strings — translate back so
       deletions of shrunk block lists actually land (otherwise stale rows
       survive and resurrect as ghost blocks on the next reload). */
    function keyFor(name, k) {
      if (name === 'scheduleBlocks' && typeof k === 'string') {
        const p = k.lastIndexOf('|');
        if (p >= 0) return [k.slice(0, p), Number(k.slice(p + 1))];
      }
      return k;
    }
    async function getAll(name) {
      const rows = await new Promise((res, rej) => {
        const r = db.transaction(name, 'readonly').objectStore(name).getAll();
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      });
      return rows.map(r => JSON.parse(JSON.stringify(r)));
    }
    /* §6 multi-tab: data + revision bump happen in ONE transaction, and the
       write only proceeds if the on-disk rev still matches the writer's
       `expectRev`. A tab that drifted behind is rejected ('stale-rev') before
       touching a single row — no silent last-write-win. */
    async function write(ops, expectRev) {
      if (!ops.length) return;
      const names = [...new Set(ops.map(o => o.store))];
      if (!names.includes('settings')) names.push('settings');
      return await new Promise((res, rej) => {
        const tx = db.transaction(names, 'readwrite');
        const metaStore = tx.objectStore('settings');
        const metaReq = metaStore.get('meta');
        metaReq.onsuccess = () => {
          const meta = (metaReq.result && metaReq.result.value) || {};
          if (expectRev != null && (meta.rev || 0) !== expectRev) {
            tx.abort();
            const e = /** @type {any} */ (new Error('stale revision: another tab committed newer state'));
            e.code = 'stale-rev';
            rej(e);
            return;
          }
          const nextRev = (meta.rev || 0) + 1;
          for (const op of ops) {
            const st = tx.objectStore(op.store);
            for (const k of op.dels || []) st.delete(keyFor(op.store, k));
            for (const row of op.puts || []) st.put(row);
          }
          metaStore.put({ key: 'meta', value: { ...meta, rev: nextRev } });
          tx.oncomplete = () => res(nextRev);
          tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error);
        };
        metaReq.onerror = () => rej(metaReq.error);
      });
    }
    async function getMeta() {
      const row = await new Promise((res, rej) => {
        const r = db.transaction('settings', 'readonly').objectStore('settings').get('meta');
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      });
      return (row && row.value) || {};
    }
    return {
      mode: 'idb', getAll, write, getMeta,
      close: () => db.close(),
      async setMeta(patch) {
        const cur = await getMeta();
        await write([{ store: 'settings', puts: [{ key: 'meta', value: { ...cur, ...patch } }] }]);
      }
    };
  }

  /* ---------------- public init ---------------- */

  /** @type {Promise<any>|null} */
  let driverPromise = null;

  function init() {
    if (!driverPromise) {
      driverPromise = (async () => {
        if (hasIDB()) {
          try {
            const db = await openIDB();
            return await idbDriver(db);
          } catch (e) { console.error('IDB open failed, falling back to localStorage', e); }
        }
        return lsDriver();
      })().catch(e => { driverPromise = null; throw e; });
    }
    return driverPromise;
  }

  return {
    init, NAME, VERSION, UI_PREF_KEYS, PREFS_KEY,
    _importLegacyRows: importLegacyRows,
    _hasIDB: hasIDB,
    _reset: () => { driverPromise = null; } // test hook: forget cached driver
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["IDB"] = IDB; }
