'use strict';
/* Every tests/*.js not explicitly environment-specific must appear in the
   npm test chain - important suites cannot be added and then forgotten.

   Matching uses whole "node tests/<file>" tokens rather than a plain
   substring: a substring test would accept a suite that is merely mentioned
   in passing elsewhere in the script, which is exactly the failure mode this
   guard exists to prevent. */
const fs = require('fs');
const path = require('path');
let pass = 0, fail = 0;
let warn = 0;
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const chain = pkg.scripts.test || '';
/* Suites that deliberately need a different environment (live provider calls,
   long stress runs) and therefore sit outside the standard gate. */
const OPTIONAL = new Set(['sandbox-live', 'stress']);

/* Scheduling suites pin `today` via tests/fixtures/clock.js freezeClock(...) to
   FIXED_TODAY (2026-08-19, a Wednesday). This is NOT cosmetic: the engine is
   holiday-weekday aware, so a scheduling suite that reads the wall clock
   inherits real US holidays and real weekend boundaries and then flakes — see
   the Columbus-Day (2026-10-12) and weekend-start ("steps=0") regressions that
   turned planning.js / tasks.js / monitor.js red on certain run dates. Every
   suite that anchors scheduling arithmetic on `U.today()` must therefore pin
   the clock the same way the engine's own routine-restore-integrity tests do.

   The SCHEDULING_CLOCK_PINNED set is the verified list: each entry was
   pinned to FIXED_TODAY and confirmed green locally (so CI cannot red on a
   holiday week). Losing the pin in any of these is a hard gate violation. */
const SCHEDULING_CLOCK_PINNED = new Set([
  'tasks','planning','monitor','capacity','deadline-buffer','overbook',
  'scheduling-hardening','planning-invariants','reliability','replan-idempotence',
  'unify','minute-planning','repair-window','next-action','robustness-voice',
  'subscriptions','reminders','analytics','advisor','inbox','adaptive',
  'simulator-truth','simulator-repair-handoff','assistant','corrupt','execution',
   'intent','multitab','persistence','remote-identity','settlement-invariants',
   'sync','sync-scenarios'
]);
/* Deliberately NOT pinned: pinning these two turned them RED. Each compares a
   Date.now()-derived timestamp against a U.today()-derived period/week boundary
   (integration: seed-event created/updated stamps across a pinned week; product
   Week Review evidence across prior days). tests/fixtures/clock.js intentionally
   stubs U.today()/U.nowMin() but NOT Date.now() (other suites need real wall deltas
   for duration/timing), so a full pin requires stubbing Date.now() too - and for
   integration specifically a pinned-weekday layout shifts the all-day banner render.
   Stubbing Date.now() suite-scoped is feasible but needs fixture-wide verification
   to avoid regressing duration/timing suites; these stay on the wall clock rather
   than being weakened, surfaced as to-dos below. (calibration was migrated: its
   §18 recall uses Date.now() only in outcome stamps, so a suite-scoped freeze was
   safe there - see calibration.js.) */
const CLOCK_PIN_EXEMPT = new Set(['integration', 'product']);
/* A suite is treated as "date-sensitive" if it reads the live clock AND touches
   scheduling/monitor/recovery/simulator surface (the flakiness vector). Suites
   that only anchor a prompt or a remote timestamp are not in scope. */
const SCHEDULING_SYMBOL = /\b(Store|Scheduler|Recovery|Monitor|Planning|applyChanges|scheduleTasks|SimUI|Sim\b|Advisor|Explain|WeeklyReview|Reminders|Subs|Inbox|Analytics|Learning|Routines|Calibration)\b/;

for (const f of fs.readdirSync(__dirname).filter(f => f.endsWith('.js'))) {
  const name = f.replace(/\.js$/, '');
  if (OPTIONAL.has(name) || name === 'test-manifest') continue;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('node\\s+tests[\\\\/]' + esc + '\\.js(?![\\w-])');
  if (re.test(chain)) pass++;
  else { fail++; console.error('tests/' + f + ' is NOT in the npm test chain (orphan test file)'); }

  /* Scheduling-clock policy (see header): pinned suites must still carry the
     freezeClock call (guards against a later edit silently removing a pin);
     any OTHER date-sensitive suite emits a non-fatal to-do instead of a
     hard fail (CI cannot verify a pin that has not itself been run green). */
  const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
  if (!src.includes('U.today()')) continue;
  const dateSensitive = SCHEDULING_SYMBOL.test(src);
  if (!dateSensitive) continue;
  if (SCHEDULING_CLOCK_PINNED.has(name)) {
    if (!src.includes('freezeClock')) { fail++; console.error('tests/' + f + ' is a pinned scheduling suite but no longer calls freezeClock'); }
    else pass++;
  } else if (CLOCK_PIN_EXEMPT.has(name)) {
    /* intentionally unpinned - documented above, not an oversight */
    pass++;
  } else if (!src.includes('freezeClock')) {
    warn++;
    console.warn('tests/' + f + ' reads U.today() and is scheduling-aware but is NOT clock-pinned (see #audit; pin to FIXED_TODAY)');
  }
}
console.log(pass + ' suite files verified in npm test, ' + fail + ' orphan(s), ' + warn + ' unpinned date-sensitive to-do(s)');
process.exitCode = fail ? 1 : 0;
