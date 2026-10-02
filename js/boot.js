/* Solstice - boot-time error capture, loaded first so it observes every
 * other script on the page.
 *
 * Kept as a file rather than an inline <script> so the Content-Security-Policy
 * can forbid inline script outright. It records only a short message and the
 * source location - never a URL query string and never an Authorization header,
 * because an error message can quote either and this array is surfaced in
 * tests and diagnostics.
 */
'use strict';

window.__errors = [];
window.addEventListener('error', (e) => {
  window.__errors.push(String(e.message) + ' @ ' + (e.filename || '') + ':' + e.lineno);
});
window.addEventListener('unhandledrejection', (e) => {
  const reason = e.reason;
  window.__errors.push('rejection: ' + String((reason && reason.message) || reason));
});
