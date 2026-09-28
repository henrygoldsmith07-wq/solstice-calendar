'use strict';
/* Deterministic clock seam for date-sensitive Node suites.
 *
 * Product modules read "what day is it" / "what time is it" exclusively through
 * U.today() and U.nowMin(). Suites that reason about week boundaries, period
 * ends or catch-up horizons must not inherit the wall clock: on a Sunday a
 * weekly period has a single day left, on the last day of a month a monthly
 * period has none, and both are legitimate product behaviour that would make
 * assertions flip depending on when CI happened to run.
 *
 * Freezing U is the supported seam (the modules never capture the functions).
 * FIXED_TODAY is deliberately a Wednesday: it sits mid-week, so a weekly period
 * still has days remaining on both sides of the anchor, and it is far from any
 * DST transition in the zones the suite is expected to run in. */
const FIXED_TODAY = '2026-08-19';   // Wednesday
const FIXED_NOW_MIN = 8 * 60;       // 08:00, before the default scheduling window

function freezeClock(U, { today = FIXED_TODAY, nowMin = FIXED_NOW_MIN } = {}) {
  U.today = () => today;
  U.nowMin = () => nowMin;
  return { today, nowMin };
}

module.exports = { freezeClock, FIXED_TODAY, FIXED_NOW_MIN };
