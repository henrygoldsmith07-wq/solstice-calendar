'use strict';
/* §24/§26/§29/§30 release gate: node tests/release-readiness.cjs [--dev]
   Runs every shipping check for real and generates release-state.json from
   the observed results — never from hard-coded or optimistic defaults.

   Readiness model (scripts/release-model.cjs — pure, invariant-tested):
     coreCodeReady         = lint && typecheck && unit && migrations && E2E
                             && accessibility && performance
     externalCalendarReady = provider contract tests passed
                             && Google sandbox PASSED on THIS sha
                             && Microsoft sandbox PASSED on THIS sha
                             && production OAuth configured
     productionReady       = coreCodeReady && externalCalendarReady
                             && deployment passed && production smoke passed
     localOnlyProductionReady = coreCodeReady && deployment && smoke passed
                             && !externalCalendarReady (sync reported as NOT
                             production validated — never blurred)

   Sandbox evidence comes from sandbox-evidence.json (written by
   tests/sandbox-live.js: per-provider status + sha + runAt) or from
   SOLSTICE_SANDBOX_*_STATUS / _SHA / _RUN_AT environment inputs (CI).
   Same-SHA rule: a sandbox pass from another commit validates nothing. */
const { spawnSync, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DEV_MODE = process.argv.includes('--dev');
const PROD_URL = process.env.SOLSTICE_PROD_URL || '';
const OUT = path.join(ROOT, 'release-state.json');
const { computeReleaseModel } = require(path.join(ROOT, 'scripts', 'release-model.cjs'));

function sha() {
  try { return execSync('git rev-parse HEAD', { cwd: ROOT }).toString().trim(); }
  catch (_) { return 'unknown'; }
}

/* §29: provider sandbox evidence — read from the evidence file written by
   the sandbox run, overridden by explicit CI environment inputs. */
function sandboxEvidence() {
  const ev = { google: { status: 'not_run', sha: null, runAt: null },
    microsoft: { status: 'not_run', sha: null, runAt: null } };
  try {
    const f = JSON.parse(fs.readFileSync(path.join(ROOT, 'sandbox-evidence.json'), 'utf8'));
    for (const p of ['google', 'microsoft']) {
      if (f.providers && f.providers[p]) {
        ev[p].status = f.providers[p].status;
        ev[p].sha = f.providers[p].sha || null;
        ev[p].runAt = f.providers[p].runAt || null;
      }
    }
  } catch (e) { /* no evidence file — stays not_run (never optimistic) */ }
  for (const p of ['google', 'microsoft']) {
    const st = process.env['SOLSTICE_SANDBOX_' + p.toUpperCase() + '_STATUS'];
    if (st) {
      ev[p].status = st;
      ev[p].sha = process.env['SOLSTICE_SANDBOX_' + p.toUpperCase() + '_SHA'] || ev[p].sha;
      ev[p].runAt = +(process.env['SOLSTICE_SANDBOX_' + p.toUpperCase() + '_RUN_AT'] || 0) || ev[p].runAt;
    }
  }
  return ev;
}

function run(name, cmd, args, opts = {}) {
  const t0 = Date.now();
  const r = spawnSync(cmd, args, {
    cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32',
    env: { ...process.env, ...(opts.env || {}) },
    timeout: opts.timeout || 20 * 60 * 1000
  });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  const passed = r.status === 0;
  console.log(`${passed ? '✓' : '✗'} ${name} (${Math.round((Date.now() - t0) / 1000)}s)`);
  if (!passed) console.log(out.split('\n').slice(0, opts.failLines || 10).join('\n'));
  return { passed, summary: summarize(passed, out) };
}

function summarize(passed, out) {
  const lines = out.split('\n').filter(Boolean);
  if (passed) {
    const m = lines.join(' ').match(/(\d+) passed/);
    return m ? `passed (${m[1]} tests)` : 'passed';
  }
  const fails = lines.filter(l => /✗|failed|error/i.test(l)).slice(0, 3);
  return 'FAILED: ' + (fails.join(' | ') || out.slice(0, 200));
}

(async () => {
  const t0 = Date.now();
  const releaseSha = sha();
  console.log(`Solstice release gate — mode: ${DEV_MODE ? 'DEVELOPMENT-ONLY (--dev)' : 'production'} — sha: ${releaseSha.slice(0, 10)}`);

  const lint = run('lint', 'npm', ['run', 'lint']);
  const type = run('typecheck', 'npm', ['run', 'typecheck']);
  const unit = run('unit/invariants', 'npm', ['test'], { failLines: 15 });
  const mig = run('migrations', 'node', ['tests/idb.js']);
  const e2e = run('browser E2E', 'npm', ['run', 'test:e2e'], { failLines: 15 });
  const a11y = run('accessibility', 'npm', ['run', 'test:accessibility'], { failLines: 15 });
  const perf = run('performance', 'npm', ['run', 'test:performance'], { failLines: 15 });

  /* deployed checks — only meaningful against a real production URL */
  let deployedOk = false;
  const gates = {
    lint: lint.summary, typecheck: type.summary,
    unit: unit.summary, migrations: mig.summary,
    browserE2E: e2e.summary, accessibility: a11y.summary, performance: perf.summary
  };
  let smoke = { passed: false, summary: 'not run' };
  if (PROD_URL) {
    console.log(`deployed smoke against ${PROD_URL}`);
    smoke = run('deployed smoke', 'npm', ['run', 'test:e2e', '--', 'e2e/smoke.spec.js', '--project=desktop'],
      { env: { SOLSTICE_SMOKE_URL: PROD_URL, SOLSTICE_RELEASE_SHA: releaseSha }, failLines: 15 });
    gates.deployedSmoke = smoke.summary;
    deployedOk = smoke.passed;
  } else {
    gates.deployedSmoke = DEV_MODE ? 'skipped (development-only mode)' : 'FAILED: no SOLSTICE_PROD_URL configured';
  }

  /* §24/§25: production smoke (on a deployed URL) hard-asserts OAuth
     configuration, so a passed deployed smoke implies configured OAuth. */
  const oauthConfiguration = {
    googleConfigured: PROD_URL ? smoke.passed : false,
    microsoftConfigured: PROD_URL ? smoke.passed : false
  };

  /* §29: deployment status — CI/supplied, else truthfully unknown */
  const deployment = process.env.SOLSTICE_DEPLOYMENT_STATUS ||
    (PROD_URL && deployedOk ? 'passed' : (PROD_URL ? 'failed' : 'blocked'));

  const model = computeReleaseModel({
    gates: {
      ...gates,
      lint: gates.lint.startsWith('passed') ? 'passed' : 'failed',
      typecheck: gates.typecheck.startsWith('passed') ? 'passed' : 'failed',
      unit: gates.unit.startsWith('passed') ? 'passed' : 'failed',
      migrations: gates.migrations.startsWith('passed') ? 'passed' : 'failed',
      browserE2E: gates.browserE2E.startsWith('passed') ? 'passed' : 'failed',
      accessibility: gates.accessibility.startsWith('passed') ? 'passed' : 'failed',
      performance: gates.performance.startsWith('passed') ? 'passed' : 'failed',
      providerContractTests: gates.unit.startsWith('passed') ? 'passed' : 'failed',
      deployedSmoke: gates.deployedSmoke.startsWith('passed') ? 'passed' : 'failed'
    },
    providerValidation: sandboxEvidence(),
    oauthConfiguration,
    deployment,
    releaseSha
  });

  const codeVerified = model.coreCodeReady;
  const productionReady = model.productionReady;
  const ok = productionReady || (DEV_MODE && codeVerified);

  const record = {
    generatedAt: new Date().toISOString(),
    commit: releaseSha,
    mode: DEV_MODE ? 'development-only' : 'production',
    codeVerified,
    coreCodeReady: model.coreCodeReady,
    externalCalendarReady: model.externalCalendarReady,
    productionReady: model.productionReady,
    localOnlyProductionReady: model.localOnlyProductionReady,
    successDefinition: model.successDefinition,
    note: DEV_MODE
      ? 'DEVELOPMENT-ONLY RELEASE: deployed checks intentionally skipped. NOT production-ready.'
      : (model.productionReady ? 'All gates passed on this SHA, including deployed smoke and same-SHA provider sandbox validation.'
        : (model.localOnlyProductionReady
          ? 'LOCAL-ONLY RELEASE: core verified and deployed, but Google sync: not production validated · Microsoft sync: not production validated.'
          : 'Production readiness NOT verified — see gates and providerValidation.')),
    gates,
    deployment: model.deployment,
    providerValidation: model.providerValidation,
    notices: model.notices,
    invariants: {
      sameShaVerification: 'One exact SHA must have CI PASS, deployment PASS, production smoke PASS, and same-SHA sandbox PASSED for external-calendar readiness. Evidence from different commits is not combinable.',
      deployedOAuthSmoke: 'deployed smoke hard-asserts OAuth.configurationStatus().google/microsoft.configured === true on production URLs.'
    },
    knownIssues: model.productionReady ? [] : [
      'Vercel blocks production deployments with the EXACT cause now visible: "Git author ' +
      'henrygoldsmith07-wq must have access to the Vercel project to create deployments". This is ' +
      'a project/team permission problem — the GitHub commit author is not recognized as an ' +
      'authorized Vercel member. Fix: grant the author access to the Vercel project/team or fix ' +
      'the GitHub<->Vercel identity mapping if multiple Vercel accounts exist. Do NOT change ' +
      'vercel.json, scheduler, sync, or build output as a workaround. After access is granted: ' +
      'npm run build injects the client ids (SOLSTICE_GOOGLE_CLIENT_ID / ' +
      'SOLSTICE_MICROSOFT_CLIENT_ID configured as Vercel env vars), then ' +
      'SOLSTICE_PROD_URL=https://<prod> SOLSTICE_DEPLOYMENT_STATUS=passed npm run release:verify ' +
      'provides same-SHA production proof; live sandboxes (npm run test:sandbox with dedicated ' +
      'test-calendar credentials) must also pass on the same SHA for externalCalendarReady.'
    ],
    totalMs: Date.now() - t0
  };
  fs.writeFileSync(OUT, JSON.stringify(record, null, 2) + '\n');
  console.log(`release-state.json written — coreCodeReady=${model.coreCodeReady} externalCalendarReady=${model.externalCalendarReady} productionReady=${model.productionReady} localOnlyProductionReady=${model.localOnlyProductionReady}`);
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
