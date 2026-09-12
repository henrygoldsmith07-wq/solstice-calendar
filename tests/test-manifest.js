'use strict';
/* Every tests/*.js not explicitly environment-specific must appear in the
   npm test chain — important suites cannot be added and then forgotten. */
const fs = require('fs');
const path = require('path');
let pass = 0, fail = 0;
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const chain = pkg.scripts.test;
const OPTIONAL = new Set(['sandbox-live', 'stress']);   // separate environments by design
for (const f of fs.readdirSync(__dirname).filter(f => f.endsWith('.js'))) {
  const name = f.replace(/\.js$/, '');
  if (OPTIONAL.has(name)) continue;
  if (chain.includes('tests/' + f)) pass++;
  else { fail++; console.error('✗ tests/' + f + ' is NOT in the npm test chain (orphan test file)'); }
}
console.log(pass + ' suite files verified in npm test, ' + fail + ' orphan(s)');
process.exitCode = fail ? 1 : 0;
