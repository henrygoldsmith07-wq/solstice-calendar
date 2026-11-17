'use strict';
/* Static regressions for layout bugs that unit tests cannot see:
   - an unclosed @media block silently scoped desktop Today styles to mobile
   - a hidden quick-add preview still rendered because no [hidden] rule existed
   - native append(null) printed a literal "null" in the end-of-day card */
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'styles.css'), 'utf8');
const today = fs.readFileSync(path.join(__dirname, '..', 'js', 'today.js'), 'utf8');

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

const marker = 'Today - the execution surface';
const cut = css.indexOf(marker);
ok(cut > 0, 'today stylesheet marker found');
const before = css.slice(0, cut).replace(/\/\*[\s\S]*?\*\//g, '');
const depth = (before.match(/\{/g) || []).length - (before.match(/\}/g) || []).length;
ok(depth === 0, `all media queries close before the Today section (depth ${depth})`);
ok(/\.eod-row\s*\{/.test(css.slice(cut)), 'end-of-day row rule is top-level');
ok(/\.qa-preview\[hidden\]\s*\{\s*display:\s*none/.test(css), 'hidden quick-add preview is not rendered');
ok(/@media \(min-width: 1051px\)[\s\S]*?\.qa-wrap\s*\{\s*order:\s*10/.test(css),
  'desktop topbar uses a deliberate two-row layout');
ok(!/sec\.append\([\s\S]*?:\s*null\)/.test(today), 'end-of-day review does not append null');
ok(/@media print[\s\S]*?\.ti-actions[\s\S]*?display:\s*none/.test(css),
  'print layout hides in-app action buttons');
ok(/@media print[\s\S]*?\.fab,\s*\.m-nav,\s*\.m-only[\s\S]*?display:\s*none/.test(css),
  'print layout hides mobile chrome at any viewport width');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
