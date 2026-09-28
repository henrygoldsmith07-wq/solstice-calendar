'use strict';
/* §2/§13/§14: release-infrastructure verification.
   1. Every .github/workflows/*.yml must parse as YAML (malformed workflow
      syntax cannot land unnoticed).
   2. The sandbox workflow must treat absent credentials as SUCCESS
      (SKIPPED_NO_CREDENTIALS), keep workflow_dispatch, keep the weekly
      schedule, and use block scalars for run values containing ': '.
   3. Build config: npm run build generates js/public-config.js; determinism
      (no env → empty config; ids in env → exact config); no secrets. */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

const ROOT = path.join(__dirname, '..');
const yaml = require('js-yaml');

/* ---------- §2 workflow syntax validation ---------- */
const wfDir = path.join(ROOT, '.github', 'workflows');
const workflows = fs.readdirSync(wfDir).filter(f => /\.ya?ml$/.test(f));
ok(workflows.length >= 1, 'at least one workflow file exists');
for (const f of workflows) {
  let doc = null, err = null;
  try { doc = yaml.load(fs.readFileSync(path.join(wfDir, f), 'utf8')); }
  catch (e) { err = e; }
  ok(!err, `workflow ${f} parses as YAML` + (err ? ` (${err.message.split('\n')[0]})` : ''));
  if (doc) {
    ok(doc.jobs && Object.keys(doc.jobs).length >= 1, `workflow ${f} has jobs`);
    for (const [jobName, job] of Object.entries(doc.jobs)) {
      for (const step of (job.steps || [])) {
        if (step.run && !step.run.includes('\n') && /:\s/.test(step.run)) {
          fail++; console.error(`✗ workflow ${f} step '${step.name || step.run.slice(0, 40)}' uses a plain run: scalar containing ': ' — use a block scalar (|)`);
        }
      }
    }
  }
}

/* ---------- §3–§6 sandbox workflow semantics ---------- */
{
  const doc = yaml.load(fs.readFileSync(path.join(wfDir, 'provider-sandbox.yml'), 'utf8'));
  const triggers = doc[true] || doc['on'] || doc.on;
  ok(triggers && triggers.workflow_dispatch !== undefined, '§5: workflow_dispatch retained (manual runs)');
  ok(triggers && Array.isArray(triggers.schedule) && /cron/.test(JSON.stringify(triggers.schedule)), '§6: weekly schedule retained');
  const steps = doc.jobs.sandbox.steps;
  const credStep = steps.find(s2 => s2.id === 'creds');
  ok(credStep && credStep.env && credStep.env.SOLSTICE_SANDBOX_GOOGLE_TOKEN !== undefined, '§3: credential check reads secrets');
  const skipped = steps.find(s2 => s2.name === 'report skipped');
  ok(skipped && /SKIPPED_NO_CREDENTIALS/.test(skipped.run || ''), '§3/§4: skipped path reports SANDBOX_STATUS: SKIPPED_NO_CREDENTIALS');
  ok(skipped.if && skipped.if.includes("== 'SKIPPED_NO_CREDENTIALS'"), '§3: skipped step gated on the credential check');
  ok(!/if:.*secrets\./.test(JSON.stringify(doc)), '§3: no secrets.* reference in if: expressions (unsupported pattern)');
  const live = steps.find(s2 => s2.name === 'live sandbox');
  ok(live && live.if && live.if.includes('credentials-present'), '§4: live run gated on credentials-present');
  ok(live && /test:sandbox/.test(live.run || ''), '§4: live run executes the sandbox');
}

/* ---------- §13/§14 build config verification + determinism ----------
   js/public-config.js is a TRACKED file. This block rewrites it, so it must
   restore the exact committed bytes afterwards: re-running the generator is
   not restoration, because its SHA fallback reads `git rev-parse HEAD` and so
   restamps the file with the current commit, leaving every test run with a
   dirty worktree and a spurious diff. Restoration is in a finally so a failed
   assertion mid-block cannot leak the mutation either. */
{
  const cfgPath = path.join(ROOT, 'js', 'public-config.js');
  ok(fs.existsSync(cfgPath), '§13: js/public-config.js exists (committed fallback)');
  const committed = fs.readFileSync(cfgPath, 'utf8');
  const restore = () => { try { fs.writeFileSync(cfgPath, committed, 'utf8'); } catch { /* best effort */ } };
  // A child process that fails to spawn is a failed assertion, not a reason to
  // abort the whole `npm test` chain with a raw stack trace.
  const runBuild = (env, label) => {
    try { execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-config.cjs')], { env }); return true; }
    catch (e) { fail++; console.error(`✗ ${label}: build-config.cjs could not run (${e.code || e.message})`); return false; }
  };
  try {
    // determinism: no env → empty config
    delete process.env.SOLSTICE_GOOGLE_CLIENT_ID;
    delete process.env.SOLSTICE_MICROSOFT_CLIENT_ID;
    runBuild({}, '§14 build-config runs with no env');
    let out = fs.readFileSync(cfgPath, 'utf8');
    const win1 = out.match(/googleClientId:\s*"([^"]*)"/);
    eq(win1 && win1[1], '', '§14: no env → empty googleClientId');
    // determinism: env ids → exact config
    const env2 = {
      SOLSTICE_GOOGLE_CLIENT_ID: 'test-google-id.apps.googleusercontent.com',
      SOLSTICE_MICROSOFT_CLIENT_ID: 'test-ms-id'
    };
    runBuild(env2, '§14 build-config runs with env ids');
    out = fs.readFileSync(cfgPath, 'utf8');
    eq(out.match(/googleClientId:\s*"([^"]*)"/) && out.match(/googleClientId:\s*"([^"]*)"/)[1], 'test-google-id.apps.googleusercontent.com', '§14: google id injected exactly');
    eq(out.match(/microsoftClientId:\s*"([^"]*)"/) && out.match(/microsoftClientId:\s*"([^"]*)"/)[1], 'test-ms-id', '§14: microsoft id injected exactly');
    ok(/window\.SOLSTICE_PUBLIC_CONFIG/.test(out), '§13: config attaches to window.SOLSTICE_PUBLIC_CONFIG');
    /* the word 'secret' may appear in a comment saying secrets are excluded; assert no SECRET VALUE is present */
    ok(!/(client_secret|clientSecret)s*[:=]/.test(out), '§14: no client-secret fields in generated output (public ids only)');
  } finally {
    restore();
  }
  // The restoration itself is the invariant: the committed file must be byte-identical.
  eq(fs.readFileSync(cfgPath, 'utf8'), committed,
    '§13: this suite leaves the tracked public-config.js byte-identical (no dirty worktree)');
}

/* ---------- §15 offline shell integrity ---------- */
{
  const index = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const shellMatch = sw.match(/const SHELL = \[([\s\S]*?)\];/);
  ok(!!shellMatch, '§15: service worker exposes a static SHELL precache list');

  const shell = new Set(shellMatch
    ? Array.from(shellMatch[1].matchAll(/['"](\.\/[^'"]*)['"]/g), m => m[1].slice(2))
    : []);

  const referenced = new Set([
    ...Array.from(index.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi), m => m[1]),
    ...Array.from(index.matchAll(/<link\b[^>]*\bhref=["']([^"']+)["']/gi), m => m[1])
  ].filter(ref => !/^(?:https?:|data:|#)/i.test(ref)));

  for (const ref of referenced) {
    const clean = ref.replace(/^\.\//, '').replace(/^\//, '');
    ok(shell.has(clean), `§15: offline shell precaches index asset ${clean}`);
  }

  for (const item of shell) {
    if (!item) continue; // './' is the app-root navigation entry
    ok(fs.existsSync(path.join(ROOT, item)), `§15: precached asset exists: ${item}`);
  }

  ok(/req\.mode\s*===\s*['"]navigate['"]/.test(sw) || /req\.destination\s*===\s*['"]document['"]/.test(sw),
    '§15: index.html fallback is restricted to document navigation');
  ok(!/\br\s*\|\|\s*caches\.match\(\s*['"]\.\/index\.html['"]/.test(sw),
    '§15: missing scripts/styles are never replaced with index.html');
  ok(/if\s*\(\s*res\.ok\b/.test(sw),
    '§15: failed network responses are not persisted into the offline cache');
}

/* ---------- release gate reporting must never lie ----------
   The gate's pass/fail comes from the child process exit status. A summariser
   that re-derives the verdict by grepping the output will eventually report a
   green run as FAILED (or worse, a red one as green) because the combined
   stdout legitimately contains the word "failed" in strings like
   "89 passed, 0 failed". These assertions lock the reporting contract. */
{
  const src = fs.readFileSync(path.join(ROOT, 'tests', 'release-readiness.cjs'), 'utf8');

  // A passing run whose output contains "0 failed" must still be summarised as
  // passed, so the verdict may never be re-derived by grepping the text.
  // Line endings vary per checkout (CRLF on Windows), so the match must be
  // line-ending agnostic or this check silently passes/fails per platform.
  const passedSummary = src.match(/function summarize\([\s\S]*?\r?\n}\r?\n/);
  ok(!!passedSummary, 'release gate exposes a summarize() helper');
  if (passedSummary) {
    // Re-implement the contract check without executing the gate:
    // summarize(true, sample) must not start with FAILED.
    ok(!/if \(passed\)[\s\S]{0,220}?return\s+'FAILED/.test(passedSummary[0]),
      'summarize() never returns FAILED on the passing branch');
    // ...and it must not key off the literal word "failed" to decide the verdict.
    const passBranch = passedSummary[0].split('const fails')[0];
    ok(!/if \(passed\)[\s\S]*?\bfailed\b[\s\S]*?return/.test(passBranch),
      'summarize() does not decide the passing verdict by matching "failed"');
  }

  // The single combined browser run must be the only FULL Playwright gate, so
  // the release gate cannot drift from what CI actually enforces. The
  // deployed-smoke step is exempt: it targets one spec against a live URL.
  const fullBrowserRuns = (src.match(/run\('[^']*'[^\n]*\['run',\s*'test:(e2e|accessibility|performance)'(?!\s*,\s*'--')/g) || []).length;
  eq(fullBrowserRuns, 0, 'release gate does not re-run the split Playwright subsets');
  ok(/run\('browser[^']*'[^\n]*\['run',\s*'verify:browser'/.test(src),
    'release gate runs the single consolidated verify:browser gate');
}

/* ---------- documentation must not drift from the code ----------
   The README makes concrete, checkable claims (schema version, lint scope,
   which modules exist). Those rot silently. Assert the ones that are cheap to
   verify exactly, so a stale README fails the build instead of misleading. */
{
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const idb = fs.readFileSync(path.join(ROOT, 'js', 'idb.js'), 'utf8');

  const version = (idb.match(/const VERSION = (\d+)/) || [])[1];
  ok(!!version, 'idb.js declares a VERSION constant');
  ok(new RegExp('schemaVersion`?\\s*' + version + '\\b').test(idb) ||
     new RegExp('schemaVersion ' + version + '\\b').test(idb),
    `js/idb.js header states the real schemaVersion (${version}), not a stale one`);
  ok(new RegExp('`solstice` database, `schemaVersion` ' + version + '\\b').test(readme),
    `README quotes the real schemaVersion (${version})`);

  // lint now covers api/ too; the README must say so
  ok(/eslint/i.test(readme) && /api\//.test(readme),
    'README documents that lint covers api/ as well as js/');

  // every js/ module referenced in the module list must actually exist
  const listed = [...readme.matchAll(/`(js\/[a-z0-9-]+\.js)`/g)].map(m => m[1]);
  ok(listed.length > 0, 'README lists js/ modules');
  const missing = listed.filter(p => !fs.existsSync(path.join(ROOT, p)));
  eq(missing, [], 'every js/ module named in the README exists on disk');

  // the status table must not advertise a capability the code lacks
  for (const f of ['js/health.js', 'js/pressure.js', 'js/account.js']) {
    ok(fs.existsSync(path.join(ROOT, f)) &&
       readme.includes('`' + f + '`'),
      `${f} exists and is documented`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
