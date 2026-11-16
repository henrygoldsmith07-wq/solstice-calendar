'use strict';
require('fake-indexeddb/auto');
require('../js/util.js');
require('../js/tz.js');
require('../js/recurrence.js');
require('../js/idb.js');
require('../js/holidays.js');
require('../js/store.js');
require('../js/ics.js');

const { U, Store, ICS } = globalThis;

(async () => {
  await Store.ready;
  // A literal backslash-n, real newline, comma and semicolon all have to
  // survive export -> fold -> import unchanged.
  const title = '会議📅'.repeat(30) + ' — résumé café' +
    String.raw`\n` + '\n' + ',;\\';
  const cal = Store.cals()[0] || Store.addCal('Test', '#4263eb');
  const ev = Store.normalize({
    id: U.uid(), uid: U.uid(), calId: cal.id,
    title, location: '', notes: '', date: '2026-09-23',
    enddate: null, start: 600, end: 660, recur: null,
    exdates: [], rdates: [], overrides: {}, reminder: null
  });
  Store.events().push(ev);

  const text = ICS.exportString('Unicode test');
  const encoder = new TextEncoder();
  const physical = text.split('\r\n');
  const tooLong = physical.filter(line => encoder.encode(line).length > 75);
  if (tooLong.length) {
    throw new Error(`ICS contains ${tooLong.length} physical line(s) over 75 UTF-8 octets`);
  }

  const parsed = ICS.parse(text);
  const roundTripped = parsed.events.find(item => item.uid === ev.uid);
  if (!roundTripped) throw new Error('exported Unicode event did not parse back');
  if (roundTripped.title !== title) {
    throw new Error('UTF-8 folding changed the event title during round-trip');
  }

  console.log('✓ ICS UTF-8 folding stays within 75 octets and round-trips Unicode');
  process.exit(0);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
