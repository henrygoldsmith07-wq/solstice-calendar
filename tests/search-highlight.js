'use strict';
/* Search results render highlighted titles through innerHTML. The helper
   escapes first, so the match position and length must use the escaped query. */
globalThis.document = {
  createElement: () => ({ style: {}, addEventListener() {}, setAttribute() {}, append() {} })
};
require('../js/util.js');
require('../js/ui.js');
const UI = globalThis.UI;

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (a === e) pass++; else { fail++; console.error(`✗ ${l}\n  expected ${e}\n  actual   ${a}`); } };

eq(UI.highlight('Lunch with Sam', 'lunch'), '<mark>Lunch</mark> with Sam', 'plain query highlights the title');
eq(UI.highlight('A & B', '&'), 'A <mark>&amp;</mark> B', 'escaped query keeps the mark around the whole entity');
eq(UI.highlight('Room <x>', '<'), 'Room <mark>&lt;</mark>x&gt;', 'angle-bracket query does not split the entity');
eq(UI.highlight('No match here', 'zzz'), 'No match here', 'no match leaves escaped text unchanged');
eq(UI.highlight('<script>', '<script>'), '<mark>&lt;script&gt;</mark>', 'html-like input stays escaped');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
