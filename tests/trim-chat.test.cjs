// A live chat drops its oldest turns once it holds too many messages, and "Load earlier" brings them back from the
// transcript. Runs the real Cell.trimLiveChat and Cell.loadEarlier from app.js on stand-in elements.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const appSource = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8').replace(/\r\n/g, '\n');
function between(from, to) {
  const start = appSource.indexOf(from);
  assert.ok(start >= 0, `app.js has ${from}`);
  const end = appSource.indexOf(to, start + from.length);
  assert.ok(end > start, `app.js has ${to} after ${from}`);
  return appSource.slice(start, end);
}
const consts = between('const LIVE_ITEMS_MAX', 'function lineTime(');
const lineTime = between('function lineTime(', '\n}\n') + '\n}\n';
const methods = [
  between('  trimLiveChat() {', '  earlierNote() {'),
  between('  async loadEarlier() {', '  // ---------- folder missing'),
].join('\n');

/** A container with just what the methods use. */
class Box {
  constructor() { this.kids = []; this.scrollHeight = 0; this.scrollTop = 0; }
  get children() { return this.kids; }
  get childElementCount() { return this.kids.length; }
  get firstChild() { return this.kids[0] || null; }
  get childNodes() { return this.kids; }
  append(...els) { for (const e of els) { e.parent = this; this.kids.push(e); } }
  prepend(...els) { for (const e of els) e.parent = this; this.kids.unshift(...els); }
}
let n = 0;
function el(cls, ts) {
  const classes = new Set(cls.split(' '));
  const e = { id: n++, classList: { contains: c => classes.has(c) }, dataset: ts ? { ts: String(ts) } : {}, parent: null };
  e.remove = () => { if (e.parent) e.parent.kids.splice(e.parent.kids.indexOf(e), 1); e.parent = null; };
  Object.defineProperty(e, 'isConnected', { get: () => !!e.parent });
  return e;
}

function harness(transcript = { lines: [], start: 0 }) {
  const reads = [];
  const ctx = vm.createContext({ Number, Math, Array, Date, JSON, Map, Set, String,
    TRANSCRIPT_COMMANDS: { claude: 'load_transcript' },
    invoke: async (cmd, args) => { reads.push(args.before); return typeof transcript === 'function' ? transcript(args.before) : transcript; },
    h: () => new Box() });
  vm.runInContext(`${consts}\n${lineTime}
class Cell {
  constructor() {
    this.msgs = null; this.tools = new Map(); this.openTools = new Set(); this.turnTexts = [];
    this.replaying = false; this.stickToBottom = true; this.chatHidden = false; this.historyUntil = null; this.historyStart = 0;
    this.ctx = {}; this.backend = 'claude'; this.sessionId = 's'; this.cwd = '/x'; this.drawn = [];
  }
  earlierNote() { const e = { note: true, classList: { contains: () => false }, dataset: {} }; e.remove = () => {}; return e; }
  scheduleScroll() {}
  notice() {}
  closeTurn() {}
  handle(m) { this.msgs.append({ drawn: m.uuid, classList: { contains: () => false }, dataset: {} }); }
${methods}
}
this.Cell = Cell; this.MAX = LIVE_ITEMS_MAX; this.KEEP = LIVE_ITEMS_KEEP;`, ctx);
  const cell = new ctx.Cell();
  cell.msgs = new Box();
  return { cell, reads, MAX: ctx.MAX, KEEP: ctx.KEEP };
}

/** Turns of a prompt and `per - 1` replies or tools, the prompt at time t0 + turn * 1000. */
function fill(cell, turns, per, t0 = 1000) {
  for (let t = 0; t < turns; t++) {
    cell.msgs.append(el('item user', t0 + t * 1000));
    for (let i = 1; i < per; i++) {
      const item = el('item tool', t0 + t * 1000 + i);
      cell.msgs.append(item);
      cell.tools.set(`tool${t}_${i}`, { item });
    }
  }
}

test('a chat under the limit is left as it is', () => {
  const { cell, MAX } = harness();
  fill(cell, Math.floor(MAX / 10), 10);
  cell.trimLiveChat();
  assert.equal(cell.msgs.childElementCount, Math.floor(MAX / 10) * 10);
  assert.equal(cell.historyUntil, null);
});

test('past the limit, whole turns go from the top, down to the kept size, starting at a prompt', () => {
  const { cell, MAX, KEEP } = harness();
  fill(cell, 150, 10); // 1500 messages
  assert.ok(cell.msgs.childElementCount > MAX);
  cell.trimLiveChat();
  const kids = cell.msgs.children;
  assert.ok(kids[0].note, 'a Load earlier note leads the chat');
  assert.ok(kids[1].classList.contains('user'), 'the first message left is a prompt');
  assert.ok(kids.length - 1 <= KEEP, `kept ${kids.length - 1}`);
  assert.ok(kids.length - 1 > KEEP - 10, 'and no more than a turn under the kept size');
  assert.equal(cell.historyUntil, Number(kids[1].dataset.ts), 'Load earlier reads back up to that prompt');
  assert.equal(cell.historyStart, -1);
  assert.ok([...cell.tools.values()].every(t => t.item.isConnected), 'the calls of the removed turns are forgotten');
});

test('nothing is cut while you read further up, or while replaying', () => {
  const { cell } = harness();
  fill(cell, 150, 10);
  cell.stickToBottom = false;
  cell.trimLiveChat();
  assert.equal(cell.msgs.childElementCount, 1500);
  cell.stickToBottom = true;
  cell.replaying = true;
  cell.trimLiveChat();
  assert.equal(cell.msgs.childElementCount, 1500);
});

test('a collapsed cell is trimmed too, as nothing on screen can move', () => {
  const { cell } = harness();
  fill(cell, 150, 10);
  cell.stickToBottom = false;
  cell.chatHidden = true;
  cell.trimLiveChat();
  assert.ok(cell.msgs.childElementCount < 1500);
});

test('one long turn keeps more, but is still cut at its last earlier prompt', () => {
  const { cell, MAX } = harness();
  fill(cell, 2, 100);
  fill(cell, 1, MAX + 50, 10000); // a turn longer than the limit
  cell.trimLiveChat();
  assert.ok(cell.msgs.children[1].classList.contains('user'));
  assert.equal(cell.msgs.childElementCount, MAX + 50 + 1);
});

test('with no prompt to cut at, nothing goes', () => {
  const { cell, MAX } = harness();
  for (let i = 0; i < MAX + 100; i++) cell.msgs.append(el('item tool', 5000 + i));
  cell.trimLiveChat();
  assert.equal(cell.msgs.childElementCount, MAX + 100);
});

test('calls still running keep their entries', () => {
  const { cell } = harness();
  fill(cell, 150, 10);
  cell.openTools.add('tool0_1');
  cell.trimLiveChat();
  assert.ok(cell.tools.has('tool0_1'));
  assert.ok(!cell.tools.has('tool0_2'));
});

const line = (uuid, ms) => JSON.stringify({ type: 'user', uuid, timestamp: new Date(ms).toISOString() });

test('Load earlier after a trim reads from the transcript\'s end and draws only what was cut', async () => {
  const lines = [line('a', 1000), line('b', 2000), line('c', 3000), line('d', 4000)];
  const { cell, reads } = harness({ lines, start: 0 });
  cell.historyStart = -1;
  cell.historyUntil = 3000;
  await cell.loadEarlier();
  assert.deepEqual(reads, [null], 'read from the end');
  assert.deepEqual(cell.msgs.children.map(k => k.drawn), ['a', 'b']);
  assert.equal(cell.historyStart, 0, 'nothing earlier is left');
});

test('Load earlier pages back past chunks that hold only what is still shown', async () => {
  const chunks = { end: { lines: [line('x', 9000), line('y', 9500)], start: 500 }, 500: { lines: [line('a', 1000), line('b', 2000)], start: 0 } };
  const { cell, reads } = harness(before => (before == null ? chunks.end : chunks[before]));
  cell.historyStart = -1;
  cell.historyUntil = 5000;
  await cell.loadEarlier();
  assert.deepEqual(reads, [null, 500]);
  assert.deepEqual(cell.msgs.children.map(k => k.drawn), ['a', 'b']);
  assert.equal(cell.historyStart, 0);
});

test('Load earlier on a restored chat reads before the shown part, as before', async () => {
  const { cell, reads } = harness({ lines: [line('a', 1000)], start: 0 });
  cell.historyStart = 700;
  await cell.loadEarlier();
  assert.deepEqual(reads, [700]);
  assert.deepEqual(cell.msgs.children.map(k => k.drawn), ['a']);
});
