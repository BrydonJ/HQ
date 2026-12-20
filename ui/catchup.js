'use strict';
// Catch-up mode: lights the "now" messages of a session and fades the rest, so you can catch up
// without hunting for where you left off. Two styles (Settings > General, or the switch on the
// cell's catch-up bar):
//   focus: a soft band a third of the way down the chat; messages in it are bright and the rest fade
//          by how far they are from it. Scrolling moves the light.
//   new:   messages that came in since you last looked are bright, everything you had seen is faint.
// Both draw a line where you left off and a Next button that brings each new message up to the
// band. Fading is opacity only: a filter would be redrawn on every streamed token.

/** Away this long (no click, key or wheel in the cell), the next touch counts as coming back. */
const CATCHUP_AWAY_MS = 60000;
/** Where the reading line sits, as a share of the chat's height; it slides down near the end. */
const CATCHUP_LINE = 0.33;
const CATCHUP_LINE_END = 0.9;
/** Distances from the reading line, as a share of the chat's height, for each brightness level. */
const CATCHUP_LEVELS = [0.1, 0.24, 0.42];
const CATCHUP_STYLES = [['focus', 'Focus band'], ['new', 'New only']];

/**
 * The reading line's place in the visible chat, from its top, in pixels. It sits at CATCHUP_LINE
 * and slides down to CATCHUP_LINE_END over the last stretch, so the newest messages can still
 * reach it when the chat cannot scroll further.
 */
function catchupLine(scrollTop, scrollHeight, height) {
  if (!(height > 0)) return 0;
  const left = Math.max(0, scrollHeight - scrollTop - height);
  const stretch = height * 0.6;
  const k = left >= stretch ? 0 : 1 - left / stretch;
  return height * (CATCHUP_LINE + (CATCHUP_LINE_END - CATCHUP_LINE) * k);
}

/** 0 brightest to 3 faintest, for a message whose nearest edge is `dist` px from the line. */
function catchupLevel(dist, height) {
  const share = height > 0 ? Math.max(0, dist) / height : 1;
  const i = CATCHUP_LEVELS.findIndex(max => share <= max);
  return i < 0 ? 3 : i;
}

/**
 * The time that splits seen from new: when you last looked at the cell before stepping away, or,
 * with no such time, the start of the latest turn (the last prompt you sent).
 */
function catchupMark(lookedAt, items) {
  if (lookedAt > 0) return lookedAt;
  for (let i = items.length - 1; i >= 0; i--) if (items[i].user) return items[i].ts - 1;
  return 0;
}

/** Called on every click, key or wheel in the cell: coming back after a while moves "where you left off". */
function catchupTouch(cell, now) {
  cell.cuAnchor = null; // reading on by hand: the band goes back to its place
  if (cell.seenAt && now - cell.seenAt > CATCHUP_AWAY_MS) {
    cell.lookedAt = cell.seenAt;
    if (cell.catchUp) catchupApply(cell);
  }
  cell.seenAt = now;
}

/** The chat's own messages, in order (the divider is not one). */
function catchupItems(cell) {
  return [...cell.msgs.children].filter(el => el.classList.contains('item'));
}

/** HQ's own notes ("Session restored", errors) are never new: they are not the agent's work. */
function catchupCounts(el) {
  return !el.classList.contains('notice');
}

/** Builds the catch-up bar and band once; they live in the cell's stage. */
function catchupBuild(cell) {
  if (cell.cuBar) return;
  const stage = cell.msgs.parentElement;
  cell.cuBand = h('div', { class: 'cu-band', 'aria-hidden': 'true' });
  cell.cuNext = h('button', { class: 'cu-next', type: 'button', title: 'Bring the next new message up to the reading band' },
    icon('arrow-down'), h('span', { class: 'cu-next-text', text: 'Next' }), h('small', { class: 'cu-next-n' }));
  cell.cuNext.addEventListener('click', () => catchupNext(cell));
  cell.cuStyleBtns = CATCHUP_STYLES.map(([style, label]) => {
    const b = h('button', { class: 'cu-style', type: 'button', 'data-style': style, text: label,
      title: style === 'focus' ? 'Light the messages around the reading band and fade the rest' : 'Light only what came in since you last looked' });
    b.addEventListener('click', () => {
      changeSetting('catchUpStyle', style);
      for (const c of app.cells) if (c.catchUp) catchupApply(c);
    });
    return b;
  });
  cell.cuBar = h('div', { class: 'cu-bar' }, h('div', { class: 'cu-styles', role: 'group', 'aria-label': 'Catch-up style' }, ...cell.cuStyleBtns), cell.cuNext);
  stage.append(cell.cuBand, cell.cuBar);
}

/** Turns the mode's look on or off and works out what is new; the scroll handler keeps it current. */
function catchupApply(cell) {
  const on = !!cell.catchUp;
  const style = app.settings.catchUpStyle === 'new' ? 'new' : 'focus';
  cell.el.classList.toggle('catch-up', on);
  cell.el.classList.toggle('cu-focus', on && style === 'focus');
  cell.el.classList.toggle('cu-new-only', on && style === 'new');
  if (cell.cuDivider) { cell.cuDivider.remove(); cell.cuDivider = null; }
  const items = catchupItems(cell);
  if (!on) {
    for (const el of items) el.classList.remove('cu-fresh', 'f0', 'f1', 'f2');
    cell.cuLit = [];
    cell.readingTask = '';
    cell.renderReading && cell.renderReading();
    return;
  }
  catchupBuild(cell);
  for (const b of cell.cuStyleBtns) b.classList.toggle('on', b.dataset.style === style);
  const stamped = items.filter(catchupCounts).map(el => ({ el, ts: Number(el.dataset.ts) || 0, user: el.classList.contains('user') }));
  for (const el of items) if (!catchupCounts(el)) el.classList.remove('cu-fresh');
  cell.cuMark = catchupMark(cell.lookedAt || 0, stamped);
  let first = null;
  for (const { el, ts } of stamped) {
    const fresh = ts > cell.cuMark;
    el.classList.toggle('cu-fresh', fresh);
    if (fresh && !first) first = el;
  }
  if (first) {
    const n = stamped.filter(s => s.ts > cell.cuMark).length;
    const at = new Date(cell.cuMark).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    cell.cuDivider = h('div', { class: 'cu-divider', role: 'separator' }, h('span', { text: `${n} new since you looked${cell.lookedAt ? ` · ${at}` : ''}` }));
    first.before(cell.cuDivider);
  }
  cell.cuFirst = first;
  catchupScroll(cell);
}

/** Turning the mode on brings where you left off up to the reading band, when there is something new. */
function catchupStart(cell) {
  catchupApply(cell);
  if (cell.cuFirst && !cell.chatHidden) catchupReveal(cell, cell.cuFirst);
}

/** A message the chat just drew: lit as new while the mode is on. */
function catchupAppended(cell, node) {
  if (!cell.catchUp || !node.classList || !node.classList.contains('item')) return;
  if (catchupCounts(node) && (Number(node.dataset.ts) || 0) > cell.cuMark) node.classList.add('cu-fresh');
  if (!cell.cuFrame) cell.cuFrame = cell.frame(() => { cell.cuFrame = 0; catchupScroll(cell); });
}


/**
 * Recomputes what is lit after a scroll or new messages: the band's place, each nearby message's
 * brightness (focus style), the message being read (for the task band) and the Next button.
 * Only messages in view are measured; the rest keep the faint default from the stylesheet.
 */
function catchupScroll(cell) {
  if (!cell.catchUp || cell.chatHidden || !cell.cuBar) return;
  const m = cell.msgs;
  const height = m.clientHeight;
  // After Next or a jump, the band stays on the message brought up, even where the chat could not
  // scroll that far (near its end), until you scroll, click or type.
  const anchor = cell.cuAnchor && cell.cuAnchor.isConnected && cell.cuAnchor.offsetHeight ? cell.cuAnchor : null;
  const line = anchor ? Math.min(height - 4, Math.max(4, anchor.offsetTop - m.scrollTop + Math.min(24, anchor.offsetHeight / 2)))
    : catchupLine(m.scrollTop, m.scrollHeight, height);
  const lineY = m.scrollTop + line;
  cell.cuBand.style.top = `${m.offsetTop + line}px`;
  const focus = cell.el.classList.contains('cu-focus');
  for (const el of cell.cuLit || []) el.classList.remove('f0', 'f1', 'f2');
  cell.cuLit = [];
  let reading = null;
  let best = Infinity;
  let below = 0;
  let next = null;
  for (const el of catchupItems(cell)) {
    if (!el.offsetHeight) continue; // hidden by the detail level
    // .messages is the offset parent (style.css), so offsetTop is in the same space as scrollTop.
    const top = el.offsetTop;
    const bottom = top + el.offsetHeight;
    if (top > lineY + 8 && el.classList.contains('cu-fresh')) { below++; if (!next) next = el; }
    if (top > m.scrollTop + height * 1.5 || bottom < m.scrollTop - height * 0.5) continue; // far out of view: stays faint
    const dist = lineY < top ? top - lineY : lineY > bottom ? lineY - bottom : 0;
    if (dist < best) { best = dist; reading = el; }
    if (focus) {
      const level = catchupLevel(dist, height);
      if (level < 3) { el.classList.add(`f${level}`); cell.cuLit.push(el); }
    }
  }
  cell.cuNextEl = next;
  cell.cuNext.disabled = !next;
  cell.cuNext.classList.toggle('done', !next);
  cell.cuNext.querySelector('.cu-next-text').textContent = next ? 'Next' : 'Caught up';
  cell.cuNext.querySelector('.cu-next-n').textContent = next ? `${below} more` : '';
  const task = reading && reading.dataset.task || '';
  if (task !== cell.readingTask) {
    cell.readingTask = task;
    cell.renderReading && cell.renderReading();
  }
}

/** Brings the next new message below the reading line up to it. */
function catchupNext(cell) {
  const el = cell.cuNextEl;
  if (!el) return;
  catchupReveal(cell, el);
}

/** Scrolls so `el` starts at the reading line and stops the chat following new output. */
function catchupReveal(cell, el) {
  const m = cell.msgs;
  cell.stickToBottom = false;
  cell.cuAnchor = el;
  m.scrollTo({ top: Math.max(0, el.offsetTop - m.clientHeight * CATCHUP_LINE + 6), behavior: 'smooth' });
  if (cell.catchUp) catchupScroll(cell); // no scroll event comes when it is already in place
}
