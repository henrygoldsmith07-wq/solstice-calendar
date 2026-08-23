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

  /* ---------------- reminders ---------------- */

  const FIRED_KEY = 'solstice.fired';
  let fired = new Set();
  try { fired = new Set(JSON.parse(localStorage.getItem(FIRED_KEY) || '[]')); } catch (e) { /* ignore */ }

  function checkReminders() {
    const t = U.today();
    const occs = Store.expand(U.addDays(t, -1), U.addDays(t, 2), { all: true });
    const now = new Date();
    for (const o of occs) {
      if (o.reminder == null || o.start == null) continue;
      const startDT = U.fromYMD(o.date);
      startDT.setMinutes(startDT.getMinutes() + o.start);
      const fireAt = new Date(startDT.getTime() - o.reminder * 60000);
      if (now < fireAt || now >= startDT) continue;
      const key = `${o.key}|${o.reminder}`;
      if (fired.has(key)) continue;
      fired.add(key);
      const when = `${U.fmtDayMed(o.date)} ${U.fmtTime(o.start)} · ${U.fmtDur(o.reminder)} reminder`;
      UI.toast(`⏰ ${o.title} — ${U.fmtTime(o.start)}`);
      if ('Notification' in window && Notification.permission === 'granted') {
        try {
          const n = new Notification(o.title, { body: when, tag: key });
          n.addEventListener('click', () => { window.focus(); n.close(); });
        } catch (e) { /* some contexts disallow */ }
      }
    }
    if (fired.size > 400) fired = new Set([...fired].slice(-200));
    try { localStorage.setItem(FIRED_KEY, JSON.stringify([...fired])); } catch (e) { /* ignore */ }
  }

  /* ---------------- keyboard ---------------- */

  function typing(e) {
    const t = e.target;
    return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
  }

  function planFromKey(scope) {
    if (!globalThis.TaskUI) return;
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
        case 't': Views.goToday(); break;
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
    on('#btn-today', 'click', () => Views.goToday());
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

  /* ---------------- boot ---------------- */

  function boot() {
    applyTheme();
    U.set24(Store.settings().time24);
    UI.init();
    if (globalThis.TaskUI) TaskUI.init();
    Store.onChange(() => Views.render());
    Views.setView(Store.settings().defaultView || 'week');

    bindButtons();
    bindKeys();
    bindFileInput();
    bindDrop();

    setInterval(() => {
      Views.updateNowLine();
      checkReminders();
      UI.renderUpcoming();
    }, 30000);
    checkReminders();

    /* offline shell + installability on HTTPS deploys (Vercel etc.);
       never registered for local dev or file:// */
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      try { navigator.serviceWorker.register('sw.js'); } catch (e) { /* non-fatal */ }
    }
  }

  document.readyState === 'loading'
    ? document.addEventListener('DOMContentLoaded', boot)
    : boot();

  return { applyTheme, toggleTheme, checkReminders };
})();

if (typeof globalThis !== "undefined") globalThis.App = App;
