'use strict';
/* ------------------------------------------------------------------ *
 * Inbox — extremely low-friction capture for things to remember without
 * planning immediately (product item 7). Type one line
 * ("Physics past paper before Friday 90 min"), get title/deadline/
 * duration/project/priority extracted offline via NLP.parseTaskFields,
 * confirm or edit in place, then schedule (into the real planning
 * engine via Store.addTask + Store.scheduleTasks), convert to a routine,
 * assign a project, or archive.
 *
 * Capture NEVER creates tasks. The explicit Schedule action is the only
 * confirmation that turns an item into a task.
 *
 * Persistence: one durable syncState row ('inbox:v1') — like routines,
 * this rides the IndexedDB durability pipeline and survives reload.
 * syncState rows are not part of undo snapshots, so inbox edits are not
 * undoable and this module never offers Undo for them.
 * ------------------------------------------------------------------ */
const Inbox = (() => {
  const S = () => globalThis.Store;
  const N = () => globalThis.NLP;
  const R = () => globalThis.Routines;

  const ROW_KEY = 'inbox:v1';
  const DEFAULT_DURATION = 60;

  /* ---------------- model ---------------- */

  function row() {
    const r = S().getSyncRow(ROW_KEY);
    return r && Array.isArray(r.items) ? r : { items: [] };
  }
  function save(items) { S().setSyncRow(ROW_KEY, { items }); }

  const findItem = id => row().items.find(it => it.id === id) || null;

  /* Strip filler words ("to", "remember to") that only make sense in a
     captured sentence but not in a task title. */
  function cleanTitle(t) {
    return String(t || '').trim()
      .replace(/^(?:remember\s+to|remember\s+to\s+|remember|todo\s*:\s*|to)\s+/i, '')
      .trim();
  }

  /* Normalize one patch of user-editable fields: keep only known keys,
     coerce dates/numbers, and drop empty strings so a cleared input
     clears the field instead of storing ''. */
  function cleanPatch(patch) {
    const out = {};
    if (!patch || typeof patch !== 'object') return out;
    if ('title' in patch) out.title = cleanTitle(patch.title);
    if ('deadline' in patch) {
      const d = typeof patch.deadline === 'string' ? patch.deadline.trim() : patch.deadline;
      out.deadline = /^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d : null;
    }
    if ('estimatedDuration' in patch) {
      const n = parseInt(patch.estimatedDuration, 10);
      out.estimatedDuration = Number.isFinite(n) && n > 0 ? Math.min(6000, Math.max(5, n)) : DEFAULT_DURATION;
    }
    if ('priority' in patch) out.priority = ['high', 'med', 'low'].includes(patch.priority) ? patch.priority : 'med';
    if ('project' in patch) out.project = String(patch.project == null ? '' : patch.project).trim();
    return out;
  }

  function touch(id, mutate) {
    const items = row().items.slice();
    const i = items.findIndex(it => it.id === id);
    if (i < 0) return null;
    const next = mutate({ ...items[i] }) || items[i];
    items[i] = next;
    save(items);
    return next;
  }

  /* ---------------- API: parse ---------------- */

  /* Pure extraction, no side effects. `found` tells the UI which fields
     were actually IN the text so it can say "no duration found — using
     60 min" instead of inventing precision. */
  function parse(text, ctx = {}) {
    const p = N().parseTaskFields(text || '', ctx);
    return {
      title: p.title,
      deadline: p.deadline,
      estimatedDuration: p.estimatedDuration,
      priority: p.priority,
      project: p.project,
      found: {
        deadline: p.deadline != null,
        duration: p.estimatedDuration !== (ctx.defaultDur || DEFAULT_DURATION)
      }
    };
  }

  /* ---------------- API: capture + edit ---------------- */

  function add(text, patch) {
    const raw = String(text || '').trim();
    const p = parse(raw);
    const fields = cleanPatch({
      title: p.title || raw,
      deadline: p.deadline,
      estimatedDuration: p.estimatedDuration,
      priority: p.priority,
      project: p.project,
      ...(patch && typeof patch === 'object' ? patch : {})
    });
    const item = {
      id: U.uid(),
      text: raw,
      fields,
      found: p.found,
      status: 'new',
      createdAt: Date.now()
    };
    const items = [item, ...row().items];
    save(items);
    return item;
  }

  const items = () => row().items.slice().sort((a, b) => b.createdAt - a.createdAt);
  const count = () => row().items.filter(it => it.status === 'new').length;

  function update(id, fieldsPatch) {
    return touch(id, it => {
      it.fields = { ...it.fields, ...cleanPatch(fieldsPatch) };
      return it;
    });
  }

  function remove(id) {
    const items = row().items;
    const next = items.filter(it => it.id !== id);
    if (next.length !== items.length) save(next);
    return next.length !== items.length;
  }

  function archive(id) {
    return touch(id, it => {
      it.status = 'archived';
      it.archivedAt = Date.now();
      return it;
    });
  }

  /* ---------------- API: confirm → real workflow ---------------- */

  /* Build the task object WITHOUT creating it. Shared by schedule and
     scheduleAll so a manual { date, start } can pin exactly one block:
     'protected' flexibility makes the planner keep an anchored block
     (keptBlocksForTarget) and only fill the deficit around it. */
  /** @param {any} item @param {{ date?: string, start?: number }} [opts] */
  function taskForItem(item, { date, start } = {}) {
    const f = item.fields || {};
    const t = {
      title: f.title || cleanTitle(item.text) || '(untitled task)',
      project: f.project || '',
      deadline: f.deadline || null,
      estimatedDuration: f.estimatedDuration || DEFAULT_DURATION,
      priority: f.priority || 'med',
      energyLevel: 'medium',
      splittable: true,
      minimumBlock: 25,
      schedulingMode: 'auto',
      dependencies: [],
      blocks: []
    };
    const hasManualSlot = /^\d{4}-\d{2}-\d{2}$/.test(date || '') && Number.isFinite(+start) && +start >= 0;
    if (hasManualSlot) {
      t.flexibility = 'protected';
      t.blocks = [{
        date, start: +start, end: +start + (f.estimatedDuration || DEFAULT_DURATION), done: false
      }];
    }
    return t;
  }

  /* opts.date / opts.start pin one block (manual scheduling); without them
     the planner places the task automatically. The caller pressing
     Schedule IS the explicit confirmation — nothing here runs on capture. */
  function schedule(id, opts = {}) {
    const item = findItem(id);
    if (!item) return null;
    const t = S().addTask(taskForItem(item, opts));
    if (opts && opts.date) S().scheduleTasks([t.id], { days: [opts.date] });
    else S().scheduleTasks([t.id], { scope: 'week' });
    remove(id);
    return t;
  }

  function scheduleAll(opts = {}) {
    const open = row().items.filter(it => it.status === 'new');
    return open.map(it => schedule(it.id, opts));
  }

  /** @param {string} id @param {{ frequency?: number, period?: string }} [opts] */
  function toRoutine(id, { frequency, period } = {}) {
    const item = findItem(id);
    if (!item) return null;
    const f = item.fields || {};
    const rt = R().setRoutine({
      title: f.title || cleanTitle(item.text) || 'Routine',
      frequency, period,
      durationMin: f.estimatedDuration || DEFAULT_DURATION
    });
    remove(id);
    return rt;
  }

  function setProject(id, project) {
    return touch(id, it => {
      it.fields = { ...it.fields, project: String(project == null ? '' : project).trim() };
      return it;
    });
  }

  /* ---------------- API: modal UI ---------------- */

  /* Low-friction by construction: one big input, Enter captures and
     refocuses it, each row edits fields inline and saves on change — no
     save button, no second workflow. Escape closes (app-level handler
     calls UI.closeTop, which pops this modal). */
  function open() {
    /** @type {any} */
    let m;
    const wrap = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, 'Inbox')),
      U.el('div', { class: 'modal-body' }),
      U.el('div', { class: 'modal-foot' },
        U.el('button', { class: 'btn', onclick: () => m.close() }, 'Close')));
    const body = wrap.querySelector('.modal-body');

    const capture = U.el('input', {
      type: 'text',
      class: 'inbox-capture',
      placeholder: 'Capture — e.g. “Physics past paper before Friday 90 min”',
      'aria-label': 'Capture an item to remember',
      style: 'width:100%;min-height:44px;font-size:16px;box-sizing:border-box'
    });
    body.append(capture);

    const listWrap = U.el('div', { style: 'margin-top:12px' });
    body.append(listWrap);

    function hintFor(it) {
      const bits = [];
      if (it.found && !it.found.duration) bits.push('no duration found — using 60 min');
      if (it.found && !it.found.deadline) bits.push('no deadline found');
      return bits.length ? U.el('div', {
        class: 'inbox-hint',
        style: 'font-size:11px;opacity:.7;margin:2px 0 6px'
      }, bits.join(' · ')) : null;
    }

    function rowEl(it) {
      const f = it.fields || {};
      const on = (ev, fn) => ({ [ev]: fn });

      const titleIn = U.el('input', {
        type: 'text', value: f.title || '',
        'aria-label': 'Item title',
        style: 'flex:1;min-width:120px;min-height:32px',
        ...on('change', e => { update(it.id, { title: e.target.value }); refresh(); })
      });
      const dateIn = U.el('input', {
        type: 'date', value: f.deadline || '',
        'aria-label': 'Deadline date',
        style: 'min-height:32px',
        ...on('change', e => { update(it.id, { deadline: e.target.value }); refresh(); })
      });
      const minIn = U.el('input', {
        type: 'number', min: 5, max: 6000, step: 5,
        value: f.estimatedDuration || DEFAULT_DURATION,
        'aria-label': 'Estimated minutes',
        style: 'width:74px;min-height:32px',
        ...on('change', e => { update(it.id, { estimatedDuration: e.target.value }); refresh(); })
      });
      const projIn = U.el('input', {
        type: 'text', value: f.project || '', placeholder: 'Project',
        'aria-label': 'Project',
        style: 'width:110px;min-height:32px',
        ...on('change', e => { setProject(it.id, e.target.value); refresh(); })
      });
      const prioSel = U.el('select', {
        'aria-label': 'Priority',
        style: 'min-height:32px',
        ...on('change', e => { update(it.id, { priority: e.target.value }); refresh(); })
      }, ...[['high', 'High'], ['med', 'Med'], ['low', 'Low']].map(([v, l]) =>
        U.el('option', { value: v, ...(f.priority === v ? { selected: 'selected' } : {}) }, l)));

      const act = (label, fn, primary) => U.el('button', {
        class: 'btn' + (primary ? ' primary' : ''),
        'aria-label': label + ' “' + (f.title || it.text || 'item') + '”',
        style: 'min-height:44px',
        onclick: fn
      }, label);

      const actions = U.el('div', {
        style: 'display:flex;gap:6px;flex-wrap:wrap;margin-top:6px'
      },
        act('Schedule', () => { const t = schedule(it.id); refresh();
          if (t && globalThis.UI) UI.toast('Scheduled “' + t.title + '”'); }, true),
        act('Make recurring…', () => {
          if (!globalThis.Routines) return;
          const rt = toRoutine(it.id, { frequency: 3, period: 'week' });
          refresh();
          if (rt && globalThis.UI) UI.toast('Recurring: “' + rt.title + '” 3×/week');
        }),
        act('Project', () => { projIn.focus(); projIn.select && projIn.select(); }),
        act('Archive', () => { archive(it.id); refresh(); }),
        act('Delete', () => { remove(it.id); refresh(); }));

      return U.el('div', {
        class: 'inbox-row',
        style: 'border-top:1px solid rgba(128,128,128,.25);padding:8px 0'
      },
        hintFor(it),
        U.el('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center' },
          titleIn, dateIn, minIn, projIn, prioSel),
        actions);
    }

    function refresh() {
      listWrap.textContent = '';
      const all = items();
      if (!all.length) {
        listWrap.append(U.el('div', {
          class: 'inbox-empty',
          style: 'opacity:.7;padding:12px 0'
        }, 'Nothing captured yet. Type above and press Enter.'));
        return;
      }
      for (const it of all) listWrap.append(rowEl(it));
    }

    capture.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const txt = capture.value.trim();
      if (!txt) return;
      add(txt);
      capture.value = '';
      refresh();
      capture.focus();
    });

    refresh();
    capture.focus();
    m = UI.openModal(wrap);
    return m;
  }

  return {
    parse, add, items, count, update, remove, archive,
    schedule, scheduleAll, toRoutine, setProject, open
  };
})();

if (typeof globalThis !== "undefined") { const _g = /** @type {any} */ (globalThis); _g["Inbox"] = Inbox; }
