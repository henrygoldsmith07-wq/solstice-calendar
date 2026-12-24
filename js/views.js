'use strict';
/* ------------------------------------------------------------------ *
 * Views — Day / Week / Month / Year / Agenda rendering and the
 * pointer interaction system (create-drag, move, resize, day moves).
 * ------------------------------------------------------------------ */
const Views = (() => {

  const S = {
    view: 'week',
    anchor: U.today(),
    flashKey: null,
    scrollToNow: true,
    nowRefs: null
  };

  const hourH = () => Store.settings().hourH || 48;
  const snap = m => Math.round(m / 15) * 15;

  /* ---------------- mobile ---------------- */

  const mqMobile = (typeof matchMedia === 'function')
    ? matchMedia('(max-width: 700px)') : null;
  const isMobile = () => !!(mqMobile && mqMobile.matches);

  /* long-press (touch): fires fn after 500ms; sets el.__lp so the
     synthetic click that follows is swallowed by tap handlers */
  function attachLongPress(el, fn) {
    let timer = null;
    el.addEventListener('touchstart', () => {
      timer = setTimeout(() => { el.__lp = true; fn(); }, 500);
    }, { passive: true });
    ['touchmove', 'touchend', 'touchcancel'].forEach(ev =>
      el.addEventListener(ev, () => clearTimeout(timer), { passive: true }));
  }

  /* horizontal swipe day-to-day navigation */
  function attachSwipe(el, onNext, onPrev) {
    let x0 = null, y0 = null;
    el.addEventListener('touchstart', e => {
      x0 = e.touches[0].clientX; y0 = e.touches[0].clientY;
    }, { passive: true });
    el.addEventListener('touchend', e => {
      if (x0 == null) return;
      const dx = e.changedTouches[0].clientX - x0;
      const dy = e.changedTouches[0].clientY - y0;
      x0 = null;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) (dx < 0 ? onNext : onPrev)();
    }, { passive: true });
  }

  /* absolute minute span of a timed occ, measured from its start day */
  function absSpan(occ) {
    const off = U.diffDays(occ.date, occ.enddate || occ.date);
    const s = occ.start;
    const e = off * 1440 + occ.end;
    return { s, e: Math.max(e, s + 5) };
  }
  const durOf = occ => { const a = absSpan(occ); return a.e - a.s; };

  /* Travel-mode helper: occurrence times converted into the viewer's
     display zone when the event carries an explicit IANA zone. */
  function dispInfo(occ) {
    if (!occ || !occ.ev || occ.start == null) return null;
    const src = occ.ev.tz;
    if (!src || !TZ.isValidZone(src)) return null;
    const target = TZ.isValidZone(Store.settings().displayTz) ? Store.settings().displayTz : TZ.localZone;
    if (!target || target === src) return null;
    const srcS = typeof TZ.convertWall === 'function'
      ? TZ.convertWall(occ.date, occ.start, src, target)
      : TZ.utcToWall(TZ.wallToUtc(occ.date, occ.start, src), target);
    const dur = occ.end != null ? ((occ.end - occ.start + 1440) % 1440) || 1440 : 60;
    let endMin = srcS.min + dur, endDate = srcS.ymd;
    while (endMin >= 1440) { endMin -= 1440; endDate = U.addDays(endDate, 1); }
    const span = occ.enddate ? U.diffDays(occ.date, occ.enddate) : 0;
    let enddate = endDate;
    if (span) enddate = U.addDays(srcS.ymd, span);
    return {
      date: srcS.ymd, start: srcS.min, end: endMin, enddate,
      origDate: occ.date, origStart: occ.start, origEnd: occ.end,
      origZone: src, dispZone: target,
      origLabel: `${U.fmtTimeShort(occ.start)} ${TZ.shortZone(src)}`,
      dispLabel: `${U.fmtTimeShort(srcS.min)} ${TZ.shortZone(target)}`
    };
  }

  function withTravel(occs) {
    return occs.map(o => {
      const di = dispInfo(o);
      return di ? { ...o, __disp: di,
        date: di.date, start: di.start, end: di.end, enddate: di.enddate,
        __orig: { date: o.date, start: o.start } } : o;
    });
  }

  /* portion of a timed occ visible on day ymd → {s,e,contB,contA} | null */
  function clipToDay(occ, ymd) {
    const k = U.diffDays(occ.date, ymd);
    const { s, e } = absSpan(occ);
    const dayS = k * 1440, dayE = dayS + 1440;
    const cs = Math.max(s, dayS), ce = Math.min(e, dayE);
    if (ce <= cs) return null;
    return { s: cs - dayS, e: ce - dayS, contB: s < dayS, contA: e > dayE };
  }

  /* ---------------- generic pointer drag ---------------- */

  function beginPointer(e, h) {
    const startX = e.clientX, startY = e.clientY;
    let moved = false, done = false;
    const move = ev => {
      if (done) return;
      if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 5) {
        moved = true;
        h.onStart && h.onStart(ev);
      }
      if (moved) h.onMove && h.onMove(ev, { startX, startY });
    };
    const up = ev => {
      if (done) return;
      done = true;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (moved) { h.onEnd && h.onEnd(ev, { startX, startY }); }
      else { h.onClick && h.onClick(ev); }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    if (h.alwaysPrevent !== false) e.preventDefault();
  }

  function timeChip(text) {
    const chip = U.el('div', { class: 'drag-time-chip' }, text);
    document.body.append(chip);
    return chip;
  }

  /* ---- drop-on-calendar-in-sidebar support ---- */
  let calHintEl = null;
  const elFromPoint = (x, y) => (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null);
  function calUnderPointer(ev) {
    const row = elFromPoint(ev.clientX, ev.clientY)?.closest('.cal-row[data-cal-id]');
    if (calHintEl && calHintEl !== row) calHintEl.classList.remove('drop-hint');
    calHintEl = row || null;
    if (calHintEl) calHintEl.classList.add('drop-hint');
    return row ? row.dataset.calId : null;
  }
  function clearCalHint() {
    if (calHintEl) calHintEl.classList.remove('drop-hint');
    calHintEl = null;
  }
  function changeCalendar(occ, calId) {
    if (Store.isReadOnlyEvent(occ.id)) { UI.toast("Read-only — this event comes from a subscription"); return; }
    if (!calId || occ.calId === calId || !Store.findEvent(occ.id)) return;
    Store.updateEvent(occ.id, { calId });
    const c = Store.calById(calId);
    UI.toast(`Moved “${occ.title}” to ${c ? c.name : 'calendar'}`, { label: 'Undo', onClick: () => Store.undo() });
  }

  /* ================================================================== *
   * DAY / WEEK TIME GRID
   * ================================================================== */

  function renderGrid(host, nd, first) {
    const days = Array.from({ length: nd }, (_, i) => U.addDays(first, i));
    const occs = Store.expand(U.addDays(first, -2), U.addDays(days[nd - 1], 2));
    const timed = occs.filter(o => o.start != null && !o.isHoliday);
    const allday = occs.filter(o => o.start == null || o.isHoliday);

    // Travel mode: shift timed occurrences into the display zone so a
    // 10:00 Europe/London flight shows as 05:00 America/Toronto.
    const dispTimed = timed.map(o => {
      const di = dispInfo(o);
      return di ? { ...o, __disp: di,
        date: di.date, start: di.start, end: di.end, enddate: di.enddate,
        __orig: { date: o.date, start: o.start } } : o;
    });

    // Day pressure: how committed each visible day actually is. Computed
    // from the display-zone occurrences, so travel mode shifts it too.
    const pressureFor = new Map();
    for (const d of days) pressureFor.set(d, Pressure.forDay(d, dispTimed));

    const wrap = U.el('div', { class: 'grid-view', style: `--nd:${nd}` });
    wrap.style.setProperty('--hour-h', hourH() + 'px');

    /* header */
    const heads = U.el('div', { class: 'gv-day-heads' });
    for (const d of days) {
      const dt = U.fromYMD(d);
      const pressure = pressureFor.get(d);
      const note = Pressure.summarize(pressure);
      const parts = [
        U.el('div', { class: 'dow' }, U.DOWS_S[dt.getDay()]),
        U.el('div', { class: 'dom' }, String(dt.getDate()))
      ];
      // Only a day with something to say gets a dot: a clear day stays clean.
      if (note) {
        parts.push(U.el('span', {
          class: 'gv-pressure ' + pressure.level,
          title: note,
          'aria-label': U.fmtDayLong(d) + ': ' + note,
          role: 'img'
        }));
      }
      heads.append(U.el('div', {
        class: 'gv-day-head' + (d === U.today() ? ' today' : ''),
        title: note ? U.fmtDayLong(d) + ' — ' + note : U.fmtDayLong(d),
        onclick: () => { S.anchor = d; setView('day'); }
      }, ...parts));
    }
    wrap.append(U.el('div', { class: 'gv-head' }, U.el('div', { class: 'gv-gutter-head' }), heads));

    /* all-day row */
    const region = U.el('div', { class: 'gv-allday-region' });
    renderBanners(region, allday, days);
    wrap.append(U.el('div', { class: 'gv-allday' },
      U.el('div', { class: 'gv-allday-gutter' }, U.el('span', null, 'All day')), region));

    /* body */
    const body = U.el('div', { class: 'gv-body' });
    const canvas = U.el('div', { class: 'gv-canvas', style: `height:${24 * hourH()}px` });
    const gutter = U.el('div', { class: 'gv-gutter' });
    for (let h = 1; h < 24; h++) {
      gutter.append(U.el('div', { class: 'gv-hour', style: `top:${h * hourH()}px` }, U.fmtTimeShort(h * 60)));
    }
    // Secondary timezone axis (optional): a second hour column for a
    // different IANA zone alongside the primary one.
    const secZone = Store.settings().secondaryTz || '';
    let secGutter = null;
    if (TZ.isValidZone(secZone) && secZone !== (Store.settings().displayTz || TZ.localZone)) {
      secGutter = U.el('div', { class: 'gv-gutter sec', title: secZone });
      for (let h = 1; h < 24; h++) {
        const w = TZ.convertWall(days[0], h * 60,
          TZ.isValidZone(Store.settings().displayTz) ? Store.settings().displayTz : TZ.localZone,
          secZone);
        const label = U.fmtTimeShort(w.min) + ' ' + TZ.shortZone(secZone).slice(0, 3);
        secGutter.append(U.el('div', { class: 'gv-hour sec', style: `top:${h * hourH()}px` }, label));
      }
    }
    const cols = U.el('div', { class: 'gv-cols' });
    for (let i = 0; i < nd; i++) {
      cols.append(U.el('div', {
        class: 'gv-col', 'data-i': i,
        style: `left: calc(100% / ${nd} * ${i}); width: calc(100% / ${nd})`
      }));
    }

    /* timed event blocks (travel-mode: already shifted into display zone) */
    const byDay = new Map(days.map(d => [d, []]));
    for (const o of dispTimed) {
      for (const d of days) {
        const cl = clipToDay(o, d);
        if (cl) byDay.get(d).push({ occ: o, ...cl });
      }
    }
    for (let i = 0; i < days.length; i++) {
      for (const it of U.layoutLanes(byDay.get(days[i]))) {
        const occ = it.occ;
        const c = Store.calById(occ.calId);
        const top = it.s / 60 * hourH();
        const h = Math.max(15, (it.e - it.s) / 60 * hourH() - 1);
        const total = it.totalCols || 1, col = it.col || 0, span = it.laneCols || 1;
        const block = U.el('div', {
          class: 'evt' + (h < 34 ? ' tiny-block' : '') + (it.contB ? ' cont-before' : '') + (it.contA ? ' cont-after' : '') + (occ.isTask ? ' evt-task' : '') + (occ.done ? ' done' : '') + (occ.__disp ? ' evt-travel' : ''),
          style: `--ec:${c.color};top:${top}px;height:${h}px;` +
                 `left: calc(100% / ${nd} * ${(i + col / total).toFixed(4)} + 2px);` +
                 `width: calc(100% / ${nd} * ${(span / total).toFixed(4)} - 4px);`,
          'data-key': occ.key,
          title: `${occ.isTask ? '[task] ' : ''}${occ.title} · ${U.fmtTimeShort(it.s)} – ${U.fmtTimeShort(Math.min(it.e, 1439))}` +
                 (occ.__disp ? ` · ${occ.__disp.origLabel}` : '')
        },
          U.el('div', { class: 'evt-time' },
            U.fmtTimeShort(it.s) + (it.e > it.s + 0 ? ' – ' + U.fmtTimeShort(Math.min(it.e, 1439)) : '') +
            (occ.__disp ? ` · ${occ.__disp.origLabel}` : '')),
          U.el('div', { class: 'evt-title' }, occ.title),
          U.el('div', { class: 'rz rz-n' }), U.el('div', { class: 'rz rz-s' }));
        attachBlockHandlers(block, occ, days, cols, nd);
        cols.append(block);
      }
    }

    /* now line */
    const todayIdx = days.indexOf(U.today());
    if (todayIdx >= 0) {
      const line = U.el('div', { class: 'now-line', style: `top:${U.nowMin() / 60 * hourH()}px` });
      cols.append(line);
      const chip = U.el('div', { class: 'now-chip', style: `top:${U.nowMin() / 60 * hourH()}px` }, U.fmtTimeShort(U.nowMin()));
      gutter.append(chip);
      S.nowRefs = { line, chip, dayLeftFrac: todayIdx / nd, nd };
    } else {
      S.nowRefs = null;
    }

    if (secGutter) canvas.append(gutter, secGutter, cols);
    else canvas.append(gutter, cols);
    body.append(canvas);
    wrap.append(body);
    host.append(wrap);

    /* create-drag on empty columns */
    for (const colEl of cols.querySelectorAll('.gv-col')) {
      attachCreateHandler(colEl, cols, days, +colEl.dataset.i, nd);
    }

    /* scroll: restore or jump to ~now */
    const prev = host.__scroll;
    if (prev != null && !S.scrollToNow) body.scrollTop = prev;
    else {
      const nowM = todayIdx >= 0 ? U.nowMin() : 9 * 60;
      body.scrollTop = Math.max(0, (nowM - 90) / 60 * hourH());
    }
    S.scrollToNow = false;
    body.addEventListener('scroll', () => { host.__scroll = body.scrollTop; }, { passive: true });
  }

  function renderBanners(region, occs, days) {
    const nd = days.length;
    const items = [];
    for (const o of occs) {
      const s0 = U.diffDays(days[0], o.date);
      const e0 = U.diffDays(days[0], U.addDays(o.enddate || o.date, 1));
      const contB = s0 < 0, contA = e0 > nd;
      const s = Math.max(0, s0), e = Math.min(nd, e0);
      if (e <= s) continue;
      items.push({ occ: o, s, e, span: e - s, contB, contA });
    }
    const laid = U.layoutLanes(items);
    const lanes = laid.reduce((m, i) => Math.max(m, (i.col || 0) + 1), 1);
    region.style.minHeight = Math.max(26, lanes * 26 + 4) + 'px';
    for (const it of laid) {
      const occ = it.occ;
      const c = Store.calById(occ.calId);
      const col = it.col || 0;
      const bar = U.el('div', {
        class: 'bar' + (it.contB ? ' cont-before' : '') + (it.contA ? ' cont-after' : ''),
        style: `--ec:${c.color};top:${col * 26}px;color:${U.readableOn(c.color)};` +
               `left: calc(100% / ${nd} * ${it.s} + 2px); width: calc(100% / ${nd} * ${it.span} - 5px);`,
        'data-key': occ.key,
        title: `${occ.title}${occ.enddate && occ.enddate !== occ.date ? ' · ' + U.fmtRange(occ.date, occ.enddate) : ''}`
      },
        U.el('span', { class: 'bar-title' }, occ.title),
        U.el('div', { class: 'rz rz-w' }), U.el('div', { class: 'rz rz-e' }));
      attachBarHandlers(bar, occ, days, region);
      region.append(bar);
    }
    /* click empty area → create all-day */
    region.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.closest('.bar')) return;
      const rect = region.getBoundingClientRect();
      const idxAt = x => U.clamp(Math.floor((x - rect.left) / rect.width * days.length), 0, days.length - 1);
      let d0 = idxAt(e.clientX), d1 = d0, sel = null;
      beginPointer(e, {
        onStart: () => {
          sel = U.el('div', { class: 'drag-sel', style: 'top:3px;height:20px' });
          region.append(sel);
        },
        onMove: ev => {
          d1 = idxAt(ev.clientX);
          const a = Math.min(d0, d1), b = Math.max(d0, d1);
          sel.style.left = `calc(100% / ${days.length} * ${a} + 2px)`;
          sel.style.width = `calc(100% / ${days.length} * ${b - a + 1} - 5px)`;
        },
        onEnd: () => {
          sel.remove();
          const a = Math.min(d0, d1), b = Math.max(d0, d1);
          UI.openEventModal({ date: days[a], enddate: a === b ? null : days[b], allDay: true });
        },
        onClick: () => {
          UI.openEventModal({ date: days[d0], allDay: true });
        }
      });
    });
  }

  /* ---- timed block interactions ---- */

  function attachBlockHandlers(block, occ, days, cols, nd) {
    block.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const rz = e.target.classList.contains('rz') ? (e.target.classList.contains('rz-n') ? 'n' : 's') : null;
      const rects = () => cols.getBoundingClientRect();
      const orig = absSpan(occ);
      const dayOff = U.diffDays(days[0], occ.date);          // occ start day, week coords (days)
      const origS = dayOff * 1440 + orig.s, origE = origS + (orig.e - orig.s);
      const pMin = y => (y - rects().top) / hourH() * 60;    // week-absolute minutes
      let ghost = null, chip = null;
      const rm = () => { ghost && ghost.remove(); chip && chip.remove(); };

      beginPointer(e, {
        onStart: () => block.classList.add('drag-src'),
        onMove: (ev, st) => {
          if (!ghost) {
            ghost = U.el('div', { class: 'drag-ghost', style: `--ec:${Store.calById(occ.calId).color}` },
              U.el('div', { class: 'evt-title' }, occ.title));
            cols.append(ghost);
            chip = timeChip('');
          }
          let newS, newE;
          const p = pMin(ev.clientY);
          if (rz === 'n') {
            newS = U.clamp(snap(p), Math.max(0, origS - 1440), origE - 15);
            newE = origE;
          } else if (rz === 's') {
            newS = origS;
            newE = U.clamp(snap(p), origS + 15, nd * 1440);
          } else {
            const grab = pMin(st.startY) - origS;
            let fromY = snap(p - grab);
            const colW = rects().width / nd;
            const tDay = U.clamp(Math.floor((ev.clientX - rects().left) / colW), 0, nd - 1);
            const homeDay = U.clamp(Math.floor(origS / 1440), 0, nd - 1);
            if (tDay !== homeDay) {
              // pointer moved to another day column: day follows X, time-of-day follows Y
              fromY = tDay * 1440 + (((fromY % 1440) + 1440) % 1440);
            }
            newS = U.clamp(fromY, 0, nd * 1440 - (origE - origS));
            newE = newS + (origE - origS);
          }
          const d0 = Math.floor(newS / 1440), d1 = Math.floor((newE - 1) / 1440);
          const y0 = newS / 60 * hourH(), y1 = newE / 60 * hourH();
          ghost.style.top = y0 + 'px';
          ghost.style.height = (y1 - y0) + 'px';
          ghost.style.left = `calc(100% / ${nd} * ${d0} + 2px)`;
          ghost.style.width = `calc(100% / ${nd} * ${d1 - d0 + 1} - 6px)`;
          chip.textContent = `${U.fmtTimeShort(newS % 1440)} – ${U.fmtTimeShort(newE % 1440)}` +
            (d1 > d0 ? ` (+${d1 - d0}d)` : '');
          chip.style.left = ev.clientX + 'px';
          chip.style.top = ev.clientY + 'px';
          ghost.__newS = newS; ghost.__dur = newE - newS;
        },
        onEnd: (ev) => {
          rm();
          block.classList.remove('drag-src');
          const droppedCal = calUnderPointer(ev);
          clearCalHint();
          if (droppedCal) { changeCalendar(occ, droppedCal); return; }
          const newS = ghost.__newS, dur = ghost.__dur;
          if (newS == null) return;
          const dayIdx = Math.floor(newS / 1440);
          if (rz === 's') {
            applyTime(occ, occ.date, occ.start, dur);
          } else {
            applyTime(occ, days[U.clamp(dayIdx, 0, days.length - 1)], newS % 1440, dur);
          }
        },
        onClick: () => UI.openEventPopover(occ, block)
      });
    });
  }

  /* create-drag on empty grid space */
  function attachCreateHandler(colEl, cols, days, i, nd) {
    colEl.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.closest('.evt')) return;
      const rects = () => cols.getBoundingClientRect();
      const pMin = y => (y - rects().top) / hourH() * 60 + i * 1440;
      let start = null, sel = null;
      beginPointer(e, {
        onStart: ev => {
          start = U.clamp(snap(pMin(ev.clientY)), i * 1440, (i + 1) * 1440 - 15);
          sel = U.el('div', { class: 'drag-sel' });
          cols.append(sel);
        },
        onMove: ev => {
          const cur = U.clamp(snap(pMin(ev.clientY)), i * 1440, (i + 1) * 1440 - 15);
          const a = Math.min(start, cur), b = Math.max(start, cur);
          sel.style.top = a / 60 * hourH() + 'px';
          sel.style.height = Math.max(10, (b - a) / 60 * hourH()) + 'px';
          sel.style.left = `calc(100% / ${nd} * ${i} + 2px)`;
          sel.style.width = `calc(100% / ${nd} - 6px)`;
          sel.__b = b;
        },
        onEnd: () => { sel.remove(); commitCreate(start % 1440, Math.max(15, (sel.__b ?? start) - start)); },
        onClick: ev => {
          const m = U.clamp(snap(pMin(ev.clientY)), i * 1440, (i + 1) * 1440 - 15) % 1440;
          commitCreate(m, 0);
        }
      });
      function commitCreate(startMin, dur) {
        const def = Store.settings().defaultDur || 60;
        UI.openEventModal({
          date: days[i], start: startMin,
          end: startMin + (dur >= 15 ? dur : def)
        });
      }
    });
  }

  /* ---- banner (all-day) interactions ---- */

  function attachBarHandlers(bar, occ, days, region) {
    const nd = days.length;
    bar.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const rz = e.target.classList.contains('rz') ? (e.target.classList.contains('rz-w') ? 'w' : 'e') : null;
      const rect = () => region.getBoundingClientRect();
      const colW = () => rect().width / nd;
      const baseS = U.diffDays(days[0], occ.date);
      const span = U.diffDays(occ.date, occ.enddate || occ.date) + 1;
      let live = null;

      beginPointer(e, {
        onStart: () => { bar.style.opacity = '.4'; },
        onMove: (ev, st) => {
          calUnderPointer(ev);
          const delta = Math.round((ev.clientX - st.startX) / colW());
          if (!live) { live = { delta }; }
          live.delta = delta;
          if (!rz) {
            const newS = span >= nd ? Math.max(0, baseS) : U.clamp(baseS + delta, 0, nd - span);
            bar.style.left = `calc(100% / ${nd} * ${newS} + 2px)`;
          }
        },
        onEnd: (ev) => {
          bar.style.opacity = '';
          const droppedCal = calUnderPointer(ev);
          clearCalHint();
          if (droppedCal) { changeCalendar(occ, droppedCal); return; }
          if (!live || live.delta === 0) return;
          const d = live.delta;
          if (rz === 'w') {
            const ns = U.addDays(occ.date, d);
            const end = occ.enddate || occ.date;
            if (ns <= end) applySpan(occ, ns, end);
          } else if (rz === 'e') {
            const ne = U.addDays(occ.enddate || occ.date, d);
            if (ne >= occ.date) applySpan(occ, occ.date, ne);
          } else {
            const newStart = U.addDays(occ.date, d);
            const newEnd = U.addDays(occ.enddate || occ.date, d);
            applyDayMove(occ, newStart, newEnd);
          }
        },
        onClick: () => UI.openEventPopover(occ, bar)
      });
    });
  }

  /* ================================================================== *
   * MONTH
   * ================================================================== */

  function renderMonth(host) {
    const ws = Store.settings().weekStart;
    const first = U.startOfWeek(U.startOfMonth(S.anchor), ws);
    const ym = S.anchor.slice(0, 7);
    const dim = new Date(+ym.slice(0, 4), +ym.slice(5, 7), 0).getDate();
    const offset = U.diffDays(first, U.startOfMonth(S.anchor));
    const rows = Math.ceil((offset + dim) / 7);
    const days = Array.from({ length: rows * 7 }, (_, i) => U.addDays(first, i));
    const occs = withTravel(Store.expand(days[0], days[days.length - 1]));
    const banners = occs.filter(o => o.start == null);
    const timed = occs.filter(o => o.start != null);

    const wrap = U.el('div', { class: 'month' });
    const dows = U.el('div', { class: 'month-dows' });
    for (let i = 0; i < 7; i++) dows.append(U.el('div', null, U.DOWS_S[(ws + i) % 7]));
    const gridWrap = U.el('div', { class: 'month-grid-wrap' });
    const grid = U.el('div', { class: 'month-grid' });
    grid.style.setProperty('--rows', rows);

    const byDay = new Map(days.map(d => [d, []]));
    for (const o of timed) {
      let d = o.date;
      const end = o.enddate || o.date;
      let guard = 0;
      while (d <= end && guard++ < 60) {
        if (byDay.has(d)) byDay.get(d).push(o);
        d = U.addDays(d, 1);
      }
    }

    for (const d of days) {
      const inMonth = d.slice(0, 7) === ym;
      const dow = U.dowOf(d);
      const cell = U.el('div', {
        class: 'mcell' + (inMonth ? '' : ' dim') + (d === U.today() ? ' today' : '') + (dow === 0 || dow === 6 ? ' weekend' : ''),
        'data-ymd': d
      });
      const dnum = U.el('button', { class: 'mdate', title: U.fmtDayLong(d) }, String(+d.slice(8)));
      dnum.addEventListener('click', ev => { ev.stopPropagation(); S.anchor = d; setView('day'); });
      cell.append(dnum);
      const chips = U.el('div', { class: 'chips' });
      const list = byDay.get(d) || [];
      const MAX = 3;
      list.slice(0, MAX).forEach(occ => {
        const c = Store.calById(occ.calId);
        const showTime = occ.date === d;
        const chip = U.el('div', {
          class: 'chip' + (occ.isTask ? ' evt-task' : '') + (occ.done ? ' done' : '') + (occ.__disp ? ' evt-travel' : ''),
          'data-key': occ.key, style: `--ec:${c.color}`,
          title: `${occ.isTask ? '[task] ' : ''}${occ.title}${showTime ? ' · ' + U.fmtTimeShort(occ.start) : ''}` +
                 (occ.__disp ? ` · ${occ.__disp.origLabel}` : '')
        },
          U.el('i', { class: 'chip-dot' }),
          showTime ? U.el('span', { class: 'chip-time' }, U.fmtTimeShort(occ.start)) : null,
          U.el('span', { class: 'chip-title' }, occ.title));
        attachChipDrag(chip, occ, grid, days);
        chips.append(chip);
      });
      if (list.length > MAX) {
        const more = U.el('button', { class: 'more-btn' }, `+${list.length - MAX} more`);
        more.addEventListener('click', ev => { ev.stopPropagation(); UI.openDayPopover(d, more); });
        chips.append(more);
      }
      cell.append(chips);

      /* click empty area → create */
      cell.addEventListener('pointerdown', e => {
        if (e.button !== 0 || e.target.closest('.chip, .mdate, .more-btn, .mo-bar')) return;
        beginPointer(e, {
          onClick: () => {
            const now = U.nowMin();
            const h = U.clamp(Math.ceil(now / 60) * 60, 7 * 60, 20 * 60);
            UI.openEventModal({ date: d, start: h, end: h + 60 });
          },
          alwaysPrevent: false
        });
      });

      grid.append(cell);
    }

    /* spanning all-day bars */
    const layer = U.el('div', { class: 'mo-layer' });
    for (let r = 0; r < rows; r++) {
      const rowFirst = days[r * 7], rowLast = days[r * 7 + 6];
      const items = [];
      for (const o of banners) {
        const s0 = Math.max(U.diffDays(rowFirst, o.date), 0);
        const e0 = Math.min(U.diffDays(rowFirst, U.addDays(o.enddate || o.date, 1)), 7);
        if (e0 <= s0) continue;
        items.push({ occ: o, s: s0, e: e0, contB: o.date < rowFirst, contA: U.addDays(o.enddate || o.date, 1) > U.addDays(rowLast, 1) });
      }
      for (const it of U.layoutLanes(items)) {
        if ((it.col || 0) >= 3) continue; // overflow: reachable via chips? keep grid clean
        const c = Store.calById(it.occ.calId);
        const bar = U.el('div', {
          class: 'mo-bar' + (it.contB ? ' cont-before' : '') + (it.contA ? ' cont-after' : ''),
          style: `--ec:${c.color};color:${U.readableOn(c.color)};` +
                 `--r:${r};top: calc(100% / ${rows} * ${r} + 30px + ${(it.col || 0) * 23}px);` +
                 `left: calc(100% / 7 * ${it.s} + 3px); width: calc(100% / 7 * ${it.e - it.s} - 7px);`,
          'data-key': it.occ.key,
          title: `${it.occ.title}`
        }, it.occ.title);
        attachMoBarDrag(bar, it.occ, grid, days, rows);
        layer.append(bar);
      }
    }

    grid.append(layer);
    gridWrap.append(grid);
    wrap.append(dows, gridWrap);
    host.append(wrap);
  }

  function attachChipDrag(chip, occ, grid, days) {
    chip.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      let ghost = null, target = null;
      beginPointer(e, {
        onStart: () => {
          ghost = chip.cloneNode(true);
          // Per-property CSSOM, not cssText: a strict CSP style-src blocks inline
          // style attributes, and cssText re-parses the attribute wholesale.
          U.applyStyle(ghost, 'position:fixed;z-index:97;pointer-events:none;opacity:.85;box-shadow:var(--shadow-2);border-radius:6px;background:var(--surface);padding:3px 8px;');
          document.body.append(ghost);
        },
        onMove: ev => {
          ghost.style.left = (ev.clientX + 8) + 'px';
          ghost.style.top = (ev.clientY - 14) + 'px';
          if (calUnderPointer(ev)) { if (target) target.classList.remove('drop-hint'); target = null; return; }
          const cell = elFromPoint(ev.clientX, ev.clientY)?.closest('.mcell');
          if (target && target !== cell) target.classList.remove('drop-hint');
          target = cell || null;
          if (target) target.classList.add('drop-hint');
        },
        onEnd: (ev) => {
          ghost && ghost.remove();
          const droppedCal = calUnderPointer(ev);
          clearCalHint();
          if (droppedCal) { changeCalendar(occ, droppedCal); return; }
          if (target) {
            target.classList.remove('drop-hint');
            const ymd = target.dataset.ymd;
            if (ymd && ymd !== occ.date) applyTime(occ, ymd, occ.start, durOf(occ));
          }
        },
        onClick: () => UI.openEventPopover(occ, chip)
      });
    });
  }

  function attachMoBarDrag(bar, occ, grid, days, rows) {
    bar.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      let target = null, hint = null;
      beginPointer(e, {
        onStart: () => { bar.style.opacity = '.5'; },
        onMove: ev => {
          if (calUnderPointer(ev)) { if (hint) hint.classList.remove('drop-hint'); hint = null; target = null; return; }
          const cell = elFromPoint(ev.clientX, ev.clientY)?.closest('.mcell');
          if (hint && hint !== cell) hint.classList.remove('drop-hint');
          hint = cell || null;
          target = cell ? cell.dataset.ymd : null;
          if (hint) hint.classList.add('drop-hint');
        },
        onEnd: (ev) => {
          bar.style.opacity = '';
          const droppedCal = calUnderPointer(ev);
          clearCalHint();
          if (hint) hint.classList.remove('drop-hint');
          if (droppedCal) { changeCalendar(occ, droppedCal); return; }
          if (target && target !== occ.date) {
            const span = U.diffDays(occ.date, occ.enddate || occ.date);
            applyDayMove(occ, target, U.addDays(target, span));
          }
        },
        onClick: () => UI.openEventPopover(occ, bar)
      });
    });
  }

  /* ================================================================== *
   * YEAR + shared mini month
   * ================================================================== */

  /* dotMap: Map ymd → [colors]; onPick(ymd) */
  function miniMonth(anchorYm, { selected, today, dotMap, onPick, onTitle }) {
    const ws = Store.settings().weekStart;
    const box = U.el('div', { class: 'minical' });
    const [y, m] = anchorYm.split('-').map(Number);
    const head = U.el('div', { class: 'minical-head' },
      U.el('button', { class: 'icon-btn tiny', title: 'Previous month', onclick: () => onTitle && onTitle(-1) }, '‹'),
      U.el('div', { class: 'minical-title' }, `${U.MONTHS[m - 1]} ${y}`),
      U.el('button', { class: 'icon-btn tiny', title: 'Next month', onclick: () => onTitle && onTitle(1) }, '›'));
    const grid = U.el('div', { class: 'minical-grid' });
    for (let i = 0; i < 7; i++) grid.append(U.el('div', { class: 'minical-dow' }, U.DOWS_M[(ws + i) % 7]));
    const first = U.startOfWeek(`${anchorYm}-01`, ws);
    const dim = new Date(y, m, 0).getDate();
    const rows = Math.ceil((U.diffDays(first, `${anchorYm}-01`) + dim) / 7);
    for (let i = 0; i < rows * 7; i++) {
      const d = U.addDays(first, i);
      const inMonth = d.slice(0, 7) === anchorYm;
      const day = U.el('button', {
        class: 'minical-day' + (inMonth ? '' : ' dim') +
          (d === today ? ' today' : '') + (d === selected ? ' sel' : ''),
        'data-ymd': d,
        onclick: () => onPick && onPick(d)
      }, String(+d.slice(8)));
      const dots = dotMap && dotMap.get(d);
      if (dots && dots.length) {
        const dd = U.el('span', { class: 'minical-dots' });
        dots.slice(0, 3).forEach(c => dd.append(U.el('i', { style: `background:${c}` })));
        day.append(dd);
      }
      grid.append(day);
    }
    box.append(head, grid);
    return box;
  }

  function renderYear(host) {
    const y = +S.anchor.slice(0, 4);
    const occs = Store.expand(`${y}-01-01`, `${y}-12-31`);
    const dotMap = new Map();
    for (const o of occs) {
      let d = o.date; const end = o.enddate || o.date; let guard = 0;
      while (d <= end && guard++ < 400) {
        const c = Store.calById(o.calId);
        if (!dotMap.has(d)) dotMap.set(d, []);
        if (dotMap.get(d).length < 3) dotMap.get(d).push(c.color);
        d = U.addDays(d, 1);
      }
    }
    const grid = U.el('div', { class: 'year' });
    for (let m = 1; m <= 12; m++) {
      const ym = `${y}-${U.pad2(m)}`;
      const card = U.el('div', { class: 'ymonth' });
      card.append(U.el('h4', {
        onclick: () => { S.anchor = `${ym}-01`; setView('month'); }
      }, U.MONTHS[m - 1]));
      card.append(miniMonth(ym, {
        selected: S.anchor, today: U.today(), dotMap,
        onPick: d => { S.anchor = d; setView('day'); },
        onTitle: dir => { S.anchor = U.addMonths(S.anchor, dir); }
      }).querySelector('.minical-grid'));
      grid.append(card);
    }
    host.append(grid);
  }

  /* ================================================================== *
   * MOBILE DAY (agenda + task inbox)
   * ================================================================== */

  function schedLabelMobile(t) {
    const bits = [];
    if (t.deadline) bits.push('due ' + U.fmtDayShort(t.deadline));
    if ((t.blocks || []).length) bits.push(`${(t.blocks).filter(b => !b.done).length} block(s)`);
    else bits.push(`${t.estimatedDuration}m`);
    return bits.join(' · ');
  }

  function renderMobileDay(host) {
    const d = S.anchor;
    const occs = withTravel(Store.expand(d, d));
    const timed = occs.filter(o => !o.isHoliday && o.start != null)
      .sort((a, b) => a.start - b.start);
    const allday = occs.filter(o => o.isHoliday || o.start == null);
    const today = U.today();
    const inbox = Store.tasks().filter(t => !t.completed && (
      t.deadline === d || (t.deadline && t.deadline < today) ||
      (t.blocks || []).some(b => b.date === d)))
      .slice(0, 8);

    const wrap = U.el('div', { class: 'mday' });
    attachSwipe(wrap, () => nav(1), () => nav(-1));

    const head = U.el('div', { class: 'mday-head' },
      U.el('div', { class: 'mday-dow' }, U.DOWS[new Date(d + 'T00:00').getDay()]),
      U.el('div', { class: 'mday-date' },
        `${U.MONTHS[+d.slice(5, 7) - 1]} ${+d.slice(8)}, ${d.slice(0, 4)}`),
      d !== today ? U.el('button', { class: 'btn-text mday-today', onclick: () => goToday() }, 'Today') : null);
    wrap.append(head);

    for (const o of allday) {
      const c = Store.calById(o.calId);
      wrap.append(U.el('div', { class: 'mday-allday' },
        U.el('i', { style: `background:${c.color}` }),
        U.el('span', null, o.title)));
    }

    const list = U.el('div', { class: 'mday-list' });
    if (!timed.length) {
      list.append(U.el('div', { class: 'mday-empty' }, 'Nothing scheduled'));
    }
    for (const o of timed) {
      const c = Store.calById(o.calId);
      const item = U.el('button', { class: 'mday-item' + (o.__disp ? ' evt-travel' : '') },
        U.el('span', { class: 'mday-time' },
          U.fmtTimeShort(o.start),
          o.__disp ? U.el('small', null, ' ' + o.__disp.origLabel) : null),
        U.el('i', { class: 'ag-dot', style: `background:${c.color}` }),
        U.el('span', { class: 'mday-title' }, o.title),
        o.location ? U.el('span', { class: 'mday-loc' }, '@ ' + o.location) : null);
      item.addEventListener('click', () => {
        if (item.__lp) { item.__lp = false; return; }
        UI.openEventPopover(o, item);
      });
      attachLongPress(item, () => { item.__lp = true; UI.openEventPopover(o, item); });
      list.append(item);
    }
    wrap.append(list);

    if (inbox.length) {
      const sec = U.el('div', { class: 'mday-inbox' },
        U.el('div', { class: 'mday-inbox-head' }, 'Tasks'));
      for (const t of inbox) {
        const row = U.el('div', { class: 'tsk-row', tabindex: '0', role: 'button', 'aria-label': `Task ${t.title}` });
        const check = U.el('button', { class: 'tsk-check', 'aria-label': `Complete ${t.title}` });
        check.addEventListener('click', e => {
          e.stopPropagation();
          Store.setTaskCompleted(t.id, true);
          UI.toast(`“${t.title}” done`, { label: 'Undo', onClick: () => Store.undo() });
        });
        row.append(check, U.el('span', { class: 'tsk-title' }, t.title),
          U.el('span', { class: 'tsk-meta' }, schedLabelMobile(t)));
        const openTask = e => {
          if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
          if (e.type === 'keydown') e.preventDefault();
          if (e.target.closest && e.target.closest('button')) return;
          if (globalThis["TaskUI"]) TaskUI.openTaskModal({ task: t });
        };
        row.addEventListener('click', openTask);
        row.addEventListener('keydown', openTask);
        sec.append(row);
      }
      wrap.append(sec);
    }

    host.append(wrap);
  }


  function renderAgenda(host, f, t) {
    const occs = withTravel(Store.expand(f, t));
    const box = U.el('div', { class: 'agenda' });
    const groups = new Map();
    for (const o of occs) {
      if (!groups.has(o.date)) groups.set(o.date, []);
      groups.get(o.date).push(o);
    }
    if (!groups.size) {
      box.append(U.el('div', { class: 'ag-empty' }, 'No events in this range'));
      host.append(box);
      return;
    }
    const today = U.today(), tmr = U.addDays(today, 1);
    for (const [d, list] of groups) {
      const label = d === today ? 'Today' : d === tmr ? 'Tomorrow' : U.fmtDayMed(d);
      box.append(U.el('div', { class: 'ag-day' },
        U.el('span', null, label),
        U.el('span', { class: 'ag-count' }, `${list.length} event${list.length === 1 ? '' : 's'}`)));
      for (const o of list) {
        const c = Store.calById(o.calId);
        const when = o.start == null ? 'All day' :
          (`${U.fmtTimeShort(o.start)}${o.end != null && o.end !== o.start ? ' – ' + U.fmtTimeShort(o.end <= o.start ? o.end : Math.min(o.end, 1439)) : ''}` +
          (o.__disp ? ` · ${o.__disp.origLabel}` : '') +
          (o.enddate && o.enddate !== o.date ? ' → ' + U.fmtDayShort(o.enddate) : ''));
        const row = U.el('div', { class: 'ag-item' + (o.__disp ? ' evt-travel' : ''), 'data-key': o.key, tabindex: '0', role: 'button', 'aria-label': `${when} ${o.title}` },
          U.el('span', { class: 'ag-when' }, when),
          U.el('i', { class: 'ag-dot', style: `background:${c.color}` }),
          U.el('div', { class: 'ag-body' },
            U.el('div', { class: 'ag-title' }, o.title),
            o.location ? U.el('div', { class: 'ag-loc' }, o.location) : null));
        const open = e => {
          if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
          if (e.type === 'keydown') e.preventDefault();
          UI.openEventPopover(o, row);
        };
        row.addEventListener('click', open);
        row.addEventListener('keydown', open);
        box.append(row);
      }
    }
    host.append(box);
  }

  /* ================================================================== *
   * MUTATION HELPERS (scope-aware)
   * ================================================================== */

  /* move/resize a timed occurrence. dur counted from new start. */
  function applyTime(occ, newDate, newStart, durMin) {
    if (occ.isTask) {
      Store.moveTaskBlock(occ.id, occ.blockIdx, { date: newDate, start: newStart, end: newStart + Math.max(5, durMin || 30) });
      return;
    }
    // Travel mode: the drop coordinates are in the display zone; convert
    // back to the event's own zone before persisting.
    if (occ.__disp) {
      const src = occ.ev.tz;
      const target = TZ.isValidZone(Store.settings().displayTz) ? Store.settings().displayTz : TZ.localZone;
      if (TZ.isValidZone(src) && target !== src) {
        const back = TZ.convertWall(newDate, newStart, target, src);
        newDate = back.ymd; newStart = back.min;
      }
    }
    if (Store.isReadOnlyEvent(occ.id)) { UI.toast("Read-only — this event comes from a subscription"); return; }
    const ev = Store.findEvent(occ.id);
    if (!ev) return;
    durMin = Math.max(15, durMin || 60);
    const endTotal = newStart + durMin;
    const off = Math.floor(endTotal / 1440);
    const endMin = endTotal % 1440;
    let patch;
    if (off > 0) {
      patch = { date: newDate, start: newStart, end: endMin === 0 ? 1440 : endMin,
                enddate: U.addDays(newDate, endMin === 0 ? off - 1 : off) };
    } else {
      patch = { date: newDate, start: newStart, end: endMin, enddate: null };
    }
    const scope = timeScope(ev, occ, newDate);
    if (scope === 'plain') { Store.replaceEvent({ ...ev, ...patch }); return; }
    if (scope === 'base') { Store.replaceEvent({ ...ev, ...patch }); return; }
    UI.scopeDialog(s => {
      if (s === 'this') Store.addOverride(ev.id, occ.baseDate, patch);
      else if (s === 'all') Store.updateEvent(ev.id, { start: patch.start, end: patch.end });
      // 'cancel' → nothing
    }, { allowFollowing: false, title: occ.title });
  }

  function timeScope(ev, occ, newDate) {
    if (!ev.recur) return 'plain';
    if (occ.baseDate !== ev.date || occ.isOverride) return 'dialog';
    // moving the series anchor: safe unless weekly-byday changes dow
    if (ev.recur.freq === 'W' && ev.recur.byday && ev.recur.byday.length &&
        U.dowOf(newDate) !== U.dowOf(ev.date)) return 'dialog';
    return 'base';
  }

  function applyDayMove(occ, newStart, newEnd) {
    if (Store.isReadOnlyEvent(occ.id)) { UI.toast("Read-only — this event comes from a subscription"); return; }
    const ev = Store.findEvent(occ.id);
    if (!ev) return;
    const patch = { date: newStart, enddate: newEnd !== newStart ? newEnd : null };
    if (!ev.recur) return void Store.replaceEvent({ ...ev, ...patch });
    if (occ.baseDate !== ev.date || occ.isOverride) {
      UI.scopeDialog(s => {
        if (s === 'this') Store.addOverride(ev.id, occ.baseDate, { date: newStart, start: null, end: null, enddate: patch.enddate });
        else if (s === 'all' && !(ev.recur.freq === 'W' && ev.recur.byday && ev.recur.byday.length)) {
          Store.replaceEvent({ ...ev, ...patch });
        }
      }, { allowFollowing: false, title: occ.title });
      return;
    }
    Store.replaceEvent({ ...ev, ...patch });
  }

  function applySpan(occ, newStart, newEnd) {
    if (Store.isReadOnlyEvent(occ.id)) { UI.toast("Read-only — this event comes from a subscription"); return; }
    const ev = Store.findEvent(occ.id);
    if (!ev) return;
    const patch = { date: newStart, enddate: newEnd !== newStart ? newEnd : null };
    if (!ev.recur || (occ.baseDate === ev.date && !occ.isOverride)) Store.replaceEvent({ ...ev, ...patch });
    else Store.addOverride(ev.id, occ.baseDate, { date: newStart, start: null, end: null, enddate: patch.enddate });
  }

  function deleteOccurrence(occ) {
    if (Store.isReadOnlyEvent(occ.id)) { UI.toast("Read-only — this event comes from a subscription"); return; }
    const ev = Store.findEvent(occ.id);
    if (!ev) return;
    const undoToast = () => UI.toast('Deleted', { label: 'Undo', onClick: () => Store.undo() });
    if (!ev.recur) { Store.removeEvent(ev.id); undoToast(); return; }
    UI.scopeDialog(s => {
      if (s === 'this') { Store.addException(ev.id, occ.baseDate); undoToast(); }
      else if (s === 'following') {
        Store.updateEvent(ev.id, { recur: { ...ev.recur, until: U.addDays(occ.baseDate, -1), count: null } });
        undoToast();
      } else if (s === 'all') { Store.removeEvent(ev.id); undoToast(); }
    }, { title: ev.title });
  }

  /* ================================================================== *
   * shell
   * ================================================================== */

  function range() {
    const ws = Store.settings().weekStart;
    switch (S.view) {
      case 'today': return [U.today(), U.today()];
      case 'day': return [S.anchor, S.anchor];
      case 'week': { const s = U.startOfWeek(S.anchor, ws); return [s, U.addDays(s, 6)]; }
      case 'month': {
        const s = U.startOfWeek(U.startOfMonth(S.anchor), ws);
        const ym = S.anchor.slice(0, 7);
        const dim = new Date(+ym.slice(0, 4), +ym.slice(5, 7), 0).getDate();
        const rows = Math.ceil((U.diffDays(s, U.startOfMonth(S.anchor)) + dim) / 7);
        return [s, U.addDays(s, rows * 7 - 1)];
      }
      case 'year': return [`${S.anchor.slice(0, 4)}-01-01`, `${S.anchor.slice(0, 4)}-12-31`];
      default: return [S.anchor, U.addDays(S.anchor, 30)];
    }
  }

  function renderTitle() {
    const el = U.$('#view-title');
    if (!el) return;
    const [f, t] = range();
    if (S.view === 'today') el.textContent = 'Today · ' + U.fmtDayLong(U.today());
    else if (S.view === 'day' || S.view === 'mday') el.textContent = U.fmtDayLong(S.anchor);
    else if (S.view === 'week') {
      const ws = Store.settings().weekStart;
      const wf = U.startOfWeek(S.anchor, ws);
      el.textContent = U.fmtRange(wf, U.addDays(wf, 6));
    }
    else if (S.view === 'month') el.textContent = `${U.MONTHS[+S.anchor.slice(5, 7) - 1]} ${S.anchor.slice(0, 4)}`;
    else if (S.view === 'year') el.textContent = S.anchor.slice(0, 4);
    else el.textContent = U.fmtRange(f, t);
  }

  const VIEW_TABS = [['today', 'Today'], ['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['year', 'Year'], ['agenda', 'Agenda']];

  function renderSwitch() {
    const host = U.$('#view-switch');
    if (!host) return;
    host.innerHTML = '';
    for (const [v, label] of VIEW_TABS) {
      host.append(U.el('button', {
        class: v === S.view ? 'active' : '',
        id: 'view-tab-' + v,
        role: 'tab', 'aria-selected': v === S.view, 'aria-controls': 'view',
        onclick: () => setView(v)
      }, label));
    }
    // A tablist needs each tab to control a panel, and the panel to name the
    // tab it belongs to; otherwise assistive tech cannot follow the selection.
    const panel = U.$('#view');
    if (panel) panel.setAttribute('aria-labelledby', 'view-tab-' + S.view);
  }

  function render() {
    const host = U.$('#view');
    if (!host) return;
    host.innerHTML = '';
    renderTitle();
    renderSwitch();
    try {
      if (S.view === 'today' && globalThis["Today"]) { Today.render(host); }
      else {
      const mobileDefault = isMobile() && (S.view === 'day' || S.view === 'agenda');
      if (S.view === 'mday' || mobileDefault) { renderMobileDay(host); }
      else if (S.view === 'day' || S.view === 'week') {
        const ws = Store.settings().weekStart;
        renderGrid(host, S.view === 'day' ? 1 : 7, U.startOfWeek(S.anchor, S.view === 'day' ? U.dowOf(S.anchor) : ws));
      }
      else if (S.view === 'month') renderMonth(host);
      else if (S.view === 'year') renderYear(host);
      else renderAgenda(host, ...range());
      }
    } catch (err) { console.error(err); }
    if (S.flashKey) {
      const el = host.querySelector(`[data-key="${(window.CSS && window.CSS.escape ? window.CSS.escape(S.flashKey) : S.flashKey)}"]`);
      if (el) {
        el.classList.add('flash');
        setTimeout(() => { el.classList.remove('flash'); S.flashKey = null; }, 2400);
      } else S.flashKey = null;
    }
    if (typeof UI !== 'undefined') UI.renderSidebar();
  }

  function setView(v) {
    if (v !== 'mday' && !VIEW_TABS.some(t => t[0] === v)) v = isMobile() ? 'mday' : 'week';
    S.view = v;
    if (v === 'mday' || v === 'day' || v === 'week') S.scrollToNow = true;
    render();
  }

  // crossing the breakpoint: swap day/agenda <-> mobile day automatically
  function onBreakpointChange() {
    if (isMobile() && (S.view === 'agenda' || S.view === 'day')) S.view = 'mday';
    else if (!isMobile() && S.view === 'mday') S.view = 'day';
    render();
  }
  if (mqMobile) {
    const h = () => onBreakpointChange();
    mqMobile.addEventListener ? mqMobile.addEventListener('change', h) : mqMobile.addListener(h);
  }

  function nav(dir) {
    switch (S.view) {
      case 'mday': case 'day': S.anchor = U.addDays(S.anchor, dir); break;
      case 'week': S.anchor = U.addDays(S.anchor, 7 * dir); break;
      case 'agenda': S.anchor = U.addDays(S.anchor, 14 * dir); break;
      case 'month': {
        const day = +S.anchor.slice(8);
        const firstOf = U.addMonths(U.startOfMonth(S.anchor), dir);
        const dim = new Date(+firstOf.slice(0, 4), +firstOf.slice(5, 7), 0).getDate();
        S.anchor = `${firstOf.slice(0, 7)}-${U.pad2(Math.min(day, dim))}`;
        break;
      }
      case 'year': S.anchor = U.addMonths(S.anchor, 12 * dir); break;
    }
    render();
  }

  function navDays(n) { S.anchor = U.addDays(S.anchor, n); render(); }

  function goTo(ymd) { S.anchor = ymd; render(); }

  function goToday() { S.anchor = U.today(); render(); }

  /* primary execution surface: jump to Today and switch into its view */
  function openToday() { S.view = 'today'; S.anchor = U.today(); render(); }

  function flash(key) {
    S.flashKey = key;
    render();
  }

  function updateNowLine() {
    const refs = S.nowRefs;
    if (!refs || !refs.line.isConnected) return;
    const m = U.nowMin();
    const y = m / 60 * hourH();
    refs.line.style.top = y + 'px';
    refs.chip.style.top = y + 'px';
    refs.chip.textContent = U.fmtTimeShort(m);
  }

  return {
    state: S,
    view: () => S.view,
    anchor: () => S.anchor,
    isMobile,
    setView, nav, navDays, goTo, goToday, openToday,
    render, renderSwitch, flash, updateNowLine, dispInfo,
    absSpan, durOf, applyTime, applyDayMove, applySpan, deleteOccurrence,
    miniMonth, range
  };
})();

if (typeof globalThis !== "undefined") { const _g = /** @type {any} */ (globalThis); _g["Views"] = Views; }
