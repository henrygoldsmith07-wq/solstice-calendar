'use strict';
/* ------------------------------------------------------------------ *
 * Inbox — extremely low-friction capture.
 *
 * Type "Physics past paper before Friday 90 min" and Solstice extracts
 * the title, deadline and duration (reusing the SAME parser quick-add
 * uses — NLP.parseTaskFields). You confirm or edit the result, then let
 * it sit until you are ready: schedule it automatically, schedule it
 * manually, make it recurring, assign a project, or archive it.
 *
 * Items are durable syncState rows (the pattern js/routines.js uses):
 * local-first, multi-tab safe, no account. Creating a task from an item
 * goes through the normal Store APIs so undo and scheduling invariants
 * hold.
 * ------------------------------------------------------------------ */
const Inbox = (() => {

  const rowKey = id => 'inbox:' + id;

  function normalizeItem(r) {
    return {
      id: r.id || 'ib-' + Math.random().toString(36).slice(2, 10),
      text: String(r.text || ''),
      title: String(r.title || '(untitled)'),
      project: String(r.project || ''),
      deadline: /^\d{4}-\d{2}-\d{2}$/.test(r.deadline) ? r.deadline : null,
      durationMin: Math.max(5, parseInt(r.durationMin, 10) || 60),
      priority: ['high', 'med', 'low'].includes(r.priority) ? r.priority : 'med',
      status: ['new', 'scheduled', 'archived'].includes(r.status) ? r.status : 'new',
      createdAt: r.createdAt || Date.now(),
      scheduledTaskId: r.scheduledTaskId || null
    };
  }

  function all() {
    const rows = Store.allSyncRows();
    return Object.keys(rows)
      .filter(k => k.startsWith('inbox:'))
      .map(k => normalizeItem(rows[k]))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  const list = () => all();
  const count = () => all().filter(i => i.status === 'new').length;

  function save(item) {
    const it = normalizeItem(item);
    Store.setSyncRow(rowKey(it.id), it);
    return it;
  }

  function remove(id) {
    Store.delSyncRow(rowKey(id));
  }

  /* Parse a capture line into a NEW inbox item (status 'new'). */
  function capture(text) {
    const fields = (globalThis.NLP && NLP.parseTaskFields)
      ? NLP.parseTaskFields(text, { today: U.today(), defaultDur: 60 })
      : { title: text.trim(), estimatedDuration: 60, deadline: null, project: '', priority: 'med' };
    const item = normalizeItem({
      id: 'ib-' + Math.random().toString(36).slice(2, 10),
      text: String(text || ''),
      title: fields.title || String(text || '').trim(),
      project: fields.project || '',
      deadline: fields.deadline || null,
      durationMin: fields.estimatedDuration || 60,
      priority: fields.priority || 'med',
      status: 'new',
      createdAt: Date.now()
    });
    return { item, preview: fields };
  }

  function add(text) {
    const { item } = capture(text);
    return save(item);
  }

  /* Turn an item into a real task + schedule it. Returns { task, ok }. */
  function scheduleNow(id) {
    const item = all().find(i => i.id === id);
    if (!item || item.status === 'scheduled') return { ok: false };
    const task = Store.addTask({
      title: item.title, project: item.project,
      deadline: item.deadline, estimatedDuration: item.durationMin,
      priority: item.priority
    });
    Store.scheduleTasks([task.id]);
    save({ ...item, status: 'scheduled', scheduledTaskId: task.id });
    return { ok: true, task, unscheduledMin: +task.unscheduled || 0 };
  }

  function scheduleAll() {
    const results = [];
    for (const it of all().filter(i => i.status === 'new')) {
      results.push({ id: it.id, ...scheduleNow(it.id) });
    }
    return results;
  }

  function archive(id) {
    const item = all().find(i => i.id === id);
    if (!item) return null;
    return save({ ...item, status: 'archived' });
  }

  function restore(id) {
    const item = all().find(i => i.id === id);
    if (!item) return null;
    return save({ ...item, status: 'new' });
  }

  function update(id, patch) {
    const item = all().find(i => i.id === id);
    if (!item) return null;
    return save({ ...item, ...patch, id: item.id });
  }

  function projects() {
    const set = new Set();
    for (const t of Store.tasks()) if (t.project) set.add(t.project);
    for (const i of all()) if (i.project) set.add(i.project);
    return [...set].sort();
  }

  return {
    list, all, count, save, remove, capture, add,
    scheduleNow, scheduleAll, archive, restore, update, projects, normalizeItem
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Inbox"] = Inbox; }

