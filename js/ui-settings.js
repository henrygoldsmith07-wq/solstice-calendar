'use strict';
/* ------------------------------------------------------------------ *
 * UI: Settings — extracted from the ui.js monolith as its own domain.
 * The modal body is unchanged in content and behaviour; it now calls back
 * into UI through its public API (toast/openModal/confirmModal/managers)
 * so dialog stacking and focus handling stay owned by one place.
 * ------------------------------------------------------------------ */
const SettingsUI = (() => {
  /* ---------------- settings ---------------- */

  function openSettings() {
    const s = Store.settings();
    const mkSel = (opts, val, onch) => {
      const sel = U.el('select');
      for (const [v, l] of opts) sel.append(U.el('option', { value: String(v) }, l));
      sel.value = String(val);
      sel.addEventListener('change', () => onch(sel.value));
      return sel;
    };
    const row = (label, ctrl, sub) => U.el('div', { class: 'set-row' },
      U.el('div', null, U.el('div', { class: 'set-label' }, label), sub ? U.el('div', { class: 'set-sub' }, sub) : null), ctrl);

    const themeSel = mkSel([['system', 'System'], ['light', 'Light'], ['dark', 'Dark']], s.theme,
      v => { Store.setSetting('theme', v); globalThis.App.applyTheme(); });
    const weekSel = mkSel([[0, 'Sunday'], [1, 'Monday'], [6, 'Saturday']], s.weekStart,
      v => Store.setSetting('weekStart', +v));
    const durSel = mkSel([[15, '15 minutes'], [30, '30 minutes'], [60, '1 hour'], [90, '90 minutes'], [120, '2 hours']], s.defaultDur,
      v => Store.setSetting('defaultDur', +v));

    const t24 = U.el('input', { type: 'checkbox' });
    t24.checked = !!s.time24;
    t24.addEventListener('change', () => { U.set24(t24.checked); Store.setSetting('time24', t24.checked); });

    const hol = U.el('input', { type: 'checkbox' });
    hol.checked = !!s.holidays;
    hol.addEventListener('change', () => Store.setSetting('holidays', hol.checked));
    /* locale-aware holiday calendars — the user picks explicitly; the legacy
       default (US) stays until they change it */
    const holRegionSel = U.el('select', { 'aria-label': 'Holiday calendar region' });
    {
      const regions = (globalThis.Holidays && Holidays.REGIONS) ? Holidays.REGIONS : [{ code: 'US', name: 'United States' }];
      const current = s.holidayRegion || 'US';
      for (const r of regions) holRegionSel.append(U.el('option', { value: r.code }, r.name));
      holRegionSel.value = regions.some(r => r.code === current) ? current : 'US';
      holRegionSel.addEventListener('change', () => {
        Store.setSetting('holidayRegion', holRegionSel.value);
        UI.toast('Holiday calendar updated — ' + holRegionSel.selectedOptions[0].textContent);
      });
    }

    const hourRange = U.el('input', { type: 'range', min: 28, max: 88, step: 4, value: s.hourH || 48 });
    hourRange.addEventListener('change', () => Store.setSetting('hourH', +hourRange.value));

    const notifBtn = U.el('button', { class: 'btn' }, 'Enable browser notifications');
    notifBtn.addEventListener('click', async () => {
      if (!('Notification' in window)) return UI.toast('Notifications not supported here');
      const p = await Notification.requestPermission();
      UI.toast(p === 'granted' ? 'Notifications enabled' : 'Notifications blocked');
    });

    /* AI quick-add (OpenRouter) */
    /* ✨ AI quick-add — Local by default; cloud providers are opt-in */
    const MODES = [['local', 'Local · offline'], ['openrouter', 'OpenRouter'],
                   ['gemini', 'Gemini'], ['mistral', 'Mistral']];
    const aiModeSel = U.el('select');
    MODES.forEach(([v, l]) => aiModeSel.append(U.el('option', { value: v }, l)));
    aiModeSel.value = AI.getMode();
    const aiKeyIn = U.el('input', { type: 'password', placeholder: 'API key',
      autocomplete: 'off', spellcheck: 'false', style: 'width:150px' });
    const aiModelSel = U.el('select');
    const discEl = U.el('div', { class: 'set-sub', style: 'max-width:340px;white-space:normal;line-height:1.5' });
    function syncAiUi() {
      const mode = aiModeSel.value;
      const cloud = mode !== 'local';
      aiKeyIn.style.display = cloud ? '' : 'none';
      aiModelSel.style.display = cloud ? '' : 'none';
      if (cloud) {
        aiKeyIn.value = AI.getKey(mode) || '';
        aiModelSel.replaceChildren();
        for (const m of AI.cloudModels(mode)) aiModelSel.append(U.el('option', { value: m }, m));
        aiModelSel.value = AI.getModel(mode);
      }
      aiKeyIn.placeholder = mode === 'openrouter' ? 'sk-or-v1-…' : `${mode} API key`;
      discEl.textContent = AI.describeTransmission();
    }
    aiModeSel.addEventListener('change', () => { AI.setMode(aiModeSel.value); syncAiUi(); UI.toast(aiModeSel.value === 'local' ? 'Local mode — fully offline' : `${aiModeSel.value} enabled`); });
    const saveAiKey = () => {
      AI.setKey(aiModeSel.value, aiKeyIn.value);
      UI.toast(AI.isEnabled() ? `✨ Cloud AI enabled (${AI.viaLabel()})` : (aiKeyIn.value ? 'Key saved — pick this provider to use it' : 'Local mode — fully offline'));
      syncAiUi();
    };
    aiKeyIn.addEventListener('change', saveAiKey);
    aiKeyIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveAiKey(); aiKeyIn.blur(); } });
    aiModelSel.addEventListener('change', () => { AI.setModel(aiModeSel.value, aiModelSel.value); syncAiUi(); });
    const aiWrap = U.el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:flex-end' },
      aiModeSel, aiModelSel, aiKeyIn);
    syncAiUi();

    /* planning engine */
    const numIn = (key, minV, maxV, step) => {
      const el = U.el('input', { type: 'number', min: minV, max: maxV, step: step || 5,
        value: Store.settings()[key], style: 'width:74px' });
      el.addEventListener('change', () => {
        const v = parseInt(el.value, 10);
        if (Number.isFinite(v) && v >= minV) { Store.setSetting(key, v); UI.toast('Planning setting saved'); }
        else el.value = Store.settings()[key];
      });
      return el;
    };
    const capIn = numIn('dailyCapMinutes', 0, 960, 15);   // 0 = unlimited
    const breakAfterIn = numIn('breakAfterMinutes', 15, 480, 15);
    const breakLenIn = numIn('breakMinutes', 5, 60, 5);
    const planWrap = U.el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:flex-end' },
      capIn, breakAfterIn, breakLenIn);

    const actions = U.el('div', { class: 'set-actions' },
      U.el('button', { class: 'btn' }, 'Export .ics'),
      U.el('button', { class: 'btn' }, 'Export backup (JSON)'),
      U.el('button', { class: 'btn' }, 'Import backup'),
      U.el('button', { class: 'btn danger-text' }, 'Delete all events…'));
    const [bIcs, bJson, bRestore, bClear] = actions.querySelectorAll('button');
    bIcs.addEventListener('click', () => ICS.exportAll());
    bJson.addEventListener('click', () => {
      ICS.download(`solstice-backup-${U.today()}.json`, JSON.stringify({
        ...Store.getData(), routines: Routines.listRoutines(),
        exportedAt: new Date().toISOString() }, null, 2), 'application/json');
      UI.toast('Backup downloaded');
    });
    bRestore.addEventListener('click', () => {
      const inp = U.el('input', { type: 'file', accept: '.json,application/json' });
      inp.addEventListener('change', () => {
        const f = inp.files[0]; if (!f) return;
        const r = new FileReader();
        r.onload = () => {
          try {
            const data = JSON.parse(r.result);
            if (!Array.isArray(data.events)) throw 0;
            UI.confirmModal({
              title: 'Restore backup',
              body: `Replace current data with this backup (${data.events.length} events${data.routines ? ', ' + data.routines.length + ' routines' : ''})?`,
              confirmLabel: 'Restore', danger: true,
              onConfirm: () => {
                const previous = {
                  ...Store.getData(),
                  routines: Routines.listRoutines()
                };
                Store.replaceData(data);
                Routines.replaceRoutines(Array.isArray(data.routines) ? data.routines : []);
                try { Routines.materializeAll(U.today()); } catch (e) { /* next boot retries */ }
                globalThis.App.applyTheme();
                UI.toast('Backup restored', {
                  label: 'Undo',
                  onClick: () => {
                    Store.replaceData(previous);
                    Routines.replaceRoutines(previous.routines);
                    globalThis.App.applyTheme();
                    UI.toast('Restore undone');
                  }
                });
              }
            });
          } catch (e) { UI.toast('That file is not a valid backup'); }
        };
        r.readAsText(f);
      });
      inp.click();
    });
    bClear.addEventListener('click', () => {
      const n = Store.events().length;
      UI.confirmModal({
        title: 'Delete all events',
        body: `Permanently delete all ${n} event${n === 1 ? '' : 's'}? Calendars and settings are kept. You can undo.`,
        confirmLabel: 'Delete all', danger: true,
        onConfirm: () => {
          Store.tx('All events deleted', () => { Store.events().length = 0; });
          UI.toast('All events deleted', { label: 'Undo', onClick: () => Store.undo() });
        }
      });
    });

    const tzOpts = [['', 'Auto (device)']].concat(
      (typeof TZ !== 'undefined' && TZ.COMMON_ZONES ? TZ.COMMON_ZONES : []).map(z => [z, z]));
    const tzDisplaySel = mkSel(tzOpts, s.displayTz || '', v => Store.setSetting('displayTz', v));
    const secTzOpts = [['', 'None']].concat(
      (typeof TZ !== 'undefined' && TZ.COMMON_ZONES ? TZ.COMMON_ZONES : []).map(z => [z, z]));
    const tzSecSel = mkSel(secTzOpts, s.secondaryTz || '', v => Store.setSetting('secondaryTz', v));

    const subBtn = U.el('button', { class: 'btn' }, 'Manage…');
    subBtn.addEventListener('click', () => UI.openSubManager());
    const syncBtn = U.el('button', { class: 'btn' }, 'Manage…');
    syncBtn.addEventListener('click', () => { UI.closeTop(); UI.openSyncManager(); });
    const syncSel = mkSel([['0', 'Off'], ['15', 'Every 15 min'], ['60', 'Hourly'], ['360', 'Every 6 h']],
      Store.settings().syncIntervalMin || 0, v => Store.setSetting('syncIntervalMin', +v));
    const routinesBtn = U.el('button', { class: 'btn' }, 'Manage…');
    routinesBtn.addEventListener('click', () => { UI.closeTop(); UI.openRoutineManager(); });
    const calBtn = U.el('button', { class: 'btn' }, 'View…');
    calBtn.addEventListener('click', () => { UI.closeTop(); UI.openCalibration(); });
    const healthBtn = U.el('button', { class: 'btn' }, 'View…');
    healthBtn.addEventListener('click', () => { UI.closeTop(); UI.openDataHealth(); });

    /* Account & sync — hidden entirely where no deployment configures accounts,
       so the local-first, no-account experience is untouched. Sync carries the
       same backup shape Export/Import uses, so there is one restore path. */
    const accountWrap = U.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end' });
    const accountRow = row('Account & sync', accountWrap, 'Optional — Solstice works fully offline without one');
    accountRow.style.display = 'none';
    let accountState = { available: false, user: null };
    // The server's compare-and-swap token: 0 means "nothing stored yet".
    let accountRemote = { revision: 0, updatedAt: null };

    const accountBtn = (label, onClick) => {
      const b = U.el('button', { class: 'btn' }, label);
      b.addEventListener('click', onClick);
      return b;
    };

    const saveToAccount = async (force) => {
      const result = await Account.push(Store.getData(), accountRemote.revision, force);
      if (result.status === 'ok') {
        accountRemote = { revision: Number.isInteger(result.revision) ? result.revision : accountRemote.revision, updatedAt: result.updatedAt };
        renderAccount(); UI.toast('Saved to your account'); return;
      }
      if (result.status === 'conflict') {
        // The server refused because this device's revision is stale — another
        // device saved first. Never overwrite a copy we have not seen without
        // asking, and never assume the remote is still what it was.
        accountRemote = { revision: Number.isInteger(result.remoteRevision) ? result.remoteRevision : accountRemote.revision, updatedAt: result.remoteUpdatedAt };
        const when = result.remoteUpdatedAt ? new Date(result.remoteUpdatedAt).toLocaleString() : 'an unknown time';
        UI.confirmModal({
          title: 'Another device saved more recently',
          body: `This account was last saved at ${when}. Overwrite it with this device's calendar?`,
          confirmLabel: 'Overwrite', danger: true,
          onConfirm: () => { void saveToAccount(true); }
        });
        return;
      }
      UI.toast(result.message || 'Sync failed');
    };

    const restoreFromAccount = async () => {
      const result = await Account.pull();
      if (result.status === 'empty') { UI.toast('Nothing saved to this account yet'); return; }
      if (result.status !== 'ok') { UI.toast(result.message || 'Sync failed'); return; }
      UI.confirmModal({
        title: 'Restore from account',
        body: `Replace current data with your account's copy (${result.data.events.length} events)?`,
        confirmLabel: 'Restore', danger: true,
        onConfirm: () => {
          Store.replaceData(result.data);
          globalThis.App.applyTheme();
          accountRemote = { revision: Number.isInteger(result.revision) ? result.revision : accountRemote.revision, updatedAt: result.updatedAt };
          renderAccount();
          UI.toast('Restored from your account', { label: 'Undo', onClick: () => Store.undo() });
        }
      });
    };

    function renderAccount() {
      accountRow.style.display = accountState.available ? '' : 'none';
      if (!accountState.available) return;
      accountWrap.textContent = '';
      if (!accountState.user) {
        accountWrap.append(accountBtn('Sign in with Google', () => Account.startGoogleSignIn()));
        return;
      }
      accountWrap.append(
        U.el('span', { class: 'set-sub' }, accountState.user.email
          + (accountRemote.updatedAt ? ' · saved ' + new Date(accountRemote.updatedAt).toLocaleDateString() : ' · not saved yet')),
        accountBtn('Save', () => { void saveToAccount(false); }),
        accountBtn('Restore', () => { void restoreFromAccount(); }),
        accountBtn('Sign out', async () => {
          await Account.signOut();
          accountState = { available: true, user: null };
          accountRemote = { revision: 0, updatedAt: null };
          renderAccount();
          UI.toast('Signed out — your calendar stays on this device');
        }),
        accountBtn('Delete copy', () => UI.confirmModal({
          title: 'Delete the copy in your account',
          body: 'This device keeps its calendar. Remove the stored copy?',
          confirmLabel: 'Delete', danger: true,
          onConfirm: async () => {
            const res = await Account.deleteRemote(accountRemote.revision);
            if (res.status === 'conflict') { accountRemote = { revision: res.remoteRevision, updatedAt: null }; renderAccount(); UI.toast(res.message || 'Another device changed this account'); return; }
            accountRemote = { revision: 0, updatedAt: null }; renderAccount(); UI.toast('Removed from your account');
          }
        }))
      );
    }

    void (async () => {
      const outcome = Account.consumeSignInOutcome();
      accountState = await Account.fetchAccount();
      if (accountState.user) accountRemote = (await Account.fetchRemoteState()) || { revision: 0, updatedAt: null };
      renderAccount();
      if (outcome) UI.toast(outcome);
    })();

    /* Progressive disclosure: everyday preferences stay visible; power-user
       controls (grid zoom, AI provider, planning parameters, travel time
       zones, data health, subscriptions) collapse behind one toggle. Nothing
       is removed — the default surface is just calmer. */
    const moreWrap = U.el('div', { class: 'task-more', hidden: true },
      row('Time-grid zoom', hourRange, 'Height of one hour in Day/Week views'),
      row('AI quick-add', aiWrap, discEl),

      /* telemetry — on-device stats only, never sent to cloud */
      (() => {
        const resetBtn = U.el('button', { class: 'btn', style: 'font-size:11px;padding:2px 8px' }, 'Reset');
        resetBtn.addEventListener('click', () => { AI.resetTelemetry(); AI.clearClassifyCache(); syncTelemetry(); });
        const clearCacheBtn = U.el('button', { class: 'btn', style: 'font-size:11px;padding:2px 8px' }, 'Clear cache');
        clearCacheBtn.addEventListener('click', () => { AI.clearClassifyCache(); syncTelemetry(); });
        const teText = U.el('div', { class: 'set-sub', style: 'max-width:380px;white-space:normal;line-height:1.5;font-size:12px' });
        function syncTelemetry() {
          const t = AI.telemetry();
          teText.textContent =
            'Classifications: ' + t.classifyCalls +
            (t.classifyCalls > 0
              ? ' · avg latency ' + t.avgLatencyMs + 'ms · cache ' + t.cacheSize +
                ' · false-route ' + t.falseRouteRate + '%' +
                (t.accuracyRate != null ? ' · accuracy ' + t.accuracyRate + '%' : '')
              : ' (no data yet)');
        }
        syncTelemetry();
        return row('AI telemetry', U.el('div', { style: 'display:flex;gap:6px;align-items:center' }, teText, resetBtn, clearCacheBtn),
          'On-device stats only — never leaves this browser');
      })(),

      row('Planning: cap / break after / break', planWrap,
        'Minutes per day · rest threshold · rest length (0 cap = unlimited)'),
      row('Display timezone', tzDisplaySel, 'Travel mode: show events in this zone'),
      row('Secondary axis', tzSecSel, 'Week/Day second time column'),
      row('Data health', healthBtn, 'Quarantined/damaged records found on load — detect, isolate, recover'),
      row('Subscriptions', subBtn, 'Read-only .ics feeds — refresh on interval'));
    const moreBtn = U.el('button', {
      type: 'button', class: 'btn ghost task-more-btn', style: 'align-self:flex-start',
      'aria-expanded': 'false'
    }, 'Advanced settings');
    moreBtn.addEventListener('click', () => {
      const shown = !moreWrap.hidden;
      moreWrap.hidden = shown;
      moreBtn.setAttribute('aria-expanded', String(!shown));
      moreBtn.textContent = shown ? 'Advanced settings' : 'Hide advanced settings';
    });

    const body = U.el('div', { class: 'modal-body' },
      row('Theme', themeSel),
      row('Week starts on', weekSel),
      row('24-hour time', U.el('label', { class: 'check-row' }, t24, '')),
      row('Default event duration', durSel),
      row('Holiday calendar', U.el('div', { style: 'display:flex;gap:8px;align-items:center;justify-content:flex-end' },
        U.el('label', { class: 'check-row' }, hol, ''), holRegionSel),
        'Read-only holiday dates for the region you choose — off leaves every day a working day'),
      row('Reminders', U.el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:flex-end' }, notifBtn),
        (globalThis.Reminders && Reminders.capability)
          ? (cap => cap.closedApp
            ? `Native notifications (${cap.channel}) — reminders can fire even when Solstice is closed.`
            : 'Reminders fire while Solstice is open in a tab or installed PWA. Missed ones show when you return — browsers cannot schedule true closed-app alarms. Install the PWA for the most reliable behaviour.')
            (Reminders.capability())
          : 'Fire while Solstice is open (missed ones surface on return) · desktop notification'),
      row('Calendar sync', U.el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:flex-end' }, syncBtn, syncSel),
        'Optional two-way Google / Outlook sync — off until connected · background pull/push interval'),
      row('Routines', routinesBtn, 'Flexible intent like "Gym 3x/week" — sessions adapt to reality'),
      row('Calibration', calBtn, 'How your plans hold up against reality (on-device)'),
      U.el('div', { class: 'frow', style: 'margin:6px 0' }, moreBtn),
      moreWrap,
      accountRow,
      actions);

    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, 'Settings')),
      body,
      U.el('div', { class: 'modal-foot' }, U.el('button', { class: 'btn primary', onclick: () => m.close() }, 'Done')));
    const m = UI.openModal(content);
  }


  return { openSettings };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['SettingsUI'] = SettingsUI; }
