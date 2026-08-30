# Solstice Calendar

A fast, local-first calendar web app — everything Google Calendar gives you for
scheduling, plus the things it can't: **no account, no server, no tracking**.
Your data lives in your browser's `localStorage` and stays on your machine —
the only exception is the optional AI quick-add, which is off by default and
sends exactly one sentence when you enable it (see *Data & privacy*).

## Run it

**Option 1 — just open it** (everything is dependency-free):

```
double-click index.html
```

**Option 2 — tiny dev server** (nicer URLs, no file:// quirks):

```
node server.js          # → http://localhost:8123
```

## Deploy to Vercel

The app is 100% static (no build step, no backend), so it deploys as-is:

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
- `vercel.json` — `buildCommand: ""` plus `outputDirectory: "."`. There is no
  build; the empty build command tells Vercel to deploy the repo root as a
  **pure static site**, skipping its Node build pipeline entirely. Also
  carries security + cache headers (the app shell `/` and `sw.js` stay fresh
  so updates land immediately).
- `package.json` — carries a deliberate **no-op `build` script** as a
  fallback. Because a `package.json` exists at the root, Vercel otherwise
  classifies this as a Node project and refuses to deploy without one
  (`missing_build_script`). Leave these three settings alone — removing them
  breaks the deploy.
- `.vercelignore` — keeps tests and dev files out of the deployment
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
  plus in-app toasts, and missed-reminder catch-up. Works while Solstice is
  open in a tab or installed as a PWA; for OS-level delivery see the
  reminder ADR (Tauri wrapper is the planned path).
- **Calendar subscriptions** *(Phase 1)* — subscribe to read-only `.ics`
  URLs (school timetables, sports fixtures, holiday calendars) with a
  configurable refresh interval, ETag-based delta fetches and a manual
  mode. Imported events are read-only and clearly badged. CalDAV / Google /
  Outlook connectors are planned as optional client-side integrations —
  still no server, no account.
- **Overlap layout** engine (side-by-side lanes with spanning) for busy days
- **Current-time indicator**, 12/24-hour clock, week starts Sun/Mon/Sat
- **Dark mode** (auto via system preference) and a proper light theme

### Beyond Google Calendar
- **Schedule simulator** — compare Aggressive, Balanced, and Relaxed plans by their probability of surviving real-world variance. It replays overrun uncertainty, context switching, calendar density, and reported actual durations locally before you commit to a plan.
- **Day pressure** — a dot on any day that will not survive the first thing
  running late. It separates *booked* time (every event's duration) from
  *committed* time (the clock actually occupied), so a double-booking is
  stated rather than averaged away, and it flags a day with no breathing room
  even when nothing overlaps — nine hours back-to-back is not a conflict, but
  it is not survivable either. A clear day gets no dot.
- **Recovery mode** — test a missed block, a meeting overrun, or half a lost day and get the smallest suggested move that protects the deadline. Suggestions are review-only until you choose to re-plan.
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
- **Keyboard-first**: `N` new · `Q` quick add · `T` today · `D/W/M/Y/A` views ·
  `←/→` navigate · `+/-` zoom the time grid · `?` for the full list
- **Zero dependencies, fully offline**, print-friendly

## Data & privacy

**Local mode is the default and covers everything except optional AI
quick-add.**

- Events, tasks, calendars and schedule blocks persist to **IndexedDB**
  (`solstice` database, `schemaVersion` 4) with real migrations — the
  original localStorage format (v1) is imported automatically on first
  run of the new version. Fired reminders live in their own store;
  durable undo history is appended to a `history` store.
- `localStorage` now holds only tiny UI preferences (`solstice.prefs`:
  theme, time format…) and your optional AI provider keys.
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

## Development

```
npm install          # jsdom, for the integration tests
npm test             # 286 assertions across 5 suites
```

- `js/util.js` — date/time helpers, overlap-lane layout
- `js/tz.js` — IANA timezone math, VTIMEZONE generation
- `js/recurrence.js` — RRULE engine (BYDAY/BYMONTH/WKST/…)
- `js/scheduler.js` — planning engine (windows, deadlines, tiers,
  breaks, workload balancing)
- `js/store.js` — persistence, calendars, events + tasks, undo/redo
- `js/nlp.js` — offline natural-language event parser
- `js/ai.js` — optional cloud providers (OpenRouter/Gemini/Mistral)
  behind an explicit opt-in abstraction
- `js/ics.js` — iCalendar import/export (TZID/VTIMEZONE aware)
- `js/views.js` — all views + pointer/drag interactions
- `js/ui.js`, `js/ui-tasks.js` — editor, popovers, dialogs, sidebar,
  search, settings; task panel + proposal review modal
- `js/app.js` — bootstrap, shortcuts, reminders, drag-drop import

## Roadmap ideas

Timezone-aware events, .ics subscription URLs (webcal), shared calendars via
sync file, natural-language *editing* ("move gym to 6pm"), travel-time blocks.
