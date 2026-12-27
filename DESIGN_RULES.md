# Solstice design rules

The ten UI unslop rules from @gkurttech's "How to unslop your UI, part 1"
(https://x.com/gkurttech/status/2136014514784989589), and how this repo applies
them. `tests/ui-unslop.js` guards the mechanical ones so they do not creep back.

## 1. No colored left borders

Status and identity come from a tinted fill, a full 1px ring, or a dot — never a
colored bar on the left edge. Structural 1px grid lines (day columns, month
cells, sidebar dividers) are not decoration and stay.

- Event blocks: tinted fill + full 1px ring in the calendar colour.
- Mobile day items: tinted fill + tinted full border.
- Today timeline overdue rows: the time turns danger-coloured; the `overdue`
  tag carries the word.
- Focus cards, insights, weekly review, repair reasons: plain text, no bar.

## 2. Delete extra text

No eyebrows, brand lines, taglines, or restating what the heading already says.
If a label is obvious from the control, the control does not need a sentence
under it. Empty states are one short line.

## 3. Never nest modals

One modal at a time. A dialog never opens a second dialog or a native
`prompt()` / `confirm()` on top of itself.

- Destructive actions inside a dialog use an inline confirm row
  (`.confirm-inline`) or a two-step button.
- Forms that used to open a second dialog (subscriptions add/edit) render
  inline in the same dialog with a Cancel that returns to the list.
- Opening a different surface (task editor from Projects or Inbox, simulator
  from Health) closes the current dialog first.
- `UI.confirmModal` is only for actions launched from the main surface (sidebar
  calendar delete, `.ics` import, calendar edit after its dialog closes).

## 4. Write plain copy

Short, literal sentences. No emoji in UI strings, no sparkle marks, no
"enjoy!", no "worth a look", no "still in motion". Symbols that carry meaning
(`✓`, `⚠`, `● now`, `↵`) are fine.

## 5. Critique it, then delete more

Every round that touches UI asks what can be removed before what can be added.
Dead controls (a button whose handler only shows a toast) are deleted, not
reworded.

## 6. Badges only for exceptions

A pill or coloured chip means "something needs attention". Normal states are
plain text.

- Project verdicts: `On track` and `No deadline` are plain text; `Tight` and
  `At risk` are pills.
- Today timeline: no `task` tag on every task row; `overdue` and `● now` stay.
- Topbar health chip: neutral when on track, coloured only for watch/risk.
- `Saved` persistence pill stays plain; `Saving…` / `Unsaved` / `Error` colour
  up.

## 7. No layout shift

Status changes never push content.

- `#persist-banner` is a fixed overlay at the bottom of the viewport, not an
  in-flow bar above the view.
- `#persist-pill` and `#health-chip` have a `min-width` so text changes do not
  resize the topbar.
- Quick-add preview and search results are absolutely positioned overlays.
- System font stack and fixed-size inline SVG icons only.

## 8. Make the full row clickable

A list row is one target: click anywhere on it, and it is reachable by keyboard
(`tabindex="0"`, `role="button"`, Enter/Space). Inner buttons stop propagation
and keep their own accessible names.

- Today timeline rows, task rows, agenda rows, mobile day task rows, project
  cards, project task rows, inbox rows, subscription rows, calendar list rows.
- Calendar list rows toggle visibility on click; the dot button remains the
  keyboard control.
- Drag-only grid bars (month view) are pointer surfaces; Agenda and Today give
  the keyboard path.

## 9. Study real apps

Copy structure from products people already know, not from landing pages:

- Google Calendar / Notion Calendar: event blocks are tinted fills with a full
  ring, not a coloured left bar.
- Linear / Things: status is plain text until it is an exception; rows are
  fully clickable and keyboard-first.
- Stripe / Vercel dashboards: no marketing eyebrows or brand lines inside
  product surfaces; headings state the thing.

## 10. Use one skeleton

Solstice is local-first: every view renders from local state synchronously, so
there are no loading skeletons, shimmers or spinners today. If a future surface
needs a placeholder, use one shared `.skeleton` style (same radius, same
neutral surface, no shimmer) rather than inventing a second.
