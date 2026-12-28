'use strict';
/* ------------------------------------------------------------------ *
 * UI — popovers, event editor, dialogs, toasts, sidebar (mini-cal,
 * calendars, up-next), quick-add, search, settings, help.
 * ------------------------------------------------------------------ */
const UI = (() => {

  /* ---------------- toasts ---------------- */

  function toast(msg, action) {
    const root = U.$('#toast-root');
    if (!root) return;
    const t = U.el('div', { class: 'toast' }, U.el('span', null, msg));
    if (action && action.label) {
      const b = U.el('button', null, action.label);
      b.addEventListener('click', () => { action.onClick && action.onClick(); t.remove(); });
      t.append(b);
    }
    root.append(t);
    const kill = () => { t.style.opacity = '0'; t.style.transition = 'opacity .25s'; setTimeout(() => t.remove(), 260); };
    setTimeout(kill, 4800);
  }

  /* ---------------- overlay stack (Esc closes top) ---------------- */

  const closeStack = [];
  let modalTitleSeq = 0;
  function pushClose(fn) { closeStack.push(fn); }
  function closeTop() { const f = closeStack.pop(); if (f) { f(); return true; } return false; }

  function openModal(content, opts = {}) {
    const opener = document.activeElement;
    const scrim = U.el('div', { class: 'scrim' });
    const modal = U.el('div', { class: 'modal' + (opts.small ? ' small' : '') });
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.append(content);
    // A dialog without an accessible name is announced as just "dialog".
    // Most callers have a visible heading, but some fill their content AFTER
    // openModal returns, so keep watching until a heading arrives.
    const nameFromHeading = () => {
      const heading = modal.querySelector('h1, h2, h3');
      if (!heading) return false;
      if (!heading.id) heading.id = 'modal-title-' + (++modalTitleSeq);
      modal.setAttribute('aria-labelledby', heading.id);
      return true;
    };
    let titleObserver = null;
    const nameDialog = () => {
      if (modal.hasAttribute('aria-label') || modal.hasAttribute('aria-labelledby')) return true;
      if (nameFromHeading()) return true;
      if (!titleObserver && typeof MutationObserver !== 'undefined') {
        titleObserver = new MutationObserver(() => {
          if (nameDialog() && titleObserver) { titleObserver.disconnect(); titleObserver = null; }
        });
        titleObserver.observe(modal, { childList: true, subtree: true });
      }
      return false;
    };
    nameDialog();
    scrim.append(modal);
    /* Keep keyboard focus inside the dialog. Callers fill content both before
       and after openModal returns, so resolve the focusable set on each Tab. */
    const focusable = () => [...modal.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), ' +
      'textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
    )].filter(el => el.getClientRects && el.getClientRects().length);
    scrim.addEventListener('keydown', e => {
      if (e.key !== 'Tab') return;
      const items = focusable();
      if (!items.length) { e.preventDefault(); return; }
      const first = items[0], last = items[items.length - 1];
      const active = document.activeElement;
      if (!modal.contains(active)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
      else if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    });
    scrim.addEventListener('pointerdown', e => { if (e.target === scrim) close(); });
    const close = () => {
      if (titleObserver) { titleObserver.disconnect(); titleObserver = null; }
      scrim.remove();
      const i = closeStack.indexOf(close);
      if (i >= 0) closeStack.splice(i, 1);
      if (opener && opener.isConnected && typeof opener.focus === 'function') {
        try { opener.focus({ preventScroll: true }); } catch (e) { /* noop */ }
      }
    };
    pushClose(close);
    document.body.append(scrim);
    const first = focusable()[0];
    if (first) { try { first.focus({ preventScroll: true }); } catch (e) { first.focus(); } }
    return { scrim, modal, close };
  }

  function confirmModal({ title, body, confirmLabel = 'OK', danger = false, onConfirm }) {
    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, title)),
      U.el('div', { class: 'modal-body' }, typeof body === 'string' ? U.el('p', null, body) : body),
      U.el('div', { class: 'modal-foot' },
        U.el('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        U.el('button', { class: 'btn ' + (danger ? 'primary' : 'primary') }, confirmLabel)));
    const btn = content.querySelector('.modal-foot .btn.primary');
    const m = openModal(content, { small: true });
    btn.addEventListener('click', () => { m.close(); onConfirm && onConfirm(m.scrim); });
    btn.focus();
  }

  function scopeDialog(onPick, opts = {}) {
    const allowFollowing = opts.allowFollowing !== false;
    const mk = (scope, label, sub) => U.el('button', { 'data-scope': scope },
      U.el('b', null, label), U.el('span', null, sub));
    const box = U.el('div', { class: 'scope-opts' },
      mk('this', 'This event', 'Apply to this occurrence only'),
      allowFollowing ? mk('following', 'This and following', 'Split the series here') : null,
      mk('all', 'All events', 'Apply to every occurrence in the series'));
    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, opts.title || 'Recurring event')),
      U.el('div', { class: 'modal-body' },
        U.el('p', { style: 'margin-bottom:8px' }, 'This is part of a recurring series. Apply the change to:'),
        box),
      U.el('div', { class: 'modal-foot' },
        U.el('button', { class: 'btn', onclick: () => m.close() }, 'Cancel')));
    const m = openModal(content, { small: true });
    for (const b of box.querySelectorAll('button')) {
      b.addEventListener('click', () => { const s = b.dataset.scope; m.close(); onPick(s); });
    }
    box.querySelector('button').focus();
  }

  /* ---------------- text helpers ---------------- */

  function recurText(r) {
    if (!r) return '';
    const DOW = { MO: 'Mon', TU: 'Tue', WE: 'Wed', TH: 'Thu', FR: 'Fri', SA: 'Sat', SU: 'Sun' };
    let s;
    if (r.freq === 'D') s = r.interval === 1 ? 'Daily' : `Every ${r.interval} days`;
    else if (r.freq === 'W') {
      if (r.byday && r.byday.length) {
        const wd = r.byday.map(d => DOW[d] || d).join(', ');
        s = (r.interval === 1 ? 'Weekly' : `Every ${r.interval} weeks`) + ` on ${wd}`;
      } else s = r.interval === 1 ? 'Weekly' : `Every ${r.interval} weeks`;
    }
    else if (r.freq === 'M') s = r.interval === 1 ? 'Monthly' : `Every ${r.interval} months`;
    else if (r.freq === 'Y') s = r.interval === 1 ? 'Yearly' : `Every ${r.interval} years`;
    else s = 'Repeats';
    if (r.count) s += `, ${r.count} times`;
    if (r.until) s += `, until ${U.fmtDayShort(r.until)}`;
    return s;
  }

  function occWhenText(occ) {
    if (occ.start == null) {
      if (occ.enddate && occ.enddate !== occ.date) return `${U.fmtDayMed(occ.date)} – ${U.fmtDayMed(occ.enddate)}`;
      return `${U.fmtDayLong(occ.date)}`;
    }
    const endTxt = occ.end <= occ.start
      ? `${U.fmtTime(occ.end)} (next day)`
      : (occ.enddate && occ.enddate !== occ.date ? `${U.fmtDayShort(occ.enddate)} ${U.fmtTime(occ.end)}` : U.fmtTime(occ.end));
    return `${U.fmtDayLong(occ.date)} · ${U.fmtTime(occ.start)} – ${endTxt}`;
  }

  /* ---------------- event popover ---------------- */

  let popEl = null, popAnchor = null, currentOcc = null;

  function closePopover() {
    if (popEl) popEl.remove();
    popEl = null;
    if (popAnchor) popAnchor.classList.remove('sel');
    popAnchor = null;
    currentOcc = null;
  }

  function openEventPopover(occ, anchorEl) {
    closePopover();
    if (occ.isTask && globalThis["TaskUI"]) return TaskUI.openBlockPopover(occ, anchorEl);
    const ev = Store.findEvent(occ.id);
    const cal = Store.calById(occ.calId);
    const readOnly = !ev; // holidays etc.

    const pop = U.el('div', { class: 'pop' });
    pop.style.setProperty('--ec', cal.color);

    const meta = U.el('div', { class: 'pop-meta' });
    meta.append(U.el('div', null,
      iconSvg('clock'),
      U.el('span', { class: 'pm' }, occWhenText(occ) + (occ.start == null && !occ.isHoliday ? ' · All day' : ''))));
    if (occ.__disp) {
      meta.append(U.el('div', null, iconSvg('clock'),
        U.el('span', { class: 'pm' }, `Original · ${occ.__disp.origLabel}`)));
      meta.append(U.el('div', null, iconSvg('clock'),
        U.el('span', { class: 'pm' }, `Display locally · ${occ.__disp.dispLabel}`)));
    }
    if (occ.recur) meta.append(U.el('div', null, iconSvg('repeat'), U.el('span', { class: 'pm' }, recurText(occ.recur))));
    if (occ.location) meta.append(U.el('div', null, iconSvg('pin'), U.el('span', { class: 'pm' }, occ.location)));
    if (occ.notes) meta.append(U.el('div', null, iconSvg('note'), U.el('span', { class: 'pm' }, occ.notes)));
    meta.append(U.el('div', null, iconSvg('cal'),
      U.el('span', { class: 'pm' }, `${cal.name}${occ.reminder != null ? ` · reminder ${occ.reminder === 0 ? 'at start' : U.fmtDur(occ.reminder) + ' before'}` : ''}`)));

    const actions = U.el('div', { class: 'pop-actions' });
    const roEvent = !readOnly && Store.isReadOnlyEvent(occ.id);
    if (!readOnly) {
      actions.append(
        U.el('button', { title: 'Edit (E)' }, roEvent ? 'View' : 'Edit'),
        U.el('button', { title: 'Duplicate' }, 'Duplicate'),
        U.el('button', { class: 'danger', title: 'Delete (Del)' }, 'Delete'));
      const [bEdit, bDup, bDel] = actions.querySelectorAll('button');
      bEdit.addEventListener('click', () => { closePopover(); openEventModal({ occ, readOnly: roEvent }); });
      bDup.addEventListener('click', () => {
        closePopover();
        const copy = JSON.parse(JSON.stringify(ev));
        copy.id = U.uid(); copy.uid = U.uid();
        Store.addEvent(copy);
        toast(`Duplicated “${ev.title}”`, { label: 'Undo', onClick: () => Store.undo() });
      });
      bDel.addEventListener('click', () => {
        if (roEvent) { toast('Read-only — this event comes from a subscription'); return; }
        closePopover(); Views.deleteOccurrence(occ);
      });
    }

    pop.append(
      U.el('div', { class: 'pop-title', style: `color:${cal.color}` }, occ.title),
      U.el('button', { class: 'icon-btn pop-close', 'aria-label': 'Close' }, iconSvg('x')),
      meta, actions);

    pop.querySelector('.pop-close').addEventListener('click', closePopover);
    document.body.append(pop);

    /* position near anchor, clamped to viewport */
    const r = anchorEl.getBoundingClientRect();
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    let left = U.clamp(r.left + r.width / 2 - pw / 2, 10, window.innerWidth - pw - 10);
    let top = r.bottom + 8;
    if (top + ph > window.innerHeight - 10) top = Math.max(10, r.top - ph - 8);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';

    popEl = pop;
    popAnchor = anchorEl;
    currentOcc = occ;
    anchorEl.classList.add('sel');

    const off = e => { if (!pop.contains(e.target) && e.target !== anchorEl && !anchorEl.contains(e.target)) { closePopover(); document.removeEventListener('pointerdown', off, true); } };
    setTimeout(() => document.addEventListener('pointerdown', off, true), 0);
  }

  /* ---------------- day list popover (month “+N more”) ---------------- */

  function openDayPopover(ymd, anchorEl) {
    closePopover();
    const occs = Store.expand(ymd, ymd);
    const list = U.el('div', { class: 'pop pop-list' });
    list.append(U.el('div', { class: 'pl-head' }, U.fmtDayMed(ymd)));
    for (const o of occs) {
      const c = Store.calById(o.calId);
      const row = U.el('button', { class: 'pl-item' },
        U.el('i', { class: 'pl-dot', style: `background:${c.color}` }),
        U.el('span', null,
          o.start == null ? 'All day' : U.fmtTimeShort(o.start),
          '  ',
          U.el('b', { style: 'font-weight:500' }, o.title)));
      row.addEventListener('click', () => { list.remove(); openEventPopover(o, row); });
      list.append(row);
    }
    document.body.append(list);
    const r = anchorEl.getBoundingClientRect();
    list.style.left = U.clamp(r.left, 8, window.innerWidth - list.offsetWidth - 8) + 'px';
    list.style.top = U.clamp(r.bottom + 4, 8, window.innerHeight - list.offsetHeight - 8) + 'px';
    popEl = list;
    setTimeout(() => document.addEventListener('pointerdown', function off(e) {
      if (!list.contains(e.target)) { list.remove(); document.removeEventListener('pointerdown', off, true); }
    }, true), 0);
  }

  /* ---------------- event editor modal ---------------- */

  const RECIPES = [
    ['none', 'Does not repeat'],
    ['daily', 'Daily'],
    ['weekly', 'Weekly'],
    ['weekdays', 'Every weekday (Mon–Fri)'],
    ['monthly', 'Monthly'],
    ['yearly', 'Yearly'],
    ['custom', 'Custom…']
  ];

  function recipeOf(r, date) {
    if (!r) return 'none';
    const dow = U.BYDAY[U.dowOf(date)];
    if (r.interval === 1 && !r.count && !r.until) {
      if (r.freq === 'D' && !(r.byday && r.byday.length)) return 'daily';
      if (r.freq === 'W' && r.byday && r.byday.length === 1 && r.byday[0] === dow) return 'weekly';
      const WD = ['MO', 'TU', 'WE', 'TH', 'FR'];
      if (r.freq === 'W' && r.byday && r.byday.length === 5 && WD.every(d => r.byday.includes(d))) return 'weekdays';
      if (r.freq === 'M') return 'monthly';
      if (r.freq === 'Y') return 'yearly';
    }
    return 'custom';
  }

  function recipeToRecur(recipe, date) {
    const dow = U.BYDAY[U.dowOf(date)];
    switch (recipe) {
      case 'daily': return { freq: 'D', interval: 1 };
      case 'weekly': return { freq: 'W', interval: 1, byday: [dow] };
      case 'weekdays': return { freq: 'W', interval: 1, byday: ['MO', 'TU', 'WE', 'TH', 'FR'] };
      case 'monthly': return { freq: 'M', interval: 1 };
      case 'yearly': return { freq: 'Y', interval: 1 };
      default: return null;
    }
  }

  function openEventModal(opts = {}) {
    const occ = opts.occ || null;
    const ev = occ ? Store.findEvent(occ.id) : null;
    const st = Store.settings();
    const nowH = U.clamp(Math.ceil((U.nowMin() + 5) / 60) * 60, 0, 23 * 60);
    if (ev && ev.subId && !opts.forceRead) {
      toast('Read-only — this event comes from a subscription');
      return null;
    }

    const v = {
      title: occ ? occ.title : (opts.title || ''),
      location: occ ? occ.location : (opts.location || ''),
      notes: occ ? occ.notes : (opts.notes || ''),
      allDay: occ ? occ.start == null : !!opts.allDay,
      date: occ ? occ.date : (opts.date || Views.anchor()),
      enddate: occ ? (occ.enddate && occ.enddate !== occ.date ? occ.enddate : null)
                   : (opts.enddate && opts.enddate !== opts.date ? opts.enddate : null),
      start: occ ? (occ.start ?? 0) : (opts.start ?? nowH),
      end: occ ? (occ.end ?? (occ.start + 60)) : (opts.end ?? (opts.start ?? nowH) + (st.defaultDur || 60)),
      calId: occ ? occ.calId : (opts.calId || (Store.cals()[0] && Store.cals()[0].id)),
      reminder: occ ? occ.reminder : (opts.reminder ?? null),
      tz: occ ? (occ.ev && occ.ev.tz) : (opts.tz || (ev && ev.tz) || ''),
      recur: (occ && ev && ev.recur) ? JSON.parse(JSON.stringify(ev.recur)) : (opts.recur ? JSON.parse(JSON.stringify(opts.recur)) : null)
    };
    let recipe = recipeOf(v.recur, v.date);
    let custom = v.recur ? JSON.parse(JSON.stringify(v.recur)) : { freq: 'W', interval: 1, byday: [U.BYDAY[U.dowOf(v.date)]] };

    /* --- build form --- */
    const titleIn = U.el('input', { type: 'text', value: v.title, placeholder: 'Add title', autocomplete: 'off' });

    const alldayIn = U.el('input', { type: 'checkbox' });
    alldayIn.checked = v.allDay;

    const dateIn = U.el('input', { type: 'date', value: v.date });
    const enddateIn = U.el('input', { type: 'date', value: v.enddate || v.date });
    const startIn = U.el('input', { type: 'time', step: 300, value: U.toHHMM(v.start % 1440) });
    const endIn = U.el('input', { type: 'time', step: 300, value: U.toHHMM(v.end % 1440) });

    const calSel = U.el('select');
    for (const c of Store.cals()) calSel.append(U.el('option', { value: c.id }, c.name));
    calSel.value = v.calId;
    const calDot = U.el('i', { style: `width:12px;height:12px;border-radius:50%;background:${(Store.calById(v.calId) || {}).color || '#888'}` });

    ensureTzDatalist();
    const tzIn = U.el('input', {
      type: 'text', list: 'solstice-tz-list', placeholder: 'Device timezone',
      autocomplete: 'off', value: v.tz || ''
    });

    const remSel = U.el('select');
    [[null, 'No reminder'], [0, 'At start time'], [5, '5 minutes before'], [10, '10 minutes before'],
     [15, '15 minutes before'], [30, '30 minutes before'], [60, '1 hour before'], [1440, '1 day before']]
      .forEach(([val, label]) => remSel.append(U.el('option', { value: String(val) }, label)));
    remSel.value = String(v.reminder);

    /* multiple reminder offsets (up to 3) when the capability module exists */
    let remOffsets = Array.isArray(occ && occ.ev && occ.ev.reminders) ? occ.ev.reminders.slice() : [];
    const remOffsetsWrap = U.el('div', { class: 'field full' });
    function renderOffsets() {
      remOffsetsWrap.replaceChildren();
      if (!globalThis.ReminderStatus || !ReminderStatus.offsetEditor) return;
      remOffsetsWrap.append(U.el('label', null, 'Extra reminders (optional)'),
        ReminderStatus.offsetEditor(remOffsets, vals => { remOffsets = vals; }));
    }
    renderOffsets();

    const recSel = U.el('select');
    for (const [val, label] of RECIPES) recSel.append(U.el('option', { value: val }, label));
    recSel.value = recipe;

    /* custom recurrence panel */
    const freqSel = U.el('select');
    [['D', 'Day(s)'], ['W', 'Week(s)'], ['M', 'Month(s)'], ['Y', 'Year(s)']].forEach(([k, l]) => freqSel.append(U.el('option', { value: k }, l)));
    freqSel.value = custom.freq;
    const intIn = U.el('input', { type: 'number', min: 1, max: 99, value: custom.interval || 1, style: 'width:70px' });
    const dowBox = U.el('div', { class: 'dow-chips' });
    const endsSel = U.el('select');
    [['never', 'Never'], ['count', 'After'], ['until', 'On date']].forEach(([k, l]) => endsSel.append(U.el('option', { value: k }, l)));
    const countIn = U.el('input', { type: 'number', min: 1, max: 999, value: custom.count || 10, style: 'width:70px' });
    const untilIn = U.el('input', { type: 'date', value: custom.until || U.addDays(U.today(), 90) });
    const customPanel = U.el('div', { class: 'frow c2', style: 'display:none' });

    function renderDowChips() {
      dowBox.innerHTML = '';
      const sel = new Set(custom.byday && custom.byday.length ? custom.byday : [U.BYDAY[U.dowOf(dateIn.value || v.date)]]);
      U.BYDAY.forEach((code, i) => {
        const b = U.el('button', { type: 'button', class: sel.has(code) ? 'on' : '' }, U.DOWS_S[i]);
        b.addEventListener('click', () => {
          if (sel.has(code)) { if (sel.size > 1) sel.delete(code); } else sel.add(code);
          custom.byday = [...sel];
          renderDowChips();
        });
        dowBox.append(b);
      });
      dowBox.style.display = freqSel.value === 'W' ? 'flex' : 'none';
    }

    function syncCustomPanel() {
      customPanel.style.display = recipe === 'custom' ? 'grid' : 'none';
      renderDowChips();
    }
    recSel.addEventListener('change', () => {
      recipe = recSel.value;
      if (recipe === 'custom' && !custom) custom = { freq: 'W', interval: 1, byday: [U.BYDAY[U.dowOf(dateIn.value)]] };
      syncCustomPanel();
    });
    freqSel.addEventListener('change', () => { custom.freq = freqSel.value; renderDowChips(); });

    endsSel.value = custom.count ? 'count' : custom.until ? 'until' : 'never';

    customPanel.append(
      U.el('div', { class: 'field' }, U.el('label', null, 'Repeat every'), U.el('div', { style: 'display:flex;gap:6px;align-items:center' }, intIn, freqSel)),
      U.el('div', { class: 'field' }, U.el('label', null, 'Ends'), U.el('div', null, endsSel)),
      U.el('div', { class: 'field full', style: 'display:flex;gap:10px;align-items:center' },
        endsSel.value === 'count' ? countIn : endsSel.value === 'until' ? untilIn : null),
      U.el('div', { class: 'field full' }, U.el('label', null, 'Repeat on'), dowBox));
    endsSel.addEventListener('change', () => {
      countIn.style.display = endsSel.value === 'count' ? '' : 'none';
      untilIn.style.display = endsSel.value === 'until' ? '' : 'none';
      /* replaceChildren(null) would stringify to a literal "null" text node */
      const endsField = customPanel.children[2];
      endsField.replaceChildren();
      if (endsSel.value === 'count') endsField.append(countIn);
      else if (endsSel.value === 'until') endsField.append(untilIn);
    });
    countIn.style.display = endsSel.value === 'count' ? '' : 'none';
    untilIn.style.display = endsSel.value === 'until' ? '' : 'none';

    function syncAllday() {
      const ad = alldayIn.checked;
      startIn.disabled = ad; endIn.disabled = ad; tzIn.disabled = ad;
      startIn.parentElement.style.opacity = ad ? .45 : 1;
      endIn.parentElement.style.opacity = ad ? .45 : 1;
      tzIn.parentElement.parentElement.style.opacity = ad ? .45 : 1;
    }
    alldayIn.addEventListener('change', syncAllday);
    calSel.addEventListener('change', () => {
      calDot.style.background = (Store.calById(calSel.value) || {}).color || '#888';
    });

    const locIn = U.el('input', { type: 'text', value: v.location, placeholder: 'Add location', autocomplete: 'off' });
    const notesIn = U.el('textarea', { placeholder: 'Add notes', rows: 3 }, v.notes || '');
    notesIn.value = v.notes || '';

    /* scope selector for recurring edits */
    let scopeRow = null;
    if (ev && ev.recur) {
      scopeRow = U.el('div', { class: 'field' });
      const sel = U.el('select');
      sel.append(
        U.el('option', { value: 'this' }, 'This event'),
        U.el('option', { value: 'following' }, 'This and following events'),
        U.el('option', { value: 'all' }, 'All events'));
      sel.value = 'all';
      scopeRow.append(U.el('label', null, 'Apply changes to'), sel);
      scopeRow._sel = sel;
    }

    const body = U.el('div', { class: 'modal-body' },
      U.el('div', { class: 'frow' },
        U.el('div', { class: 'field full' }, U.el('label', null, 'Title'), titleIn)),
      U.el('div', { class: 'frow c2' },
        U.el('div', { class: 'field' }, U.el('label', null, 'Start'), U.el('div', { style: 'display:flex;gap:6px' }, dateIn, startIn)),
        U.el('div', { class: 'field' }, U.el('label', null, 'End'), U.el('div', { style: 'display:flex;gap:6px' }, enddateIn, endIn))),
      U.el('label', { class: 'check-row' }, alldayIn, 'All day'),
      U.el('div', { class: 'frow' },
        U.el('div', { class: 'field full' }, U.el('label', null, 'Timezone'), tzIn)),
      U.el('div', { class: 'frow c3', style: 'margin-top:10px' },
        U.el('div', { class: 'field' }, U.el('label', null, 'Calendar'),
          U.el('div', { style: 'display:flex;gap:8px;align-items:center' }, calSel, calDot)),
        U.el('div', { class: 'field' }, U.el('label', null, 'Reminder'), remSel),
        U.el('div', { class: 'field' }, U.el('label', null, 'Repeat'), recSel)),
      remOffsetsWrap,
      customPanel,
      scopeRow,
      U.el('div', { class: 'frow', style: 'margin-top:4px' },
        U.el('div', { class: 'field full' }, U.el('label', null, 'Location'), locIn),
        U.el('div', { class: 'field full' }, U.el('label', null, 'Notes'), notesIn)));

    const foot = U.el('div', { class: 'modal-foot' });
    if (ev) {
      foot.append(U.el('div', { class: 'left' },
        U.el('button', { class: 'btn danger-text' }, 'Delete')));
      foot.querySelector('.danger-text').addEventListener('click', () => { m.close(); Views.deleteOccurrence(occ); });
    }
    foot.append(
      U.el('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
      U.el('button', { class: 'btn primary' }, ev ? 'Save' : 'Create'));
    const saveBtn = foot.querySelector('.primary');
    saveBtn.addEventListener('click', save);

    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, ev ? 'Edit event' : 'New event')),
      body, foot);
    const m = openModal(content);
    syncAllday();
    syncCustomPanel();
    titleIn.focus();
    titleIn.select();
    titleIn.addEventListener('keydown', e => { if (e.key === 'Enter') save(); });

    function collect() {
      const allDay = alldayIn.checked;
      const date = dateIn.value || v.date;
      let enddate = enddateIn.value || date;
      if (enddate < date) enddate = date;
      const rawTz = tzIn.value.trim();
      const fields = {
        title: titleIn.value.trim() || '(untitled)',
        location: locIn.value.trim(),
        notes: notesIn.value.trim(),
        calId: calSel.value,
        reminder: remSel.value === 'null' ? null : +remSel.value,
        reminders: remOffsets.length ? remOffsets.slice() : undefined,
        tz: allDay ? '' : (rawTz && TZ.isValidZone(rawTz) ? rawTz : ''),
        date, enddate: enddate > date ? enddate : null,
        start: allDay ? null : U.fromHHMM(startIn.value || '09:00'),
        end: allDay ? null : U.fromHHMM(endIn.value || '10:00')
      };
      fields.recur = recipe === 'none' ? null
        : recipe === 'custom' ? {
            freq: freqSel.value,
            interval: Math.max(1, +intIn.value || 1),
            byday: freqSel.value === 'W' ? (custom.byday && custom.byday.length ? custom.byday : [U.BYDAY[U.dowOf(date)]]) : undefined,
            count: endsSel.value === 'count' ? Math.max(1, +countIn.value || 1) : null,
            until: endsSel.value === 'until' ? untilIn.value : null
          }
        : recipeToRecur(recipe, date);
      return fields;
    }

    function save() {
      const f = collect();
      m.close();
      if (!ev) {
        Store.addEvent(f);
        Views.goTo(f.date);
        toast(`Created “${f.title}”`, { label: 'Undo', onClick: () => Store.undo() });
        return;
      }
      if (!ev.recur) {
        Store.replaceEvent({ ...ev, ...f });
        toast('Event updated');
        return;
      }
      const scope = scopeRow ? scopeRow._sel.value : 'all';
      const recurChanged = JSON.stringify(f.recur || null) !== JSON.stringify(ev.recur || null);
      if (scope === 'this') {
        if (recurChanged) {
          // turn this occurrence into a standalone event
          Store.tx('Occurrence edited', () => {
            if (!ev.exdates.includes(occ.baseDate)) ev.exdates.push(occ.baseDate);
            Store.events().push(Store.normalize({ ...f, id: U.uid(), uid: U.uid(), exdates: [], overrides: {}, created: Date.now() }));
          });
        } else {
          Store.addOverride(ev.id, occ.baseDate, {
            date: f.date, start: f.start, end: f.end,
            title: f.title, location: f.location, notes: f.notes, reminder: f.reminder,
            ...(f.enddate && f.enddate !== f.date ? { enddate: f.enddate } : {})
          });
        }
        toast('Occurrence updated');
      } else if (scope === 'following') {
        const tail = Store.splitAt(ev.id, occ.baseDate);
        if (tail) Store.replaceEvent({ ...tail, ...f, exdates: [], overrides: {} });
        toast('Series updated from here');
      } else {
        // all: apply everything; shift anchor only when pattern stays valid
        const patch = { ...f };
        const dowOK = !(ev.recur.freq === 'W' && ev.recur.byday && ev.recur.byday.length) ||
          !f.recur || f.recur.freq !== 'W' || !(f.recur.byday && f.recur.byday.length) ||
          f.recur.byday.includes(U.BYDAY[U.dowOf(f.date)]);
        if (!dowOK) { patch.date = ev.date; patch.enddate = ev.enddate; }
        Store.replaceEvent({ ...ev, ...patch, exdates: ev.exdates, overrides: ev.overrides });
        toast('Series updated');
      }
    }
  }

  /* ---------------- calendar editor ---------------- */

  function openCalModal(cal) {
    if (cal && (cal.readOnly || cal.system)) return;
    const nameIn = U.el('input', { type: 'text', value: cal ? cal.name : '', placeholder: 'Calendar name', autocomplete: 'off' });
    let color = cal ? cal.color : Store.COLORS[Math.floor(Math.random() * Store.COLORS.length)].h;
    const swatches = U.el('div', { class: 'swatches' });
    for (const c of Store.COLORS) {
      const b = U.el('button', {
        type: 'button', title: c.n,
        style: `background:${c.h};${color === c.h ? 'outline:3px solid var(--accent);outline-offset:2px' : ''}`
      });
      b.addEventListener('click', () => {
        color = c.h;
        swatches.querySelectorAll('button').forEach(x => x.style.outline = 'none');
        b.style.outline = '3px solid var(--accent)';
        b.style.outlineOffset = '2px';
      });
      swatches.append(b);
    }
    const body = U.el('div', { class: 'modal-body' },
      U.el('div', { class: 'frow' },
        U.el('div', { class: 'field full' }, U.el('label', null, 'Name'), nameIn),
        U.el('div', { class: 'field full' }, U.el('label', null, 'Color'), swatches)));
    const canDelete = !!cal && Store.cals().filter(c => !c.readOnly && !c.system).length > 1;
    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, cal ? 'Edit calendar' : 'New calendar')),
      body,
      U.el('div', { class: 'modal-foot' },
        canDelete ? U.el('div', { class: 'left' }, U.el('button', { class: 'btn danger-text' }, 'Delete…')) : null,
        U.el('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        U.el('button', { class: 'btn primary' }, 'Save')));
    const m = openModal(content, { small: true });
    content.querySelector('.primary').addEventListener('click', () => {
      const name = nameIn.value.trim() || 'Untitled';
      if (cal) Store.updateCal(cal.id, { name, color });
      else Store.addCal(name, color);
      m.close();
    });
    const del = content.querySelector('.danger-text');
    if (del) del.addEventListener('click', () => {
      m.close();
      const n = Store.events().filter(e => e.calId === cal.id).length;
      confirmModal({
        title: 'Delete calendar',
        body: `Delete “${cal.name}”${n ? ` and its ${n} event${n === 1 ? '' : 's'}` : ''}? This can be undone.`,
        confirmLabel: 'Delete', danger: true,
        onConfirm: () => { Store.deleteCal(cal.id); toast('Calendar deleted', { label: 'Undo', onClick: () => Store.undo() }); }
      });
    });
    nameIn.focus();
  }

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

    let pendingConfirm = null;
    const askInline = (afterEl, text, confirmLabel, onConfirm) => {
      if (pendingConfirm) pendingConfirm.remove();
      const rowEl = U.el('div', { class: 'confirm-inline', role: 'group', 'aria-label': 'Confirm action' },
        U.el('span', { class: 'confirm-inline-text' }, text),
        U.el('button', { class: 'btn primary', type: 'button' }, confirmLabel),
        U.el('button', { class: 'btn', type: 'button' }, 'Cancel'));
      const btns = rowEl.querySelectorAll('button');
      btns[0].addEventListener('click', () => { rowEl.remove(); pendingConfirm = null; onConfirm(); });
      btns[1].addEventListener('click', () => { rowEl.remove(); pendingConfirm = null; });
      afterEl.insertAdjacentElement('afterend', rowEl);
      pendingConfirm = rowEl;
      btns[0].focus();
    };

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

    /* holiday locales — explicit selection, never an assumed default */
    const holidaySel = U.el('div', { class: 'set-row-loc', role: 'group', 'aria-label': 'Holiday calendars' });
    function renderHolidayLocales() {
      holidaySel.replaceChildren();
      const cur = new Set(s.holidayLocales && s.holidayLocales.length ? s.holidayLocales : ['us']);
      const list = (globalThis.Holidays && Holidays.locales) ? Holidays.locales() : [{ id: 'us', name: 'United States' }];
      for (const loc of list) {
        const lbl = U.el('label', { class: 'check-row' });
        const cb = U.el('input', { type: 'checkbox' });
        cb.checked = cur.has(loc.id);
        cb.addEventListener('change', () => {
          if (cb.checked) cur.add(loc.id); else cur.delete(loc.id);
          if (!cur.size) { cur.add('us'); }
          Store.setSetting('holidayLocales', [...cur]);
        });
        lbl.append(cb, `${loc.name}`);
        if (loc.note) lbl.title = loc.note;
        holidaySel.append(lbl);
      }
    }
    renderHolidayLocales();

    const hourRange = U.el('input', { type: 'range', min: 28, max: 88, step: 4, value: s.hourH || 48 });
    hourRange.addEventListener('change', () => Store.setSetting('hourH', +hourRange.value));

    const notifBtn = U.el('button', { class: 'btn' }, 'Enable browser notifications');
    notifBtn.addEventListener('click', async () => {
      if (!('Notification' in window)) return toast('Notifications not supported here');
      const p = await Notification.requestPermission();
      toast(p === 'granted' ? 'Notifications enabled' : 'Notifications blocked');
      renderRemInfo();
    });
    /* honest capability disclosure — what reminders can and cannot do */
    const remInfo = U.el('div', { class: 'rem-info' });
    function renderRemInfo() {
      remInfo.replaceChildren();
      if (!globalThis.ReminderStatus || !ReminderStatus.explainLines) return;
      for (const line of ReminderStatus.explainLines()) {
        remInfo.append(U.el('p', null, line));
      }
    }
    renderRemInfo();

    /* AI quick-add (OpenRouter) */
    /* AI quick-add — Local by default; cloud providers are opt-in */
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
    aiModeSel.addEventListener('change', () => { AI.setMode(aiModeSel.value); syncAiUi(); toast(aiModeSel.value === 'local' ? 'Local mode — fully offline' : `${aiModeSel.value} enabled`); });
    const saveAiKey = () => {
      AI.setKey(aiModeSel.value, aiKeyIn.value);
      toast(AI.isEnabled() ? `Cloud AI enabled (${AI.viaLabel()})` : (aiKeyIn.value ? 'Key saved — pick this provider to use it' : 'Local mode — fully offline'));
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
        if (Number.isFinite(v) && v >= minV) { Store.setSetting(key, v); toast('Planning setting saved'); }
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
      toast('Backup downloaded');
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
            askInline(actions, `Replace current data with this backup (${data.events.length} events${data.routines ? ', ' + data.routines.length + ' routines' : ''})?`, 'Restore', () => {
                const previous = {
                  ...Store.getData(),
                  routines: Routines.listRoutines()
                };
                Store.replaceData(data);
                Routines.replaceRoutines(Array.isArray(data.routines) ? data.routines : []);
                try { Routines.materializeAll(U.today()); } catch (e) { /* next boot retries */ }
                globalThis.App.applyTheme();
                toast('Backup restored', {
                  label: 'Undo',
                  onClick: () => {
                    Store.replaceData(previous);
                    Routines.replaceRoutines(previous.routines);
                    globalThis.App.applyTheme();
                    toast('Restore undone');
                  }
                });
            });
          } catch (e) { toast('That file is not a valid backup'); }
        };
        r.readAsText(f);
      });
      inp.click();
    });
    bClear.addEventListener('click', () => {
      const n = Store.events().length;
      askInline(actions, `Permanently delete all ${n} event${n === 1 ? '' : 's'}? Calendars and settings are kept. You can undo.`, 'Delete all', () => {
          Store.tx('All events deleted', () => { Store.events().length = 0; });
          toast('All events deleted', { label: 'Undo', onClick: () => Store.undo() });
      });
    });

    const tzOpts = [['', 'Auto (device)']].concat(
      (typeof TZ !== 'undefined' && TZ.COMMON_ZONES ? TZ.COMMON_ZONES : []).map(z => [z, z]));
    const tzDisplaySel = mkSel(tzOpts, s.displayTz || '', v => Store.setSetting('displayTz', v));
    const secTzOpts = [['', 'None']].concat(
      (typeof TZ !== 'undefined' && TZ.COMMON_ZONES ? TZ.COMMON_ZONES : []).map(z => [z, z]));
    const tzSecSel = mkSel(secTzOpts, s.secondaryTz || '', v => Store.setSetting('secondaryTz', v));

    const subBtn = U.el('button', { class: 'btn' }, 'Manage…');
    subBtn.addEventListener('click', () => { closeTop(); openSubManager(); });
    const syncBtn = U.el('button', { class: 'btn' }, 'Manage…');
    syncBtn.addEventListener('click', () => { closeTop(); openSyncManager(); });
    const syncSel = mkSel([['0', 'Off'], ['15', 'Every 15 min'], ['60', 'Hourly'], ['360', 'Every 6 h']],
      Store.settings().syncIntervalMin || 0, v => Store.setSetting('syncIntervalMin', +v));
    const routinesBtn = U.el('button', { class: 'btn' }, 'Manage…');
    routinesBtn.addEventListener('click', () => { closeTop(); openRoutineManager(); });
    const calBtn = U.el('button', { class: 'btn' }, 'View…');
    calBtn.addEventListener('click', () => { closeTop(); openCalibration(); });
    const healthBtn = U.el('button', { class: 'btn' }, 'View…');
    healthBtn.addEventListener('click', () => { closeTop(); openDataHealth(); });

    /* product surfaces: Inbox, Projects, Weekly Review */
    const inboxBtn = U.el('button', { class: 'btn' }, 'Open…');
    inboxBtn.addEventListener('click', () => {
      closeTop();
      if (globalThis.InboxUI) InboxUI.open();
    });
    const projectsBtn = U.el('button', { class: 'btn' }, 'Open…');
    projectsBtn.addEventListener('click', () => {
      closeTop();
      if (globalThis.ProjectsUI) ProjectsUI.open();
    });
    const weeklyBtn = U.el('button', { class: 'btn' }, 'Open…');
    weeklyBtn.addEventListener('click', () => {
      closeTop();
      if (globalThis.WeeklyReview) WeeklyReview.open();
    });

    /* Account & sync — hidden entirely where no deployment configures accounts,
       so the local-first, no-account experience is untouched. Sync carries the
       same backup shape Export/Import uses, so there is one restore path. */
    const accountWrap = U.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end' });
    const accountRow = row('Account & sync', accountWrap, 'Optional');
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
        renderAccount(); toast('Saved to your account'); return;
      }
      if (result.status === 'conflict') {
        // The server refused because this device's revision is stale — another
        // device saved first. Never overwrite a copy we have not seen without
        // asking, and never assume the remote is still what it was.
        accountRemote = { revision: Number.isInteger(result.remoteRevision) ? result.remoteRevision : accountRemote.revision, updatedAt: result.remoteUpdatedAt };
        const when = result.remoteUpdatedAt ? new Date(result.remoteUpdatedAt).toLocaleString() : 'an unknown time';
        askInline(accountRow, `This account was last saved at ${when}. Overwrite it with this device's calendar?`, 'Overwrite', () => { void saveToAccount(true); });
        return;
      }
      toast(result.message || 'Sync failed');
    };

    const restoreFromAccount = async () => {
      const result = await Account.pull();
      if (result.status === 'empty') { toast('Nothing saved to this account yet'); return; }
      if (result.status !== 'ok') { toast(result.message || 'Sync failed'); return; }
      askInline(accountRow, `Replace current data with your account's copy (${result.data.events.length} events)?`, 'Restore', () => {
          Store.replaceData(result.data);
          globalThis.App.applyTheme();
          accountRemote = { revision: Number.isInteger(result.revision) ? result.revision : accountRemote.revision, updatedAt: result.updatedAt };
          renderAccount();
          toast('Restored from your account', { label: 'Undo', onClick: () => Store.undo() });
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
          toast('Signed out — your calendar stays on this device');
        }),
        accountBtn('Delete copy', () => askInline(accountRow, 'This device keeps its calendar. Remove the stored copy?', 'Delete', async () => {
            const res = await Account.deleteRemote(accountRemote.revision);
            if (res.status === 'conflict') { accountRemote = { revision: res.remoteRevision, updatedAt: null }; renderAccount(); toast(res.message || 'Another device changed this account'); return; }
            accountRemote = { revision: 0, updatedAt: null }; renderAccount(); toast('Removed from your account');
        }))
      );
    }

    void (async () => {
      const outcome = Account.consumeSignInOutcome();
      accountState = await Account.fetchAccount();
      if (accountState.user) accountRemote = (await Account.fetchRemoteState()) || { revision: 0, updatedAt: null };
      renderAccount();
      if (outcome) toast(outcome);
    })();

    /* Holidays: one row — the on/off toggle plus the explicit locale
       selection (never an assumed default). */
    const holidayRow = U.el('div', { class: 'set-row-hol' },
      U.el('label', { class: 'check-row' }, hol, 'Show holiday calendar'),
      holidaySel);

    /* engine-tuning controls most users never need: one disclosure,
       same capabilities, less surface (progressive disclosure). */
    const advanced = U.el('details', { class: 'set-advanced' });
    advanced.append(U.el('summary', null, 'Advanced'),
      row('Planning: cap / break after / break', planWrap,
        'Daily cap · rest after · rest length (0 = unlimited)'),
      row('Time-grid zoom', hourRange),
      row('Secondary axis', tzSecSel),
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
          'On-device only');
      })());

/* §29 automatic repair autonomy selector */
    const autonomySel = mkSel(
      [['manual', 'Recommend only — I review first'],
        ['assisted', 'Propose and ask me (default)'],
        ['automatic', 'Fix automatically, I can undo']],
      s.repairAutonomy,
      v => { Store.setSetting('repairAutonomy', v); UI.toast('Plan-repair behaviour saved'); });

    const body = U.el('div', { class: 'modal-body' },
      row('Theme', themeSel),
      row('Week starts on', weekSel),
      row('Holidays', holidayRow, Holidays.summaryLine ? Holidays.summaryLine(s.holidayLocales || ['us']) : 'Optional read-only calendar'),
      row('24-hour time', U.el('label', { class: 'check-row' }, t24, '')),
      row('Default event duration', durSel),
      row('Reminders', U.el('div', { class: 'set-row-rem' }, notifBtn, remInfo)),
      row('AI quick-add', aiWrap, discEl),
      row('How Solstice repairs your plan', autonomySel),
      row('Display timezone', tzDisplaySel, 'Show events in this zone'),
      row('Calendar sync', U.el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:flex-end' }, syncBtn, syncSel),
        'Off until connected'),
      row('Data health', healthBtn),
      row('Inbox', inboxBtn),
      row('Projects', projectsBtn),
      row('Weekly review', weeklyBtn),
      row('Routines', routinesBtn),
      row('Calibration', calBtn),
      row('Subscriptions', subBtn),
      accountRow,
      advanced,
      actions);

    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, 'Settings')),
      body,
      U.el('div', { class: 'modal-foot' }, U.el('button', { class: 'btn primary', onclick: () => m.close() }, 'Done')));
    const m = openModal(content);
  }

  /* ---------------- help ---------------- */

  const SHORTCUTS = [
    ['N', 'New event'], ['Q', 'Quick add (focus)'], ['/', 'Search'], ['T', 'Go to today'],
    ['P', 'Plan my day'], ['Shift+P', 'Plan my week'], ['S', 'Schedule simulator'],
    ['D / 1', 'Day view'], ['W / 2', 'Week view'], ['M / 3', 'Month view'], ['Y / 4', 'Year view'], ['A / 5', 'Agenda view'],
    ['← / →', 'Previous / next period'], ['↑ / ↓', 'Back / forward one day'], ['J / K', 'Same as ← / →'],
    ['Ctrl+Z', 'Undo'], ['Ctrl+Shift+Z', 'Redo'], ['+ / −', 'Zoom time grid'],
    ['Esc', 'Close / cancel'], ['?', 'This help']
  ];

  function openHelp() {
    const grid = U.el('div', { class: 'kbd-grid' });
    for (const [k, d] of SHORTCUTS) grid.append(U.el('div', { class: 'kbd-row' }, U.el('span', null, d), U.el('kbd', null, k)));
    const tips = U.el('div', { style: 'margin-top:14px;font-size:12.5px;color:var(--text-dim);line-height:1.6' },
      U.el('b', null, 'Drag & drop: '), 'drag empty grid to create · drag events to move or resize · drop a .ics file anywhere to import.');
    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, 'Keyboard shortcuts')),
      U.el('div', { class: 'modal-body' }, grid, tips),
      U.el('div', { class: 'modal-foot' }, U.el('button', { class: 'btn primary', onclick: () => m.close() }, 'Close')));
    const m = openModal(content, { small: true });
  }

  /* ---------------- sidebar ---------------- */

  let miniYm = null, lastAnchorMonth = null;

  function renderSidebar() {
    renderMinical();
    renderCalList();
    renderUpcoming();
    if (globalThis["TaskUI"]) TaskUI.render();
    const tgl = U.$('#btn-tasks');
    if (tgl) tgl.style.display = Store.settings().tasks === false ? 'none' : '';
  }

  function renderMinical() {
    const host = U.$('#minical');
    if (!host) return;
    const anchorYm = Views.anchor().slice(0, 7);
    if (anchorYm !== lastAnchorMonth) { miniYm = null; lastAnchorMonth = anchorYm; }
    const ym = miniYm || anchorYm;
    const [y, m] = ym.split('-').map(Number);
    const first = U.startOfWeek(`${ym}-01`, Store.settings().weekStart);
    const rows = Math.ceil((U.diffDays(first, `${ym}-01`) + new Date(y, m, 0).getDate()) / 7);
    const occs = Store.expand(U.addDays(first, -7), U.addDays(first, rows * 7 + 7));
    const dotMap = new Map();
    for (const o of occs) {
      let d = o.date; const end = o.enddate || o.date; let guard = 0;
      while (d <= end && guard++ < 62) {
        const c = Store.calById(o.calId);
        if (!dotMap.has(d)) dotMap.set(d, []);
        if (dotMap.get(d).length < 3) dotMap.get(d).push(c.color);
        d = U.addDays(d, 1);
      }
    }
    host.innerHTML = '';
    host.append(Views.miniMonth(ym, {
      selected: Views.anchor(), today: U.today(), dotMap,
      onPick: d => { miniYm = null; Views.goTo(d); },
      onTitle: dir => { miniYm = U.addMonths(`${ym}-01`, dir).slice(0, 7); renderMinical(); }
    }));
  }

  function renderCalList() {
    const host = U.$('#cal-list');
    if (!host) return;
    host.innerHTML = '';
    for (const c of Store.allCals()) {
      const isHol = c.id === 'holidays';
      const isTask = c.id === 'tasks';
      const row = U.el('li', { class: 'cal-row' + (c.visible ? ' on' : ''), 'data-cal-id': (isHol || isTask) ? null : c.id });
      row.style.setProperty('--cc', c.color);
      const dot = U.el('button', { class: 'cal-dot', title: c.visible ? 'Hide' : 'Show', 'aria-label': `Toggle ${c.name}` });
      dot.addEventListener('click', e => { e.stopPropagation(); Store.setCalVisible(c.id, !c.visible); });
      const name = U.el('span', { class: 'cal-name' }, c.name);
      row.append(dot, name);
      row.addEventListener('click', () => Store.setCalVisible(c.id, !c.visible));
      if (!isHol && !isTask && !c.readOnly && !c.system) {
        const canDelete = Store.cals().filter(x => !x.readOnly && !x.system).length > 1;
        const editBtn = U.el('button', { title: 'Edit' }, iconSvg('pencil'));
        const deleteBtn = canDelete ? U.el('button', { title: 'Delete' }, iconSvg('trash')) : null;
        const actions = U.el('div', { class: 'cal-actions' }, editBtn, deleteBtn);
        editBtn.addEventListener('click', e => { e.stopPropagation(); openCalModal(c); });
        if (deleteBtn) deleteBtn.addEventListener('click', e => {
          e.stopPropagation();
          const n = Store.events().filter(e2 => e2.calId === c.id).length;
          confirmModal({
            title: 'Delete calendar',
            body: `Delete “${c.name}”${n ? ` and its ${n} event${n === 1 ? '' : 's'}` : ''}?`,
            confirmLabel: 'Delete', danger: true,
            onConfirm: () => { Store.deleteCal(c.id); toast('Calendar deleted', { label: 'Undo', onClick: () => Store.undo() }); }
          });
        });
        row.append(actions);
      }
      host.append(row);
    }
  }

  function renderUpcoming() {
    const host = U.$('#upcoming');
    if (!host) return;
    const t = U.today();
    const now = U.nowMin();
    const occs = Store.expand(t, U.addDays(t, 10))
      .filter(o => !o.isHoliday)
      .filter(o => o.date > t || o.start == null || o.end == null || o.end > now)
      .slice(0, 5);
    host.innerHTML = '';
    if (!occs.length) {
      host.append(U.el('div', { style: 'font-size:12.5px;color:var(--text-faint);padding:2px 8px' }, 'Nothing scheduled'));
      return;
    }
    const tmr = U.addDays(t, 1);
    for (const o of occs) {
      const c = Store.calById(o.calId);
      const when = o.date === t ? 'Today' : o.date === tmr ? 'Tomorrow' : U.fmtDayShort(o.date);
      const time = o.start == null ? '' : U.fmtTimeShort(o.start);
      const row = U.el('button', {
        style: 'display:flex;gap:9px;align-items:center;width:100%;text-align:left;padding:5px 8px;border-radius:8px;font-size:12.5px'
      },
        U.el('span', { style: 'flex:none;width:66px;color:var(--text-dim)' }, when + (time ? ` ${time}` : '')),
        U.el('i', { style: `flex:none;width:9px;height:9px;border-radius:3px;background:${c.color}` }),
        U.el('span', { style: 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, o.title));
      row.addEventListener('click', () => { Views.goTo(o.date); Views.flash(o.key); });
      row.addEventListener('mouseenter', () => row.style.background = 'var(--surface-2)');
      row.addEventListener('mouseleave', () => row.style.background = '');
      host.append(row);
    }
  }

  /* ---------------- quick add ---------------- */

  function initQuickAdd() {
    const input = U.$('#qa-input');
    const prev = U.$('#qa-preview');
    if (!input) return;
    const ctx = () => ({ today: U.today(), nowMin: U.nowMin(), defaultDur: Store.settings().defaultDur });
    let aiGen = 0;
    let aiTimer = null;

     /* local NLP gives the instant preview; when an OpenRouter key is
        configured the AI layer refines it asynchronously (stale results
        are discarded via generation counter) */
    function aiEnhance(txt, gen) {
      clearTimeout(aiTimer);
      if (!AI.isEnabled()) return;
      aiTimer = setTimeout(async () => {
        try { await AI._probeLocalKey(); } catch (e) { /* noop */ }
        if (!AI.isEnabled() || gen !== aiGen || input.value.trim() !== txt) return;
        try {
          const p = await AI.parseEvent(txt, ctx());
          if (gen !== aiGen || input.value.trim() !== txt) return;
          p.srcText = txt;
          prev.__parse = p;
          prev.innerHTML = `<span class="qa-sum">${U.escapeHtml(p.summary)} <span class="qa-via">via ${U.escapeHtml(p.via || 'cloud')}</span></span><kbd>↵ add</kbd>`;
        } catch (e) { /* silent — local preview already shown */ }
      }, 350);
    }

    function render(txt) {
      const p = NLP.parse(txt, ctx());
      prev.hidden = false;
      prev.innerHTML = `<span class="qa-sum">${U.escapeHtml(p.summary)}</span><kbd>↵ add</kbd>`;
      prev.__parse = p;
      aiEnhance(txt, ++aiGen);
    }

    /* Determine if the local NLP parse is "confident" enough to use directly.
       Confident = has a title AND (has a specific date OR a specific time) */
    function isConfident(p) {
      if (!p || !p.title) return false;
      if (p.title === p.srcText || p.title === '') return false;
      /* If we have both time and date, or a recurrence, we're confident */
      if (p.start != null && p.date) return true;
      if (p.recur) return true;
      /* All-day with a date is reasonably confident */
      if (p.allDay && p.date) return true;
      return false;
    }

    /* Date words alone can make NLP classify a question/command as a
       confident all-day event. Keep command-shaped input on the intent path
       so queries such as "What am I doing tomorrow?" never create data. */
    function looksLikeIntentRequest(txt) {
      return /^(?:what\b|when\b|where\b|am\s+i\b|can\s+i\b|show\b|find\b|move\b|change\b|reschedule\b|shift\b|cancel\b|delete\b|remove\b|plan\b|schedule\s+my\b)/i.test(txt.trim());
    }

    /* When Enter is pressed: local-first. If local NLP is confident, use it.
       Otherwise, if cloud AI is enabled and not a task/routine prefix,
       classify intent and show proposals for review before committing. */
    async function handleSubmit(txt) {
      txt = txt.trim();
      if (!txt) return;

      /* Task / todo / routine paths are handled separately (offline) */
      if (/^(task|todo)\s+/i.test(txt)) { createFromTaskInput(txt); return; }
      if (NLP.parseRoutineIntent(txt)) { createFromRoutineInput(txt); return; }

      const localParse = NLP.parse(txt, ctx());

      /* Local-first direct commit is only for event-shaped input. */
      if (isConfident(localParse) && !looksLikeIntentRequest(txt)) {
        commitEvent(localParse);
        return;
      }

      /* Not confident — try cloud AI classification if enabled */
      if (!AI.isEnabled()) {
        /* Cloud not enabled — show the local parse in the event modal
           so the user can still fine-tune before committing */
        openEventModal({
          title: localParse.title, date: localParse.date, enddate: localParse.enddate,
          start: localParse.allDay ? null : localParse.start, end: localParse.allDay ? null : localParse.end,
          allDay: localParse.allDay, recur: localParse.recur, location: localParse.location, notes: localParse.notes,
          calId: localParse.calId
        });
        return;
      }

      /* Cloud AI path: classify intent, then specialize */
      prev.hidden = false;
      prev.innerHTML = '<span class="qa-sum">Classifying…</span>';

      try {
        await AI._probeLocalKey();
        if (!AI.isEnabled()) {
          openEventModal({
            title: localParse.title, date: localParse.date, enddate: localParse.enddate,
            start: localParse.allDay ? null : localParse.start, end: localParse.allDay ? null : localParse.end,
            allDay: localParse.allDay, recur: localParse.recur, location: localParse.location, notes: localParse.notes,
            calId: localParse.calId
          });
          return;
        }

        const classification = await Intent.classifyIntent(txt, ctx());
        if (!classification || classification.confidence < Intent.CONFIDENCE_THRESH || classification.intent === 'other') {
          /* Too uncertain — fall back to local parse in event modal */
          prev.hidden = true;
          openEventModal({
            title: localParse.title, date: localParse.date, enddate: localParse.enddate,
            start: localParse.allDay ? null : localParse.start, end: localParse.allDay ? null : localParse.end,
            allDay: localParse.allDay, recur: localParse.recur, location: localParse.location, notes: localParse.notes,
            calId: localParse.calId
          });
          return;
        }

        /* Use the AI-enhanced parser for the classified intent, then specialize */
        let parse = localParse;
        if (classification.intent === 'create-event' || classification.intent === 'recurring-event' || classification.intent === 'update-event') {
          parse = await AI.parseEvent(txt, ctx());
        } else if (classification.intent === 'create-task') {
          parse = await AI.parseTask(txt, ctx());
        }

        const result = Intent.specialize(classification.intent, parse, ctx(), txt);
        const hasChanges = !!(result && Array.isArray(result.changes) && result.changes.length);
        const hasNotes = !!(result && Array.isArray(result.notes) && result.notes.length);
        if (!result || (!hasChanges && !hasNotes)) {
          /* No actionable proposal or answer — fall back to local editing. */
          prev.hidden = true;
          openEventModal({
            title: localParse.title, date: localParse.date, enddate: localParse.enddate,
            start: localParse.allDay ? null : localParse.start, end: localParse.allDay ? null : localParse.end,
            allDay: localParse.allDay, recur: localParse.recur, location: localParse.location, notes: localParse.notes,
            calId: localParse.calId
          });
          return;
        }

        /* Show proposals and read-only answers through the same safe modal. */
        prev.hidden = true;
        input.value = '';
        aiGen++; clearTimeout(aiTimer);

        const titles = {
          'create-task': 'Task proposal',
          'update-event': 'Edit proposal',
          'delete-event': 'Delete proposal',
          'find-time': 'Find time',
          'reschedule': 'Reschedule proposal',
          'query-calendar': 'Calendar answer',
          'availability': 'Availability',
          'plan-work': 'Planning'
        };
        const title = titles[classification.intent] || 'Event proposal';

        TaskUI.openProposalModal(
          title + ' (via ' + AI.viaLabel() + ')',
          result.changes || [],
          result.notes || []
        );

        /* Record ground truth telemetry — if user applies, it was correct */
        // Handled in the proposal modal's apply callback below
      } catch (e) {
        prev.hidden = true;
        /* On any cloud AI failure, fall back to local */
        openEventModal({
          title: localParse.title, date: localParse.date, enddate: localParse.enddate,
          start: localParse.allDay ? null : localParse.start, end: localParse.allDay ? null : localParse.end,
          allDay: localParse.allDay, recur: localParse.recur, location: localParse.location, notes: localParse.notes,
          calId: localParse.calId
        });
      }
    }

    function commitEvent(p) {
      const ev = Store.addEvent({
        calId: p.calId || (Store.cals()[0] && Store.cals()[0].id),
        title: p.title, date: p.date, enddate: p.enddate,
        start: p.allDay ? null : p.start, end: p.allDay ? null : p.end,
        recur: p.recur, location: p.location, notes: p.notes, tz: p.tz
      });
      Views.goTo(ev.date);
      toast(`Added "${ev.title}"`, {
        label: 'Edit',
        onClick: () => UI.openEventModal({ occ: Store.occurrenceOf(ev.id, ev.date) })
      });
      input.value = '';
      prev.hidden = true;
      aiGen++; clearTimeout(aiTimer);
     }

    /* "task …" / "todo …" → first-class task instead of an event */
    function createFromTaskInput(txt) {
      const rest = txt.replace(/^(task|todo)\s+/i, '');
      const base = prev.__parse && prev.__parse.task && prev.__parse.srcText === txt
        ? prev.__parse : { title: rest };
      if (!base.title) return;
      const t = Store.addTask({
        title: base.title, project: base.project || '',
        deadline: base.deadline || null,
        estimatedDuration: base.estimatedDuration || 60,
        priority: base.priority || 'med',
        splittable: base.splittable !== false,
        minimumBlock: base.minimumBlock,
        maximumBlock: base.maximumBlock,
        energyLevel: base.energyLevel || 'medium',
        notes: base.notes || ''
      });
      let scheduled = 0;
      if (t.schedulingMode === 'auto') {
        Store.scheduleTasks([t.id]);
        scheduled = (Store.findTask(t.id).blocks || []).length;
      }
      input.value = ''; prev.hidden = true; aiGen++; clearTimeout(aiTimer);
      if (scheduled) Views.goTo(Store.findTask(t.id).blocks[0].date);
      toast(`Task added${scheduled ? ` · ${scheduled} block${scheduled > 1 ? 's' : ''}` : ''}`, {
        label: 'Edit', onClick: () => globalThis["TaskUI"] && TaskUI.openTaskModal({ task: Store.findTask(t.id) })
      });
    }

    input.addEventListener('input', () => {
      const txt = input.value.trim();
      if (!txt) { prev.hidden = true; aiGen++; clearTimeout(aiTimer); return; }
      if (/^(task|todo)\s+/i.test(txt)) { renderTaskPreview(txt); return; }
      if (NLP.parseRoutineIntent(txt)) { renderRoutinePreview(txt); return; }
      render(txt);
    });

    /* assistant: natural-language requests → reviewed changes */
    async function askAssistant() {
      const txt = input.value.trim();
      if (!txt) return;
      prev.hidden = false;
      prev.innerHTML = '<span class="qa-sum">Thinking…</span>';
      try {
        const r = await globalThis["Assistant"].ask(txt, ctx());
        input.value = ''; prev.hidden = true; aiGen++; clearTimeout(aiTimer);
        if (globalThis["TaskUI"]) TaskUI.openProposalModal('Assistant · ' + r.command, r.changes, r.notes);
      } catch (err) {
        prev.hidden = true;
        toast(err && /cloud mode|no key/.test(err.message)
          ? 'Assistant needs a cloud provider — enable it in Settings'
          : 'Could not interpret that request');
      }
    }

    /* task-mode preview: local baseline, AI-refined when enabled */
    function renderTaskPreview(txt) {
      const rest = txt.replace(/^(task|todo)\s+/i, '');
      // offline rule-based parsing — no AI needed
      const fields = NLP.parseTaskFields(rest, ctx());
      const p = {
        task: true, srcText: txt, ok: !!fields.title,
        title: fields.title,
        project: fields.project || '',
        deadline: fields.deadline || null,
        estimatedDuration: fields.estimatedDuration,
        priority: fields.priority,
        energyLevel: fields.energyLevel,
        splittable: fields.splittable,
        minimumBlock: fields.minimumBlock,
        maximumBlock: fields.maximumBlock,
        summary: taskSummary(fields)
      };
      prev.hidden = false;
      prev.innerHTML = `<span class="qa-sum">${U.escapeHtml(p.summary)}</span><kbd>↵ add</kbd>`;
      prev.__parse = p;
      aiEnhanceTask(txt, ++aiGen);
      function aiEnhanceTask(t2, gen) {
        clearTimeout(aiTimer);
        if (!AI.isEnabled()) return;
        aiTimer = setTimeout(async () => {
          try { await AI._probeLocalKey(); } catch (e) { /* noop */ }
          if (!AI.isEnabled() || gen !== aiGen || input.value.trim() !== t2) return;
          try {
            const q = await AI.parseTask(rest, ctx());
            if (gen !== aiGen || input.value.trim() !== t2) return;
            q.task = true; q.srcText = t2;
            prev.__parse = { ...p, ...q };
            prev.innerHTML = `<span class="qa-sum">Task · ${U.escapeHtml(q.title)}</span><kbd>↵ add</kbd>`;
          } catch (e) { /* silent */ }
        }, 350);
      }
    }

    function taskSummary(f) {
      const bits = ['Task · ' + f.title];
      if (f.deadline) bits.push('due ' + U.fmtDayShort(f.deadline));
      if (f.estimatedDuration !== 60) bits.push(f.estimatedDuration + 'm');
      else bits.push('60m');
      if (f.priority !== 'med') bits.push(f.priority);
      if (f.project) bits.push('@' + f.project);
      return bits.join(' · ');
    }
    function renderRoutinePreview(txt) {
      const r = NLP.parseRoutineIntent(txt);
      prev.hidden = false;
      prev.__parse = { routine: true, ok: !!r, srcText: txt };
      prev.innerHTML = r
        ? '<span class="qa-sum">Routine · ' + U.escapeHtml(r.title) + ' — ' + r.frequency + '×/' + r.period + (r.durationMin ? ' · ' + r.durationMin + ' min' : '') + '</span><kbd>↵ add</kbd>'
        : '<span class="qa-sum">Routine needs a count — e.g. Gym 3×/week</span>';
    }
    function createFromRoutineInput(txt) {
      const r = NLP.parseRoutineIntent(txt);
      if (!r) { toast('Routine needs a count — e.g. Gym 3×/week'); return; }
      const saved = Routines.setRoutine({
        title: r.title, frequency: r.frequency, period: r.period,
        durationMin: r.durationMin || 45, recovery: 'extend'
      });
      const rep = Routines.materialize(saved, U.today());
      input.value = ''; prev.hidden = true; aiGen++; clearTimeout(aiTimer);
      toast(rep.created ? 'Routine added · ' + rep.created + ' session(s) scheduled' : 'Routine added — sessions will appear as capacity allows', {
        label: 'Manage', onClick: () => openRoutineManager()
      });
    }
     input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); askAssistant(); return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        const txt = input.value.trim();
        if (/^(ai|ask)\s+/i.test(txt)) { input.value = txt.replace(/^(ai|ask)\s+/i, ''); askAssistant(); return; }
        handleSubmit(txt);
      } else if (e.key === 'Escape') {
        input.value = '';
        prev.hidden = true;
        aiGen++; clearTimeout(aiTimer);
        input.blur();
      }
    });
    prev.addEventListener('click', () => {
      const p = prev.__parse;
      if (!p) return;
      input.value = '';
      prev.hidden = true;
      openEventModal({
        title: p.title, date: p.date, enddate: p.enddate,
        start: p.allDay ? null : p.start, end: p.allDay ? null : p.end,
        allDay: p.allDay, recur: p.recur, location: p.location, notes: p.notes,
        calId: p.calId
      });
    });
  }

  /* ---------------- search ---------------- */

  function highlight(text, q) {
    const escapedQ = U.escapeHtml(q || '');
    const t = U.escapeHtml(text || '');
    // Both the position and the length must refer to the escaped string:
    // searching for "&" matches "&amp;", four characters, not one.
    const i = escapedQ ? t.toLowerCase().indexOf(escapedQ.toLowerCase()) : -1;
    if (i < 0) return t;
    return t.slice(0, i) + '<mark>' + t.slice(i, i + escapedQ.length) + '</mark>'
      + t.slice(i + escapedQ.length);
  }

  function initSearch() {
    const input = U.$('#q-input');
    const res = U.$('#q-results');
    if (!input) return;
    const run = U.debounce(() => {
      const q = input.value.trim();
      if (!q) { res.hidden = true; res.innerHTML = ''; return; }
      const occs = Store.expand(U.today(), U.addDays(U.today(), 365), { text: q.toLowerCase() }).slice(0, 25);
      res.innerHTML = '';
      if (!occs.length) {
        res.append(U.el('div', { class: 'q-empty' }, 'No matching events'));
      } else {
        const today = U.today(), tmr = U.addDays(today, 1);
        for (const o of occs) {
          const c = Store.calById(o.calId);
          const when = o.date === today ? 'Today' : o.date === tmr ? 'Tomorrow' : U.fmtDayShort(o.date);
          const time = o.start == null ? 'All day' : U.fmtTimeShort(o.start);
          const row = U.el('button', { class: 'q-row' },
            U.el('span', { class: 'q-when' }, `${when}<br>${time}`),
            U.el('i', { class: 'q-dot', style: `background:${c.color}` }),
            U.el('span', { class: 'q-title' }));
          row.querySelector('.q-title').innerHTML = highlight(o.title, q) +
            (o.location ? ` <span class="q-loc">· ${U.escapeHtml(o.location)}</span>` : '');
          row.addEventListener('click', () => {
            input.value = '';
            res.hidden = true;
            Views.goTo(o.date);
            Views.flash(o.key);
          });
          res.append(row);
        }
      }
      res.hidden = false;
    }, 150);
    input.addEventListener('input', run);
    input.addEventListener('focus', run);
    input.addEventListener('keydown', e => {
      if (e.key === 'Escape') { input.value = ''; res.hidden = true; input.blur(); }
      else if (e.key === 'Enter') { const f = res.querySelector('.q-row'); if (f) f.click(); }
    });
    document.addEventListener('pointerdown', e => {
      if (!e.target.closest('.search-wrap')) res.hidden = true;
    }, true);
  }

  /* ---------------- subscriptions manager ---------------- */

  const REFRESH_OPTS = [[15, 'Every 15 min'], [60, 'Hourly'], [360, 'Every 6 h'],
    [720, 'Every 12 h'], [1440, 'Daily'], [10080, 'Weekly'], [0, 'Manual only']];

  /* ---------------- §15–§19 calendar sync manager ---------------- */

  const PROVIDER_LABEL = { google: 'Google Calendar', microsoft: 'Outlook / Microsoft 365' };
  const SYNC_PRIVACY_NOTE =
    'Sync is optional and off until you connect. Your OAuth token stays in this browser ' +
    'session (sessionStorage) and is sent only to the provider you connect. Tasks, blocks, ' +
    'outcomes and predictions never leave the browser.';

  function openSyncManager() {
    const listEl = U.el('div', { class: 'modal-body' });

    const bearer = token => ({
      fetch: (url, opts) => globalThis.fetch(url, Object.assign({}, opts, {
        headers: Object.assign({}, (opts && opts.headers) || {}, { Authorization: 'Bearer ' + token })
      }))
    });

    function render() {
      listEl.replaceChildren();
      listEl.append(U.el('p', { class: 'set-sub', style: 'max-width:460px;line-height:1.5' }, SYNC_PRIVACY_NOTE));
      for (const st of Sync.getStatus()) {
        const box = U.el('div', { class: 'set-row', style: 'flex-direction:column;align-items:stretch;gap:8px;border:1px solid var(--border,#ddd);border-radius:10px;padding:10px' });
        box.append(U.el('div', { class: 'set-label' },
          PROVIDER_LABEL[st.provider] || st.provider,
          st.connected ? U.el('span', { class: 'persist-pill', 'data-state': 'saved', style: 'margin-left:8px' }, 'connected') : null));
        /* §16 health line + §26 freshness */
        for (const calId of Object.keys(st.calendars)) {
          const f = Sync.freshness(st.provider, calId);
          box.append(U.el('div', { class: 'set-sub' },
            (st.calendars[calId].name || calId) + ': ' + f.state.charAt(0).toUpperCase() + f.state.slice(1)));
        }
        const health = st.health && Object.values(st.health)[0];
        let statusLine;
        if (health && health.lastErrorKind && health.consecutiveFailures >= 3) {
          statusLine = U.el('div', { class: 'set-sub' }, 'Needs attention · ' + health.lastErrorKind + ' — ' +
            (health.lastErrorKind === 'auth' ? 'authentication expired' : 'last error ' + (health.lastErrorKind)));
        } else if (health && health.lastSuccessAt) {
          const mins = Math.max(0, Math.round((Date.now() - health.lastSuccessAt) / 60000));
          statusLine = U.el('div', { class: 'set-sub' }, 'Up to date · synced ' + (mins === 0 ? 'just now' : mins + ' min ago'));
        } else {
          statusLine = U.el('div', { class: 'set-sub' }, 'Never synced yet');
        }
        box.append(statusLine);

        if (!st.connected || (health && health.authState === 'expired')) {
          const reauth = health && health.authState === 'expired';
          /* §18: normal flow — no client-id pasting. Configuration comes from
             the deploy-time meta tag; missing configuration surfaces a setup
             message instead of asking the user for ids. */
          const obtn = U.el('button', { class: 'btn primary' }, reauth ? 'Reconnect' : 'Connect with ' + (PROVIDER_LABEL[st.provider] || st.provider));
          obtn.addEventListener('click', async () => {
            const cfg = OAuth.configurationStatus();
            if (!cfg[st.provider].configured) { toast('OAuth is not configured for this deployment (' + st.provider + ') — see Settings → Developer'); return; }
            try {
              await OAuth.connect(st.provider);
              await Sync.connect(st.provider, { transport: OAuth.transport(st.provider), accountLabel: 'oauth' });
              toast(PROVIDER_LABEL[st.provider] + ' connected');
              render();
            } catch (e) { toast('Connect failed: ' + (e && e.message || e)); }
          });
          box.append(obtn);
          /* §18: Developer / Advanced section — collapsed by default */
          const devBtn = U.el('button', { class: 'btn' }, 'Developer / Advanced ▸');
          const devBox = U.el('div', { style: 'display:none;flex-direction:column;gap:8px;border-top:1px dashed var(--border,#ccc);padding-top:8px' });
          devBtn.addEventListener('click', () => {
            devBox.style.display = devBox.style.display === 'none' ? 'flex' : 'none';
            devBtn.textContent = devBox.style.display === 'none' ? 'Developer / Advanced ▸' : 'Developer / Advanced ▾';
          });
          const cid = U.el('input', { type: 'text', placeholder: 'Developer override: ' + st.provider + ' client id', autocomplete: 'off', value: (OAuth.clientIds()[st.provider] || ''), style: 'width:100%' });
          cid.addEventListener('change', () => OAuth.setClientIds({ ...OAuth.clientIds(), [st.provider]: cid.value.trim() }));
          const tok = U.el('input', { type: 'password', placeholder: 'Developer fallback: paste an OAuth access token', autocomplete: 'off', style: 'width:100%' });
          const tokBtn = U.el('button', { class: 'btn' }, 'Connect with token (dev)');
          tokBtn.addEventListener('click', async () => {
            if (!tok.value.trim()) { toast('Paste an access token first'); return; }
            try {
              await Sync.connect(st.provider, { transport: bearer(tok.value.trim()), accountLabel: 'token account' });
              toast(PROVIDER_LABEL[st.provider] + ' connected');
              render();
            } catch (e) { toast('Connect failed: ' + (e && e.message || e)); }
          });
          devBox.append(cid, tok, tokBtn);
          box.append(devBtn, devBox);
        } else {
          const calBox = U.el('div', { style: 'display:flex;flex-direction:column;gap:4px' });
          for (const [calId, info] of Object.entries(st.calendars)) {
            const cb = U.el('input', { type: 'checkbox' });
            cb.checked = info.selected !== false;
            cb.addEventListener('change', () => Sync.setCalendarSelected(st.provider, calId, cb.checked));
            calBox.append(U.el('label', { class: 'check-row' }, cb, info.name || calId));
          }
          box.append(calBox);
          const btnRow = U.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' });
          const syncNow = U.el('button', { class: 'btn primary' }, 'Sync now');
          syncNow.addEventListener('click', async () => {
            syncNow.disabled = true; syncNow.textContent = 'Syncing…';
            try {
              for (const calId of Object.keys(st.calendars)) await Sync.syncCalendar(st.provider, calId);
              toast('Sync complete');
            } catch (e) { toast('Sync failed: ' + (e && e.message || e)); }
            render();
          });
          const disc = U.el('button', { class: 'btn danger-text' }, 'Disconnect');
          disc.addEventListener('click', () => {
            const old = box.querySelector('.confirm-inline');
            if (old) old.remove();
            const rowEl = U.el('div', { class: 'confirm-inline', role: 'group', 'aria-label': 'Confirm disconnect' },
              U.el('span', { class: 'confirm-inline-text' }, 'Local events stay. Sync mappings are detached; you can reconnect later.'),
              U.el('button', { class: 'btn primary', type: 'button' }, 'Disconnect'),
              U.el('button', { class: 'btn', type: 'button' }, 'Cancel'));
            const btns = rowEl.querySelectorAll('button');
            btns[0].addEventListener('click', () => { rowEl.remove(); Sync.disconnect(st.provider); OAuth.clear(st.provider); render(); });
            btns[1].addEventListener('click', () => rowEl.remove());
            box.append(rowEl);
            btns[0].focus();
          });
          btnRow.append(syncNow, disc);
          box.append(btnRow);
          if (st.queueDepth) box.append(U.el('div', { class: 'set-sub' }, `${st.queueDepth} offline change(s) waiting to push`));
        }
        const conflicts = Sync.listConflicts().filter(c => c.provider === st.provider);
        if (conflicts.length) {
          box.append(U.el('div', { class: 'set-sub' }, `${conflicts.length} conflict(s) need a decision:`));
          for (const c of conflicts) {
            const cBox = U.el('div', { style: 'display:flex;gap:6px;align-items:flex-start;flex-wrap:wrap;font-size:12.5px;flex-direction:column' });
            cBox.append(U.el('pre', { class: 'tf-summary', style: 'margin:0;font-size:11.5px;white-space:pre-wrap' }, Sync.formatConflict(c)));
            const cRow = U.el('div', { style: 'display:flex;gap:6px' });
            const mk = (label, choice) => {
              const b = U.el('button', { class: 'btn' }, label);
              b.addEventListener('click', async () => {
                await Sync.resolveConflict(c.provider, c.remoteCalendarId, c.remoteEventId, choice);
                render();
              });
              return b;
            };
            cRow.append(mk('Keep local', 'local'), mk('Keep remote', 'remote'), mk('Review later', 'review'));
            cBox.append(cRow);
            box.append(cBox);
          }
        }
        listEl.append(box);
      }
    }
    render();
    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, 'Calendar sync')),
      listEl,
      U.el('div', { class: 'modal-foot' }, U.el('button', { class: 'btn primary', onclick: () => m.close() }, 'Done')));
    const m = openModal(content);
  }

  /* ---------------- §21/§22 routine manager ---------------- */

  function openRoutineManager() {
    const listEl = U.el('div', { class: 'modal-body' });
    const today = U.today();

    function routineForm(existing) {
      const r = existing || { title: '', frequency: 3, period: 'week', durationMin: 45, minSpacingDays: 1, windowStart: 8 * 60, windowEnd: 21 * 60, recovery: 'extend' };
      const wrap = U.el('div', { style: 'display:flex;flex-direction:column;gap:8px;border:1px solid var(--border,#ddd);border-radius:10px;padding:10px' });
      const title = U.el('input', { type: 'text', placeholder: 'e.g. Gym — 3×/week', value: r.title, style: 'width:100%' });
      const freq = U.el('input', { type: 'number', min: 1, max: 31, value: r.frequency, style: 'width:60px' });
      const period = U.el('select');
      [['week', 'per week'], ['month', 'per month']].forEach(([v, l]) => period.append(U.el('option', { value: v }, l)));
      period.value = r.period;
      const dur = U.el('input', { type: 'number', min: 10, max: 480, step: 5, value: r.durationMin, style: 'width:70px' });
      const spacing = U.el('input', { type: 'number', min: 0, max: 14, value: r.minSpacingDays, style: 'width:50px' });
      const tsel = (val) => {
        const sel = U.el('select');
        for (let h = 0; h < 24; h++) {
          sel.append(U.el('option', { value: String(h * 60) }, String(h).padStart(2, '0') + ':00'));
        }
        sel.value = String(val);
        return sel;
      };
      const wStart = tsel(r.windowStart), wEnd = tsel(Math.max(60, r.windowEnd - 60));
      const recovery = U.el('select');
      [['extend', 'Catch up missed sessions'], ['none', "Don't chase misses"]].forEach(([v, l]) => recovery.append(U.el('option', { value: v }, l)));
      recovery.value = r.recovery;
      /* §29 preferred time-of-day. Optional soft window: when free, the scheduler
         lands the session here; when taken, it falls back to the rest of the day.
         This is what makes "morning revision → move to 17:00 if late" possible.
         No choice = no preference (current behaviour). */
      const prefLabel = U.el('label', { style: 'display:flex;align-items:center;gap:4px;font-size:12px;color:var(--text-dim)' },
        U.el('input', { type: 'checkbox', id: 'rt-usePref' }), 'Prefer a time of day');
      const prefFrom = tsel(r.preferredStart ?? null);
      const prefTo = tsel(r.preferredEnd ? r.preferredEnd - 60 : null);
      prefFrom.disabled = prefTo.disabled = !!(!r.preferredStart || !r.preferredEnd);
      prefLabel.querySelector('input').addEventListener('change', () => {
        prefFrom.disabled = prefTo.disabled = !prefLabel.querySelector('input').checked;
      });
      const save = U.el('button', { class: 'btn primary' }, existing ? 'Save changes' : 'Add routine');
      const cancel = U.el('button', { class: 'btn' }, 'Cancel');
      const form = U.el('div', { style: 'display:flex;gap:6px;align-items:center;flex-wrap:wrap' },
        freq, period, U.el('span', { class: 'set-sub' }, '·'), dur, U.el('span', { class: 'set-sub' }, 'min · spacing'), spacing, U.el('span', { class: 'set-sub' }, 'd · window'), wStart, wEnd, recovery);
      const prefRow = U.el('div', { style: 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:6px' },
        prefLabel, prefFrom, U.el('span', { class: 'set-sub' }, '–'), prefTo);
       wrap.append(title, form, prefRow, U.el('div', { style: 'display:flex;gap:8px' }, save, cancel));
      cancel.addEventListener('click', () => render());
      save.addEventListener('click', () => {
        if (!title.value.trim()) { toast('Give the routine a name'); return; }
        const usePref = prefLabel.querySelector('input').checked && !prefFrom.disabled;
        const saved = Routines.setRoutine(Object.assign({}, existing || {}, {
          title: title.value.trim(), frequency: +freq.value, period: period.value,
          durationMin: +dur.value, minSpacingDays: +spacing.value,
          windowStart: +wStart.value, windowEnd: +wEnd.value + 60, recovery: recovery.value,
          preferredStart: usePref ? +prefFrom.value : null,
          preferredEnd: usePref ? +prefTo.value + 60 : null
        }));
        const rep = Routines.materialize(saved, today);
        toast(rep.created ? `${rep.created} session(s) scheduled` : 'Routine saved');
        render();
      });
      return wrap;
    }

    function render() {
      listEl.replaceChildren();
      const routines = Routines.listRoutines();
      if (!routines.length) {
        listEl.append(U.el('div', { class: 'tsk-empty' },
          'No routines yet. Try "Gym 3×/week".'));
      }
      for (const r of routines) {
        const s = Routines.summary(r, today);
        const rowEl = U.el('div', { style: 'display:flex;gap:8px;align-items:center;justify-content:space-between;border:1px solid var(--border,#ddd);border-radius:10px;padding:10px' });
        rowEl.append(U.el('div', null,
          U.el('div', { class: 'set-label' }, r.title),
          U.el('div', { class: 'set-sub' },
            `${r.frequency}× ${r.period === 'week' ? 'per week' : 'per month'} · ${r.durationMin} min · this period: ${s.done} done, ${s.pending} planned` +
            (r.preferredStart != null && r.preferredEnd != null
              ? ` · prefers ${U.fmtTimeShort(r.preferredStart)}–${U.fmtTimeShort(r.preferredEnd)}`
              : ' '))));
        const btns = U.el('div', { style: 'display:flex;gap:6px' });
        const edit = U.el('button', { class: 'btn' }, 'Edit');
        edit.addEventListener('click', () => { listEl.replaceChildren(routineForm(r)); });
        const del = U.el('button', { class: 'btn danger-text' }, 'Delete');
        del.addEventListener('click', () => {
          if (del.dataset.confirm) { Routines.removeRoutine(r.id); render(); return; }
          del.dataset.confirm = '1';
          del.textContent = 'Confirm delete';
          const cancel = U.el('button', { class: 'btn' }, 'Cancel');
          cancel.addEventListener('click', () => { delete del.dataset.confirm; del.textContent = 'Delete'; cancel.remove(); });
          btns.append(cancel);
          del.focus();
        });
        btns.append(edit, del);
        rowEl.append(btns);
        listEl.append(rowEl);
      }
      listEl.append(U.el('div', { style: 'margin-top:10px' }, routineForm(null)));
    }
    render();
    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, 'Routines')),
      listEl,
      U.el('div', { class: 'modal-foot' }, U.el('button', { class: 'btn primary', onclick: () => m.close() }, 'Done')));
    const m = openModal(content);
  }

  /* ---------------- §24 data health ---------------- */

  function openDataHealth() {
    const listEl = U.el('div', { class: 'modal-body' });
    const rep = Store.integrityReport();
    listEl.append(U.el('p', { class: 'set-sub', style: 'max-width:460px;line-height:1.5' },
      'Damaged records found on load are isolated, never deleted.'));
    if (!rep.quarantined.length) {
      listEl.append(U.el('div', { class: 'tsk-empty' }, 'All stored records parsed cleanly.'));
    } else {
      listEl.append(U.el('div', { class: 'set-sub' }, rep.quarantined.length + ' quarantined record(s):'));
      for (const q of rep.quarantined) {
        listEl.append(U.el('div', { class: 'set-row' },
          U.el('div', { class: 'set-label' }, q.store + (q.key != null ? ' · ' + q.key : '')),
          U.el('div', { class: 'set-sub' }, q.reason)));
      }
      listEl.append(U.el('p', { class: 'set-sub', style: 'max-width:460px' },
        'Quarantined rows stay on disk. Export a backup before cleanup.'));
    }
    const st = Store.persistenceStatus();
    listEl.append(U.el('div', { class: 'set-row' },
      U.el('div', { class: 'set-label' }, 'Storage'),
      U.el('div', { class: 'set-sub' }, 'state: ' + st.state + (st.stale ? ' · tab is out of date — reload' : ''))));
    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, 'Data health')),
      listEl,
      U.el('div', { class: 'modal-foot' }, U.el('button', { class: 'btn primary', onclick: () => m3.close() }, 'Done')));
    const m3 = openModal(content);
  }

  /* ---------------- §26 calibration panel ---------------- */

  function openCalibration() {
    const rep = Calibration.report();
    const listEl = U.el('div', { class: 'modal-body' });
    listEl.append(U.el('p', { class: 'set-sub', style: 'max-width:460px;line-height:1.5' },
      'How your plans held up against reality. Descriptive only.'));
    if (!rep.sufficientData) {
      listEl.append(U.el('div', { class: 'tsk-empty' },
        `Not enough history yet (${rep.samples.outcomes} completed outcomes; need ${rep.minSamplesRequired}). ` +
        'Finish sessions with the timer to fill this in.'));
    } else {
      const rows = [];
      if (rep.plannedVsActual) rows.push(['Planned vs actual',
        `${rep.plannedVsActual.meanActualOverPlanned}× · median error ${rep.plannedVsActual.medianAbsErrorPct}% — ${rep.plannedVsActual.note}`]);
      if (rep.deadlineSuccess) rows.push(['Deadline success', `${rep.deadlineSuccess.rate} (${rep.deadlineSuccess.met}/${rep.deadlineSuccess.total})`]);
      if (rep.planStability) rows.push(['Plan stability', `${rep.planStability.meanReschedulesPerTask} reschedules/task — ${rep.planStability.note}`]);
      for (const [k, v] of rows) listEl.append(U.el('div', { class: 'set-row' }, U.el('div', { class: 'set-label' }, k), U.el('div', { class: 'set-sub' }, v)));
      for (const k of ['warningPrecision', 'falseWarningRate', 'repairAcceptance', 'repairSuccess', 'unusedSafetyBuffer']) {
        const v = rep[k];
        const text = typeof v === 'object' && v ? (v.rate + ' (' + (v.materialized != null ? v.materialized + '/' + v.total : '') + ') — ' + (v.note || '') + '') : v;
        listEl.append(U.el('div', { class: 'set-row' }, U.el('div', { class: 'set-label' }, k.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase())),
          U.el('div', { class: 'set-sub' }, String(text))));
      }
      listEl.append(U.el('div', { class: 'set-row' }, U.el('div', { class: 'set-label' }, 'Samples'),
        U.el('div', { class: 'set-sub' }, rep.samples.outcomes + ' completed outcomes · ' + rep.samples.predictions + ' predictions' +
          (rep.sufficientData ? '' : ' (below the ' + rep.minSamplesRequired + ' minimum)'))));
      if (rep.warningRecall && typeof rep.warningRecall.rate === 'number') { listEl.append(U.el('div', { class: 'set-row' }, U.el('div', { class: 'set-label' }, 'Warning recall'), U.el('div', { class: 'set-sub' }, rep.warningRecall.rate + ' of ' + rep.warningRecall.failures + ' observable failures — ' + rep.warningRecall.note))); }
      if (rep.successDefinition) { listEl.append(U.el('div', { class: 'set-row' }, U.el('div', { class: 'set-label' }, 'Success definition'), U.el('div', { class: 'set-sub' }, 'v' + rep.successDefinition.version + ' · ' + rep.successDefinition.text))); }
      if (Array.isArray(rep.robustnessBands)) {
        const rows2 = rep.robustnessBands.filter(b => b.realizedOutcomes);
        listEl.append(U.el('div', { class: 'set-row' }, U.el('div', { class: 'set-label' }, 'Robustness bands'),
          U.el('div', { class: 'set-sub' }, rows2.length
            ? rows2.map(b => b.lo + '–' + b.hi + '%: ' + b.realizedSuccess + ' (' + b.realizedOutcomes + ' outcomes)').join(' · ') + ' — ' + rep.robustnessNote
            : 'No realized outcomes per band yet')));
      }
    }
    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, 'Calibration')),
      listEl,
      U.el('div', { class: 'modal-foot' }, U.el('button', { class: 'btn primary', onclick: () => m2.close() }, 'Done')));
    const m2 = openModal(content);
  }

  function openSubManager() {
    const listEl = U.el('div', { class: 'modal-body' });
    const titleEl = U.el('h2', null, 'Calendar subscriptions');

    function renderList() {
      titleEl.textContent = 'Calendar subscriptions';
      listEl.replaceChildren();
      const subs = Store.getSubs();
      if (!subs.length) {
        listEl.append(U.el('div', { class: 'tsk-empty' }, 'No subscriptions yet.'));
      }
      for (const s2 of subs) {
        const status = s2.lastStatus === 'ok' ? '' :
          s2.lastStatus ? ` · ${s2.lastStatus}` : '';
        const when = s2.lastFetched
          ? new Date(s2.lastFetched).toLocaleString(undefined,
              { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
          : 'never';
        const row = U.el('div', { class: 'tsk-row', tabindex: '0', role: 'button', 'aria-label': `Edit subscription ${s2.name}` });
        row.append(
          U.el('i', { style: `width:10px;height:10px;border-radius:3px;background:${s2.color};flex:none` }),
          U.el('div', { class: 'tsk-main' },
            U.el('div', { class: 'tsk-title' }, s2.name),
            U.el('div', { class: 'tsk-meta' },
              `${s2.url.replace(/^https?:\/\//, '').slice(0, 42)} · refreshed ${when}${status}`)));
        const refresh = U.el('button', { class: 'icon-btn', title: 'Refresh now', 'aria-label': `Refresh ${s2.name}` }, '⟳');
        refresh.addEventListener('click', async e => {
          e.stopPropagation();
          refresh.textContent = '…';
          const r = await Subs.syncOne(Store.getSub(s2.id));
          refresh.textContent = '⟳';
          toast(r.ok ? `Refreshed · ${r.unchanged ? 'unchanged' : r.count + ' events'}`
                     : 'Refresh failed — check URL/CORS');
          renderList();
        });
        const del = U.el('button', { class: 'icon-btn danger-text', title: 'Remove', 'aria-label': `Remove ${s2.name}` }, '×');
        del.addEventListener('click', e => {
          e.stopPropagation();
          if (del.dataset.confirm) { Store.removeSub(s2.id); renderList(); return; }
          del.dataset.confirm = '1';
          del.textContent = 'Remove?';
          del.classList.add('confirming');
          const cancel = U.el('button', { class: 'btn tiny' }, 'Cancel');
          cancel.addEventListener('click', ev => {
            ev.stopPropagation();
            delete del.dataset.confirm;
            del.textContent = '×';
            del.classList.remove('confirming');
            cancel.remove();
          });
          row.append(cancel);
          del.focus();
        });
        row.append(refresh, del);
        const openEdit = e => {
          if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
          if (e.type === 'keydown') e.preventDefault();
          if (e.target.closest && e.target.closest('button')) return;
          showForm(s2);
        };
        row.addEventListener('click', openEdit);
        row.addEventListener('keydown', openEdit);
        listEl.append(row);
      }

      const add = U.el('button', { class: 'btn plan-btn', style: 'margin:8px 0;flex:1' }, '+ Add .ics URL');
      add.addEventListener('click', () => showForm(null));
      listEl.append(add);
      listEl.append(U.el('div', { class: 'tsk-empty' },
        'The server must allow browser access (CORS).'));
    }

    function showForm(sub) {
      titleEl.textContent = sub ? 'Edit subscription' : 'Add subscription';
      listEl.replaceChildren();
      const nameIn = U.el('input', { type: 'text', value: sub ? sub.name : '',
        placeholder: 'School timetable', autocomplete: 'off' });
      const urlIn = U.el('input', { type: 'url', value: sub ? sub.url : '',
        placeholder: 'https://…/calendar.ics', autocomplete: 'off', spellcheck: 'false' });
      const colorIn = U.el('input', { type: 'color', value: sub ? sub.color : '#5c6773',
        style: 'width:52px;height:32px;padding:0' });
      const intervalSel = U.el('select');
      REFRESH_OPTS.forEach(([v, l]) => intervalSel.append(U.el('option', { value: String(v) }, l)));
      intervalSel.value = String(sub ? sub.refreshMinutes : 1440);

      const PRESETS = [
        { label: 'Google Calendar', hint: 'Google Calendar → Settings → Integrate calendar → "Secret address in iCal format"' },
        { label: 'Outlook / Office 365', hint: 'Outlook → Calendar → Share → Publish → copy the ICS link' },
        { label: 'Apple iCloud', hint: 'iCloud.com → Calendar → Share → Public Calendar → copy link (change webcal:// to https://)' },
        { label: 'Custom .ics URL', hint: 'Any publicly accessible .ics feed' }
      ];

      const fields = U.el('div', null,
        sub ? null : U.el('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px' },
          ...PRESETS.map(p2 => U.el('button', {
            class: 'btn preset-btn', type: 'button', title: p2.hint,
            onclick: () => { urlIn.focus(); }
          }, p2.label))),
        U.el('div', { class: 'frow' },
          U.el('div', { class: 'field full' }, U.el('label', null, 'Name'), nameIn)),
        U.el('div', { class: 'frow' },
          U.el('div', { class: 'field full' }, U.el('label', null, '.ics URL'), urlIn)),
        U.el('div', { class: 'frow c2' },
          U.el('div', { class: 'field' }, U.el('label', null, 'Colour'), colorIn),
          U.el('div', { class: 'field' }, U.el('label', null, 'Refresh'), intervalSel)),
        U.el('p', { style: 'font-size:11.5px;color:var(--text-dim);margin-top:8px;line-height:1.5' },
          'The server must allow cross-origin browser access.'));
      const cancel = U.el('button', { class: 'btn', type: 'button' }, 'Cancel');
      cancel.addEventListener('click', renderList);
      const save = U.el('button', { class: 'btn primary', type: 'button' }, sub ? 'Save' : 'Add');
      save.addEventListener('click', async () => {
        if (!/^https?:\/\//i.test(urlIn.value.trim())) { toast('Enter an http(s) .ics URL'); return; }
        const fields2 = { name: nameIn.value, url: urlIn.value.trim(),
          color: colorIn.value, refreshMinutes: parseInt(intervalSel.value, 10) };
        let s2;
        if (sub) s2 = Store.updateSub(sub.id, fields2);
        else s2 = Store.addSub(fields2);
        renderList();
        toast(sub ? 'Subscription saved' : 'Fetching first events…');
        await Subs.syncOne(Store.getSub(s2.id));
        toast('Subscription ready', { label: 'Undo', onClick: () => Store.undo() });
        renderList();
      });
      listEl.append(fields, U.el('div', { style: 'display:flex;gap:8px;margin-top:10px' }, save, cancel));
      nameIn.focus();
    }

    renderList();
    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, titleEl),
      listEl,
      U.el('div', { class: 'modal-foot' }, U.el('button', { class: 'btn primary', onclick: () => m.close() }, 'Done')));
    const m = openModal(content);
  }

  /* ---------------- icons ---------------- */

  const ICONS = {
    clock: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16zm.5-13H11v6l5 3 1-1.7-4.5-2.7z',
    repeat: 'M17 1l4 4-4 4V6H7a3 3 0 0 0-3 3v1H2V9a5 5 0 0 1 5-5h10V1zM7 23l-4-4 4-4v3h10a3 3 0 0 0 3-3v-1h2v1a5 5 0 0 1-5 5H7v3z',
    pin: 'M12 2a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6a2.5 2.5 0 0 1 0 5.5z',
    note: 'M4 2h16v18l-4-3-4 3-4-3-4 3z',
    cal: 'M7 2v2H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-3V2h-2v2H9V2H7zm13 8v10H4V10h16z',
    x: 'M18.3 5.7 12 12l6.3 6.3-1.4 1.4L10.6 13.4 4.3 19.7 2.9 18.3 9.2 12 2.9 5.7l1.4-1.4 6.3 6.3 6.3-6.3z',
    pencil: 'M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z',
    trash: 'M4 6h16v2H4V6zm3-4h10l1 2h4v2H2V4h4l1-2zm-1 6h14l-1 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L6 8zm5 3v9h2v-9h-2z'
  };
  function iconSvg(name) {
    return U.el('div', { style: 'width:15px;height:15px;flex:none' },
      U.el('div', { html: `<svg class="icon-15" viewBox="0 0 24 24" fill="currentColor"><path d="${ICONS[name] || ''}"/></svg>` }));
  }

  function ensureTzDatalist() {
    if (document.getElementById('solstice-tz-list')) return;
    const dl = document.createElement('datalist');
    dl.id = 'solstice-tz-list';
    for (const z of (typeof TZ !== 'undefined' && TZ.COMMON_ZONES ? TZ.COMMON_ZONES : [])) {
      const o = document.createElement('option');
      o.value = z;
      dl.append(o);
    }
    document.body.append(dl);
  }

  /* ---------------- init ---------------- */

  function init() {
    /* up-next section in sidebar */
    const calSection = U.$('#cal-list') && U.$('#cal-list').closest('.sb-section');
    if (calSection) {
      const up = U.el('div', { class: 'sb-section' },
        U.el('div', { class: 'sb-section-head' }, U.el('span', null, 'Up next')),
        U.el('div', { id: 'upcoming', style: 'display:flex;flex-direction:column;gap:1px' }));
      calSection.after(up);
    }
    initQuickAdd();
    initSearch();
    initMobileChrome();
  }

  /* ---------------- mobile chrome (bottom nav / fab / search) ---------- */

  function initMobileChrome() {
    const on = (id, fn) => { const el = U.$(id); if (el) el.addEventListener('click', fn); };
    on('#m-nav-today', () => { Views.openToday(); });
    on('#m-nav-cal', () => Views.setView('week'));
    on('#m-nav-ai', () => {
      document.body.classList.remove('search-open');
      U.$('#qa-input') && U.$('#qa-input').focus();
    });
    on('#fab-plus', () => {
      const h = U.clamp(Math.ceil((U.nowMin() + 5) / 60) * 60, 7 * 60, 21 * 60);
      openEventModal({ date: Views.anchor(), start: h, end: h + (Store.settings().defaultDur || 60) });
    });
    on('#btn-search-toggle', () => {
      const open = document.body.classList.toggle('search-open');
      if (open) { const q = U.$('#q-input'); q && q.focus(); }
    });
  }

  return {
    toast, openModal, confirmModal, scopeDialog,
    openEventPopover, closePopover, openDayPopover, openEventModal, openCalModal,
    openSettings, openHelp, recurText, occWhenText,
    openSyncManager, openRoutineManager, openCalibration, openDataHealth,
    renderSidebar, renderMinical, renderCalList, renderUpcoming,
    init, closeTop, highlight,
    get currentOcc() { return currentOcc; }
  };
})();

if (typeof globalThis !== "undefined") { const _g = /** @type {any} */ (globalThis); _g["UI"] = UI; }
