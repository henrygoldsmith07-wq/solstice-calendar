'use strict';
/* Pragmatic correctness-only rules. */
const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: ['node_modules/**', 'tests/**', 'e2e/**', 'dist/**', 'vendor/**'] },
  {
    files: ['js/**/*.js', 'sw.js', 'server.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: Object.assign({}, globals.browser, {
        // module singletons (attached to globalThis at load time)
        Store: 'readonly', U: 'readonly', TZ: 'readonly', Recur: 'readonly',
        Scheduler: 'readonly', Analytics: 'readonly', Subs: 'readonly',
        Assistant: 'readonly', TaskUI: 'readonly', UI: 'readonly', Views: 'readonly',
        ICS: 'readonly', NLP: 'readonly', AI: 'readonly', Reminders: 'readonly',
        Learning: 'readonly', Ledger: 'readonly', Recovery: 'readonly', Today: 'readonly',
        Monitor: 'readonly', Planning: 'readonly', Pressure: 'readonly',
        Account: 'readonly',
        Cred: 'readonly',
        IDB: 'readonly',
        Explain: 'readonly', PlanStatus: 'readonly', Onboarding: 'readonly',
        WeeklyReview: 'readonly', Inbox: 'readonly', InboxUI: 'readonly',
        Projects: 'readonly', ProjectsUI: 'readonly', ReminderStatus: 'readonly', RepairUI: 'readonly'
      })
    },
    rules: {
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-undef': 'off' // classic scripts share globals; tsc --checkJs handles this
    }
  },
  {
    // Serverless API routes: Node-only ES modules, so they need Node globals
    // rather than the browser set the classic scripts above use. Linted like
    // everything else rather than left as an unchecked corner of the repo.
    files: ['api/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: Object.assign({}, globals.node)
    },
    rules: {
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
      'no-empty': ['error', { allowEmptyCatch: true }]
    }
  }
];
