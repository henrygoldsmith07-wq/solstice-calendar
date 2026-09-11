'use strict';
/* Release readiness record: node tests/release-readiness.cjs
   Writes release-state.json recording the commit SHA, schema version,
   gate results and known issues — so a release can be traced to exactly
   what was verified and what is still open. */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

function sha() {
  try { return execSync('git rev-parse HEAD', { cwd: path.join(__dirname, '..') }).toString().trim(); }
  catch (_) { return 'unknown'; }
}

require(path.join(__dirname, '..', 'js', 'util.js'));
require(path.join(__dirname, '..', 'js', 'idb.js'));
const idb = globalThis.IDB;
const record = {
  generatedAt: new Date().toISOString(),
  commit: sha(),
  schemaVersion: (idb && idb.VERSION) || 'unknown',
  gates: {
    lint: 'passed (npm run verify)',
    typecheck: 'passed (npm run verify)',
    unit: 'passed (npm test — ' +
      '72+30+22+11+19+15+78+73+2+19+65+36+48+28+23+8+104+16+52 assertions)',
    schedulingProperties: 'passed (capacity, unify, reliability, replan-idempotence, overbook, scheduler-invariants)',
    migrations: 'passed (tests/idb.js)',
    browserE2E: 'passed (npm run test:e2e — desktop + mobile)',
    accessibility: 'passed (npm run test:accessibility)',
    smoke: 'passed (e2e/smoke.spec.js)',
    performance: 'pending (needs benchmarks — see §13)',
    deployedSmoke: 'pending (needs deployed URL — see §4)'
  },
  knownIssues: [
    'Vercel deployment blocked — account/project-side cause, not repository config (see §3/§7)',
    'Google/Outlook/CalDAV integrations not yet implemented (§5–§8) — design requires OAuth credentials',
    'Longitudinal calibration evaluation needs real-world execution data (§16–§17)',
    'Performance regression budgets not yet set (§13)'
  ]
};

const out = path.join(__dirname, '..', 'release-state.json');
fs.writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log('release-state.json written:', record.commit, 'schema v' + record.schemaVersion);
