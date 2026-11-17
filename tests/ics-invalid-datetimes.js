'use strict';
require('fake-indexeddb/auto');
require('../js/util.js');
require('../js/tz.js');
require('../js/recurrence.js');
require('../js/idb.js');
require('../js/holidays.js');
require('../js/store.js');
require('../js/ics.js');

const ICS = globalThis.ICS;
let pass = 0;

function ok(condition, label) {
  if (!condition) throw new Error(label);
  pass++;
}

function calendar(dtstart) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:test-invalid-datetime',
    dtstart, 'SUMMARY:Date validation', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
}

for (const [line, label] of [
  ['DTSTART:20260230T100000', 'impossible floating date'],
  ['DTSTART:20260924T240000', 'hour 24'],
  ['DTSTART:20260924T106000', 'minute 60'],
  ['DTSTART:20260924T105960Z', 'second 60'],
  ['DTSTART;VALUE=DATE:20261301', 'month 13'],
  ['DTSTART;VALUE=DATE:20260229', 'non-leap February 29']
]) {
  const result = ICS.parse(calendar(line));
  ok(result.events.length === 0 && result.skipped === 1, `reject ${label}`);
}

{
  const result = ICS.parse(calendar('DTSTART:20240229T235959Z'));
  ok(result.events.length === 1, 'accept valid leap-day timestamp');
}

{
  const result = ICS.parse(calendar('DTSTART;VALUE=DATE:20240229'));
  ok(result.events.length === 1 && result.events[0].date === '2024-02-29', 'accept valid leap-day date');
}

{
  // RFC 5545 permits quoted parameter values; several exporters quote TZID.
  const quoted = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT',
    'UID:test-quoted-tzid', 'DTSTART;TZID="America/New_York":20260923T090000',
    'DTEND;TZID="America/New_York":20260923T100000', 'SUMMARY:Quoted zone',
    'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const result = ICS.parse(quoted);
  ok(result.events.length === 1, 'quoted TZID still imports the event');
  ok(result.events[0].tz === 'America/New_York', 'quoted TZID is unwrapped to a valid zone');
  ok(result.events[0].start === 540 && result.events[0].end === 600,
    'quoted TZID keeps the wall-clock start and end times');
}

{
  // RFC 5545 DURATION may carry seconds. The app works in whole minutes, so
  // a 30-second block must still be representable rather than vanishing.
  const cal = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT',
    'UID:duration-seconds', 'DTSTART:20260923T090000', 'DURATION:PT30S',
    'SUMMARY:Short task', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const result = ICS.parse(cal);
  ok(result.events.length === 1, 'seconds-only duration still imports the event');
  ok(result.events[0].end === result.events[0].start + 1,
    '30-second duration rounds up to a one-minute block');
}

console.log(`ICS datetime validation: ${pass} passed`);

process.exit(0);
