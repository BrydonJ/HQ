'use strict';

// ======================================================================================
// Pop-out windows: a session dragged out of HQ's window floats in a window of its own
// ======================================================================================
//
// Drag a cell's header out past the edge of HQ's window and let go, as a tab is torn out of
// Visual Studio: the session opens in a window of its own there, at the size it had, and the board
// lays out the rest as if it had been docked. The header's pop-out button (or the session's
// right-click menu) does the same without the drag. In the window, the same button, or closing the
// window, puts the session back on the board: in its old place if that is still free, else where
// a session opened from the dock would go. An open pop-out's place is saved in board.json, and it
// opens there again on the next start.
//
// The session never leaves this page. window.open() asks for the window (main.rs builds it as an
// HQ window sharing this page's browser process), and the cell's element moves into that window's
// document, so its process, channel, handlers and state stay where they were: nothing restarts and
// nothing is replayed. What lives on this page's document or window (keys, menus, popovers) is
// passed on: onEveryDoc() adds a document listener to every pop-out as well, floatNear() moves a
// popover into the window its anchor is in, and a cell's animation frames come from its own
// window (Cell.frame), so a chat keeps drawing while HQ's window is minimized.
//
// Loaded after layout.js and before app.js; uses app.js's globals (app, layout, focusCell,
// renderSidebar, saveState, closeMenu, ...) only once called.

const POPOUT_MIN_W = 360;     // the smallest pop-out, in CSS pixels
const POPOUT_MIN_H = 260;
const POPOUT_TITLEBAR = 32;   // about the OS title bar over a pop-out's page: the header lands under the pointer
const POPOUT_GRAB_MAX = 40;   // a header is held at most this far down
const POPOUT_POLL_MS = 500;   // open pop-outs are checked this often (moved, closed, page replaced)
// Board buttons that mean nothing in a window of its own; a pop-out hides them and its "…" leaves them out.
const POPOUT_HIDES = ['act-max', 'act-collapse', 'act-orch', 'act-group'];
const POPOUT_URL = 'about:blank#hq-popout=';

const popouts = new Set();          // cells in a window of their own
const everyDocListeners = [];       // [type, fn, options] added to this page's document and every pop-out's
const everyWinListeners = [];       // the same for window listeners
let popoutTimer = 0;

// ---------- geometry (no DOM; tests/popout.test.cjs) ----------

const popClamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** A window rectangle (screen CSS pixels: x, y of the window, w, h of its page), or null when it is not one. */
function sanitizePopout(v) {
  if (!v || typeof v !== 'object') return null;
  const [x, y, w, h] = ['x', 'y', 'w', 'h'].map(k => (typeof v[k] === 'number' && Number.isFinite(v[k]) ? Math.round(v[k]) : NaN));
  if (!(Math.abs(x) <= 100000 && Math.abs(y) <= 100000 && w >= 100 && w <= 20000 && h >= 100 && h <= 20000)) return null;
  return { x, y, w: Math.max(POPOUT_MIN_W, w), h: Math.max(POPOUT_MIN_H, h) };
}

/** Whether a page point (x, y) is outside a w x h window: a header let go there tears its cell out. */
const outsideView = (x, y, w, h) => x < 0 || y < 0 || x >= w || y >= h;

/**
 * Where a cell torn out at screen point (sx, sy) opens: at the size it had on the board, within
 * the screen's free area `avail` ({ w, h }), with the point of the header it was held by
 * (fx of its width, gy pixels down) under the pointer.
 */
function tearRect({ sx, sy, fx, gy, width, height, avail }) {
  const w = Math.round(popClamp(width, POPOUT_MIN_W, Math.max(POPOUT_MIN_W, avail.w)));
  const h = Math.round(popClamp(height, POPOUT_MIN_H, Math.max(POPOUT_MIN_H, avail.h)));
  return {
    x: Math.round(sx - popClamp(fx, 0, 1) * w),
    y: Math.round(sy - popClamp(gy, 0, POPOUT_GRAB_MAX) - POPOUT_TITLEBAR),
    w, h,
  };
}

/** The address window.open asks for: main.rs opens only these, named for the cell, at this place. */
const popoutUrl = (id, r) => `${POPOUT_URL}${id}&x=${r.x}&y=${r.y}&w=${r.w}&h=${r.h}`;

// ---------- which window a cell is in ----------

/** The window a cell is shown in: its pop-out, or this one. */
function viewOf(cell) {
  const win = cell && cell.win;
  try {
    if (win && !win.closed && win.document) return win;
  } catch { /* closed meanwhile */ }
  return window;
}

/** The document a node is in, for a node, a document or an event target. */
const docOfNode = node => (node && node.nodeType === 9 ? node : node && node.ownerDocument) || document;

/** The popped-out cell whose window `node` is in, or null for this window. */
function popoutCellOf(node) {
  const doc = docOfNode(node);
  if (doc === document) return null;
  for (const c of popouts) if (c.el.ownerDocument === doc) return c;
  return null;
}

/** HQ is the active app: its own window or one of its pop-outs has the focus. */
function hqHasFocus() {
  if (document.hasFocus()) return true;
  for (const c of popouts) {
    try { if (c.el.ownerDocument.hasFocus()) return true; } catch { /* closing */ }
  }
  return false;
}

/** The document that has the focus: a pop-out's, or this page's. */
function focusedDoc() {
  for (const c of popouts) {
    try { if (c.el.ownerDocument.hasFocus()) return c.el.ownerDocument; } catch { /* closing */ }
  }
  return document;
}

/**
 * The cell keys act on: in a pop-out its own cell; in this window the focused one, unless that is
 * popped out (Esc here must not stop a session shown in another window).
 */
function cellForKeys(e) {
  const popped = popoutCellOf(e.target);
  if (popped) return popped;
  return app.focused && !app.focused.win ? app.focused : null;
}

// ---------- what this page does on its document, done on every pop-out's too ----------

function onEveryDoc(type, fn, options) {
  everyDocListeners.push([type, fn, options]);
  document.addEventListener(type, fn, options);
  for (const c of popouts) c.el.ownerDocument.addEventListener(type, fn, options);
}

function onEveryWindow(type, fn, options) {
  everyWinListeners.push([type, fn, options]);
  window.addEventListener(type, fn, options);
  for (const c of popouts) viewOf(c).addEventListener(type, fn, options);
}

/** Puts a popover (menu, context, slash list, image viewer) in the window `near` is in; returns that window. */
function floatNear(el, near) {
  const doc = docOfNode(near);
  if (el.ownerDocument !== doc || !el.isConnected) doc.body.append(el);
  return doc.defaultView || window;
}

/** Brings the popovers that are in `doc` back to this page, hidden, before that window goes. */
function takeFloatersBack(doc) {
  if (menu.ownerDocument === doc) closeMenu();
  if (ctxPop.ownerDocument === doc) { ctxPop.classList.add('hidden'); ctxPopCell = null; }
  if (slashPop.ownerDocument === doc) { slashPop.classList.add('hidden'); slash.cell = null; }
  if (lightbox.ownerDocument === doc) closeLightbox();
  for (const el of [menu, ctxPop, slashPop, lightbox, autoCopyTip]) if (el && el.ownerDocument === doc) document.body.append(el);
}

// ---------- popping out and back ----------

/** Where a cell popped out without a drag opens: where it last was, or over its place on the board. */
function defaultPopRect(cell) {
  if (cell.popRect) return cell.popRect;
  const r = cell.el.getBoundingClientRect();
  const chrome = Math.max(0, window.outerHeight - window.innerHeight);
  const w = r.width > 1 ? r.width : 720, h = r.height > 1 ? r.height : 640;
  return sanitizePopout({
    x: window.screenX + (r.width > 1 ? r.left : 80) + 24,
    y: window.screenY + chrome + (r.height > 1 ? r.top : 80) - POPOUT_TITLEBAR + 24,
    w: popClamp(w, POPOUT_MIN_W, screen.availWidth || w), h: popClamp(h, POPOUT_MIN_H, screen.availHeight || h),
  });
}

/**
 * Moves a cell into a window of its own at `rect` (screen CSS pixels), or where defaultPopRect
 * puts it. False when no window opened (the webview refused it): the cell stays on the board.
 */
function popOut(cell, rect = null, { focus = true } = {}) {
  if (cell.win || cell.closing || !app.cells.includes(cell)) return false;
  if (cell.collapsed) cell.setCollapsed(false);
  const r = sanitizePopout(rect) || defaultPopRect(cell);
  let win = null;
  try {
    win = window.open(popoutUrl(cell.hqId, r), `hq-${cell.hqId}`, `popup,left=${r.x},top=${r.y},width=${r.w},height=${r.h}`);
  } catch (err) {
    console.warn('pop-out refused', err);
  }
  if (!win) return false;
  const running = flips.get(cell.el);
  if (running) running.cancel();
  cell.el.classList.remove('lifted', 'tearing', 'max');
  cell.el.style.transform = '';
  if (menuState.cell === cell) closeMenu();
  if (app.maximized === cell) app.maximized = null;
  cell.dockRect = cell.rect ? { ...cell.rect } : null; // its place on the board, kept for its way back
  cell.popRect = r;
  cell.win = win;
  cell.popFocus = focus;
  popouts.add(cell);
  const scroll = [cell.msgs.scrollTop, cell.stickToBottom];
  cell.popScroll = scroll;
  cell.el.remove(); // off the board: layout() gives its space to its neighbours
  moveFrames(cell, window);
  layout(!restoring);
  mountPopout(cell);
  // The webview may swap the window's first blank page for another as it attaches: build it again then.
  for (const ms of [30, 120, 300, 800]) setTimeout(() => { if (popouts.has(cell)) mountPopout(cell); }, ms);
  if (!popoutTimer) popoutTimer = setInterval(pollPopouts, POPOUT_POLL_MS);
  renderSidebar();
  saveState();
  return true;
}

/** Builds the pop-out's page round the cell; true once the cell is in it. Runs again if the window's page was replaced. */
function mountPopout(cell) {
  let doc;
  try {
    doc = cell.win.document;
  } catch {
    return false;
  }
  if (!doc || !doc.documentElement || !doc.head || !doc.body) return false;
  if (cell.el.ownerDocument === doc && cell.el.isConnected) return true;
  const make = (tag, attrs = {}) => Object.assign(doc.createElement(tag), attrs);
  const meta = make('meta');
  meta.setAttribute('charset', 'utf-8');
  const links = [...document.querySelectorAll('link[rel="stylesheet"]')].map(l => make('link', { rel: 'stylesheet', href: l.href }));
  doc.head.replaceChildren(meta, make('title'), ...links, make('style', { id: 'appearance-style' }));
  const host = make('main', { id: 'popout-board' });
  doc.body.className = 'popout-body';
  doc.body.replaceChildren(host);
  host.append(cell.el); // moves it from this page (or a replaced page) into the window
  const [top, stick] = cell.popScroll || [cell.msgs.scrollTop, cell.stickToBottom];
  cell.msgs.scrollTop = stick ? 1e9 : top;
  for (const [type, fn, options] of everyDocListeners) doc.addEventListener(type, fn, options);
  const win = doc.defaultView;
  for (const [type, fn, options] of everyWinListeners) win.addEventListener(type, fn, options);
  win.addEventListener('focus', () => { if (popouts.has(cell)) focusCell(cell, false); });
  doc.addEventListener('visibilitychange', () => doc.documentElement.classList.toggle('doc-hidden', doc.hidden));
  lookInto(cell);
  popoutTitle(cell);
  popoutButton(cell);
  moveFrames(cell, win);
  autoGrow(cell.input);
  if (cell.popFocus) focusCell(cell, true);
  cell.popFocus = false;
  return true;
}

/**
 * Puts a popped-out cell back on the board and closes its window: in its old place if that is
 * still free, else where layout() places a cell that comes back from the dock.
 */
function dockBack(cell, { focus = true } = {}) {
  if (!popouts.has(cell)) return;
  const win = cell.win;
  const doc = cell.el.ownerDocument;
  savePopRect(cell);
  const scroll = [cell.msgs.scrollTop, cell.stickToBottom];
  popouts.delete(cell);
  cell.win = null;
  if (doc !== document) takeFloatersBack(doc);
  cell.el.classList.remove('focused');
  const others = tileMap(app.cells.filter(c => c !== cell && !c.collapsed && !c.win && c.rect && !c.orch));
  cell.rect = cell.dockRect && tileFits(others, cell.dockRect) ? cell.dockRect : null;
  cell.dockRect = null;
  popoutButton(cell);
  layout(); // moves the cell's element back onto the board
  cell.msgs.scrollTop = scroll[1] ? 1e9 : scroll[0];
  moveFrames(cell, win);
  if (focus) focusCell(cell, true);
  closePopoutWindow(cell.hqId, win);
  if (!popouts.size) { clearInterval(popoutTimer); popoutTimer = 0; }
  renderSidebar();
  saveState();
}

/** A popped-out cell is closing for good (closeCell): its window goes with it. */
function forgetPopout(cell) {
  if (!popouts.has(cell)) return;
  const win = cell.win;
  takeFloatersBack(cell.el.ownerDocument);
  popouts.delete(cell);
  cell.win = null;
  closePopoutWindow(cell.hqId, win);
  if (!popouts.size) { clearInterval(popoutTimer); popoutTimer = 0; }
}

function closePopoutWindow(id, win) {
  invoke('close_popout', { id }).catch(() => {
    try { win.close(); } catch { /* already gone */ }
  });
}

/** The header's pop-out button says which way it goes. */
function popoutButton(cell) {
  const btn = cell.el.querySelector('.act-popout');
  if (!btn) return;
  btn.title = cell.win ? "Put back in HQ's window (or close this window)" : "Pop out into a window of its own (or drag the header out of HQ's window)";
  if (btn.firstElementChild) btn.firstElementChild.className = `codicon codicon-${cell.win ? 'screen-normal' : 'link-external'}`;
}

/** Pops out, or back in from a pop-out (the header's button). */
function togglePopout(cell) {
  if (cell.win) dockBack(cell);
  else if (!popOut(cell)) cell.notice('HQ could not open a window for this session.', true);
}

/** Brings a popped-out cell's window to the front, as the sessions list's click does for a cell on the board. */
function focusPopout(cell) {
  focusCell(cell, true);
  invoke('focus_popout', { id: cell.hqId }).catch(() => {
    try { cell.win.focus(); } catch { /* closing */ }
  });
}

/**
 * The animation frames a cell asked for in window `from` never come once it shows in another
 * window (and none come while a window is minimized): cancel them and ask again in its own window.
 */
function moveFrames(cell, from) {
  const keys = ['scrollFrame', 'progressFrame', 'renderTimer'];
  const pending = keys.filter(k => cell[k]);
  for (const k of pending) {
    try { from.cancelAnimationFrame(cell[k]); } catch { /* closed */ }
    cell[k] = 0;
  }
  if (pending.includes('scrollFrame')) cell.scheduleScroll();
  if (pending.includes('progressFrame')) cell.renderProgress();
  if (pending.includes('renderTimer')) cell.scheduleLiveRender();
}

/** A pop-out's theme, custom colours and header buttons follow this page's (applyAppearance). */
function lookInto(cell) {
  const doc = cell.el.ownerDocument;
  if (doc === document) return;
  const root = doc.documentElement, main = document.documentElement;
  if (main.dataset.theme) root.dataset.theme = main.dataset.theme;
  else delete root.dataset.theme;
  root.style.cssText = main.style.cssText;
  const style = doc.getElementById('appearance-style'), mine = document.getElementById('appearance-style');
  if (style) style.textContent = mine ? mine.textContent : '';
  // The fade as the pointer nears tracks this page's pointer only: a pop-out shows its buttons on hover instead.
  doc.body.classList.toggle('hover-buttons', ['fade-buttons', 'hover-buttons'].some(cls => document.body.classList.contains(cls)));
}

function syncPopoutLook() {
  for (const c of popouts) lookInto(c);
}

/** The pop-out's window title (main.rs passes it to the OS window): the session's name, as the sessions list shows it. */
function popoutTitle(cell) {
  const doc = cell.el.ownerDocument;
  if (doc === document) return;
  const name = baseName(cell.colorCwd || cell.cwd) || cell.cwd;
  const title = `${cell.displayTitle() || 'New session'} · ${name}${build.profile ? ` · HQ (${build.profile})` : ' · HQ'}`;
  if (doc.title !== title) doc.title = title;
}

/** Keeps the window's place, so the next pop-out of this session, and the next start, open it there. */
function savePopRect(cell) {
  const win = cell.win;
  let r = null;
  try {
    if (win && !win.closed) r = sanitizePopout({ x: win.screenX, y: win.screenY, w: win.innerWidth, h: win.innerHeight });
  } catch { /* closed */ }
  if (!r) return false;
  const was = cell.popRect;
  cell.popRect = r;
  return !was || ['x', 'y', 'w', 'h'].some(k => was[k] !== r[k]);
}

function pollPopouts() {
  let moved = false;
  for (const c of [...popouts]) {
    let closed = true;
    try { closed = !c.win || c.win.closed; } catch { /* gone */ }
    if (closed) { dockBack(c, { focus: false }); continue; } // its window went without asking (crashed, or the OS closed it)
    if (!mountPopout(c)) continue;
    popoutTitle(c);
    if (savePopRect(c)) moved = true;
  }
  if (moved) saveState();
}

/** The OS window's close button (main.rs holds the close and asks): the session goes back onto the board. */
window.__TAURI__.event.listen('popout-close', ({ payload }) => {
  const cell = app.cells.find(c => c.hqId === payload && c.win);
  if (cell) dockBack(cell);
  else invoke('close_popout', { id: String(payload) }).catch(() => {});
}).catch(err => console.error('pop-out listener failed', err));

// A reload of this page (dev builds) or its end leaves pop-outs with nothing behind them.
window.addEventListener('pagehide', () => {
  for (const c of popouts) closePopoutWindow(c.hqId, c.win);
});
