'use strict';
require('../js/util.js');
require('../js/tz.js');
require('../js/recurrence.js');
require('../js/ics.js');

const ICS = globalThis.ICS;
let pass = 0, fail = 0;
function eq(actual, expected, label) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) pass++;
  else { fail++; console.error(`✗ ${label}\n   expected: ${e}\n   actual:   ${a}`); }
}

// RFC 5545 allows a cancelled detached occurrence to identify only its
// original recurrence slot. It may appear before the master and omit DTSTART.
{
  const text = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:series-1@example.test',
    'RECURRENCE-ID;TZID=Europe/London:20261005T090000',
    'STATUS:CANCELLED',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:series-1@example.test',
    'DTSTART;TZID=Europe/London:20260928T090000',
    'DTEND;TZID=Europe/London:20260928T100000',
    'RRULE:FREQ=WEEKLY;COUNT=4',
    'SUMMARY:Weekly meeting',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  const result = ICS.parse(text);
  eq(result.events.length, 1, 'cancelled exception does not become a standalone event');
  eq(result.events[0].exdates, ['2026-10-05'], 'cancelled exception becomes an EXDATE on its master');
  eq(result.skipped, 0, 'attached cancellation is not reported as skipped data');
}

// UTC recurrence IDs must be resolved in the master event timezone before
// choosing the local recurrence date. 23:30Z is already the next day in Tokyo.
{
  const text = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:series-2@example.test',
    'DTSTART;TZID=Asia/Tokyo:20261006T083000',
    'DTEND;TZID=Asia/Tokyo:20261006T093000',
    'RRULE:FREQ=WEEKLY;COUNT=3',
    'SUMMARY:Tokyo meeting',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:series-2@example.test',
    'RECURRENCE-ID:20261012T233000Z',
    'STATUS:CANCELLED',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  const result = ICS.parse(text);
  eq(result.events[0].exdates, ['2026-10-13'], 'UTC cancellation resolves to the master timezone date');
}

// A cancelled standalone VEVENT still has no importable event to preserve.
{
  const text = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:standalone@example.test',
    'DTSTART:20261001T090000',
    'STATUS:CANCELLED',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  const result = ICS.parse(text);
  eq([result.events.length, result.skipped], [0, 1], 'standalone cancellation remains skipped');
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
