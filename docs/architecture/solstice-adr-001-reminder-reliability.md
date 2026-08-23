# ADR 001 — Reminder reliability

- **Status:** Accepted (2026-08)
- **Scope:** Solstice Calendar reminder delivery architecture
- **Supersedes:** implicit "30-second in-page poller" behaviour

## Context

Reminders were implemented as `checkReminders()` running every 30 s inside
the open page. That architecture cannot guarantee delivery: if no tab is
open, the fire moment passes unnoticed and the reminder is silently lost.
Three realistic directions exist:

| | Approach | Delivery guarantee | Cost |
|--|----------|--------------------|------|
| A | Local web only (current design, hardened) | While a tab / installed PWA is open | none — fully local |
| B | Optional push service (Web Push + VAPID backend) | Even when closed; needs browser push permission and a reachable server | a server to run/host; weakens the "no server" story unless self-hosted is documented well |
| C | Desktop Solstice via Tauri | OS-scheduled native notifications, works closed | packaging + maintenance of a thin Rust shell |

## Decision

1. **Adopt A now, hardened.** Reminders are a real scheduling module
   (`js/reminders.js`) with:
   - exact wake-ups: the loop sleeps until the next reminder's instant,
     re-checking at most every minute;
   - late-but-useful firing: anything whose fire moment passed while the
     tab was hidden still fires before the event starts;
   - missed-reminder catch-up within a 60-minute grace window after the
     start, labelled "(missed)";
   - stale entries are persisted as fired so they never resurface;
   - notification channel abstraction: native OS notifications when
     running under a Tauri shell (`window.__TAURI__.notification`),
     otherwise Web Notifications.
2. **State the limit everywhere it matters.** Settings copy and README say
   reminders work *while Solstice is open* (tab or PWA). No wording implies
   server-side delivery.
3. **Choose C as the path to true reliability** via an optional desktop
   wrapper. The web app already runs with zero backend; Tauri keeps that
   property while granting access to native notification scheduling and
   tray/autostart. The channel adapter added here is the integration seam.
4. **Defer B.** A hosted push service contradicts the local-first product
   promise for its most privacy-sensitive feature and adds operational
   surface disproportionate to one feature. Revisit only if there is clear
   demand for reminders on mobile browsers without an installed app.

## Consequences

- Missed reminders are visible instead of silently dropped (grace window).
- Battery/budget-friendly: wake-ups are event-driven rather than a fixed
  30 s poll; tab-focus triggers an immediate re-check.
- Wrapping Solstice in Tauri later requires no further changes to reminder
  logic — only enabling the native channel inside the adapter.
