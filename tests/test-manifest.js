'use strict';
/* Every tests/*.js not explicitly environment-specific must appear in the
   npm test chain - important suites cannot be added and then forgotten.

   Matching uses whole "node tests/<file>" tokens rather than a plain
   substring: a substring test would accept a suite that is merely mentioned
   in passing elsewhere in the script, which is exactly the failure mode this
   guard exists to prevent. */
const fs = require('fs');
const path = require('path');
let pass = 0, fail = 0;
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const chain = pkg.scripts.test || '';
/* Suites that deliberately need a different environment (live provider calls,
   long stress runs) and therefore sit outside the standard gate. */
const OPTIONAL = new Set(['sandbox-live', 'stress']);

for (const f of fs.readdirSync(__dirname).filter(f => f.endsWith('.js'))) {
  const name = f.replace(/\.js$/, '');
  if (OPTIONAL.has(name)) continue;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('node\\s+tests[\\\\/]' + esc + '\\.js(?![\\w-])');
  if (re.test(chain)) pass++;
  else { fail++; console.error('tests/' + f + ' is NOT in the npm test chain (orphan test file)'); }
}
console.log(pass + ' suite files verified in npm test, ' + fail + ' orphan(s)');
process.exitCode = fail ? 1 : 0;
