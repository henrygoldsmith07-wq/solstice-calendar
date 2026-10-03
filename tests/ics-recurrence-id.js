'use strict';
require('fake-indexeddb/auto');
require('../js/util.js');
require('../js/tz.js');
require('../js/recurrence.js');
require('../js/idb.js');
require('../js/holidays.js');
require('../js/store-events.js'); require('../js/store.js');
require('../js/ics.js');

const { U, Store, ICS } = globalThis;

(async () => {
  await Store.ready;
  const cal = Store.addCal('ICS recurrence regression', '#4263eb');
  const ev = Store.normalize({
    id: U.uid(), uid: 'ics-rid-regression', calId: cal.id,
    title: 'Weekly review', location: '', notes: '',
    date: '2026-09-01', start: 540, end: 600,
    recur: { freq: 'W', interval: 1, byday: ['TU'] },
    exdates: [], rdates: [], reminder: null,
    overrides: {
      '2026-09-08': { date: '2026-09-08', start: 660, end: 720 }
    }
  });
  Store.events().push(ev);

  const text = ICS.exportString('Regression');
  const recurrenceId = text.split('\r\n').find(line => line.startsWith('RECURRENCE-ID'));
  if (recurrenceId !== 'RECURRENCE-ID:20260908T090000') {
    console.error('Expected recurrence identity to use the original 09:00 series slot, got:', recurrenceId);
    process.exit(1);
  }
  if (!text.includes('DTSTART:20260908T110000')) {
    console.error('Expected detached occurrence DTSTART to keep its moved 11:00 time');
    process.exit(1);
  }

  const roundTrip = ICS.parse(text).events.find(item => item.uid === 'ics-rid-regression');
  if (!roundTrip || roundTrip.overrides['2026-09-08']?.start !== 660) {
    console.error('Expected moved occurrence to remain attached to its original recurrence slot after round-trip');
    process.exit(1);
  }

  console.log('ICS recurrence-id regression passed');
  process.exit(0);
})();
