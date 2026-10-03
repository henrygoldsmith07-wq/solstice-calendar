'use strict';
require('fake-indexeddb/auto');
/* Explain translation-layer tests: node tests/explain.js
 * Covers the honesty guarantees of the plain-English layer:
 *   - hedging words track sample size ("usually" only with strong evidence)
 *   - duration claims come from genuine actuals only, never placedMin
 *   - time-of-day claims need MIN_BUCKET-scale samples before a pattern
 *   - every note answers what / changed / why
 *   - no Explain output ever matches internal modelling language
 */

globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'explain.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Learning = globalThis.Learning, Explain = globalThis.Explain;

let pass = 0, fail = 0;
function eq(a, e, l) {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); }
}
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

const TODAY = U.today();
const D = n => U.addDays(TODAY, n);

/* outcome row the way Store.recordOutcome writes it */
function outcome(project, title, planned, actual, hour0, moved, date, reschedules) {
  return {
    id: 'o:' + Math.random().toString(36).slice(2), taskId: 'tk:' + title, title, project,
    plannedMin: planned, placedMin: planned, actualMin: actual != null ? actual : null,
    reschedules: reschedules || 0, deadlineMet: true, completedAt: Date.now(), completed: true,
    blocks: [{ date: date || TODAY, start: hour0 * 60, end: hour0 * 60 + planned, hour0, moved: !!moved }]
  };
}

/* ============ 1. duration(): hedging tracks sample size ============== */
{
  // 4 genuine actuals -> "in the few sessions so far", never "usually"
  const rows = [];
  for (let i = 0; i < 4; i++) rows.push(outcome('Physics', 'Physics ' + i, 60, 90, 10 + i, false, D(i)));
  const p = Learning.profile(rows);
  const s = Explain.duration(p);
  ok(!!s, 'duration sentence exists with >= MIN_ACTUALS genuine actuals');
  ok(/in the few sessions so far/.test(s), `4 sessions hedge: "${s}"`);
  ok(!/\busually\b/.test(s), `4 sessions never claim "usually": "${s}"`);
  // the reported gap tracks the CONSERVATIVE learned factor (shrunk
  // toward 1), never the raw 50% blow-up of four sessions
  const pct = Math.round(Math.abs(p.factor - 1) * 100);
  ok(new RegExp(`about ${pct}% longer`).test(s), `reports the shrunk learned gap (~${pct}%): "${s}"`);
  ok(pct < 50, `four sessions shrink well under the raw 50% (${pct}%)`);

  // 12 genuine actuals -> "usually" is allowed
  const many = [];
  for (let i = 0; i < 12; i++) many.push(outcome('Physics', 'Physics ' + i, 60, 90, 10 + (i % 8), false, D(i)));
  const s12 = Explain.duration(Learning.profile(many));
  ok(/\busually\b/.test(s12), `12 sessions may claim "usually": "${s12}"`);

  // 2 genuine actuals -> null (evidence too thin for any claim)
  const thin = [outcome('Physics', 'Physics 0', 60, 90, 10, false), outcome('Physics', 'Physics 1', 60, 90, 11, false)];
  eq(Explain.duration(Learning.profile(thin)), null, 'below MIN_ACTUALS -> no duration claim at all');

  // empty profile
  eq(Explain.duration(Learning.safeProfile()), null, 'empty profile -> null');
  eq(Explain.duration(null), null, 'null profile -> null');
}

/* ============ 2. duration(): genuine actuals only, never placedMin === */
{
  // placedMin wildly inflated, actualMin null everywhere -> nothing learned
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push({
    ...outcome('Chemistry', 'Chemistry ' + i, 60, null, 10 + (i % 6), false, D(i)),
    placedMin: 600 // 10x allocation — must never read as effort
  });
  const p = Learning.profile(rows);
  eq(Explain.duration(p), null, 'placedMin-only rows never produce a duration claim');
  eq(p.genuineActuals, 0, 'no genuine actuals counted from placedMin');
  const notes = Explain.notes(p, rows);
  ok(notes.some(n => /real measured or reported time/.test(n.what)),
    'notes say there is no genuine timing instead of inventing one');
  ok(notes.every(n => !/600/.test(n.changed) && !/600/.test(n.why)),
    'no note treats placedMin as effort');
}

/* ============ 3. duration(profile, key): per-key hedging ============= */
{
  const rows = [];
  for (let i = 0; i < 5; i++) rows.push(outcome('Biology', 'Biology ' + i, 60, 72, 9 + (i % 6), false, D(i)));
  const p = Learning.profile(rows);
  const s = Explain.duration(p, 'Biology');
  ok(!!s, 'per-key sentence exists at n=5');
  ok(/Your Biology tasks/.test(s), `names the key: "${s}"`);
  const row = p.byKey.get('Biology');
  ok(new RegExp(`about ${Math.round(Math.abs(row.factor - 1) * 100)}% longer`).test(s),
    `Biology gap tracks the shrunk per-key factor: "${s}"`);
  ok(!/\busually\b/.test(s), `n=5 must not say "usually": "${s}"`);
  eq(Explain.duration(p, 'Physics'), null, 'unknown key -> null');
}

/* ============ 4. reliability(): MIN_BUCKET before a pattern ========= */
{
  const rows = [];
  for (let i = 0; i < 4; i++) // 4 blocks at 9am, all held — below MIN_BUCKET
    rows.push(outcome('Maths', 'Maths ' + i, 50, 60, 9, false, D(i)));
  const p4 = Learning.profile(rows);
  const thin = Explain.reliability(p4, { hour: 9 });
  ok(!!thin, 'a limited-evidence sentence exists at n=4');
  ok(/limited/.test(thin) || /too early/.test(thin), `n=4 is explicitly hedged: "${thin}"`);
  ok(!/reliably/.test(thin), `n=4 never claims reliability: "${thin}"`);

  for (let i = 4; i < 8; i++) rows.push(outcome('Maths', 'Maths ' + i, 50, 60, 9, false, D(i)));
  const p8 = Explain.reliability(Learning.profile(rows), { hour: 9 });
  ok(/evidence is still limited/.test(p8), `n=8 says evidence still limited: "${p8}"`);
  ok(/often/.test(p8), `n=8 may say "often": "${p8}"`);

  for (let i = 8; i < 15; i++) rows.push(outcome('Maths', 'Maths ' + i, 50, 60, 9, false, D(i)));
  const p15 = Explain.reliability(Learning.profile(rows), { hour: 9 });
  ok(/reliably gets done/.test(p15), `n=15 earns the strong claim: "${p15}"`);

  eq(Explain.reliability(Learning.profile(rows), { hour: 14 }), null, 'unobserved hour -> null');
  eq(Explain.reliability(Learning.profile(rows), {}), null, 'no scope -> null');
  eq(Explain.reliability(Learning.profile(rows), { hour: 99 }), null, 'invalid hour -> null');
  eq(Explain.reliability(null, { hour: 9 }), null, 'null profile -> null');

  // day-of-week scope
  const dowSentence = Explain.reliability(Learning.profile(rows), { dow: U.dowOf(TODAY) });
  ok(!!dowSentence, 'dow reliability sentence exists with evidence');
  ok(new RegExp(U.DOWS[U.dowOf(TODAY)]).test(dowSentence), `names the weekday: "${dowSentence}"`);
}

/* ============ 5. density(): never a claim from the untouched default = */
{
  // 2 days -> Learning leaves densitySensitivity at the 0.5 default.
  // The default is NOT a finding, and outcomes confirm the coverage is
  // too thin rather than rescuing the claim.
  const rows = [];
  for (let i = 0; i < 4; i++) rows.push(outcome('Maths', 'Maths ' + i, 50, 60, 9, i % 2 === 0, D(i % 2)));
  const p = Learning.profile(rows);
  eq(p.densitySensitivity, 0.5, 'Learning default untouched with < MIN_BUCKET days');
  eq(Explain.density(p), null, 'the untouched 0.5 default is never a finding');
  eq(Explain.density(p, rows), null, 'outcomes confirm too few days -> still no claim');

  // 5 days with VARYING load, fuller days moved -> a real density claim
  const packed = [];
  for (let j = 0; j < 5; j++) {
    for (let i = 0; i <= j; i++) packed.push(outcome('Maths', `M${j}-${i}`, 50, 60, 9 + i, j >= 2, D(j)));
  }
  const dense = Explain.density(Learning.profile(packed), packed);
  ok(!!dense, 'density sentence exists with enough varied days');
  ok(/less usable study time|fuller days/.test(dense), `density phrased in product voice: "${dense}"`);

  // enough days but identical load everywhere -> no slope to report
  const flat = [];
  for (let w = 0; w < 5; w++) {
    const day = D(w * 7);
    flat.push(outcome('Maths', `A${w}`, 50, 60, 9, false, day));
    flat.push(outcome('Maths', `B${w}`, 50, 60, 11, false, day));
    flat.push(outcome('Maths', `C${w}`, 50, 60, 13, false, day));
  }
  eq(Explain.density(Learning.profile(flat), flat), null,
    'constant day loads -> no density claim even with enough days');

  eq(Explain.density(null), null, 'null profile -> null');
}

/* ============ 6. overruns(): keys that repeatedly overrun ============ */
{
  const rows = [];
  for (let i = 0; i < 3; i++) rows.push(outcome('Chemistry', 'Chemistry ' + i, 60, 100, 10 + i, false, D(i)));
  for (let i = 0; i < 3; i++) rows.push({ ...outcome('History', 'History ' + i, 60, 60, 12 + i, false, D(i)), completed: false, reschedules: 2 });
  const p = Learning.profile(rows);
  const out = Explain.overruns(p);
  ok(out.length >= 1, 'repeated overruns produce sentences');
  ok(out.some(s => /Chemistry runs long/.test(s)), `overrun key named: ${JSON.stringify(out)}`);
  ok(out.some(s => /History keeps getting pushed or skipped/.test(s)), `miss pattern named: ${JSON.stringify(out)}`);
  eq(Explain.overruns(Learning.safeProfile()).length, 0, 'no patterns -> no sentences');
  eq(Explain.overruns(null).length, 0, 'null profile -> empty');
}

/* ============ 7. notes(): every note answers what/changed/why ======= */
{
  const rows = [];
  for (let i = 0; i < 8; i++) rows.push(outcome('Physics', 'Physics ' + i, 60, 90, 10 + (i % 6), false, D(i)));
  const notes = Explain.notes(Learning.profile(rows), rows);
  ok(notes.length >= 1, 'notes produced from real evidence');
  for (const n of notes) {
    ok(typeof n.what === 'string' && n.what.length > 10, 'note has a what');
    ok(typeof n.changed === 'string' && n.changed.length > 10, 'note has a changed');
    ok(typeof n.why === 'string' && n.why.length > 10, 'note has a why');
    ok(/Physics|session|estimate|real|block|time/i.test(n.what), 'what names the evidence');
    ok(/Solstice/.test(n.changed), 'changed says what Solstice does differently');
  }
  eq(Explain.notes(Learning.safeProfile(), []).length, 0, 'no evidence -> no notes');
}

/* ============ 8. banned internal vocabulary ========================= */
{
  const BANNED = /multiplier|reliability score|penalty|robustness index/i;
  const rows = [];
  for (let i = 0; i < 15; i++) rows.push(outcome(i % 2 ? 'Physics' : 'Biology', 'Task ' + i, 60, 72, 7 + (i % 14), i % 3 === 0, D(i), i % 4 === 0 ? 2 : 0));
  const p = Learning.profile(rows);
  const texts = [];
  texts.push(Explain.duration(p), Explain.duration(p, 'Physics'), Explain.duration(p, 'Biology'));
  texts.push(Explain.reliability(p, { hour: 7 }), Explain.reliability(p, { dow: U.dowOf(TODAY) }));
  texts.push(Explain.density(p, rows));
  texts.push(...Explain.overruns(p));
  for (const n of Explain.notes(p, rows)) texts.push(n.what, n.changed, n.why);
  for (const t of texts.filter(Boolean)) {
    ok(!BANNED.test(t), `no internal modelling language in: "${t}"`);
    ok(!/\bprobability\b/i.test(t), `an uncalibrated estimate is never called a probability: "${t}"`);
  }
  ok(texts.filter(Boolean).length >= 6, 'the sweep covered real output');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
