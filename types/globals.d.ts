// Global singletons shared across Solstice classic scripts.
// Modules attach themselves to globalThis at load time; these ambient
// declarations let per-file tsc --checkJs runs resolve them.
declare const U: any;
declare const TZ: any;
declare const Recur: any;
declare const Scheduler: any;
declare const Analytics: any;
declare const Subs: any;
declare const Assistant: any;
declare const TaskUI: any;
declare const UI: any;
declare const Views: any;
declare const ICS: any;
declare const NLP: any;
declare const AI: any;
declare const Intent: any;
declare const Reminders: any;
declare const IDB: any;
declare const Store: any;
declare const Learning: any;
declare const Ledger: any;
declare const Recovery: any;
declare const Today: any;
declare const Monitor: any;
declare const Planning: any;

/** js/account.js — optional Google account and sync. */
declare const Account: any;

/** js/credentials.js — the single session-scoped provider credential vault. */
declare const Cred: any;

declare const SyncDates: any;
declare const SyncRecurrence: any;
declare const Sync: any;
declare const Routines: any;
declare const Calibration: any;
// Browser/platform globals used by the persistence layer.
declare const BroadcastChannel: any;
declare const indexedDB: any;
declare const navigator: any;
