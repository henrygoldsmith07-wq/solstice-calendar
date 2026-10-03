'use strict';
/* ------------------------------------------------------------------ *
 * Reminders — reliable local reminder scheduling.
 *
 * Model notes (kept honest):
 *   • an occurrence may carry SEVERAL reminder offsets (`o.reminders`:
 *     minutes before start) as well as the legacy single `o.reminder`;
 *   • each offset is its own due/missed entry, keyed stably across
 *     reschedules (the scheduled wall time is part of the key, so moving
 *     an occurrence re-arms its reminders);
 *   • missed reminders (within the grace window) are queued so the app
 *     can re-surface them when the user returns — never silently lost;
 *   • delivery depends on Solstice being open (tab, PWA or Tauri shell).
 *     Closed-app delivery is NOT promised anywhere in this model — a
 *     future native scheduler can plug into this same offset pipeline.
 * ------------------------------------------------------------------ */
const Reminders = (() => {
  const GRACE_MS = 60 * 60 * 1000;
  const MAX_TICK_MS = 60000;
  const MIN_TICK_MS = 250;

  function reminderKey(o, reminder, start, zone) {
    // `o.key` identifies the logical occurrence and intentionally remains
    // stable when that occurrence is moved. Include its scheduled wall time
    // so a reminder that fired before a reschedule does not suppress the
    // reminder for the new time. Timezone is part of the schedule too.
    return `${o.key}|${o.date}|${start}|${zone || ''}|${reminder}`;
  }

  /* offsets (minutes before start) for an occurrence: the multi-offset list
     when present, otherwise the legacy single reminder field. */
  function offsetsOf(o) {
    /* reject null/blank first: Number(null) === 0 would silently invent an
       "at start" reminder out of an empty slot. Numeric strings from old
       imported records remain supported. */
    const clean = vals => vals
      .filter(v => v !== null && v !== undefined && !(typeof v === 'string' && v.trim() === ''))
      .map(v => Number(v))
      .filter(v => Number.isFinite(v) && v >= 0);
    if (Array.isArray(o.reminders)) return clean(o.reminders);
    return o.reminder == null ? [] : clean([o.reminder]);
  }

  function computeDue(occs, now, fired) {
    const due = [], missed = [], stale = [];
    const seen = new Set(fired);
    let nextAt = null;
    for (const o of occs) {
      if (!o || o.start == null) continue;
      const offsets = offsetsOf(o);
      if (!offsets.length) continue;
      // Persisted/imported data can predate current validation. Never let a
      // malformed reminder poison date arithmetic or get marked as fired.
      const start = Number(o.start);
      if (!Number.isFinite(start) || start < 0 || start >= 24 * 60) continue;

      let startMs;
      const zone = o.ev && o.ev.tz;
      try {
        if (globalThis.TZ && TZ.isValidZone(zone)) {
          startMs = TZ.wallToUtc(o.date, start, zone);
        } else {
          const local = new Date(String(o.date || '') + 'T00:00:00');
          if (!Number.isFinite(local.getTime())) continue;
          local.setMinutes(local.getMinutes() + start);
          startMs = local.getTime();
        }
      } catch (e) {
        continue;
      }
      if (!Number.isFinite(startMs)) continue;
      const startDT = new Date(startMs);

      for (const reminder of offsets) {
        const fireAt = new Date(startMs - reminder * 60000);
        if (!Number.isFinite(fireAt.getTime())) continue;
        const key = reminderKey(o, reminder, start, zone);
        if (seen.has(key)) continue;
        seen.add(key);
        if (now < fireAt) {
          if (!nextAt || fireAt < nextAt) nextAt = fireAt;
          continue;
        }
        if (now < startDT) { due.push({ occ: o, key, offsetMin: reminder }); continue; }
        if (now.getTime() - startDT.getTime() <= GRACE_MS) {
          missed.push({ occ: o, key, offsetMin: reminder }); continue;
        }
        stale.push(key);
      }
    }
    return { due, missed, stale, nextAt };
  }

  function tauriAvailable() {
    return typeof window !== 'undefined' && !!(window.__TAURI__ && window.__TAURI__.notification);
  }

  async function notifyDesktop(title, body, tag) {
    if (tauriAvailable()) {
      try { await window.__TAURI__.notification.sendNotification({ title, body }); return 'tauri'; }
      catch (e) { /* fall through to web */ }
    }
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        const n = new Notification(title, { body, tag });
        n.addEventListener('click', () => { window.focus(); n.close(); });
        return 'web';
      } catch (e) { /* some contexts disallow */ }
    }
    return null;
  }

  /* missed reminders waiting to be re-surfaced when the user returns */
  /** @type {any[]} */
  const missedQueue = [];

  function pendingMissed() {
    return missedQueue.slice();
  }

  function clearMissed(key) {
    const i = missedQueue.findIndex(m => m.key === key);
    if (i >= 0) missedQueue.splice(i, 1);
    return i >= 0;
  }

  function queueMissed(entry) {
    if (missedQueue.some(m => m.key === entry.key)) return;
    missedQueue.push(entry);
  }

  let timer = null;
  let stopped = false;
  let _deps = null;
  let visibilityHandler = null;

  function detachVisibilityHandler() {
    if (visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', visibilityHandler);
    }
    visibilityHandler = null;
  }

  function init(deps) {
    // init can be called again after app/session reinitialisation. Tear down the
    // previous runtime first so stale visibility listeners cannot wake an old
    // reminder loop and schedule duplicate timers/notifications.
    clearTimeout(timer);
    detachVisibilityHandler();
    _deps = deps;
    stopped = false;
    const ctx = () => {
      const t = U.today();
      try { return _deps.occs(t); } catch (e) { return []; }
    };
    const tick = () => {
      if (stopped) return;
      try { runOnce(ctx()); } catch (e) { console.error('reminders tick', e); }
      scheduleNext();
    };
    function scheduleNext() {
      clearTimeout(timer);
      let wait = MAX_TICK_MS;
      try {
        const { nextAt } = computeDue(ctx(), new Date(), _deps.fired());
        if (nextAt) wait = U.clamp(nextAt.getTime() - Date.now(), MIN_TICK_MS, MAX_TICK_MS);
      } catch (e) { /* keep default */ }
      timer = setTimeout(tick, Math.max(MIN_TICK_MS, wait));
    }
    visibilityHandler = () => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', visibilityHandler);
    tick();
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    timer = null;
    detachVisibilityHandler();
  }

  function runOnce(occs) {
    const firedSet = (_deps || { fired: () => new Set() }).fired();
    const { due, missed, stale } = computeDue(occs, new Date(), firedSet);
    for (const { occ, key, offsetMin } of due) fire(occ, key, '', firedSet, offsetMin);
    for (const { occ, key, offsetMin } of missed) {
      queueMissed({
        key, title: occ.title, date: occ.date, start: occ.start,
        offsetMin: offsetMin != null ? offsetMin : occ.reminder, missedAt: Date.now()
      });
      fire(occ, key, ' (missed)', firedSet, offsetMin);
    }
    for (const key of stale) if (_deps) _deps.markFired(key);
  }

  function fire(occ, key, suffix, firedSet, offsetMin) {
    if (_deps) _deps.markFired(key);
    const off = offsetMin != null ? offsetMin : occ.reminder;
    const when = `${U.fmtDayMed(occ.date)} ${U.fmtTime(occ.start)} · ${U.fmtDur(off)} reminder`;
    if (_deps) _deps.toast(`⏰ ${occ.title}${suffix} — ${U.fmtTime(occ.start)}`);
    notifyDesktop(`${occ.title}${suffix}`, when, key);
  }

  return { computeDue, init, stop, runOnce, offsetsOf,
    pendingMissed, clearMissed,
    _notifyDesktop: notifyDesktop, _tauriAvailable: tauriAvailable, _graceMs: GRACE_MS };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Reminders"] = Reminders; }
