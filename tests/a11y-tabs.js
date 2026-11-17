'use strict';
/* Static regression: the view switch implements the ARIA tabs pattern.
   The app has no DOM in Node, so assert the markup and render code that
   establish the tab -> panel relationship. */
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const views = fs.readFileSync(path.join(__dirname, '..', 'js', 'views.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'styles.css'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, label) {
  if (cond) pass++;
  else { fail++; console.error('✗ ' + label); }
}

const viewTag = (html.match(/<div\b[^>]*\bid="view"[^>]*>/) || [''])[0];
ok(/role="tabpanel"/.test(viewTag), 'the view container is a tabpanel');

ok(/id:\s*'view-tab-'\s*\+\s*v/.test(views), 'each tab has a stable id');
ok(/'aria-controls':\s*'view'/.test(views), 'each tab declares which panel it controls');
ok(/'aria-selected':\s*v === S\.view/.test(views), 'the selected tab exposes its state');
ok(/setAttribute\('aria-labelledby',\s*'view-tab-'\s*\+\s*S\.view\)/.test(views),
  'the panel is labelled by the active tab');

ok(/\.view:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\)/.test(css),
  'the focusable view panel shows a visible keyboard focus ring');

const toastTag = (html.match(/<div\b[^>]*\bid="toast-root"[^>]*>/) || [''])[0];
ok(/role="status"/.test(toastTag) && /aria-live="polite"/.test(toastTag),
  'toast messages are announced through a polite live region');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
