'use strict';
/* ------------------------------------------------------------------ *
 * App — bootstrap, theme, keyboard shortcuts, reminders, drag-drop.
 * ------------------------------------------------------------------ */
const App = (() => {

  /* ---------------- theme ---------------- */

  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  function applyTheme() {
    const pref = Store.settings().theme || 'system';
    const dark = pref === 'dark' || (pref === 'system' && mq.matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }
  mq.addEventListener('change', applyTheme);

  function toggleTheme() {
    const cur = document.documentElement.dataset.theme === 'dark';
    Store.setSetting('theme', cur ? 'light' : 'dark');
    applyTheme();
  }

  /* ---------------- reminders ----------------
     Reliable-while-open scheduling lives in js/reminders.js; here we
     only wire it to the Store and the toast/notification channels. */

  function initReminders() {
    if (!globalThis["Reminders"]) return;
    Reminders.init({
      occs: t => Store.expand(U.addDays(t, -1), U.addDays(t, 2), { all: true }),
      fired: () => Store.getFired(),
      markFired: id => Store.markFired(id),
      toast: (msg) => UI.toast(msg)
    });
  }

  /* ---------------- subscriptions ticker ---------------- */

  function initSubscriptions() {
    if (!globalThis["Subs"]) return;
    const tick = async () => {
      try { await Subs.syncDue(Store.getSubs()); } catch (e) { console.error(e); }
    };
    setTimeout(tick, 4000);            // after boot settles
    setInterval(tick, 5 * 60000);      // check due every 5 min while open
  }

  /* ---------------- keyboard ---------------- */

  function typing(e) {
    const t = e.target;
    return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
  }

  function planFromKey(scope) {
    if (!globalThis["TaskUI"]) return;
    TaskUI.runPlan(scope);
    Views.goToday();
  }

  function bindKeys() {
    document.addEventListener('keydown', e => {
      const mod = e.ctrlKey || e.metaKey;

      if (e.key === 'Escape') {
        if (UI.closeTop()) { e.preventDefault(); return; }
        UI.closePopover();
        return;
      }

      if (mod && (e.key === 'z' || e.key === 'Z')) {
        if (typing(e)) return; // let inputs handle their own undo
        e.preventDefault();
        if (e.shiftKey) {
          const label = Store.redo();
          UI.toast(label ? `Redone: ${label}` : 'Nothing to redo');
        } else {
          const label = Store.undo();
          UI.toast(label ? `Undone: ${label}` : 'Nothing to undo');
        }
        return;
      }
      if (mod && (e.key === 'y' || e.key === 'Y')) {
        if (typing(e)) return;
        e.preventDefault();
        const label = Store.redo();
        UI.toast(label ? `Redone: ${label}` : 'Nothing to redo');
        return;
      }

      if (typing(e)) return;

      switch (e.key) {
        case 'd': case '1': Views.setView('day'); break;
        case 'w': case '2': Views.setView('week'); break;
        case 'm': case '3': Views.setView('month'); break;
        case 'y': case '4': Views.setView('year'); break;
        case 'a': case '5': Views.setView('agenda'); break;
        case 't': Views.openToday(); break;
        case 'j': case 'ArrowLeft': Views.nav(-1); break;
        case 'k': case 'ArrowRight': Views.nav(1); break;
        case 'ArrowUp': Views.navDays(-1); break;
        case 'ArrowDown': Views.navDays(1); break;
        case 'n': case 'c': {
          const h = U.clamp(Math.ceil((U.nowMin() + 5) / 60) * 60, 7 * 60, 21 * 60);
          UI.openEventModal({ date: Views.anchor(), start: h, end: h + (Store.settings().defaultDur || 60) });
          break;
        }
        case 'q': e.preventDefault(); U.$('#qa-input') && U.$('#qa-input').focus(); break;
        case '/': e.preventDefault(); U.$('#q-input') && U.$('#q-input').focus(); break;
        case 'p': planFromKey('day'); break;
        case 'P': planFromKey('week'); break;
        case '?': UI.openHelp(); break;
        case '+': case '=':
          Store.setSetting('hourH', U.clamp((Store.settings().hourH || 48) + 8, 28, 88)); break;
        case '-': case '_':
          Store.setSetting('hourH', U.clamp((Store.settings().hourH || 48) - 8, 28, 88)); break;
        case 'Delete': case 'Backspace': {
          if (UI.currentOcc) { e.preventDefault(); UI.closePopover(); Views.deleteOccurrence(UI.currentOcc); }
          break;
        }
      }
    });
  }

  /* ---------------- buttons ---------------- */

  function bindButtons() {
    const on = (id, ev, fn) => { const el = U.$(id); if (el) el.addEventListener(ev, fn); };
    on('#btn-menu', 'click', () => document.querySelector('.app').classList.toggle('side-collapsed'));
    on('#btn-create', 'click', () => {
      const h = U.clamp(Math.ceil((U.nowMin() + 5) / 60) * 60, 7 * 60, 21 * 60);
      UI.openEventModal({ date: Views.anchor(), start: h, end: h + (Store.settings().defaultDur || 60) });
    });
    on('#btn-today', 'click', () => Views.openToday());
    on('#btn-prev', 'click', () => Views.nav(-1));
    on('#btn-next', 'click', () => Views.nav(1));
    on('#btn-theme', 'click', toggleTheme);
    on('#btn-settings', 'click', () => UI.openSettings());
    on('#btn-help', 'click', () => UI.openHelp());
    on('#btn-add-cal', 'click', () => UI.openCalModal(null));
    on('#btn-export', 'click', () => ICS.exportAll());
    on('#btn-import', 'click', () => { const f = U.$('#file-input'); f && f.click(); });
  }

  /* ---------------- file import + drag & drop ---------------- */

  function readFile(file, fn) {
    const r = new FileReader();
    r.onload = () => fn(r.result);
    r.readAsText(file);
  }

  function bindFileInput() {
    const inp = U.$('#file-input');
    if (!inp) return;
    inp.addEventListener('change', () => {
      const f = inp.files[0];
      if (f) readFile(f, t => ICS.importText(t, f.name));
      inp.value = '';
    });
  }

  function bindDrop() {
    const overlay = U.$('#drop-overlay');
    if (!overlay) return;
    let depth = 0;
    const hasFiles = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
    window.addEventListener('dragenter', e => {
      if (!hasFiles(e)) return;
      depth++;
      overlay.hidden = false;
    });
    window.addEventListener('dragleave', () => {
      if (--depth <= 0) { depth = 0; overlay.hidden = true; }
    });
    window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
    window.addEventListener('drop', e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      overlay.hidden = true;
      const f = e.dataTransfer.files[0];
      if (f) readFile(f, t => ICS.importText(t, f.name));
    });
  }

  /* ---------------- continuous feasibility watch ----------------
     Periodically re-checks forward feasibility; nudges the user once per
     newly-appearing risk (never spamming the same one). */
  let lastRiskKey = null;
  /* stable hash of the planning state — episode identity (§15) */
  function planningStateHash(status) {
    try {
      const S = globalThis.Store;
      const blocks = S.tasks().flatMap(t => (t.blocks || []).map(b => t.id + ':' + b.date + ':' + b.start + ':' + (b.done ? 1 : 0))).sort().join('|');
      const top = status && status.analysis && status.analysis.top;
      let h = 0;
      const src = blocks + '::' + JSON.stringify(top);
      for (let i = 0; i < src.length; i++) { h = (h * 31 + src.charCodeAt(i)) | 0; }
      return String(h);
    } catch (e) { return null; }
  }

  function feasibilityWatchTick() {
    try {
      if (!globalThis.Monitor || !globalThis.Store || !Store.monitorStatus) return;
      const st = Store.monitorStatus();
      const top = st && st.analysis && !st.analysis.ok ? st.analysis.top : null;
      const key = top ? (top.kind + ':' + top.deadline + ':' + top.deficitMin) : null;
      if (key && key !== lastRiskKey && globalThis.UI && UI.toast) {
        UI.toast(Monitor.headline(top).split('\n')[0] + ' — open Today to review a repair',
          { label: 'Review', onClick: () => Views.openToday() });
      }
      lastRiskKey = key;
      /* §15/§16: record a warning EPISODE — identity is kind + planning-state
         hash, so repeated renders dedupe and a changed schedule opens a new
         episode. Settled episodes feed warning precision. */
      if (top && globalThis.Calibration && Calibration.recordWarning) {
        const prov = Store.latestPlanProvenance ? Store.latestPlanProvenance() : null;
        Calibration.recordWarning(top.kind, top.deadline || null, top.taskIds || [], {
          planningStateHash: planningStateHash(st),
          planId: prov && prov.planId, planVersion: prov && prov.planVersion,
          remainingDemand: top.needMin != null ? top.needMin : (top.deficitMin != null ? top.deficitMin : null),
          availableCapacity: top.reliableMin != null ? top.reliableMin : null,
          reason: top.kind === 'remaining-work' ? 'more work than reliable capacity before the deadline' : ''
        });
      }
    } catch (e) { /* the watch must never break the app */ }
  }

  /* ---------------- persistence status (never silently assume "saved") ---------------- */

  function bindPersistenceStatus() {
    const pill = U.$('#persist-pill');
    const banner = U.$('#persist-banner');
    const on = (id, fn) => { const el = U.$(id); if (el) el.addEventListener('click', fn); };
    on('#btn-persist-retry', () => { Store.retryPersistence().catch(() => { /* banner stays up until it recovers */ }); });
    on('#btn-persist-backup', () => {
      const data = { ...Store.getData(), subs: Store.getSubs(), outcomes: Store.outcomes(),
        predictions: Store.predictions(), routines: Routines.listRoutines(),
        exportedAt: new Date().toISOString() };
      ICS.download('solstice-backup-' + U.today() + '.json', JSON.stringify(data, null, 2));
    });
    function render(st) {
      if (!pill) return;
      pill.textContent = st.state === 'saving' ? 'Saving…'
        : st.state === 'unsaved' ? 'Unsaved'
        : st.state === 'error' ? 'Not saved'
        : 'Saved';
      pill.dataset.state = st.state;
      if (banner) {
        if (st.stale) {
          banner.hidden = false;
          banner.querySelector('strong').textContent = 'This tab is out of date';
          const msg = banner.querySelector('#persist-banner-msg');
          if (msg) msg.textContent = 'Another Solstice window changed the calendar. Reload to pick up the newer state — retrying here would overwrite it.';
        } else {
          banner.hidden = st.state !== 'error';
          banner.querySelector('strong').textContent = 'Changes not saved';
          const msg = banner.querySelector('#persist-banner-msg');
          if (msg) msg.textContent = 'Browser storage is currently unavailable. Your changes are kept in memory.';
        }
      }
      const reloadBtn = U.$('#btn-persist-reload');
      const retryBtn = U.$('#btn-persist-retry');
      const backupBtn = U.$('#btn-persist-backup');
      if (reloadBtn) reloadBtn.hidden = !st.stale;
      if (retryBtn) retryBtn.hidden = st.stale;
      if (backupBtn) backupBtn.hidden = st.stale;
    }
    on('#btn-persist-reload', () => { location.reload(); });
    Store.onSessionEvent(e => {
      if (e.kind === 'conflict') UI.toast('This block is already running in another Solstice window');
      else if (e.kind === 'conflict-yield') UI.toast('Timer moved to your other Solstice window');
    });
    render(Store.persistenceStatus());
    Store.onPersistenceChange(render);
  }

  /* ---------------- boot ---------------- */

  async function boot() {
    // §12/§13: OAuth popups land back on the app origin — hand the result to
    // the opener and stop loading this page's calendar machinery
    try { if (globalThis.OAuth && OAuth.handleRedirectIfPresent()) return; } catch (e) { /* non-fatal */ }
    await Store.ready;          // hydrate from IndexedDB (or LS fallback)
    applyTheme();
    U.set24(Store.settings().time24);
    UI.init();
    if (globalThis["TaskUI"]) TaskUI.init();
    Store.onChange(() => Views.render());
    bindButtons();
    bindPersistenceStatus();
    initSync();
    initRoutines();
    // §24: surface quarantined records once — nothing silent, nothing scary
    try {
      const q = Store.integrityReport().quarantined.length;
      if (q && globalThis.UI && UI.toast) {
        UI.toast(q + ' damaged record' + (q > 1 ? 's' : '') + ' isolated on load — see Settings → Data health');
      }
    } catch (e) { /* report is best-effort */ }
    bindKeys();
    bindFileInput();
    bindDrop();
    // On small screens start with the sidebar off-canvas so the main surface
    // (esp. Today) is fully tappable and one-handed; the menu button opens it.
    if (Views.isMobile()) { const app = document.querySelector('.app'); if (app) app.classList.add('side-collapsed'); }
    // Today is the home surface on first run; returning users keep their pref.
    // A brand-new workspace also gets the guided onboarding flow, which ends by
    // landing on Today with a first plan.
    const s = Store.settings();
    if (!s.firstRunDone) {
      Views.setView('today');
      Store.setSetting('firstRunDone', true);
      try {
        if (globalThis["Onboarding"] && Onboarding.shouldRun && Onboarding.shouldRun()) {
          /* re-check at fire time: if anything produced data meanwhile (a
             restored workspace, a fast first capture), never hijack it */
          setTimeout(() => {
            try {
              if (Onboarding.shouldRun && Onboarding.shouldRun()) Onboarding.run();
            } catch (e) { console.error(e); }
          }, 300);
        }
      } catch (e) { /* onboarding must never block the app */ }
    } else {
      let start = s.defaultView || 'week';
      if (Views.isMobile() && start === 'week') start = 'mday';
      Views.setView(start);
    }
    document.documentElement.dataset.appReady = 'true';

    setInterval(() => {
      Views.updateNowLine();
      UI.renderUpcoming();
      feasibilityWatchTick();
      // keep the live session timer + feasibility honest while Today is open
      if (Views.view && Views.view() === 'today' && globalThis.Today) Views.render();
    }, 30000);
    initReminders();
    initSubscriptions();
    feasibilityWatchTick(); // proactive check shortly after boot too

    // §7 re-evaluate feasibility when the app is reopened/resumed, so a plan
    // that went infeasible while away surfaces its repair immediately.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        feasibilityWatchTick();
        if (Views.view && Views.view() === 'today' && globalThis.Today) Views.render();
      }
    });

    /* offline shell + installability on HTTPS deploys (Vercel etc.);
       localhost too, so the offline reload path is verifiable in tests */
    if ('serviceWorker' in navigator &&
        (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      try { initServiceWorker(); } catch (e) { /* non-fatal */ }
    }
  }

  /* ---------------- §13/§14 safe service-worker updates ----------------
     A new worker DOWNLOADS and WAITS. It is activated only when the user
     asks — and the prompt is deferred while anything risky is in flight:
     a running timer, unsaved/errored persistence, an open modal, or a
     repair proposal under review. */

  let pendingSW = null;
  let swReloaded = false;
  let lastUpdatePrompt = 0;

  function unsafeForUpdate() {
    if (Store.persistenceStatus().state !== 'saved') return true;   // saving/unsaved/error
    if (Store.hasActiveSession && Store.hasActiveSession()) return true; // timer running
    if (document.querySelector('.scrim')) return true;              // modal edit open
    if (document.querySelector('.today-repair')) return true;       // repair proposal review
    return false;
  }

  function activatePendingSW() {
    if (!pendingSW) return false;
    lastUpdatePrompt = Date.now();
    if (unsafeForUpdate()) { promptUpdate(); return false; }        // deferred — ask again later
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (swReloaded) return;
      swReloaded = true;
      location.reload();          // adopt the new version cleanly
    });
    pendingSW.postMessage({ type: 'SKIP_WAITING' });
    pendingSW = null;
    return true;
  }

  function promptUpdate(force) {
    if (!force && Date.now() - lastUpdatePrompt < 60000) return;    // don't spam
    lastUpdatePrompt = Date.now();
    UI.toast('A new Solstice version is ready.', { label: 'Update now', onClick: () => activatePendingSW() });
  }

  function initServiceWorker() {
    navigator.serviceWorker.register('sw.js');
    navigator.serviceWorker.addEventListener('message', e => {
      if (e.data && e.data.type === 'sw-waiting') { pendingSW = e.source; promptUpdate(); }
    });
    navigator.serviceWorker.ready.then(reg => {
      if (reg.waiting) { pendingSW = reg.waiting; promptUpdate(); }
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener('statechange', () => {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) {
            pendingSW = nw; promptUpdate();
          }
        });
      });
    });
    // deferred prompt: re-offer once whatever blocked it is gone
    setInterval(() => { if (pendingSW) promptUpdate(true); }, 60000);
  }

  /* ---------------- §15–§19 calendar sync integration ----------------
     Provider code stays in js/sync.js; here we only (a) feed local event
     mutations to the connector layer's offline queue, (b) flush queues when
     the network returns, and (c) surface unresolved conflicts. Local-only
     mode never touches any of this (pushLocalChange no-ops unconnected). */

  function wrapEventMutationsForSync() {
    const orig = {
      addEvent: Store.addEvent.bind(Store),
      replaceEvent: Store.replaceEvent.bind(Store),
      updateEvent: Store.updateEvent.bind(Store),
      removeEvent: Store.removeEvent.bind(Store)
    };
    const queue = (id, kind) => {
      if (typeof Sync.shouldQueueLocalMutation === 'function' && !Sync.shouldQueueLocalMutation()) return;
      try { Sync.pushLocalChange(id, kind); } catch (e) { /* sync is best-effort */ }
    };
    Store.addEvent = ev => { const r = orig.addEvent(ev); queue(r.id, 'update'); return r; };
    Store.replaceEvent = ev => { const r = orig.replaceEvent(ev); queue(ev.id, 'update'); return r; };
    Store.updateEvent = (id, patch) => { const r = orig.updateEvent(id, patch); queue(id, 'update'); return r; };
    Store.removeEvent = id => { queue(id, 'delete'); return orig.removeEvent(id); };
  }

  function maybeShowSyncConflicts() {
    if (document.querySelector('.scrim')) return;                       // never stack on a modal
    const conflicts = Sync.listConflicts();
    if (!conflicts.length) return;
    const c = conflicts[0];
    const content = U.el('div', { class: 'conflict-dlg' },
      U.el('h3', null, 'Conflict detected'),
      U.el('p', null, `This event changed both here and on ${c.provider === 'google' ? 'Google' : 'the provider'}:`),
      U.el('pre', { class: 'tf-summary' }, Sync.formatConflict(c)),
      U.el('p', { class: 'muted' }, 'Solstice will not overwrite either side without your choice.'));
    const row = U.el('div', { class: 'btn-row' });
    content.setAttribute('role', 'dialog');
    const mk = (label, choice) => {
      const b = U.el('button', { class: 'btn primary' }, label);
      b.addEventListener('click', async () => {
        await Sync.resolveConflict(c.provider, c.remoteCalendarId, c.remoteEventId, choice);
        scrim.remove();
        maybeShowSyncConflicts();
      });
      return b;
    };
    row.append(mk('Keep local', 'local'), mk('Keep remote', 'remote'), mk('Review later', 'review'));
    content.append(row);
    const scrim = U.el('div', { class: 'scrim' }, content);
    document.body.append(scrim);
  }

  function initSync() {
    if (!globalThis.Sync) return;               // sync layer not loaded (integration-test eval)
    wrapEventMutationsForSync();
    // flush persisted offline mutations on boot (tokens are stored locally)
    if (navigator.onLine) {
      Sync.getStatus().forEach(async st => {
        if (!st.connected) return;
        try { await Sync.flushQueue(st.provider); } catch (e) { /* retried on next online */ }
      });
    }
    window.addEventListener('online', () => {
      Sync.getStatus().forEach(async st => {
        if (!st.connected) return;
        try {
          await Sync.flushQueue(st.provider);
          maybeShowSyncConflicts();
        } catch (e) { /* queue stays persisted; retried on next online */ }
      });
    });
    Store.onChange(() => maybeShowSyncConflicts());

    /* background sync: pull/push each connected provider on an interval
       (Settings → Calendar sync → Background sync; default hourly, 0 = off).
       Failures are silent — the queue and cursors stay consistent. */
    let lastSyncRun = 0;
    /* §27: stale availability must not masquerade as fresh — surface a
       visible, conservative warning (once per day per provider). */
    let lastStaleWarn = {};
    setInterval(() => {
      try {
        const worst = Sync.worstFreshness();
        if (worst && worst.state === 'stale') {
          const key = worst.provider + ':' + U.today();
          if (!lastStaleWarn[key]) {
            lastStaleWarn[key] = true;
            UI.toast('Your ' + (worst.provider === 'google' ? 'Google' : 'Outlook') + ' Calendar has not synced' +
              (worst.lastSuccessAt ? ' since ' + new Date(worst.lastSuccessAt).toLocaleString(undefined, { month: 'short', day: 'numeric' }) : '') +
              '. New meetings may be missing.', {
              label: 'Sync now', onClick: () => {
                Sync.getStatus().forEach(async st2 => {
                  if (!st2.connected) return;
                  for (const calId of Object.keys(st2.calendars)) {
                    try { await Sync.syncCalendar(st2.provider, calId); } catch (e) { /* retried */ }
                  }
                });
                UI.toast('Syncing… if authentication expired, use Settings → Calendar sync → Reconnect');
              }
            });
          }
        }
      } catch (e) { /* warning is best-effort */ }
    }, 120000);
    setInterval(() => {
      const min = +Store.settings().syncIntervalMin;
      if (!min || !navigator.onLine || document.visibilityState === 'hidden') return;
      if (Date.now() - lastSyncRun < min * 60000) return;
      lastSyncRun = Date.now();
      Sync.getStatus().forEach(async st => {
        if (!st.connected || st.authState === 'expired') return;   // §9: no background runs on dead auth
        for (const calId of Object.keys(st.calendars)) {
          try { await Sync.syncCalendar(st.provider, calId); } catch (e) { /* silent */ }
        }
      });
    }, 60000);
  }

  /* §21/§22: keep routine occurrences in sync with reality — materialize on
     boot and whenever the calendar day changes (deficit-based, spacing-aware,
     through the authoritative scheduler). */
  function initRoutines() {
    if (!globalThis.Routines) return;           // routines layer not loaded
    let lastDay = U.today();
    try { Routines.materializeAll(lastDay); } catch (e) { console.error('routines', e); }
    setInterval(() => {
      if (U.today() !== lastDay) {
        lastDay = U.today();
        try { Routines.materializeAll(lastDay); } catch (e) { console.error('routines', e); }
      }
    }, 60000);
  }

  document.readyState === 'loading'
    ? document.addEventListener('DOMContentLoaded', boot)
    : boot();

  return {
    applyTheme, toggleTheme,
    /* §13/§14 test + power-user surface for the deferred update flow */
    _swUpdate: { pending: () => !!pendingSW, unsafe: unsafeForUpdate, activate: activatePendingSW }
  };
})();

if (typeof globalThis !== "undefined") { const _g = /** @type {any} */ (globalThis); _g["App"] = App; }
