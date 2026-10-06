/* Solstice Calendar — §21/§22 adaptive recurring task intent (routines).
 *
 * A routine is flexible INTENT ("Gym 3×/week", "Read 30 min most evenings"),
 * separate from event RRULEs. Occurrences are ordinary TASKS created through
 * the normal authoritative scheduler (Store.scheduleTasks) — this module
 * never places blocks itself, so capacity, reliability semantics, replanning
 * and recovery ordering all stay exactly as they are (§27).
 *
 * §22 adaptation rules:
 *   - missed occurrences are never blindly cloned;
 *   - the deficit is target − done − pending for the CURRENT period;
 *   - catch-ups respect minimum spacing between sessions (a missed Friday
 *     with Sat+Sun left recommends ONE session, not two back-to-back);
 *   - pending occurrences from an older settings version are pruned, and a
 *     defensive dedupe guarantees one open occurrence per period per routine.
 *
 * Routines persist as syncState rows (durable, revision-guarded, multi-tab
 * safe like every other Store row). Local-only, no server, no account. */
'use strict';

const Routines = (() => {
  const S = () => globalThis.Store;
  const U = () => globalThis.U;

  /* Coerce a value into a day-minute in [0,1439], or null if absent/invalid.
     Accepts "07:30", 450, etc. (hour:minute strings only — keep it simple). */
  function minute(v) {
    if (v == null) return null;
    if (typeof v === 'number' && Number.isFinite(v)) {
      const m = Math.round(v);
      return m >= 0 && m < 1440 ? m : null;
    }
    const s = String(v).trim();
    const dm = /^(\d{1,2}):(\d{2})$/.exec(s);
    if (dm) { const mm = (+dm[1]) * 60 + (+dm[2]); return mm >= 0 && mm < 1440 ? mm : null; }
    return null;
  }

  const rowKey = id => 'routine:' + id;

  /* ---------- model ---------- */

  function normalizeRoutine(r, bumpVersion = true) {
    return {
      id: r.id || 'rt-' + Math.random().toString(36).slice(2, 10),
      title: (r.title || 'Routine').trim(),
      frequency: Math.max(1, Math.round(+r.frequency || 1)),      // sessions per period
      period: r.period === 'month' ? 'month' : 'week',
      durationMin: Math.max(10, Math.round(+r.durationMin || 30)),
      minSpacingDays: Math.max(0, Math.round(+r.minSpacingDays != null ? +r.minSpacingDays : 1)),
      windowStart: Math.min(1439, Math.max(0, Math.round(+r.windowStart != null ? +r.windowStart : 8 * 60))),
      windowEnd: Math.min(1440, Math.max(1, Math.round(+r.windowEnd != null ? +r.windowEnd : 21 * 60))),
      priority: r.priority || 'normal',                           // 'low' | 'normal' | 'high'
      recovery: r.recovery === 'none' ? 'none' : 'extend',        // extend = catch-ups allowed
      skipAllowed: r.skipAllowed !== false,                       // user may skip without penalty
      /* §29 preferred time-of-day window. Passed to each materialised task as
         preferredTimes, which the scheduler already honours: it tries to land
         the session inside [preferredStart, preferredEnd), and only falls back
         to the rest of the day / later days when that window is unavailable.
         That is the "move to 17:00 when morning is gone" rule the brief's
         headline example relies on — without it a routine has no time choice
         at all, so "morning revision" is just "anytime revision".
         null = no preference (previous behaviour). */
      preferredStart: minute(r.preferredStart),
      preferredEnd: minute(r.preferredEnd),
      notes: r.notes || '',
      createdAt: r.createdAt || Date.now(),
      version: bumpVersion
        ? (r.version || 0) + 1                                    // bumped on every settings change
        : Math.max(1, Math.round(+r.version || 1))                 // backup restore preserves identity
    };
  }

  function listRoutines() {
    return Object.entries(S().allSyncRows())
      .filter(([k]) => k.startsWith('routine:'))
      .map(([, v]) => v)
      .sort((a, b) => a.createdAt - b.createdAt);
  }
  function getRoutine(id) { return S().getSyncRow(rowKey(id)); }
  function setRoutine(r) {
    const norm = normalizeRoutine(r);
    S().setSyncRow(rowKey(norm.id), norm);
    return norm;
  }
  function removeRoutine(id) {
    // prune pending (not started/done) occurrences too
    for (const t of S().tasks()) {
      if (t.routineId !== id) continue;
      const started = (t.blocks || []).some(b => b.done || b.startedAt != null);
      if (!started) S().removeTask(t.id);
    }
    S().delSyncRow(rowKey(id));
  }

  function replaceRoutines(list) {
    /* Backup restore is replacement, not merge. Clear both definitions and
       materialization guards so routines absent from the backup cannot leak
       into the restored plan and imported routines can materialize cleanly. */
    for (const k of Object.keys(S().allSyncRows())) {
      if (k.startsWith('routine:') || k.startsWith('rmat:')) S().delSyncRow(k);
    }
    const restored = [];
    for (const r of (Array.isArray(list) ? list : [])) {
      const norm = normalizeRoutine(r, false);
      S().setSyncRow(rowKey(norm.id), norm);
      restored.push(norm);
    }
    return restored;
  }

  /* ---------- periods ---------- */

  function isoWeekKey(ymd) {
    const d = new Date(ymd + 'T12:00:00Z');
    const day = (d.getUTCDay() + 6) % 7;                 // Mon=0
    const thursday = new Date(d);
    thursday.setUTCDate(d.getUTCDate() - day + 3);
    const jan1 = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
    const week = 1 + Math.round((thursday.getTime() - jan1.getTime()) / (7 * 86400000));
    return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
  }
  function periodKeyOf(ymd, routine) {
    return routine.period === 'month' ? ymd.slice(0, 7) : isoWeekKey(ymd);
  }
  function periodEndOf(ymd, routine) {
    if (routine.period === 'month') {
      const y = +ymd.slice(0, 4), m = +ymd.slice(5, 7);
      const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      return `${ymd.slice(0, 7)}-${String(last).padStart(2, '0')}`;
    }
    const d = new Date(ymd + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + (7 - ((d.getUTCDay() + 6) % 7) - 1));
    return d.toISOString().slice(0, 10);
  }

  /* ---------- occurrences ---------- */

  function occurrences(routine) {
    const pend = [], done = [];
    for (const t of S().tasks()) {
      if (t.routineId !== routine.id) continue;
      const blocks = t.blocks || [];
      if (!blocks.length) { pend.push(t); continue; }   // unplaced occurrence still waiting for the planner
      if (t.completed || blocks.every(b => b.done)) done.push(t);
      else pend.push(t);
    }
    return { pend, done };
  }

  function doneDatesInPeriod(routine, ymd) {
    const key = periodKeyOf(ymd, routine);
    const dates = [];
    for (const t of occurrences(routine).done) {
      if (t.routineKey && t.routineKey !== key) continue;  // counted for its own period
      for (const b of (t.blocks || [])) if (b.done && b.date) dates.push(b.date);
    }
    return dates;
  }

  /* deficit for the CURRENT period (§22: target − done − pending) */
  function deficit(routine, todayYmd) {
    const key = periodKeyOf(todayYmd, routine);
    const pend = occurrences(routine).pend;
    const pendIn = pend.filter(t => !t.routineKey || t.routineKey === key).length;
    const doneIn = doneDatesInPeriod(routine, todayYmd).length;
    return Math.max(0, routine.frequency - doneIn - pendIn);
  }

  /* spacing-aware catch-up day picks (§22: never back-to-back clones).
     Pure with respect to recovery policy; constrained to `horizonDays`. */
  function catchUpPlan(routine, todayYmd, horizonDays) {
    const need = deficit(routine, todayYmd);
    if (!need) return [];
    const spaced = new Set();
    for (const d of [...doneDatesInPeriod(routine, todayYmd),
                     ...occurrences(routine).pend.flatMap(t => (t.blocks || []).filter(b => !b.done).map(b => b.date))]) {
      const base = new Date(d + 'T12:00:00Z');
      for (let off = -routine.minSpacingDays; off <= routine.minSpacingDays; off++) {
        const x = new Date(base);
        x.setUTCDate(base.getUTCDate() + off);
        spaced.add(x.toISOString().slice(0, 10));
      }
    }
    const picks = [];
    for (let i = 0; i < horizonDays && picks.length < need; i++) {
      const ymd = U().addDays(todayYmd, i);
      if (i === 0 && spaced.has(ymd)) continue;            // today counts only if free
      if (spaced.has(ymd)) continue;                       // min-spacing violation
      picks.push(ymd);
      // newly picked days also enforce spacing — catch-ups are never back-to-back
      const base = new Date(ymd + 'T12:00:00Z');
      for (let off = 1; off <= routine.minSpacingDays; off++) {
        const x = new Date(base);
        x.setUTCDate(base.getUTCDate() + off);
        spaced.add(x.toISOString().slice(0, 10));
      }
    }
    return picks;
  }

  /* ---------- materialization (through the authoritative scheduler) ---------- */

  function materialize(routine, todayYmd) {
    routine = getRoutine(routine.id) || normalizeRoutine(routine);
    const key = periodKeyOf(todayYmd, routine);
    const report = { created: 0, pruned: 0, skipped: 0, dates: [] };

    /* prune stale pending occurrences (settings changed → old period keys),
       and any pending duplicates of the current period beyond the target */
    const { pend } = occurrences(routine);
    let openInPeriod = 0;
    for (const t of pend) {
      const stale = t.routineVersion != null && t.routineVersion !== routine.version;
      const wrongPeriod = t.routineKey && t.routineKey !== key;
      if (stale || wrongPeriod) { S().removeTask(t.id); report.pruned++; continue; }
      openInPeriod++;
    }
    while (openInPeriod > routine.frequency) {             // target lowered → trim extras
      const victim = pend.find(t => !t.routineVersion || t.routineVersion === routine.version);
      if (!victim) break;
      S().removeTask(victim.id);
      openInPeriod--; report.pruned++;
    }

    const need = deficit(routine, todayYmd);
    if (!need) return report;

    /* cross-tab guard: the first tab to materialize a given routine+period
       stamps the ledger; other tabs (and a concurrent re-run) skip creation,
       so two tabs can never double-create the same occurrences */
    const matKey = 'rmat:' + routine.id + ':' + key + ':v' + routine.version;
    if (S().getSyncRow(matKey)) { report.skipped = need; return report; }

    /* recovery policy: 'none' means the routine does not chase misses once
       the period has already produced its occurrence(s); a completely fresh
       period still gets its first session. */
    const key2 = periodKeyOf(todayYmd, routine);
    const hadThisPeriod =
      doneDatesInPeriod(routine, todayYmd).length > 0 ||
      pend.some(t => !t.routineKey || t.routineKey === key2);
    if (routine.recovery === 'none' && hadThisPeriod) { report.skipped = need; return report; }

    /* catch-ups stay INSIDE the current period: next week gets its own
       fresh target, so we never roll debt across the boundary */
    const periodEnd = periodEndOf(todayYmd, routine);
    const dayMs = 86400000;
    const horizon = Math.max(0, Math.round(
      (new Date(periodEnd + 'T12:00:00Z').getTime() - new Date(todayYmd + 'T12:00:00Z').getTime()) / dayMs)) + 1;
    const dates = catchUpPlan(routine, todayYmd, horizon);
    if (!dates.length) { report.skipped = need; return report; }  // no spacing-safe slot left in this period

    S().setSyncRow(matKey, { at: Date.now(), version: routine.version });
    const newIds = [];
    /* §29 pass the routine's preferred time-of-day window through to the task.
       The scheduler already honours preferredTimes — it lands the session in the
       window when free, only falling back to the rest of the day / later days
       when the window is taken. That is the "move to 17:00 when morning is gone"
       behaviour the brief expects from a routine. */
    const pref = routine.preferredStart != null && routine.preferredEnd != null && routine.preferredEnd > routine.preferredStart
      ? [{ f: routine.preferredStart, t: routine.preferredEnd }] : undefined;
    for (const date of dates.slice(0, need)) {
      const t = S().addTask({
        title: routine.title,
        estimatedDuration: routine.durationMin,
        minimumBlock: routine.durationMin,
        maximumBlock: routine.durationMin,
        deadline: periodEndOf(todayYmd, routine),
        earliestStart: date,
        preferredTimes: pref,
        routineId: routine.id,
        routineKey: key,
        routineVersion: routine.version,
        priority: routine.priority === 'high' ? 'high' : undefined
      });
      newIds.push(t.id);
      report.created++;
      report.dates.push(date);
    }
    if (newIds.length) {
      const days = [];
      for (let i = 0; i < 14; i++) days.push(U().addDays(todayYmd, i));
      S().scheduleTasks(newIds, { days });                 // authoritative placement
    }
    return report;
  }

  function materializeAll(todayYmd) {
    todayYmd = todayYmd || U().today();
    return listRoutines().map(r => ({ routine: r.id, ...materialize(r, todayYmd) }));
  }

  /* ---------- §26-adjacent: usage summary for calibration ---------- */
  function summary(routine, todayYmd) {
    const key = periodKeyOf(todayYmd, routine);
    const done = doneDatesInPeriod(routine, todayYmd).length;
    const pend = occurrences(routine).pend.filter(t => !t.routineKey || t.routineKey === key).length;
    return { target: routine.frequency, done, pending: pend,
      adherence: routine.frequency ? Math.min(1, done / routine.frequency) : 1, periodKey: key };
  }

  return {
    listRoutines, getRoutine, setRoutine, removeRoutine, replaceRoutines,
    normalizeRoutine, periodKeyOf, periodEndOf, occurrences, deficit,
    catchUpPlan, materialize, materializeAll, summary,
    _internal: { rowKey, isoWeekKey }
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['Routines'] = Routines; }
