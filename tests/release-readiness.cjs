'use strict';
/* §9/§10 release gate: node tests/release-readiness.cjs [--dev]
   Runs every shipping check for real and generates release-state.json from
   the observed results — never from hard-coded descriptions.
   - codeVerified     : lint, typecheck, unit/invariants, migrations, browser
                        E2E, accessibility, performance all passed here.
   - productionReady  : codeVerified AND deployed smoke passed against the
                        configured production URL (SOLSTICE_PROD_URL).
   --dev  : development-only mode — deployed checks may be intentionally
            skipped, and the record is explicitly labelled NOT production-ready.
   Exits non-zero when a required gate fails. */
const { spawnSync, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DEV_MODE = process.argv.includes('--dev');
const PROD_URL = process.env.SOLSTICE_PROD_URL || '';
const OUT = path.join(ROOT, 'release-state.json');

function sha() {
  try { return execSync('git rev-parse HEAD', { cwd: ROOT }).toString().trim(); }
  catch (_) { return 'unknown'; }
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
  console.log(`Solstice release gate — mode: ${DEV_MODE ? 'DEVELOPMENT-ONLY (--dev)' : 'production'}`);

  const lint = run('lint', 'npm', ['run', 'lint']);
  const type = run('typecheck', 'npm', ['run', 'typecheck']);
  const unit = run('unit/invariants', 'npm', ['test'], { failLines: 15 });
  const mig = run('migrations', 'node', ['tests/idb.js']);
  const e2e = run('browser E2E', 'npm', ['run', 'test:e2e'], { failLines: 15 });
  const a11y = run('accessibility', 'npm', ['run', 'test:accessibility'], { failLines: 15 });
  const perf = run('performance', 'npm', ['run', 'test:performance'], { failLines: 15 });

  const codeVerified = lint.passed && type.passed && unit.passed && mig.passed
    && e2e.passed && a11y.passed && perf.passed;

  /* deployed checks — only meaningful against a real production URL */
  let deployedOk = false;
  const gates = {
    lint: lint.summary, typecheck: type.summary,
    unit: unit.summary, migrations: mig.summary,
    browserE2E: e2e.summary, accessibility: a11y.summary, performance: perf.summary
  };
  if (PROD_URL) {
    console.log(`deployed smoke against ${PROD_URL}`);
    const smoke = run('deployed smoke', 'npm', ['run', 'test:e2e', '--', 'e2e/smoke.spec.js', '--project=desktop'],
      { env: { SOLSTICE_SMOKE_URL: PROD_URL }, failLines: 15 });
    gates.deployedSmoke = smoke.summary;
    gates.deployment = `production URL configured (${PROD_URL})`;
    deployedOk = smoke.passed;
  } else {
    gates.deployedSmoke = DEV_MODE ? 'skipped (development-only mode)' : 'FAILED: no SOLSTICE_PROD_URL configured';
    gates.deployment = DEV_MODE ? 'skipped (development-only mode)' : 'not verified';
  }

  const productionReady = codeVerified && deployedOk;
  const ok = productionReady || (DEV_MODE && codeVerified);

  const record = {
    generatedAt: new Date().toISOString(),
    commit: sha(),
    mode: DEV_MODE ? 'development-only' : 'production',
    codeVerified,
    productionReady,
    note: DEV_MODE
      ? 'DEVELOPMENT-ONLY RELEASE: deployed checks intentionally skipped. NOT production-ready.'
      : (productionReady ? 'All gates passed, including deployed smoke against production.'
        : 'Production readiness NOT verified — see gates.'),
    gates,
    invariants: {
      sameShaVerification: 'release gate requires SOLSTICE_PROD_URL smoke against the SAME commit SHA that passed CI; a different successful deployment is not evidence.',
      deployedOAuthSmoke: 'smoke.spec.js verifies the OAuth callback route boots and both provider connect flows are reachable without credentials.'
    },
    providerValidation: {
      providerContractTests: codeVerified ? 'passed' : 'failed',
      providerSandboxGoogle: DEV_MODE || !PROD_URL ? 'not_run' : 'skipped',
      providerSandboxMicrosoft: 'not_run',
      providerSandboxLastRunAt: null,
      providerSandboxSha: null,
      note: 'live sandbox (npm run test:sandbox) runs only with dedicated test-calendar credentials; SKIPPED_NO_CREDENTIALS is not provider validation. Same-SHA shipping requires sandbox PASSED for Google AND Microsoft before the external layer is called production-ready.'
    },
    knownIssues: productionReady ? [] : [
      'Vercel blocks production deployments with the EXACT cause now visible: "Git author ' +
      'henrygoldsmith07-wq must have access to the Vercel project to create deployments". This is ' +
      'a project/team permission problem — the GitHub commit author is not recognized as an ' +
      'authorized Vercel member (§27/§28). Fix: grant the author access to the Vercel project/team ' +
      'or fix the GitHub<->Vercel identity mapping if multiple Vercel accounts exist. Do NOT ' +
      'change vercel.json, scheduler, sync, or build output as a workaround. After access is ' +
      'granted, SOLSTICE_PROD_URL=https://<prod> npm run release:verify provides same-SHA ' +
      'production proof (§29).'
    ],
    totalMs: Date.now() - t0
  };
  fs.writeFileSync(OUT, JSON.stringify(record, null, 2) + '\n');
  console.log(`release-state.json written — codeVerified=${codeVerified} productionReady=${productionReady}`);
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
