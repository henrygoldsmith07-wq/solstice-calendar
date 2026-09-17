'use strict';
/* §31 release-state invariant tests: node tests/release-model-invariants.js
   Proves the readiness model never uses optimistic defaults:
     - all code green + no deployment → productionReady false
     - deployment green + no sandbox → externalCalendarReady false
     - sandbox pass on an OLD sha → externalCalendarReady false (same-SHA rule)
     - skipped_no_credentials is never provider validation success
     - local-only mode reports sync as NOT production validated
     - deployment green + same-SHA sandboxes + OAuth → productionReady true */
const { computeReleaseModel } = require('../scripts/release-model.cjs');

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

const allGatesPassed = {
  lint: 'passed', typecheck: 'passed', unit: 'passed', migrations: 'passed',
  browserE2E: 'passed', accessibility: 'passed', performance: 'passed',
  providerContractTests: 'passed', deployedSmoke: 'passed'
};

/* all code green + no deployment → productionReady false */
{
  const m = computeReleaseModel({ gates: allGatesPassed, deployment: 'blocked',
    providerValidation: { google: { status: 'passed', sha: 'X' }, microsoft: { status: 'passed', sha: 'X' } },
    oauthConfiguration: { googleConfigured: true, microsoftConfigured: true }, releaseSha: 'X' });
  eq(m.coreCodeReady, true, 'code green → coreCodeReady true');
  eq(m.deployment, 'blocked', 'deployment reported truthfully');
  eq(m.productionReady, false, 'no deployment → productionReady false');
}

/* deployment green + no sandbox → externalCalendarReady false */
{
  const m = computeReleaseModel({ gates: allGatesPassed, deployment: 'passed',
    providerValidation: { google: { status: 'not_run' }, microsoft: { status: 'not_run' } },
    oauthConfiguration: { googleConfigured: true, microsoftConfigured: true }, releaseSha: 'X' });
  eq(m.externalCalendarReady, false, 'no sandbox → externalCalendarReady false');
  eq(m.productionReady, false, 'productionReady false without external validation');
  eq(m.localOnlyProductionReady, true, 'local-only shipping available and labelled');
  ok(m.notices.some(n => /Google sync: not production validated/.test(n)), '§26: local-only mode reports sync not validated');
}

/* sandbox pass on an OLD sha → externalCalendarReady false (§28 same-SHA) */
{
  const m = computeReleaseModel({ gates: allGatesPassed, deployment: 'passed',
    providerValidation: { google: { status: 'passed', sha: 'OLD' }, microsoft: { status: 'passed', sha: 'X' } },
    oauthConfiguration: { googleConfigured: true, microsoftConfigured: true }, releaseSha: 'X' });
  eq(m.externalCalendarReady, false, 'google sandbox from an older sha does not validate this release');
  const m2 = computeReleaseModel({ gates: allGatesPassed, deployment: 'passed',
    providerValidation: { google: { status: 'passed', sha: 'X' }, microsoft: { status: 'passed', sha: 'X' } },
    oauthConfiguration: { googleConfigured: true, microsoftConfigured: true }, releaseSha: 'X' });
  eq(m2.externalCalendarReady, true, 'same-SHA sandboxes validate the release');
}

/* skipped_no_credentials is not provider validation success (§17) */
{
  const m = computeReleaseModel({ gates: allGatesPassed, deployment: 'passed',
    providerValidation: { google: { status: 'skipped_no_credentials', sha: 'X' }, microsoft: { status: 'skipped_no_credentials', sha: 'X' } },
    oauthConfiguration: { googleConfigured: true, microsoftConfigured: true }, releaseSha: 'X' });
  eq(m.externalCalendarReady, false, 'SKIPPED_NO_CREDENTIALS ≠ provider validation');
}

/* OAuth unconfigured → externalCalendarReady false even with sandboxes */
{
  const m = computeReleaseModel({ gates: allGatesPassed, deployment: 'passed',
    providerValidation: { google: { status: 'passed', sha: 'X' }, microsoft: { status: 'passed', sha: 'X' } },
    oauthConfiguration: { googleConfigured: false, microsoftConfigured: true }, releaseSha: 'X' });
  eq(m.externalCalendarReady, false, 'missing OAuth config blocks external readiness');
}

/* one missing code gate → coreCodeReady false regardless of everything else */
{
  const g = { ...allGatesPassed, performance: 'failed' };
  const m = computeReleaseModel({ gates: g, deployment: 'passed',
    providerValidation: { google: { status: 'passed', sha: 'X' }, microsoft: { status: 'passed', sha: 'X' } },
    oauthConfiguration: { googleConfigured: true, microsoftConfigured: true }, releaseSha: 'X' });
  eq(m.coreCodeReady, false, 'any failed gate blocks coreCodeReady');
  eq(m.productionReady, false, 'coreCodeReady false → productionReady false');
}

/* full green → productionReady true, machine-readable provider validation */
{
  const m = computeReleaseModel({ gates: allGatesPassed, deployment: 'passed',
    providerValidation: { google: { status: 'passed', sha: 'X', runAt: 111 },
      microsoft: { status: 'passed', sha: 'X', runAt: 222 } },
    oauthConfiguration: { googleConfigured: true, microsoftConfigured: true }, releaseSha: 'X' });
  eq(m.productionReady, true, 'full green → productionReady true');
  eq(m.providerValidation.google, { status: 'passed', sha: 'X', runAt: 111 }, '§27 machine-readable google validation');
  eq(m.providerValidation.microsoft.status, 'passed', '§27 machine-readable microsoft validation');
}

/* no optimistic defaults on empty input */
{
  const m = computeReleaseModel({});
  eq(m.coreCodeReady, false, 'empty input → coreCodeReady false');
  eq(m.externalCalendarReady, false, 'empty input → externalCalendarReady false');
  eq(m.productionReady, false, 'empty input → productionReady false');
  eq(m.providerValidation.google.status, 'not_run', 'empty input → google not_run');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
