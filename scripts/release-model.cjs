'use strict';
/* §24/§26/§30/§31: the release-readiness model as a PURE function so every
   combination is testable without running gates.
   Semantics (fixed — do not blur):
     coreCodeReady        = lint && typecheck && unit && migrations && e2e && a11y && performance
     externalCalendarReady= providerContractTests passed
                            && Google sandbox PASSED on THIS sha
                            && Microsoft sandbox PASSED on THIS sha
                            && production OAuth configured
     productionReady      = coreCodeReady && externalCalendarReady
                            && deployment passed && productionSmoke passed
     localOnlyProductionReady = coreCodeReady && productionOAuthReadyForLocalOnly
                            && deployment passed && productionSmoke passed
                            (external-calendar integrations explicitly NOT
                             production validated — reported as such, never
                             merged into productionReady)
   No optimistic defaults: anything unrun is false/not_run. */

const PROVIDER_STATUSES = ['passed', 'failed', 'skipped_no_credentials', 'not_run'];

function computeReleaseModel(input) {
  const g = input.gates || {};
  const core = {
    lint: g.lint === 'passed', typecheck: g.typecheck === 'passed',
    unit: g.unit === 'passed', migrations: g.migrations === 'passed',
    browserE2E: g.browserE2E === 'passed', accessibility: g.accessibility === 'passed',
    performance: g.performance === 'passed'
  };
  const coreCodeReady = Object.values(core).every(Boolean);

  const pv = input.providerValidation || {};
  const pvGoogle = pv.google || { status: 'not_run', sha: null };
  const pvMicrosoft = pv.microsoft || { status: 'not_run', sha: null };
  const sameSha = (p) => input.releaseSha != null && p.sha === input.releaseSha;
  const providerContractTests = g.providerContractTests === 'passed';

  const oauthConfigured = !!(input.oauthConfiguration &&
    input.oauthConfiguration.googleConfigured && input.oauthConfiguration.microsoftConfigured);

  const externalCalendarReady = providerContractTests
    && pvGoogle.status === 'passed' && sameSha(pvGoogle)
    && pvMicrosoft.status === 'passed' && sameSha(pvMicrosoft)
    && oauthConfigured;

  const deploymentPassed = input.deployment === 'passed';
  const productionSmokePassed = g.deployedSmoke === 'passed';

  const productionReady = coreCodeReady && externalCalendarReady &&
    deploymentPassed && productionSmokePassed;

  /* §26: local-only shipping — external-calendar sync is NOT production
     validated in this mode and the record says so explicitly. */
  const localOnlyProductionReady = coreCodeReady && deploymentPassed &&
    productionSmokePassed && !externalCalendarReady;

  return {
    coreCodeReady,
    externalCalendarReady,
    productionReady,
    localOnlyProductionReady: localOnlyProductionReady && !productionReady,
    gates: { ...core, providerContractTests, deployedSmoke: productionSmokePassed },
    providerValidation: {
      google: { status: PROVIDER_STATUSES.includes(pvGoogle.status) ? pvGoogle.status : 'not_run',
        sha: pvGoogle.sha || null, runAt: pvGoogle.runAt || null },
      microsoft: { status: PROVIDER_STATUSES.includes(pvMicrosoft.status) ? pvMicrosoft.status : 'not_run',
        sha: pvMicrosoft.sha || null, runAt: pvMicrosoft.runAt || null }
    },
    deployment: input.deployment || 'not_run',
    notices: [
      !oauthConfigured && 'production OAuth client ids not configured — Connect Google/Outlook cannot work',
      !externalCalendarReady && productionReady === false && coreCodeReady && deploymentPassed &&
        productionSmokePassed && 'Google sync: not production validated · Microsoft sync: not production validated (local-only release)'
    ].filter(Boolean)
  };
}

module.exports = { computeReleaseModel, PROVIDER_STATUSES };
