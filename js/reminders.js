'use strict';
/* ------------------------------------------------------------------ *
 * Reminders — reliable local reminder scheduling.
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

  function computeDue(occs, now, fired) {
    const due = [], missed = [], stale = [];
    const seen = new Set(fired);
    let nextAt = null;
    for (const o of occs) {
      if (!o || o.reminder == null || o.start == null) continue;
      // Persisted/imported data can predate current validation. Never let a
      // malformed reminder poison date arithmetic or get marked as fired.
      const reminder = Number(o.reminder);
      const start = Number(o.start);
      if (!Number.isFinite(reminder) || reminder < 0 ||
          !Number.isFinite(start) || start < 0 || start >= 24 * 60) continue;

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
      const fireAt = new Date(startMs - reminder * 60000);
      if (!Number.isFinite(fireAt.getTime())) continue;
      const key = reminderKey(o, reminder, start, zone);
      if (seen.has(key)) continue;
      seen.add(key);
      if (now < fireAt) {
        if (!nextAt || fireAt < nextAt) nextAt = fireAt;
        continue;
      }
      if (now < startDT) { due.push({ occ: o, key }); continue; }
      if (now.getTime() - startDT.getTime() <= GRACE_MS) {
        missed.push({ occ: o, key }); continue;
      }
      stale.push(key);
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
    for (const { occ, key } of due) fire(occ, key, '', firedSet);
    for (const { occ, key } of missed) fire(occ, key, ' (missed)', firedSet);
    for (const key of stale) if (_deps) _deps.markFired(key);
  }

  function fire(occ, key, suffix, firedSet) {
    _deps.markFired(key);
    const when = `${U.fmtDayMed(occ.date)} ${U.fmtTime(occ.start)} · ${U.fmtDur(occ.reminder)} reminder`;
    _deps.toast(`⏰ ${occ.title}${suffix} — ${U.fmtTime(occ.start)}`);
    notifyDesktop(`${occ.title}${suffix}`, when, key);
  }

  return { computeDue, init, stop, runOnce,
    _notifyDesktop: notifyDesktop, _tauriAvailable: tauriAvailable, _graceMs: GRACE_MS };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Reminders"] = Reminders; }
