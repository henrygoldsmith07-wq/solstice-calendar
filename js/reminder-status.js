'use strict';
/* ------------------------------------------------------------------ *
 * ReminderStatus — the capability truth-teller.
 *
 * The web platform cannot deliver reminders when the browser is closed.
 * This product never fakes that. Instead this module reports exactly
 * what the current runtime can and cannot do, in plain English, so the
 * user can decide how much to rely on it — and a future native/Tauri
 * scheduler can extend `capabilities()` without rewriting anything.
 * ------------------------------------------------------------------ */
const ReminderStatus = (() => {

  function capabilities() {
    const hasWindow = typeof window !== 'undefined';
    const hasNavigator = typeof navigator !== 'undefined';
    const notifSupported = hasWindow && typeof window.Notification !== 'undefined';
    let permission = 'unsupported';
    if (notifSupported) {
      const p = window.Notification.permission;
      permission = ['granted', 'denied', 'default'].includes(p) ? p : 'default';
    }
    return {
      notificationPermission: permission,
      webNotifications: permission === 'granted',
      serviceWorker: !!(hasNavigator && navigator.serviceWorker),
      pwaInstalled: !!(hasWindow && (
        (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
        window.navigator && window.navigator.standalone)),
      tauri: !!(hasWindow && window.__TAURI__ && window.__TAURI__.notification),
      appOpen: true,
      /* honest constant: this architecture cannot deliver with the app closed.
         A future native scheduler replaces this — it must never be flipped
         optimistically in between. */
      closedAppDelivery: false
    };
  }

  function explainLines() {
    const c = capabilities();
    const lines = [];
    lines.push('Reminders fire while Solstice is open in a tab.');
    if (c.tauri) {
      lines.push('Desktop notifications are available in the desktop app.');
    } else if (c.notificationPermission === 'granted') {
      lines.push('Browser notifications are enabled — they appear even when the tab is in the background, but only while the browser is running.');
    } else if (c.notificationPermission === 'denied') {
      lines.push('Browser notifications are blocked — you will only see reminders inside Solstice.');
    } else if (c.notificationPermission === 'default') {
      lines.push('Browser notifications are not enabled yet — enable them in Settings to see reminders outside the tab.');
    } else {
      lines.push('This browser does not support notifications — reminders will appear inside Solstice only.');
    }
    if (c.pwaInstalled) {
      lines.push('Solstice is installed as an app, which gives the most reliable reminders this platform allows.');
    } else {
      lines.push('Installing Solstice (PWA) makes reminders more reliable while the app is open.');
    }
    lines.push('Solstice cannot remind you while it is closed — a future desktop version will add true OS-level reminders.');
    if (globalThis.Reminders && Reminders.pendingMissed) {
      const n = Reminders.pendingMissed().length;
      if (n > 0) lines.push(`${n} missed reminder${n === 1 ? '' : 's'} from earlier ${n === 1 ? 'is' : 'are'} waiting below.`);
    }
    return lines;
  }

  /* Accessible multi-offset editor: up to 3 "minutes before start" chips. */
  const OFFSET_CHOICES = [[0, 'At start'], [5, '5 min before'], [10, '10 min before'],
    [15, '15 min before'], [30, '30 min before'], [60, '1 hour before'], [120, '2 hours before']];

  function offsetEditor(current, onChange) {
    const wrap = U.el('div', { class: 'rem-offsets' });
    let values = (Array.isArray(current) ? current : current != null ? [current] : [])
      .map(v => Number(v)).filter(v => Number.isFinite(v) && v >= 0).slice(0, 3);

    const render = () => {
      wrap.replaceChildren();
      for (let i = 0; i < values.length; i++) {
        const sel = U.el('select', {
          'aria-label': `Reminder ${i + 1} of ${values.length}`,
          class: 'rem-offset-select'
        });
        for (const [v, label] of OFFSET_CHOICES) sel.append(U.el('option', { value: String(v) }, label));
        sel.value = String(values[i]);
        sel.addEventListener('change', () => {
          values[i] = +sel.value;
          onChange(values.slice());
        });
        const rm = U.el('button', { class: 'btn ghost tiny', 'aria-label': `Remove reminder ${i + 1}` }, '×');
        rm.addEventListener('click', () => {
          values.splice(i, 1);
          onChange(values.slice());
          render();
        });
        wrap.append(U.el('div', { class: 'rem-offset-row' }, sel, rm));
      }
      if (values.length < 3) {
        const add = U.el('button', { class: 'btn tiny' }, '+ Add reminder');
        add.addEventListener('click', () => {
          values.push(values.length ? 0 : 10);
          onChange(values.slice());
          render();
        });
        wrap.append(add);
      }
    };
    render();
    return wrap;
  }

  async function requestPermission() {
    if (typeof window === 'undefined' || typeof window.Notification === 'undefined') return 'unsupported';
    try {
      return await window.Notification.requestPermission();
    } catch (e) {
      return 'denied';
    }
  }

  return { capabilities, explainLines, offsetEditor, requestPermission, OFFSET_CHOICES };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["ReminderStatus"] = ReminderStatus; }
