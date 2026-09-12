'use strict';
/* §23: the provider-contract checklist must never claim pagination is
   handled unless an automated contract test proves it. Every "handled = yes"
   row carries a contract:<marker> tag; this test asserts each tag appears in
   tests/adapter-contract.js — documentation cannot drift ahead of code. */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'provider-contract-checklist.md'), 'utf8');
const tests = fs.readFileSync(path.join(__dirname, '..', 'tests', 'adapter-contract.js'), 'utf8');

const rows = doc.split('\n').filter(l => l.startsWith('| Google') || l.startsWith('| Microsoft'));
for (const row of rows) {
  const markerMatch = row.match(/contract:([a-z0-9-]+)/);
  const handledCell = row.split('|').map(c => c.trim()).filter(Boolean).slice(-1)[0] || '';
  const na = /\bn\/a\b/.test(row);
  const handledYes = handledCell.startsWith('yes') && !na;
  const endpoint = (row.split('|')[2] || '').trim();
  if (handledYes) {
    if (!markerMatch) {
      fail++; console.error('✗ checklist row claims handled=yes but lacks a contract marker: ' + endpoint);
      continue;
    }
    if (tests.includes(markerMatch[0])) pass++;
    else { fail++; console.error('✗ checklist claims handled=yes but no contract test carries ' + markerMatch[0] + ' (' + endpoint + ')'); }
  } else {
    pass++;                                     // n/a rows need no paging proof
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
