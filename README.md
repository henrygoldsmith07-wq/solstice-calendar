# Solstice Calendar

A fast, local-first calendar web app — everything Google Calendar gives you for
scheduling, plus the things it can't: **no account, no server, no tracking**.
Your data lives in your browser's `localStorage` and never leaves your machine.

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
- **Reminders** — desktop notifications (opt-in) plus in-app toasts
- **Overlap layout** engine (side-by-side lanes with spanning) for busy days
- **Current-time indicator**, 12/24-hour clock, week starts Sun/Mon/Sat
- **Dark mode** (auto via system preference) and a proper light theme

### Beyond Google Calendar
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

Events and settings persist to `localStorage` under `solstice.v1`
(and fired reminders under `solstice.fired`). Use *Settings → Export backup*
for a portable JSON file, or *Export .ics* to move to any other calendar app.

## Development

```
npm install          # jsdom, for the integration tests
npm test             # 56 unit tests + 54 DOM integration tests
```

- `js/util.js` — date/time helpers, overlap-lane layout
- `js/store.js` — persistence, calendars, recurrence expansion, undo/redo
- `js/nlp.js` — natural-language event parser
- `js/ics.js` — iCalendar import/export
- `js/views.js` — all views + pointer/drag interactions
- `js/ui.js` — editor, popovers, dialogs, sidebar, search, settings
- `js/app.js` — bootstrap, shortcuts, reminders, drag-drop import

## Roadmap ideas

Timezone-aware events, .ics subscription URLs (webcal), shared calendars via
sync file, natural-language *editing* ("move gym to 6pm"), travel-time blocks.
