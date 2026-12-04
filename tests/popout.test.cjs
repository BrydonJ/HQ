// Pop-out windows (ui/popout.js): a session torn out of HQ's window into a window of its own, and
// back. Runs the real popout.js against a small fake DOM: two documents, the main page's and the
// pop-out's, so the tests can see which one a cell's element and a listener end up in.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../ui/popout.js'), 'utf8');
const plain = v => JSON.parse(JSON.stringify(v));

// ---------- a fake DOM: just what popout.js touches ----------

class El {
  constructor(doc, tag = 'div', cls = '') {
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this.kids = [];
    this.parent = null;
    this.style = { cssText: '' };
    this.dataset = {};
    this.id = '';
    this.title = '';
    this.textContent = '';
    this.scrollTop = 0;
    const classes = this.classes = new Set(cls.split(' ').filter(Boolean));
    this.classList = {
      add: (...c) => c.forEach(x => classes.add(x)), remove: (...c) => c.forEach(x => classes.delete(x)),
      contains: c => classes.has(c), toggle: (c, on) => { if (on ?? !classes.has(c)) classes.add(c); else classes.delete(c); },
    };
  }
  get className() { return [...this.classes].join(' '); }
  set className(v) { this.classes.clear(); for (const c of String(v).split(' ').filter(Boolean)) this.classes.add(c); }
  adopt(doc) { this.ownerDocument = doc; for (const k of this.kids) k.adopt(doc); }
  append(...kids) {
    for (const k of kids) { k.remove(); k.parent = this; k.adopt(this.ownerDocument); this.kids.push(k); }
  }
  replaceChildren(...kids) { for (const k of this.kids.slice()) k.remove(); this.append(...kids); }
  remove() { if (this.parent) this.parent.kids = this.parent.kids.filter(k => k !== this); this.parent = null; }
  get isConnected() { let n = this; while (n.parent) n = n.parent; return n === this.ownerDocument.documentElement; }
  get firstElementChild() { return this.kids[0] || null; }
  querySelector(sel) { return this.find(k => sel.split(' ').pop().slice(1).split('.').every(c => k.classList.contains(c))); }
  find(ok) { for (const k of this.kids) { if (ok(k)) return k; const f = k.find(ok); if (f) return f; } return null; }
  getBoundingClientRect() { return this.rect || { left: 0, top: 0, width: 0, height: 0 }; }
  setAttribute() {}
}

class Doc {
  constructor(view) {
    this.nodeType = 9;
    this.defaultView = view;
    this.documentElement = new El(this, 'html');
    this.head = new El(this, 'head');
    this.body = new El(this, 'body');
    this.documentElement.append(this.head, this.body);
    this.listeners = [];
    this.focused = false;
    this.hidden = false;
    this.title = '';
  }
  createElement(tag) { return new El(this, tag); }
  addEventListener(type, fn, options) { this.listeners.push([type, fn, options]); }
  hasFocus() { return this.focused; }
  getElementById(id) { return this.documentElement.find(k => k.id === id); }
  querySelectorAll() { return []; }
}

class View {
  constructor(name) {
    this.name = name;
    this.document = new Doc(this);
    this.listeners = [];
    this.frames = new Map();
    this.nextFrame = 1;
    this.closed = false;
    Object.assign(this, { screenX: 0, screenY: 0, innerWidth: 1400, innerHeight: 900, outerHeight: 930 });
  }
  addEventListener(type, fn, options) { this.listeners.push([type, fn, options]); }
  requestAnimationFrame(fn) { const id = this.nextFrame++; this.frames.set(id, fn); return id; }
  cancelAnimationFrame(id) { this.frames.delete(id); }
}

function harness({ openFails = false } = {}) {
  const main = new View('main');
  const grid = new El(main.document, 'main');
  main.document.body.append(grid);
  const opened = [], invoked = [], saved = [], layouts = [], focused = [];
  main.open = (url, name, features) => {
    if (openFails) return null;
    const win = new View(`popout ${opened.length}`);
    opened.push({ url, name, features, win });
    return win;
  };
  main.__TAURI__ = { event: { listen: async () => () => {} } };
  const app = { cells: [], focused: null, maximized: null };
  const overlay = () => { const el = new El(main.document, 'div', 'hidden'); main.document.body.append(el); return el; };
  const ctx = {
    window: main, document: main.document, screen: { availWidth: 2560, availHeight: 1400 },
    console: { warn() {}, error() {} }, setInterval: () => 1, clearInterval() {}, setTimeout: () => 0,
    app, restoring: false, build: { profile: null }, flips: new Map(), menuState: { cell: null },
    menu: overlay(), ctxPop: overlay(), slashPop: overlay(), lightbox: overlay(), autoCopyTip: null, slash: { cell: null }, ctxPopCell: null,
    closeMenu() {}, closeLightbox() {}, renderSidebar() {}, saveState: () => saved.push(Date.now()), autoGrow() {},
    baseName: p => p.split('/').pop(),
    invoke: async (cmd, args) => { invoked.push([cmd, args]); },
    // The board: every cell not collapsed and not popped out is on it.
    layout: animate => {
      layouts.push(animate);
      for (const c of app.cells) if (!c.collapsed && !c.win && c.el.parent !== grid) grid.append(c.el);
    },
    focusCell: (cell, input) => { app.focused = cell; focused.push([cell.hqId, input]); },
    tileMap: cells => Object.fromEntries(cells.filter(c => c.rect).map(c => [c.hqId, { ...c.rect }])),
    tileFits: (rects, r) => Object.values(rects).every(o => r.x >= o.x + o.w || o.x >= r.x + r.w || r.y >= o.y + o.h || o.y >= r.y + r.h),
  };
  vm.createContext(ctx);
  vm.runInContext(`${source}
    this.api = { sanitizePopout, outsideView, tearRect, popoutUrl, popOut, dockBack, forgetPopout, togglePopout, mountPopout, moveFrames,
      viewOf, popoutCellOf, cellForKeys, hqHasFocus, focusedDoc, onEveryDoc, onEveryWindow, floatNear, popouts, pollPopouts,
      POPOUT_MIN_W, POPOUT_MIN_H, POPOUT_TITLEBAR };`, ctx);

  function cell(id, extra = {}) {
    const el = new El(main.document, 'div', 'cell');
    const btn = new El(main.document, 'button', 'icon-btn act-popout');
    btn.append(new El(main.document, 'span', 'codicon codicon-link-external'));
    const msgs = new El(main.document, 'div', 'messages');
    const input = new El(main.document, 'textarea');
    el.append(btn, msgs, input);
    el.rect = { left: 100, top: 50, width: 600, height: 500 };
    const c = {
      hqId: id, el, msgs, input, cwd: `/code/${id}`, colorCwd: null,
      collapsed: false, closing: false, win: null, rect: { x: 0, y: 0, w: 12, h: 24 }, popRect: null, dockRect: null,
      stickToBottom: true, scrollFrame: 0, progressFrame: 0, renderTimer: 0, notes: [], again: [],
      displayTitle: () => `Session ${id}`,
      setCollapsed(on) { this.collapsed = on; },
      notice(text, err) { this.notes.push([text, !!err]); },
      scheduleScroll() { this.again.push('scroll'); this.scrollFrame = ctx.api.viewOf(this).requestAnimationFrame(() => {}); },
      renderProgress() { this.again.push('progress'); this.progressFrame = ctx.api.viewOf(this).requestAnimationFrame(() => {}); },
      scheduleLiveRender() { this.again.push('render'); this.renderTimer = ctx.api.viewOf(this).requestAnimationFrame(() => {}); },
      ...extra,
    };
    app.cells.push(c);
    grid.append(el);
    return c;
  }
  return { api: ctx.api, ctx, app, main, grid, opened, invoked, saved, layouts, focused, cell };
}

// ---------- geometry ----------

test('a saved pop-out place is kept only when it is a window rectangle', () => {
  const { api } = harness();
  assert.deepEqual(plain(api.sanitizePopout({ x: -1200.4, y: 40, w: 720, h: 640 })), { x: -1200, y: 40, w: 720, h: 640 });
  assert.deepEqual(plain(api.sanitizePopout({ x: 0, y: 0, w: 120, h: 100 })), { x: 0, y: 0, w: api.POPOUT_MIN_W, h: api.POPOUT_MIN_H }, 'grown to the least a pop-out is');
  for (const bad of [null, 'x', {}, { x: 0, y: 0, w: 50, h: 500 }, { x: NaN, y: 0, w: 500, h: 500 }, { x: 1e9, y: 0, w: 500, h: 500 }, { x: '0', y: 0, w: 500, h: 500 }]) {
    assert.equal(api.sanitizePopout(bad), null, JSON.stringify(bad));
  }
});

test('a header let go outside the window tears its cell out', () => {
  const { api } = harness();
  assert.equal(api.outsideView(10, 10, 1400, 900), false);
  assert.equal(api.outsideView(1399, 899, 1400, 900), false);
  for (const [x, y] of [[-1, 10], [10, -1], [1400, 10], [10, 900]]) assert.equal(api.outsideView(x, y, 1400, 900), true, `${x},${y}`);
});

test('a torn-out cell opens at its size with the point it was held by under the pointer', () => {
  const { api } = harness();
  const r = api.tearRect({ sx: 2000, sy: 300, fx: 0.25, gy: 12, width: 800, height: 600, avail: { w: 2560, h: 1400 } });
  assert.deepEqual(plain(r), { x: 2000 - 200, y: 300 - 12 - api.POPOUT_TITLEBAR, w: 800, h: 600 });
  // Never smaller than a pop-out may be, nor bigger than the screen.
  const small = api.tearRect({ sx: 0, sy: 0, fx: 0.5, gy: 5, width: 100, height: 40, avail: { w: 2560, h: 1400 } });
  assert.equal(small.w, api.POPOUT_MIN_W);
  assert.equal(small.h, api.POPOUT_MIN_H);
  const big = api.tearRect({ sx: 0, sy: 0, fx: 0, gy: 0, width: 4000, height: 3000, avail: { w: 1920, h: 1040 } });
  assert.deepEqual([big.w, big.h], [1920, 1040]);
  // A press far down the header (a collapsed cell's whole height) still lands the header under the pointer.
  assert.equal(api.tearRect({ sx: 0, sy: 500, fx: 0, gy: 400, width: 800, height: 600, avail: { w: 2560, h: 1400 } }).y, 500 - 40 - api.POPOUT_TITLEBAR);
});

test('the window is asked for at an address main.rs opens, named for the cell', () => {
  const { api } = harness();
  assert.equal(api.popoutUrl('s0a9z', { x: -10, y: 20, w: 700, h: 500 }), 'about:blank#hq-popout=s0a9z&x=-10&y=20&w=700&h=500');
});

// ---------- popping out and back ----------

test('popping out moves the cell into its own window and off the board', () => {
  const t = harness();
  const a = t.cell('saaaa'), b = t.cell('sbbbb');
  a.rect = { x: 0, y: 0, w: 12, h: 24 };
  b.rect = { x: 12, y: 0, w: 12, h: 24 };
  a.scrollFrame = t.main.requestAnimationFrame(() => {});
  assert.equal(t.api.popOut(a, { x: 1500, y: 100, w: 700, h: 600 }), true);
  const { win, url, name } = t.opened[0];
  assert.equal(url, 'about:blank#hq-popout=saaaa&x=1500&y=100&w=700&h=600');
  assert.equal(name, 'hq-saaaa');
  assert.equal(a.win, win);
  assert.equal(a.el.ownerDocument, win.document, 'the element moved into the pop-out');
  assert.ok(a.el.isConnected);
  assert.ok(!t.grid.kids.includes(a.el), 'and is no longer on the board');
  assert.deepEqual(plain(a.dockRect), { x: 0, y: 0, w: 12, h: 24 }, 'its board place is kept for the way back');
  assert.deepEqual(plain(a.popRect), { x: 1500, y: 100, w: 700, h: 600 });
  assert.ok(win.document.body.classList.contains('popout-body'));
  assert.equal(win.document.title, 'Session saaaa · saaaa · HQ');
  // Its animation frames now come from its own window.
  assert.equal(t.main.frames.size, 0);
  assert.ok(win.frames.size > 0);
  assert.ok(a.again.includes('scroll'));
  // The button now puts it back.
  assert.match(a.el.querySelector('.act-popout').title, /Put back/);
  assert.equal(a.el.querySelector('.act-popout').firstElementChild.className, 'codicon codicon-screen-normal');
  assert.equal(t.focused.at(-1)[0], 'saaaa', 'and it has the focus');
  assert.ok(t.saved.length > 0);
});

test('a refused window leaves the cell where it was', () => {
  const t = harness({ openFails: true });
  const a = t.cell('saaaa');
  assert.equal(t.api.popOut(a), false);
  assert.equal(a.win, null);
  assert.ok(t.grid.kids.includes(a.el));
  t.api.togglePopout(a);
  assert.match(a.notes[0][0], /could not open a window/);
});

test('a collapsed cell opens before it pops out, and one in a window does not pop out twice', () => {
  const t = harness();
  const a = t.cell('saaaa', { collapsed: true, rect: null });
  assert.equal(t.api.popOut(a), true);
  assert.equal(a.collapsed, false);
  assert.equal(t.api.popOut(a), false);
  assert.equal(t.opened.length, 1);
});

test('docking back returns the cell to its old place when that is free', () => {
  const t = harness();
  const a = t.cell('saaaa'), b = t.cell('sbbbb');
  a.rect = { x: 0, y: 0, w: 12, h: 24 };
  b.rect = { x: 12, y: 0, w: 12, h: 24 };
  t.api.popOut(a, { x: 1500, y: 100, w: 700, h: 600 });
  const win = a.win;
  win.screenX = 1600; win.screenY = 120; win.innerWidth = 800; win.innerHeight = 650; // moved and resized meanwhile
  a.rect = null; // the board gave its space away
  t.api.dockBack(a);
  assert.equal(a.win, null);
  assert.deepEqual(plain(a.rect), { x: 0, y: 0, w: 12, h: 24 });
  assert.equal(a.el.ownerDocument, t.main.document);
  assert.ok(t.grid.kids.includes(a.el));
  assert.deepEqual(plain(a.popRect), { x: 1600, y: 120, w: 800, h: 650 }, 'its next pop-out opens where the window last was');
  assert.deepEqual(plain(t.invoked.at(-1)), ['close_popout', { id: 'saaaa' }]);
  assert.equal(a.el.querySelector('.act-popout').firstElementChild.className, 'codicon codicon-link-external');
  assert.equal(t.api.popouts.size, 0);
});

test('docking back into a taken place leaves the placing to the board', () => {
  const t = harness();
  const a = t.cell('saaaa'), b = t.cell('sbbbb');
  t.api.popOut(a);
  b.rect = { x: 0, y: 0, w: 24, h: 24 }; // the neighbour took the whole board
  t.api.dockBack(a);
  assert.equal(a.rect, null);
});

test('a window closed under the session (crash, OS) brings it back on the next check', () => {
  const t = harness();
  const a = t.cell('saaaa');
  t.api.popOut(a);
  a.win.closed = true;
  t.api.pollPopouts();
  assert.equal(a.win, null);
  assert.ok(t.grid.kids.includes(a.el));
});

test('a page the webview swapped in is built again round the cell', () => {
  const t = harness();
  const a = t.cell('saaaa');
  t.api.popOut(a);
  const win = a.win;
  win.document = new Doc(win); // the first blank page replaced as the window attached
  t.api.pollPopouts();
  assert.equal(a.el.ownerDocument, win.document);
  assert.ok(a.el.isConnected);
  assert.ok(win.document.body.classList.contains('popout-body'));
});

test('closing a popped-out session closes its window', () => {
  const t = harness();
  const a = t.cell('saaaa');
  t.api.popOut(a);
  t.api.forgetPopout(a);
  assert.equal(a.win, null);
  assert.deepEqual(plain(t.invoked.at(-1)), ['close_popout', { id: 'saaaa' }]);
  assert.equal(t.api.popouts.size, 0);
});

// ---------- the page's listeners and popovers follow the cell ----------

test('document listeners reach every pop-out, those open now and those opened later', () => {
  const t = harness();
  const a = t.cell('saaaa'), b = t.cell('sbbbb');
  t.api.popOut(a);
  const key = () => {};
  t.api.onEveryDoc('keydown', key, true);
  assert.ok(t.main.document.listeners.some(([type, fn]) => type === 'keydown' && fn === key));
  assert.ok(a.win.document.listeners.some(([type, fn]) => type === 'keydown' && fn === key), 'open pop-out');
  t.api.popOut(b);
  assert.ok(b.win.document.listeners.some(([type, fn]) => type === 'keydown' && fn === key), 'later pop-out');
  const f5 = () => {};
  t.api.onEveryWindow('keydown', f5, true);
  assert.ok(a.win.listeners.some(([, fn]) => fn === f5) && b.win.listeners.some(([, fn]) => fn === f5));
});

test('keys act on the pop-out they are pressed in; HQ leaves a popped-out session alone', () => {
  const t = harness();
  const a = t.cell('saaaa'), b = t.cell('sbbbb');
  t.api.popOut(a);
  assert.equal(t.api.popoutCellOf(a.input), a);
  assert.equal(t.api.popoutCellOf(t.main.document.body), null);
  assert.equal(t.api.cellForKeys({ target: a.win.document }), a);
  t.app.focused = a; // the pop-out had the focus last
  assert.equal(t.api.cellForKeys({ target: t.main.document }), null, 'Esc in HQ must not stop the popped-out session');
  t.app.focused = b;
  assert.equal(t.api.cellForKeys({ target: t.main.document }), b);
});

test('HQ counts as active while a pop-out has the focus', () => {
  const t = harness();
  const a = t.cell('saaaa');
  t.api.popOut(a);
  assert.equal(t.api.hqHasFocus(), false);
  a.win.document.focused = true;
  assert.equal(t.api.hqHasFocus(), true);
  assert.equal(t.api.focusedDoc(), a.win.document, 'a copy goes through the window that has the focus');
  a.win.document.focused = false;
  t.main.document.focused = true;
  assert.equal(t.api.focusedDoc(), t.main.document);
});

test('a popover opens in the window of the thing it belongs to, and comes home when that window goes', () => {
  const t = harness();
  const a = t.cell('saaaa');
  t.api.popOut(a);
  assert.equal(t.api.floatNear(t.ctx.menu, a.input), a.win);
  assert.equal(t.ctx.menu.ownerDocument, a.win.document);
  assert.equal(t.api.floatNear(t.ctx.menu, t.main.document.body), t.main);
  assert.equal(t.ctx.menu.ownerDocument, t.main.document);
  t.api.floatNear(t.ctx.slashPop, a.input);
  t.api.dockBack(a);
  assert.equal(t.ctx.slashPop.ownerDocument, t.main.document, 'not left in a closed window');
  assert.ok(t.ctx.slashPop.classList.contains('hidden'));
});
