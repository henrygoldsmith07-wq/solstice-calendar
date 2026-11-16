# Solstice Calendar

Traditional calendars store your plan. **Solstice actively helps the plan
survive reality** — it tells you what to do now, notices when the plan is
becoming unrealistic, and repairs the rest of the schedule when the day
changes. Planning, execution, adaptation and learning in one calm surface.

A fast, local-first calendar web app — **no account required, no tracking**.
Your data lives in your browser's **IndexedDB** and stays on your machine.

Two things can leave the device, both **off by default and opt-in**: the AI
quick-add, which sends exactly one sentence when you enable it (see *Data &
privacy*), and **optional Google sign-in for cross-device sync**, which only
exists where a deployment configures a server for it (see *Accounts & sync*).
Open `index.html` from disk and neither is reachable at all.

## Run it

**Option 1 — just open it** (everything is dependency-free):

```
double-click index.html
```

**Option 2 — tiny dev server** (nicer URLs, no file:// quirks):

```
node server.js          # → http://localhost:8123
```

Development and CI standardize on **Node.js >= 24.15** (`engines.node`,
`.github/workflows/verify.yml`). Use that runtime for `npm ci` and
`npm run verify`.

## Deploy to Vercel

The frontend is a static site and deploys as-is. The **optional** self-hosted
account/sync backend in `api/` is a separate concern — see *Accounts & sync*
below; nothing in the app calls it unless you deploy and configure it:

1. Go to [vercel.com/new](https://vercel.com/new) and import the
   **solstice-calendar** repository from your GitHub.
2. Vercel auto-detects a static project — leave every setting default and
   click **Deploy**. Done.

Or from a terminal:

```
npm i -g vercel
vercel          # preview deploy
vercel --prod   # production
```

Included deploy config:
- `vercel.json` — `framework: null` (disables framework auto-detection so
  Vercel never tries to build this as a Node/Vite/Playwright project),
  `buildCommand: "npm run build"` (a deliberate no-op script, see `package.json`), `installCommand: "npm ci"` (deterministic
  from the lockfile) and `outputDirectory: "."`. Together these keep the
  deploy a **pure static site**. Also carries security + cache headers (the
  app shell `/` and `sw.js` stay fresh so updates land immediately).
- `package.json` — carries a deliberate **no-op `build` script** as a
  fallback (in case a Project-Settings build command still runs it) plus an
  `engines.node` pin so the build image resolves a supported runtime. Leave
  these alone — removing them can block the deploy.
- `.vercelignore` — keeps tests AND all dev/tooling files (`scripts/`, `docs/`,
  `e2e/`, `types/`, `playwright.config.js`, `eslint.config.js`, `server.js`)
  out of the deployment, so nothing there can be mistaken for framework inputs.
- `manifest.webmanifest` + `icon.svg` + `sw.js` — on HTTPS the app becomes an
  **installable PWA** that keeps working offline (the service worker only
  registers on HTTPS, so local development is unaffected)

It will likewise run on any static host — GitHub Pages, Netlify, Cloudflare
Pages — with zero changes. HTTPS unlocks two things the browser only allows
on secure origins: desktop **notifications** for reminders and PWA install.

## Features

### The Google Calendar basics, done properly
- **Day, Week, Month, Year and Agenda (schedule) views**
- **Drag & drop everywhere**
  - drag on empty grid space to create an event with a time range
  - drag events to move them — across days *and* times
  - drag the top/bottom edge to resize
  - drag all-day banners to move or stretch multi-day spans
  - drag month chips and spanning bars between days
- **Recurring events** — daily/weekly/monthly/yearly, every *N* intervals,
  by weekday, ending after N times or on a date
- **Edit/delete a single occurrence** — *This event*, *This and following*
  (series split), or *All events*
- **Multiple color-coded calendars**, show/hide with one click
- **Search** (`/`) across titles, locations and notes with result jumping
- **US holidays** built in (computed for any year, incl. Easter)
- **Reminders** — precise local scheduling, desktop notifications (opt-in)
  plus in-app toasts, and missed-reminder catch-up. They run in-page (a timer
  plus a `visibilitychange` catch-up), so they fire while Solstice is open in a
  tab or installed as a PWA — a fully closed app will **not** deliver a reminder
  at the right moment. OS-level delivery is a planned native (Tauri) path, not
  something the web build does today.
- **Calendar subscriptions** *(shipped)* — subscribe to read-only `.ics`
  URLs (school timetables, sports fixtures, holiday calendars) with a
  configurable refresh interval, `ETag` / `Last-Modified` delta fetches and a
  manual mode. Imported events are read-only and clearly badged. Subscription
  fetches are validated and hardened: HTTP(S)-only URLs, no embedded
  credentials, unknown providers rejected, a fetch timeout, a response size cap,
  and non-iCalendar payloads refused before they can replace good data.
- **Google Calendar & Outlook (Microsoft Graph) sync** *(implemented; needs
  your own OAuth client IDs)* — real two-way sync over OAuth 2.0 + PKCE with
  incremental (delta/sync-token) pulls, a push queue, conflict detection and
  reviewable resolution. Nothing is connected by default: until you enter a
  client ID and authorise, no network call is made and no data leaves the
  device. Recurring-series exceptions and read-only (subscribed) events are
  protected from proposal mutations. CalDAV is **not** implemented.
- **Overlap layout** engine (side-by-side lanes with spanning) for busy days
- **Current-time indicator**, 12/24-hour clock, week starts Sun/Mon/Sat
- **Dark mode** (auto via system preference) and a proper light theme

### Beyond Google Calendar
- **Schedule robustness, in plain language** — a 0–100 index means nothing on
  its own, so Solstice answers the question people actually ask. The safety
  card on **Today** leads with the verdict (*Looks resilient* / *Worth
  protecting* / *Needs more room*), then says what it means: *"This plan can
  absorb about two 20-minute delays"*, *"You have 42 min of buffer"*, *"Thu
  Oct 9 is fragile — only 8 min of spare capacity left."* The arithmetic
  (demand, capacity, and the five drivers behind the score) sits behind a
  disclosure. Every figure is read from the model that produced the score —
  the buffer **is** `capacity − need`, never a number invented for display —
  and where the model cannot support a claim the UI stays silent rather than
  inventing reassurance. The calibrated *"not a probability yet"* framing is
  unchanged: a bare index is never dressed up as a likelihood.
- **Every placement can explain itself** — the Scheduler already records *why*
  it chose each slot (deadline pressure, a learned duration it expects you to
  overrun by, a window preference, an early finish that leaves slack). That
  reason is surfaced on the focus card under **"Why this time?"**, so the
  engine's reasoning is one tap away instead of invisible.
- **A planning copilot that reasons over the engine, offline** — the assistant
  could always *change* your calendar; it could not *answer questions* about
  one. *"Is my week realistic?"*, *"What is most likely to derail this week?"*,
  *"Can I fit 5 hours before Friday?"*, *"Why is Thursday fragile?"*, *"Which
  task will I underestimate?"*, *"Give me three ways to make this week safer"*
  and *"Will I finish <project> on time?"* are answered by a **deterministic
  layer over the authoritative model** — and therefore **need no language model
  at all**. A question about your plan never leaves the device, which is a
  strictly better privacy posture than routing it to a cloud model, and the
  answers are deterministic enough to assert in tests. The model still never
  touches storage: it only *routes*, and anything actionable comes from
  Recovery — the only module permitted to emit change records — through the
  ordinary review → apply path. Observed facts and recommendations stay
  visibly separate.
- **Projects know when they will finish** — the shared model already predicts a
  completion *instant* per task (dependency chains resolved, so work spanning
  Wednesday and Thursday finishes Thursday). Projects now surfaces it:
  *"Likely finish: Thu 12 Mar · 2 days to spare"*, beside the date it has to
  beat. The verdict distinguishes **off-track** (cannot finish), **narrowly
  late** (the plan completes after the deadline even though no single task is
  flagged unsafe) and **tight** — so *"how close is this?"* is answerable
  without reading the schedule.
- **The simulator answers about the week you actually have** — the what-if
  engine (three volatility scenarios plus a *what if today goes sideways?*
  recovery mode) used to re-derive its own capacity by walking the task window
  and subtracting each event's overlap. That was a **second** implementation
  of what `Planning.dayCapacity` already does, and it disagreed with the
  scheduler in four ways that matter to a what-if tool: it ignored learned
  per-day reliability, the now floor on today, the task budget already consumed
  by placed blocks, and fragmentation. A simulator that disagrees with the plan
  it is simulating is worse than no simulator. Capacity now comes from the same
  shared day states, and the old `total + 30` floor — which padded an
  over-committed plan into looking healthy — no longer applies to real
  workloads. The local arithmetic survives only as a fallback for the demo
  workload, and `capacitySource` reports which was used
  (`tests/simulator-truth.js`).
- **Today (your home screen)** — the default first-run view and the place work
  *happens*. Answers *"what should I do now?"*: current **schedule robustness**
  (0–100) with an honest historical-success estimate, the **current/next task**
  with a **Start · Pause · Resume · Finish** timer that measures *real* elapsed
  effort (persisted across reloads — never fabricated), a **Skip** with a
  reason, **"Next after this"**, the **realistic room left today** (read from
  the shared day state — including when that room is fragmented into gaps too
  short to place work into), remaining-day timeline, **upcoming feasibility
  risk** with a one-tap **repair**, and an **end-of-day review** (done vs
  logged actual, what's still owed). Press `T` or tap *Today*.
  **Missed work is the next action** — a block whose slot has started but is
  still unfinished outranks every future block and is labelled *Overdue* on the
  focus-card badge, so an overdue item is never quietly dropped off the card in
  favour of something that has not started yet.
- **Adaptive learning loop** — Plan → Monitor → Predict failure → Repair →
  Execute → Learn → Better plan. Every plan is recorded as a *prediction*,
  every completion *settles* it against what really happened, and the gap
  calibrates the next plan. It learns, conservatively and only from genuine
  data: duration error by task/project, reliable times of day, day-of-week
  reliability, preferred block lengths, reschedule frequency, calendar-density
  effects, context-switching cost, and repeated missed/overrun patterns. With
  sparse data it falls back to safe defaults — it never treats *scheduled* time
  as *actual* effort.
- **Forward feasibility monitoring** — continuously checks the *remaining*
  plan (deadlines, expected real duration, usable time, fixed events, protected
  blocks, dependency gates, daily limits, learned reliable times and current
  robustness) and flags a deadline day as "becoming infeasible" **before** it
  is missed — then proposes the smallest safe repair.
- **One authoritative scheduling-truth model** — `js/planning.js` computes
  per-day capacity a single way and the scheduler, the forward-feasibility
  monitor, the recovery engine and the robustness scorer all consume it, so
  they can no longer contradict each other (the scheduler can't place work the
  monitor calls infeasible; recovery can't propose a move validation rejects).
  It merges overlapping events so they are counted **once**, keeps the daily
  **task cap independent of meetings** (`usable = min(free clock, remaining
  task cap)`), models capacity as **intervals with exact instants** — a
  dependency is gated to its prerequisite's predicted completion *minute*
  ("Physics finishes Thu 18:00 → Chemistry can't use Thu before 18:00"), a
  task that spans days reports its **chronologically latest** finish, and
  pre-gate minutes are removed while post-gate free intervals survive — and
  every proactive repair is **simulated, validated and re-scored** before it
  is shown, so `applyChanges()` never rejects a repair we presented. The
  engines now share the *entire* scheduling truth, not just capacity:
  **§1** Planning exposes `earliestStartByTask` (the exact legal start after
  now / earliestStart / prerequisite completion / fixed) and
  `completionByTask` separately — the scheduler consumes **only** the start
  gate, never a task's own completion; **§2** one shared `now = {date,minute}`
  (08:00 / midday / late evening all respected) so no engine counts or places
  into elapsed time; **§3** reliability is *effective capacity*, not a nudge —
  if Planning says 170 usable minutes, the scheduler cannot book 240; **§4**
  one `plannedDurationMin` (learned expectation, conservatively floored at your
  own estimate — never shortened by "faster" evidence) drives both the
  scheduler and the monitor, with a *why* shown on the block — so a plan the
  scheduler makes is never instantly "infeasible" to the monitor.
- **Just-in-time deadlines** — a deadline is only real if the work still
  finishes when things go wrong. From your own overrun history Solstice learns
  how early each task must land (`expected overrun + a margin of uncertainty`,
  bounded so a noisy history can never over-reserve) and the scheduler spends
  that slack by finishing buffered work on an earlier day, trying the latest
  eligible day first — so a task due in two weeks stops occupying the morning
  that something due tomorrow needs. Three properties keep this safe and are
  pinned by `tests/deadline-buffer.js`: with **no learned history nothing
  changes** (buffer = 0 reproduces the previous plan exactly); a buffered plan
  **never places work after the deadline** and never schedules *less* than the
  plan it replaces; and `earliestStart`, dependency gates, the daily cap and
  determinism all still hold.
- **Fragmented free time is not capacity** — a day can report hundreds of free
  minutes split into scraps, none long enough to host a single block. Planning
  reports the **longest contiguous free run** (`longestFree`) alongside the
  total, and a day is only offered to the scheduler when one gap can actually
  hold the work. Six 20-minute gaps is six hours of "capacity" that can host
  nothing; Solstice now says so instead of booking into a day that cannot take
  the block.
- **A repair is always a repair the validator accepts** — recovery simulates
  every candidate through `Planning` and re-derives feasibility before showing
  it. The push-forward cascade is additionally **bounded by the task window**:
  a late-evening overrun used to resize a block (and push its successor) past
  the evening cut-off, producing a move `validateSchedule` rejects, so a
  perfectly recoverable repair surfaced as *"Repair failed validation — nothing
  changed"*. The extension is now capped at the window end, and anything that
  no longer fits today is moved to the earliest later day that does,
  respecting its deadline (`tests/repair-window.js`).
- **A deterministic, clock-pinned suite** — the browser suite no longer fails on
  the hour it happens to run. Planning time is pinned to 09:30 in tests (the
  pin survives reloads, and real timers still elapse, so the running task timer
  is unaffected), and the harness timeout now covers loaded CI runners.
  `e2e/clock.spec.js` asserts the pin sticks. Scheduling-sensitive Node suites are pinned the same way: every suite that anchors planning on `U.today()` calls `freezeClock` from `tests/fixtures/clock.js` to `FIXED_TODAY` (2026-08-19, a mid-week Wednesday). Without it the holiday-aware engine made these suites flaky on the run date - Columbus Day (2026-10-12) turned `tests/planning.js` (6) and `tests/tasks.js` (2) red, and weekend-start weeks caused steps=0 / Start-never-appeared CI timeouts. `tests/test-manifest.js` enforces the pin (a suite reading `U.today()` without `freezeClock` fails the build); suites intentionally left live are listed in CLOCK_PIN_EXEMPT at the top of that file.
- **Configurable planning autonomy** — `How Solstice repairs your plan` in
  Settings toggles **Manual** (recommend only — you review before any change),
  **Assisted** (propose and ask — the safe default), or **Automatic** (apply the
  smallest safe repair itself, surfaced as an undoable toast). Recovery never
  mutates on its own in any mode — autonomy only gates whether a change that
  already cleared the authoritative validator is applied or handed back.
- **The simulator hands off instead of guessing** — its recovery card answers
  "what if today goes sideways?" from a Monte-Carlo lens, and then offers
  **Review the real repair in Today**: the engine's actual smallest safe repair,
  opened in the same before/after review the intervention card uses. The
  simulator never computes a repair itself and never mutates the plan. Two
  engine bugs this handoff exposed are fixed with it: repair moves could lose
  their task label (rendering `undefined 5:10pm → 5:30pm`), and the repair
  context told Recovery `holidays: null` while the validator rejected holiday
  placements — so a proposed repair could fail on Apply with "Repair failed
  validation — nothing changed". The engine that proposes now sees the same
  constraints as the validator that gates it.
- **Honest numbers** — the old "survival probability" is now a 0–100
  **Schedule robustness** index. A calibrated figure is a **Historical success
  estimate** (with a WIDE range, tagged *· limited evidence* when local data is
  thin) and only becomes a **success probability** once enough *local* evidence
  has settled near the displayed robustness band. Learned duration bias is
  counted exactly once in the robustness model.
- **Continuous recovery** — when work overruns, starts late, is skipped, moved
  or becomes infeasible, Solstice proposes the **smallest safe repair**
  (deadlines → fixed events → protected blocks → fewest moves → least
  movement → preferred times) and shows the robustness delta, e.g.
  `Chemistry 18:00 → 18:25 · Robustness 72 → 89`. Suggestions are review-only
  until you apply them (one undoable transaction).
- **Day pressure** — a dot on any day that will not survive the first thing
  running late. It separates *booked* time (every event's duration) from
  *committed* time (the clock actually occupied), so a double-booking is
  stated rather than averaged away, and it flags a day with no breathing room
  even when nothing overlaps — nine hours back-to-back is not a conflict, but
  it is not survivable either. A clear day gets no dot.
- **Recovery mode** — test a missed block, a meeting overrun, or half a lost day and get the smallest suggested move that protects the deadline. Suggestions are review-only until you choose to re-plan.
- **Live plan health** — a header pulse watches missed blocks, conflicts, unscheduled work, and deadline pressure as the day unfolds, so the calendar can tell you when a plan is drifting before it fails.
- **✦ Calendar assistant** — type a request (Shift+Enter in quick-add, or
  prefix `ai`): *"Move my gym session tomorrow to 6"*, *"Find me 90 minutes
  for physics before Thursday"*, *"Cancel every French revision after my
  exam"*, *"Plan 5 hours of revision across four days"*, *"What am I doing
  tomorrow afternoon?"*. Every request becomes a reviewable proposal — the
  assistant never touches your calendar without explicit confirmation.
- **Natural-language quick add** — type
  `Lunch with Sam tomorrow 12:30pm for 1h`,
  `Gym every mon/wed/fri 7am`,
  `Conference 9/12-9/14`, `Pay rent monthly on the 1st` —
  with a live parse preview before you commit. `#work` tags a calendar.
- **Undo / redo** for *every* change (`Ctrl+Z` / `Ctrl+Shift+Z`)
- **Drag an event onto a calendar in the sidebar** to move it there
- **True .ics import/export** (RFC 5545: recurrence, exceptions, alarms,
  folding/escaping) — drag a `.ics` file onto the window to import
- **JSON backup / restore** of all data
- **Keyboard-first**: `N` new · `Q` quick add · `T` today (execution surface) · `S`
  robustness simulator · `D/W/M/Y/A` views ·
  `←/→` navigate · `+/-` zoom the time grid · `?` for the full list
- **Zero dependencies, fully offline**, print-friendly

## Data & privacy

**Local mode is the default and covers everything except optional AI
quick-add.**

- Events, tasks, calendars and schedule blocks persist to **IndexedDB**
  (`solstice` database, `schemaVersion` 7) with real migrations — the
  original localStorage format (v1) is imported automatically on first
  run of the new version. Fired reminders live in their own store;
  durable undo history is appended to a `history` store; planning
  outcomes live in an `analytics` store and the prediction backtest
  ledger in a `predictions` store.
- **The learning loop is 100% on-device.** Duration history, robustness
  predictions, the backtest ledger and the personal profile are all
  computed locally and never transmitted — nothing about your calendar
  or your habits leaves the browser.
- `localStorage` holds only small, non-bulk state: UI preferences
  (`solstice.prefs`: theme, time format…), your optional AI provider keys
  (`solstice.aikey.<provider>`), and public OAuth **client ids** (never
  secrets). Bulk calendar data lives in IndexedDB, not here.
- **Google/Microsoft OAuth tokens are session-scoped, not persistent.** They
  live in `sessionStorage` under `solstice.cred.<provider>` and are gone when
  the browser session ends; reconnecting after that is a normal, expected step.
  A credential written by an older version under `solstice.oauth.<provider>` or
  `solstice.syncToken.<provider>` is migrated into the session store once and
  then deleted from `localStorage`. Disconnecting a provider or signing out of
  Solstice erases them completely.
  **Honest limitation:** browser storage is readable by any script running on
  this origin, so this bounds *how long* a token is exposed — it is **not** a
  defence against a cross-site-scripting bug. Tokens are never written into an
  exported backup, never placed in a URL, and never logged.
- A **Content-Security-Policy** ships on every response. It is deny-by-default
  (`default-src 'none'`) with no `unsafe-inline` and no `unsafe-eval` in
  `script-src` or `style-src`, plus `object-src 'none'`, `base-uri 'none'`,
  `frame-ancestors 'none'` and `X-Frame-Options: DENY`.
  The app is written to keep that strict: there is no inline `<script>` (the
  boot error collector lives in `js/boot.js`), no `eval`, and styles are
  applied property-by-property through CSSOM rather than as style attributes.
  `tests/security-headers.js` fails if any of that is quietly weakened, and
  the local server serves the same headers as production so the browser suite
  genuinely exercises the policy instead of proving nothing about it.
  **Honest limitation:** `connect-src` still permits arbitrary `https:`
  origins, because ICS subscription feeds are user-supplied URLs fetched
  straight from the browser — Solstice has no relay server by design. Every
  other directive is closed.
- Use *Settings → Export backup* for a portable JSON file, or
  *Export .ics* to move to any other calendar app.
- The scheduling engine, recurrence expansion, conflict detection,
  undo/redo, import/export — all run entirely in your browser.

### AI quick-add (optional, off by default)

Quick-add understands natural language with a **rule-based offline parser**
that works with no network connection. Cloud assistance is an *opt-in*
upgrade in *Settings → AI quick-add*:

| Mode | What it is | Network |
|------|------------|---------|
| **Local** *(default)* | Rule-based NLP, fully offline | none, ever |
| OpenRouter / Gemini / Mistral | LLM-assisted parsing | one request per quick-add |

When a cloud mode is enabled and you use AI quick-add, **exactly two things
leave your device over HTTPS**: the sentence you typed, plus today's date.
Your calendar contents, events, tasks and settings are never transmitted.
The chosen provider and model are shown on every AI preview
(`via openrouter:…`) and in Settings; requests are never silently retried
against other providers or models.

API keys are stored only in your browser's `localStorage` and are sent only
to the provider you picked. To go back to 100% offline, switch the mode back
to *Local* — no key is needed and no code path can reach the network.

## The gate

One authoritative path, in increasing cost. Each layer includes the ones above it.

| Command | Runs | When |
|---|---|---|
| `npm run lint` | ESLint over `js/` + `api/` | every edit |
| `npm run typecheck` | `tsc --checkJs` over `js/` | every edit |
| `npm test` | every Node suite (count enforced by `test-manifest.js`, not written here) | every edit |
| `npm run verify` | lint + typecheck + `npm test` | before pushing |
| `npm run verify:browser` | Playwright: functional + `@a11y` + `@perf`, desktop & mobile | before pushing |
| `npm run verify:ci` | `verify` + `verify:browser` | CI (`.github/workflows/verify.yml`) |
| `npm run release:verify` | `verify:ci` + release readiness | cutting a release |

Focused runs: `test:e2e`, `test:accessibility` and `test:performance` remain
available for iterating on a single Playwright concern; `test:core` runs just the
scheduling-truth suites. `npm test` and the CI workflow are the authority — a
targeted run is for development, never for the gate.

`tests/test-manifest.js` fails the build if a new file lands in `tests/` without
being wired into `npm test`, so regression suites cannot silently go unrun.

Continuous integration runs `verify` and `verify:browser` on every push/PR.

## Development

```
npm install          # jsdom, for the integration tests
npm test             # every Node suite (see "The gate" below for counts)
npm run verify       # the fast gate: lint + typecheck + every node suite
npm run verify:ci    # verify + browser E2E + accessibility + performance
npm run release:verify   # the release gate: verify:ci + release readiness
```

Continuous integration runs the same gate on every push/PR via
`.github/workflows/verify.yml` (`verify` job) plus a Playwright `browser`
job (desktop + mobile projects, offline self-hosted server; accessibility
tagged specs).

- `js/util.js` — date/time helpers, overlap-lane layout
- `js/tz.js` — IANA timezone math, VTIMEZONE generation
- `js/recurrence.js` — RRULE engine (BYDAY/BYMONTH/WKST/…)
- `js/scheduler.js` — planning engine (windows, deadlines, tiers,
  breaks, workload balancing)
- `js/analytics.js` — measurement integrity + scheduler-facing insights
- `js/learning.js` — **the adaptive brain**: a conservative personal profile
  (8 signals), the 0–100 robustness index, expected-duration calibration,
  all with safe defaults on sparse data. Pure + testable.
- `js/ledger.js` — **prediction backtesting**: record a prediction per plan,
  settle it against a genuine actual, evaluate accuracy, and gate a true
  probability until enough outcomes have settled.
- `js/recovery.js` — **continuous recovery**: the smallest safe repair for an
  overrun / late / skipped / moved / infeasible block, ordered by
  deadlines → fixed → protected → fewest moves → least movement → preferred
  times, with a reviewable robustness delta. Also **proactive** repairs that
  relieve a deadline day *before* it becomes infeasible.
- `js/planning.js` — **the authoritative scheduling-truth model**: merged
  occupancy, per-day `usable = min(free clock, remaining task cap)` with the
  task cap independent of meetings, now-clipped forward intervals from one
  shared `now`, and a shared earliest-deadline-first feasibility pass that
  exposes `earliestStartByTask` (legal start) and `completionByTask` (final
  finish) separately. The scheduler, monitor, robustness and recovery all
  consume it; repairs are simulated through it.
- `js/monitor.js` — **forward feasibility**: presents the shared engine's
  earliest-deadline-first result (reliability-weighted) as the "Thursday is
  becoming infeasible" signal; no longer computes its own capacity.
- `js/store.js` — persistence, calendars, events + tasks, undo/redo, the
  execution **session** API (`startBlock`/`pauseBlock`/`resumeBlock`/
  `completeBlock`/`skipBlock`/`sessionState` — accumulated genuine elapsed
  time, persisted, never fabricated), prediction/outcome recording,
  `buildDayStates` / `monitorStatus` / `repairContext` (validate +
  feasibility + robustness hooks), and the central `validateSchedule`
  (incl. soft daily task-cap check)
- `js/nlp.js` — offline natural-language event/task parser (also powers the
  Inbox's fast capture)
- `js/ai.js` — optional cloud providers (OpenRouter/Gemini/Mistral)
  behind an explicit opt-in abstraction
- `js/ics.js` — iCalendar import/export (TZID/VTIMEZONE aware)
- `js/views.js` — all views + pointer/drag interactions
- `js/today.js` — **the Today execution surface**, the product's primary
  screen: one focus card (current task, planned vs REAL elapsed time,
  Start·Pause·Resume·Finish·Skip, and a plain-English "why this is first"),
  what comes next, a compact remaining-day timeline, the single **Plan
  status**, and ONE clear intervention with Apply / Review / Ignore — plus
  missed reminders resurfacing on return and an end-of-day review
- `js/plan-status.js` — **the one understandable plan concept** (On track /
  Tight / At risk / Needs adjustment) with three disclosure levels: status,
  plain-English reason, then detailed metrics/simulator/diagnostics. The
  robustness, pressure, feasibility and recovery engines stay distinct
  internally and are presented through this single surface
- `js/explain.js` — plain-English translations of learned behaviour ("your
  Biology tasks usually take about 20% longer than you estimate"), each
  carrying its own evidence strength — thin evidence is never dressed up
- `js/weekly-review.js` — **the Weekly Review**: evidence-based coaching
  (completed work, planned vs actual, repeated postponements, estimation
  error, reliable hours, overload patterns, skip reasons, repairs that
  rescued deadlines) plus "what Solstice will change next week"
- `js/repair-ui.js` — **the repair experience**: a before/after proposal with
  the reasons the repair was chosen (protects a deadline, moves only one
  block, preserves the evening limit, never moves fixed events), per-change
  modification, Apply/Dismiss and undo
- `js/onboarding.js` — first-run flow: the product in one sentence, optional
  calendar import, working hours, 3–5 tasks, first plan, land on Today
- `js/inbox.js` / `js/inbox-ui.js` — **task inbox / fast capture**: type
  "Physics past paper before Friday 90 min", confirm the extracted
  title/deadline/duration, then schedule, make recurring, assign a project
  or archive — durable rows, no parallel task store
- `js/projects.js` / `js/projects-ui.js` — lightweight projects (a name on a
  task) with remaining work, deadlines, scheduled/completed effort and an
  honest feasibility verdict from the shared engine
- `js/ui.js`, `js/ui-tasks.js` — editor, popovers, dialogs, sidebar,
  search, settings; task panel + proposal review modal
- `js/holidays.js` — locale-aware holiday calendars (UK, US, Canada,
  Australia, Ireland, Germany, France, Netherlands), selected explicitly,
  computed and memoised per year; the US list remains the compatibility
  baseline and every locale carries an honest regional note
- `js/reminders.js` / `js/reminder-status.js` — multi-offset reminders that
  fire while Solstice is open, missed reminders resurfacing on return, and
  an honest capability panel (the web platform cannot deliver closed-app
  reminders; the model is shaped so a native shell can add OS-level
  scheduling later without a rewrite)
- `js/health.js` — live plan-health chip for the header
- `js/pressure.js` — per-day pressure: booked vs committed time
- `js/account.js` — optional self-hosted account/sync client (see *Accounts & sync*)
- `js/credentials.js` — **the single provider-credential vault**. Session-scoped
  (`sessionStorage`), migrated once out of the old `localStorage` keys and then
  erased there, cleared on disconnect and sign-out. Every provider reads and
  writes credentials through here, so none of them can quietly persist one
- `js/boot.js` — the boot error collector, as a file rather than an inline
  `<script>`, so the Content-Security-Policy can forbid inline script outright
- `api/` — the OPTIONAL backend for that feature only: Google OAuth (PKCE),
  session cookies, one snapshot per account. Never reached unless deployed and
  configured; the rest of the app never calls it.
- `js/app.js` — bootstrap, shortcuts, reminders, drag-drop import

## Status: what is actually built

So the claims above stay honest, the current state of each headline capability:

| Capability | Status |
|---|---|
| Day / Week / Month / Year / Agenda views, drag & drop, recurring events | **Shipped** |
| Timezone-aware events (IANA `tz` + VTIMEZONE) | **Shipped** |
| `.ics` import / export (RFC 5545) | **Shipped** |
| `.ics` subscription URLs (`webcal:`) with ETag / Last-Modified | **Shipped** |
| Natural-language quick add (offline parser, optional cloud) | **Shipped** |
| Natural-language *editing* via the assistant ("move gym to 6pm") | **Shipped** (reviewable proposals, never applied silently) |
| Google Calendar sync (OAuth 2.0 + PKCE, delta sync) | **Implemented**; needs your own OAuth client ID, off by default |
| Outlook / Microsoft Graph sync | **Implemented**; needs your own client ID, off by default |
| CalDAV | **Not implemented** |
| Shared calendars via a sync file | **Not implemented** |
| PWA install + offline shell (service worker) | **Shipped** (secure origins only) |
| Reminders with OS-level delivery while the app is closed | **Not implemented** — in-page scheduling only |
| Live plan health (header chip) | **Shipped** |
| Day pressure (per-day dot) | **Shipped** |
| Self-hosted Google account + cross-device sync | **Shipped**; optional, needs a backend you deploy — see *Accounts & sync* |

## Roadmap ideas

Travel-time blocks, CalDAV, shared calendars via a sync file, and OS-level
(background) reminder delivery through a native wrapper.

## Accounts & sync (optional, self-hosted)

Solstice is still local-first and still works with no account at all. Opening
`index.html` from disk, or serving the repo statically without the functions in
`api/`, reaches no endpoint and the account row never appears in Settings.

Where it **is** deployed to a host that runs those functions, and
`DATABASE_URL`, `AUTH_SECRET`, `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET` are
set, Settings gains an **Account & sync** row offering Google sign-in so one
calendar follows you between devices.

Sync carries exactly the backup that *Export backup (JSON)* already produces,
and restoring goes through the same `Store.replaceData` path — including the
undo — as a file you picked yourself. One shape, one restore path.

Nothing is saved automatically: signing in uploads nothing, pressing **Save**
does.

**How a second device is protected.** Each stored snapshot carries a monotonic
`revision` assigned by the server. Every write states the revision it was
replacing, and the server checks that revision *and* advances it in the same SQL
statement. Two devices holding the same revision cannot both win: one commits,
the other matches zero rows and is answered `409 Conflict`. Solstice then asks
you which copy to keep. Detection is therefore server-side and atomic — there
is no read-compare-write window for two devices to slip through, and no
dependence on device clocks agreeing.

Run migration `database/migrations/002_state_revision.sql` alongside
`001_accounts_and_sync.sql` before deploying the API change. An older client
that sends no revision is refused rather than trusted, so a cached old tab
cannot overwrite a calendar it has never read.

### What the server learns, stated plainly

This is a real change to the "no server" position taken elsewhere on this page,
so it is worth being exact. Where sync is enabled and you sign in and press
Save, the server stores **your email address and your calendar** — event
titles, times and notes — as plain JSON. It is scoped to your account and
nothing else can read it, but unlike the AI quick-add this is not one sentence,
and it is **not** encrypted end-to-end: Solstice has no passphrase to encrypt
it with. The optional Google/Outlook connectors described above are the
no-backend alternative and remain the default.

If that trade is not one you want, do not enable sync — everything else about
the app is unchanged, and *Export backup (JSON)* still moves your calendar
between devices with no server involved.

Apply `database/migrations/001_accounts_and_sync.sql` before first use, and use
`vercel dev` to exercise sign-in locally (`node server.js` serves the static app
only, without `api/`).
