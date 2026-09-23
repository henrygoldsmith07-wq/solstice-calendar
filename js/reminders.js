'use strict';
/* ------------------------------------------------------------------ *
 * Reminders — reliable local reminder scheduling.
 *
 * Honest scope (see docs/architecture/solstice-adr-001): reminders fire
 * while Solstice is open in a tab or installed as a PWA. This module
 * makes that guarantee as strong as the web allows:
 *
 *   - pure `computeDue(occs, now, fired)` classifies occurrences into
 *     due-now / missed / future and returns the next wake-up instant
 *   - a self-rescheduling loop wakes exactly when the next reminder is
 *     due (capped at 60s so late-arriving events are caught quickly)
 *   - missed reminders (Solstice was closed past their start) surface
 *     within a 60-minute grace window instead of vanishing silently
 *   - notifications go through the best available channel: native OS
 *     via Tauri when wrapped (`window.__TAURI__`), otherwise the Web
 *     Notification API
 * ------------------------------------------------------------------ */
const Reminders = (() => {

  const GRACE_MS = 60 * 60 * 1000;   // report "missed" up to 1h after start
  const MAX_TICK_MS = 60000;         // re-evaluate at least every minute
  const MIN_TICK_MS = 250;

  /* Pure classifier.
     occs : Store.expand(...) results (needs date/start/reminder/key/title)
     now  : Date
     fired: Set<string> of already-fired keys
     → { due:[{occ,key}], missed:[{occ,key}], nextAt:Date|null } */
  function computeDue(occs, now, fired) {
    const due = [], missed = [], stale = [];
    const seen = new Set(fired);
    let nextAt = null;
    for (const o of occs) {
      if (o.reminder == null || o.start == null) continue;
      let startMs;
      const zone = o.ev && o.ev.tz;
      if (globalThis.TZ && TZ.isValidZone(zone)) {
        startMs = TZ.wallToUtc(o.date, o.start, zone);
      } else {
        const local = new Date(o.date + 'T00:00:00');
        local.setMinutes(local.getMinutes() + o.start);
        startMs = local.getTime();
      }
      const startDT = new Date(startMs);
      const fireAt = new Date(startMs - o.reminder * 60000);
      const key = `${o.key}|${o.reminder}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (now < fireAt) {
        if (!nextAt || fireAt < nextAt) nextAt = fireAt;
        continue;
      }
      if (now < startDT) { due.push({ occ: o, key }); continue; }       // late but still useful
      if (now.getTime() - startDT.getTime() <= GRACE_MS) {
        missed.push({ occ: o, key }); continue;                          // fired while closed
      }
      // far in the past → too stale to be useful; reported so the
      // caller can persist them as fired and they never resurface
      stale.push(key);
    }
    return { due, missed, stale, nextAt };
  }

  /* ---------------- notification channels ---------------- */

  function tauriAvailable() {
    return typeof window !== 'undefined' &&
      !!(window.__TAURI__ && window.__TAURI__.notification);
  }

  async function notifyDesktop(title, body, tag) {
    if (tauriAvailable()) {
      try {
        await window.__TAURI__.notification.sendNotification({ title, body });
        return 'tauri';
      } catch (e) { /* fall through to web */ }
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

  /* ---------------- runtime loop ---------------- */

  let timer = null;
  let stopped = false;
  let _deps = null;

  function init(deps) { _deps = deps;
    stopped = false;
    _deps = _deps;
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
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') tick();
    });
    tick();
  }

  function stop() { stopped = true; clearTimeout(timer); }

  /* Fire everything due + report what was missed while closed. */
  function runOnce(occs) {
    const firedSet = (_deps || _deps || { fired: () => new Set() }).fired();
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