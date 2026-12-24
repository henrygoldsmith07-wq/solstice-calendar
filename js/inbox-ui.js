'use strict';
/* ------------------------------------------------------------------ *
 * InboxUI — the surface: one capture field with an editable extraction
 * preview, then the list with per-item actions. Keyboard-first,
 * responsive, accessible.
 * ------------------------------------------------------------------ */
const InboxUI = (() => {

  function open() {
    const modal = UI.openModal(U.el('div', { class: 'ib-wrap' }));
    const wrap = modal.modal.querySelector('.ib-wrap');
    renderInto(wrap, () => modal.close());
    return modal;
  }

  function renderSection(host) {
    renderInto(host, null, { compact: true });
  }

  function renderInto(host, onClose, opts = {}) {
    const compact = !!opts.compact;
    host.replaceChildren();
    host.classList.add('ib-wrap');

    if (!compact) {
      host.append(U.el('h2', { class: 'ib-title' }, 'Inbox'));
    }

    /* capture row: type → editable preview → Add to inbox */
    const input = U.el('input', {
      type: 'text', class: 'ib-input',
      placeholder: 'Physics past paper before Friday 90 min',
      'aria-label': 'Capture a task for later'
    });
    host.append(input);

    const preview = U.el('div', { class: 'ib-preview' });
    host.append(preview);

    let parsed = null;
    const renderPreview = () => {
      preview.replaceChildren();
      if (!parsed) return;
      const f = parsed.preview;
      const titleIn = U.el('input', { type: 'text', class: 'ib-p-title', value: parsed.item.title, 'aria-label': 'Title' });
      const dueIn = U.el('input', { type: 'date', class: 'ib-p-due', 'aria-label': 'Deadline' });
      if (parsed.item.deadline) dueIn.value = parsed.item.deadline;
      const durIn = U.el('input', { type: 'number', class: 'ib-p-dur', min: '5', step: '5', value: String(parsed.item.durationMin), 'aria-label': 'Duration in minutes' });
      const addBtn = U.el('button', { class: 'btn primary' }, 'Add to inbox');
      addBtn.addEventListener('click', () => {
        Inbox.save({
          ...parsed.item,
          title: titleIn.value.trim() || parsed.item.title,
          deadline: /^\d{4}-\d{2}-\d{2}$/.test(dueIn.value) ? dueIn.value : null,
          durationMin: Math.max(5, parseInt(durIn.value, 10) || 60)
        });
        parsed = null; input.value = '';
        renderPreview(); renderList();
        input.focus();
      });
      const cancel = U.el('button', { class: 'btn ghost' }, 'Discard');
      cancel.addEventListener('click', () => { parsed = null; input.value = ''; renderPreview(); input.focus(); });
      preview.append(
        U.el('div', { class: 'ib-p-row' },
          U.el('span', { class: 'ib-p-label' }, 'Title'), titleIn),
        U.el('div', { class: 'ib-p-row' },
          U.el('span', { class: 'ib-p-label' }, 'Deadline'), dueIn,
          U.el('span', { class: 'ib-p-label' }, 'Duration'), durIn),
        U.el('div', { class: 'ib-p-actions' }, addBtn, cancel));
      void f;
    };

    input.addEventListener('input', () => {
      const txt = input.value.trim();
      if (!txt) { parsed = null; renderPreview(); return; }
      parsed = Inbox.capture(txt);
      renderPreview();
    });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const firstBtn = preview.querySelector('.btn.primary');
        if (firstBtn) firstBtn.click();
        else if (input.value.trim()) {
          Inbox.add(input.value.trim());
          input.value = ''; parsed = null;
          renderPreview(); renderList();
        }
      }
    });

    /* filter row */
    let filter = 'new';
    const filters = U.el('div', { class: 'ib-filters', role: 'tablist' });
    const listHost = U.el('div', { class: 'ib-list' });
    const mkFilter = (id, label) => {
      const b = U.el('button', {
        class: 'btn ghost ib-filter' + (filter === id ? ' on' : ''), role: 'tab',
        'aria-selected': String(filter === id)
      }, label);
      b.addEventListener('click', () => {
        filter = id;
        for (const el2 of filters.querySelectorAll('.ib-filter')) {
          el2.classList.toggle('on', el2 === b);
          el2.setAttribute('aria-selected', String(el2 === b));
        }
        renderList();
      });
      return b;
    };
    filters.append(mkFilter('new', 'New'), mkFilter('scheduled', 'Scheduled'),
      mkFilter('archived', 'Archived'), mkFilter('all', 'All'));
    host.append(filters, listHost);

    function renderList() {
      listHost.replaceChildren();
      const items = Inbox.list().filter(i => filter === 'all' || i.status === filter);
      if (!items.length) {
        listHost.append(U.el('div', { class: 'ib-empty' },
          filter === 'new' ? 'Nothing waiting — capture something above.' : 'Nothing here.'));
        return;
      }
      for (const it of items) listHost.append(itemRow(it, renderList));
      if (filter === 'new') {
        const bulk = U.el('button', { class: 'btn' }, 'Schedule all');
        bulk.addEventListener('click', () => {
          const results = Inbox.scheduleAll();
          const bad = results.filter(r => r.unscheduledMin > 0).length;
          UI.toast(`Scheduled ${results.length} task${results.length === 1 ? '' : 's'}` +
            (bad ? ` — ${bad} still need${bad === 1 ? 's' : ''} a home` : ''),
            { label: 'Undo', onClick: () => { for (let i = 0; i < results.length; i++) Store.undo(); } });
          renderList();
        });
        listHost.append(U.el('div', { class: 'ib-bulk' }, bulk));
      }
    }

    function itemRow(it, refresh) {
      const row = U.el('div', {
        class: 'ib-row' + (it.status !== 'new' ? ' ' + it.status : ''),
        tabindex: '0', role: 'group', 'aria-label': `Inbox item ${it.title}`
      });
      const meta = [];
      if (it.deadline) meta.push('due ' + U.fmtDayShort(it.deadline));
      meta.push(U.fmtDur(it.durationMin));
      if (it.project) meta.push(it.project);
      row.append(
        U.el('div', { class: 'ib-row-main' },
          U.el('span', { class: 'ib-row-title' }, it.title),
          U.el('span', { class: 'ib-row-meta' }, meta.join(' · '))));

      const actions = U.el('div', { class: 'ib-row-actions' });
      const act = (label, fn, cls) => {
        const b = U.el('button', { class: 'btn tiny ' + (cls || ''), 'aria-label': `${label}: ${it.title}` }, label);
        b.addEventListener('click', fn);
        return b;
      };

      let primary = null;
      if (it.status === 'new') {
        primary = () => {
          const r = Inbox.scheduleNow(it.id);
          if (r.ok) {
            UI.toast(`“${it.title}” scheduled` +
              (r.unscheduledMin > 0 ? ` — ${U.fmtDur(r.unscheduledMin)} still needs a home` : ''),
              { label: 'Undo', onClick: () => Store.undo() });
          } else UI.toast('Could not schedule that');
          refresh();
        };
        actions.append(act('Schedule now', primary, 'primary'));
        actions.append(act('Edit', () => {
          if (!(globalThis.TaskUI && TaskUI.openTaskModal)) { UI.toast('Task editor is not available'); return; }
          if (onClose) onClose();
          TaskUI.openTaskModal({
            prefill: {
              title: it.title, project: it.project, deadline: it.deadline,
              estimatedDuration: it.durationMin, priority: it.priority
            }
          });
          Inbox.archive(it.id);
          refresh();
        }));
        actions.append(act('Project', () => {
          if (actions.querySelector('.ib-p-inline')) return;
          const input = U.el('input', { type: 'text', class: 'ib-p-inline', value: it.project || '', placeholder: 'Project', 'aria-label': `Project for ${it.title}` });
          const save = U.el('button', { class: 'btn tiny primary' }, 'Save');
          const cancel = U.el('button', { class: 'btn tiny ghost' }, 'Cancel');
          const done = () => { input.remove(); save.remove(); cancel.remove(); };
          save.addEventListener('click', () => { Inbox.update(it.id, { project: input.value.trim() }); refresh(); });
          cancel.addEventListener('click', done);
          input.addEventListener('keydown', e => {
            if (e.key === 'Enter') { e.preventDefault(); Inbox.update(it.id, { project: input.value.trim() }); refresh(); }
            if (e.key === 'Escape') { e.stopPropagation(); done(); }
          });
          actions.append(input, save, cancel);
          input.focus();
        }));
        actions.append(act('Archive', () => { Inbox.archive(it.id); refresh(); }, 'ghost'));
      } else if (it.status === 'scheduled') {
        primary = () => { Inbox.update(it.id, { status: 'new' }); refresh(); };
        actions.append(U.el('span', { class: 'ib-row-note' }, 'Scheduled ✓'));
        actions.append(act('Undo to inbox', primary, 'ghost'));
      } else {
        primary = () => { Inbox.restore(it.id); refresh(); };
        actions.append(act('Restore', primary, 'ghost'));
        const del = act('Delete', () => {
          if (!del.dataset.confirm) {
            del.dataset.confirm = '1';
            del.textContent = 'Confirm delete';
            del.classList.add('danger');
            del.setAttribute('aria-label', `Confirm delete: ${it.title}`);
            const cancel = act('Cancel', () => {
              delete del.dataset.confirm;
              del.textContent = 'Delete';
              del.classList.remove('danger');
              del.setAttribute('aria-label', `Delete: ${it.title}`);
              cancel.remove();
            }, 'ghost');
            del.after(cancel);
            del.focus();
            return;
          }
          Inbox.remove(it.id); refresh();
        }, 'ghost');
        actions.append(del);
      }
      row.append(actions);
      if (primary) {
        row.addEventListener('click', e => {
          if (e.target.closest('button, input')) return;
          primary();
        });
        row.addEventListener('keydown', e => {
          if (e.target !== row) return;
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          primary();
        });
      }
      return row;
    }

    renderList();
    if (!compact) setTimeout(() => input.focus(), 40);
  }

  return { open, renderSection };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["InboxUI"] = InboxUI; }
