'use strict';
/* Static regressions for the ten UI unslop rules (DESIGN_RULES.md).
   These guard the mechanical rules that unit tests cannot see: coloured left
   borders, emoji and filler copy, nested dialogs, badges on every row, layout
   shift, and click-only rows. */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const cssFiles = fs.readdirSync(path.join(ROOT, 'css')).filter(f => f.endsWith('.css'));
const jsFiles = fs.readdirSync(path.join(ROOT, 'js')).filter(f => f.endsWith('.js'));
const css = Object.fromEntries(cssFiles.map(f => [f, read('css/' + f)]));
const js = Object.fromEntries(jsFiles.map(f => [f, read('js/' + f)]));
const html = read('index.html');

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

/* strip comments so documentation about a rule never trips its guard */
const stripComments = src => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split(/\r?\n/)
  .filter(line => !/^\s*(\/\/|\*)/.test(line))
  .join('\n');

/* ---------- 1. no coloured left borders ---------- */
for (const [name, src] of Object.entries(css)) {
  const clean = src.replace(/\/\*[\s\S]*?\*\//g, '');
  const thick = [...clean.matchAll(/border-left\s*:\s*(\d+(?:\.\d+)?)px/g)].filter(m => parseFloat(m[1]) >= 2);
  ok(thick.length === 0, `${name}: no border-left >= 2px (found ${thick.map(m => m[0]).join(', ')})`);
  const inset = [...clean.matchAll(/inset\s+(\d+(?:\.\d+)?)px\s+0\s+0/g)].filter(m => parseFloat(m[1]) >= 2);
  ok(inset.length === 0, `${name}: no inset left bar (found ${inset.map(m => m[0]).join(', ')})`);
}

/* ---------- 2/4/5. plain copy: no emoji, no filler lines ---------- */
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2728}\u{2726}\u{23F0}\u{2795}\u{FE0F}]/u;
const emojiHits = [];
for (const [name, src] of Object.entries(js)) {
  for (const line of stripComments(src).split(/\r?\n/)) {
    if (EMOJI.test(line)) emojiHits.push(`${name}: ${line.trim().slice(0, 80)}`);
  }
}
for (const line of html.split(/\r?\n/)) {
  if (EMOJI.test(line)) emojiHits.push(`index.html: ${line.trim().slice(0, 80)}`);
}
ok(emojiHits.length === 0, 'no emoji in UI strings' + (emojiHits.length ? ' — ' + emojiHits.join(' | ') : ''));

const FILLER = [
  'Nothing scheduled — enjoy', 'worth a look', 'still in motion', 'updates live',
  'review-only', 'balanced lens', 'Private by default', 'Scenario lens',
  'Recovery mode', 'Task-by-task readout', 'local model', 'Signal check',
  'Next best move', 'Keep the plan alive', 'Current confidence',
  'Detailed metrics and diagnostics', 'reasons saved for replanning',
  'Fed back automatically', 'Only patterns that improve scheduling',
  'A lightweight view of where your effort goes', 'Type what is on your mind',
  'Solstice fits your tasks around your day — and repairs', 'Your week is worth a look',
  'nothing is final', 'smallest move first'
];
const fillerHits = [];
for (const [name, src] of Object.entries(js)) {
  const clean = stripComments(src);
  for (const phrase of FILLER) if (clean.includes(phrase)) fillerHits.push(`${name}: ${phrase}`);
}
for (const phrase of FILLER) if (html.includes(phrase)) fillerHits.push(`index.html: ${phrase}`);
ok(fillerHits.length === 0, 'filler copy removed' + (fillerHits.length ? ' — ' + fillerHits.join(' | ') : ''));

/* ---------- 3. never nest modals ---------- */
const fnBody = (src, name) => {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) return '';
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(open, i + 1); }
  }
  return '';
};
for (const name of ['openSettings', 'openSyncManager', 'openRoutineManager', 'openSubManager']) {
  const body = fnBody(js['ui.js'], name);
  ok(body.length > 0, `ui.js: ${name} found`);
  ok(!/confirmModal\s*\(/.test(body), `ui.js: ${name} does not open a confirm dialog on top of itself`);
  ok(!/\bprompt\s*\(/.test(body), `ui.js: ${name} does not use native prompt()`);
  const modals = (body.match(/openModal\s*\(/g) || []).length;
  ok(modals === 1, `ui.js: ${name} opens exactly one modal (found ${modals})`);
}
ok(!/confirmModal\s*\(/.test(js['inbox-ui.js']), 'inbox-ui.js: no confirm dialog inside the inbox modal');
ok(!/\bprompt\s*\(/.test(js['inbox-ui.js']), 'inbox-ui.js: no native prompt()');
ok(!/confirmModal\s*\(/.test(js['projects-ui.js']), 'projects-ui.js: no confirm dialog inside the projects modal');
ok(!/\bprompt\s*\(/.test(js['projects-ui.js']), 'projects-ui.js: no native prompt()');
ok(!/openCreateFromItem/.test(js['inbox-ui.js']), 'inbox-ui.js: dead recurring-conversion button removed');
const uiConfirmFns = [...js['ui.js'].matchAll(/(?<!function\s)confirmModal\s*\(/g)].map(m => {
  const before = js['ui.js'].slice(0, m.index);
  const fns = [...before.matchAll(/function\s+(\w+)\s*\(/g)];
  return fns.length ? fns[fns.length - 1][1] : '?';
});
ok(uiConfirmFns.length > 0 && uiConfirmFns.every(n => n === 'renderCalList' || n === 'openCalModal'),
  'ui.js: confirmModal only used from main-surface actions (found in: ' + uiConfirmFns.join(', ') + ')');

/* ---------- 6. badges only for exceptions ---------- */
ok(!/class:\s*'ttl-tag'\s*\}\s*,\s*'task'/.test(js['today.js']), 'today.js: no "task" badge on every task row');
ok(/ttl-tag danger/.test(js['today.js']), 'today.js: overdue tag kept for exceptions');
ok(!/\.pj-verdict\.on-track\s*\{[^}]*background/.test(css['product.css']), 'product.css: on-track verdict is plain text, not a pill');
ok(/\.pj-verdict\.at-risk\s*\{[^}]*background/.test(css['product.css']), 'product.css: at-risk verdict keeps its pill');
ok(/\.health-chip\[data-state="on-track"\]\s*\{[^}]*--health-color:\s*var\(--text-dim\)/.test(css['health.css']),
  'health.css: topbar health chip is neutral when on track');

/* ---------- 7. no layout shift ---------- */
ok(/\.persist-banner\s*\{[^}]*position:\s*fixed/.test(css['styles.css']), 'styles.css: persistence banner overlays instead of pushing the view');
ok(/\.persist-pill\s*\{[^}]*min-width:\s*\d+px/.test(css['styles.css']), 'styles.css: persistence pill reserves width');
ok(/\.health-chip\s*\{[^}]*min-width:\s*\d+px/.test(css['health.css']), 'health.css: health chip reserves width');
ok(/\.qa-preview\s*\{[^}]*position:\s*absolute/.test(css['styles.css']), 'styles.css: quick-add preview is an overlay');
ok(/\.q-results\s*\{[^}]*position:\s*absolute/.test(css['styles.css']), 'styles.css: search results are an overlay');

/* ---------- 8. full row clickable + keyboard ---------- */
ok(/class:\s*'ag-item'[^\n]*tabindex:\s*'0'/.test(js['views.js']), 'views.js: agenda rows are keyboard focusable');
ok(/class:\s*'tsk-row',\s*tabindex:\s*'0'/.test(js['views.js']), 'views.js: mobile task rows are keyboard focusable');
ok(/row\.addEventListener\('keydown', openTask\)/.test(js['views.js']) && /row\.addEventListener\('keydown', open\)/.test(js['views.js']),
  'views.js: agenda and mobile task rows handle Enter/Space');
ok(/row\.addEventListener\('keydown', openTask\)/.test(js['projects-ui.js']), 'projects-ui.js: project task rows handle Enter/Space');
ok(/row\.addEventListener\('keydown'/.test(js['inbox-ui.js']), 'inbox-ui.js: inbox rows handle Enter/Space');
ok(/row\.addEventListener\('click', \(\) => Store\.setCalVisible/.test(js['ui.js']), 'ui.js: calendar row toggles visibility on full-row click');
ok(/row\.addEventListener\('keydown', openEdit\)/.test(js['ui.js']), 'ui.js: subscription rows handle Enter/Space');
ok(/row\.addEventListener\('keydown', open\)/.test(js['today.js']), 'today.js: timeline rows handle Enter/Space');
ok(/row\.addEventListener\('keydown'/.test(js['ui-tasks.js']), 'ui-tasks.js: task rows handle Enter/Space');

/* ---------- 10. one skeleton + rules documented ---------- */
const allCss = Object.values(css).join('\n');
ok(!/\.(skeleton|shimmer|spinner)\b/.test(allCss), 'css: no ad-hoc loading skeletons (one shared style if ever needed)');
const rules = read('DESIGN_RULES.md');
for (const phrase of ['left border', 'Delete extra text', 'Never nest modals', 'plain copy', 'Badges only for exceptions', 'layout shift', 'full row', 'Study real apps', 'one skeleton']) {
  ok(rules.toLowerCase().includes(phrase.toLowerCase()), `DESIGN_RULES.md documents "${phrase}"`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
