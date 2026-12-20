// The context ring and its popup: they follow the conversation without a hover (and without a full read every turn), the rows come largest
// first, and every row shows its name. Runs the real code from app.js on stand-ins, and reads style.css.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const appSource = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = fs.readFileSync(path.join(__dirname, '../ui/style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function between(from, to) {
  const start = appSource.indexOf(from);
  assert.ok(start >= 0, `app.js has ${from}`);
  const end = appSource.indexOf(to, start + from.length);
  assert.ok(end > start, `app.js has ${to} after ${from}`);
  return appSource.slice(start, end);
}

const helpers = [
  between('const CONTEXT_INFO_TTL_MS', 'const ctxPop ='),
  between('function pickContextWindow(', '// get_context_usage names'),
  between('const CONTEXT_COLORS', 'function renderContextPop('),
  between('function shareText(', 'function renderContextPop('),
  between('function renderContextPop(', 'function showContextPop('),
  between('function formatTokens(', '\n}\n') + '\n}\n',
].join('\n');

const methods = [
  between('  onStreamEvent(m) {', '  /** At most one render per frame'),
  between('  noteUsage(m) {', '  // ---------- prompt cache age'),
  between('  noteResult(m) {', '  renderMeta() {'),
  between('  async refreshContext(force) {', '  /** `/compact` is a local command'),
].join('\n');

const reply = (categories, total = 1000) => ({
  subtype: 'success',
  response: { totalTokens: total, maxTokens: 400000, percentage: 1, autoCompactThreshold: 367000, isAutoCompactEnabled: true, model: 'claude-opus-5-5', categories },
});

/** One cell with a fake clock, fake timers and a fake Claude that answers get_context_usage. */
function harness({ answer = () => reply([]) } = {}) {
  const timers = [];
  const asked = [];
  const ctx = vm.createContext({
    Date: { now: () => ctx.now }, now: 100000,
    setTimeout: (fn, ms) => { timers.push({ fn, at: ctx.now + ms }); return timers.length; },
    clearTimeout: () => {},
    Number, Object, String, Math, Array, Promise,
    withTimeout: p => p,
    formatCost: n => `$${n}`,
    heatCss: () => 'red',
    ctxPop: null,
    ctxPopCell: null,
  });
  vm.runInContext(`${helpers}
class Cell {
  constructor() {
    this.ctx = { tokens: null, window: null, info: null, infoAt: 0, infoTokens: null, loading: null, model: null, timer: 0, failed: false };
    this.cost = { usd: 0, procUsd: 0, apiUsd: 0, tokens: 0, procTokens: 0 };
    this.proc = 1; this.replaying = false; this.status = 'running'; this.renders = 0;
  }
  setStatus(s) { this.status = s; }
  noteCache() {}
  renderApi() {}
  renderContext() { this.renders++; }
${methods}
}
this.Cell = Cell; this.sanitizeContext = sanitizeContext; this.shareText = shareText;`, ctx);
  const cell = new ctx.Cell();
  cell.control = req => { asked.push(req); return Promise.resolve(answer(asked.length)); };
  const settle = () => new Promise(r => setImmediate(r));
  /** Moves the clock on and runs every timer that falls due, then lets the answers land. */
  const advance = async ms => {
    ctx.now += ms;
    for (const t of timers.splice(0).sort((a, b) => a.at - b.at)) {
      if (t.at <= ctx.now) t.fn(); else timers.push(t);
    }
    await settle();
  };
  const usage = n => ({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 1, cache_read_input_tokens: n - 1, cache_creation_input_tokens: 0 } } });
  return { ctx, cell, asked, advance, usage, timers };
}

// ---------- real time ----------

test('the first reply reads the details by itself, so the ring knows the window without a hover', async () => {
  const { cell, asked, advance, usage } = harness();
  cell.noteUsage(usage(50000));
  assert.equal(cell.ctx.tokens, 50000);
  await advance(0);
  assert.equal(asked.length, 1, 'asked once, nobody hovered');
  assert.equal(asked[0].subtype, 'get_context_usage');
  assert.equal(cell.ctx.info.max, 400000);
  assert.equal(cell.ctx.info.threshold, 367000);
  assert.equal(cell.ctx.window, 400000, 'the ring now reads as a share of the window');
});

test('a new request updates the size as soon as it starts, before its first block completes', () => {
  const { cell } = harness();
  cell.onStreamEvent({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 3, cache_read_input_tokens: 120000, cache_creation_input_tokens: 997 } } } });
  assert.equal(cell.ctx.tokens, 121000);
  assert.ok(cell.renders > 0, 'the ring was drawn again');
});

test('a subagent request does not move the ring', () => {
  const { cell } = harness();
  cell.onStreamEvent({ type: 'stream_event', parent_tool_use_id: 'tool1', event: { type: 'message_start', message: { usage: { input_tokens: 9 } } } });
  assert.equal(cell.ctx.tokens, null);
});

test('while the popup is open it follows the conversation, at most once every few seconds', async () => {
  const h = harness();
  const { cell, asked, advance, usage, ctx } = h;
  cell.noteUsage(usage(1000));
  await advance(0);
  assert.equal(asked.length, 1);
  ctx.ctxPopCell = cell;
  cell.noteUsage(usage(2000));
  cell.noteUsage(usage(3000));
  await advance(1000);
  assert.equal(asked.length, 1, 'too soon after the last read');
  await advance(4000);
  assert.equal(asked.length, 2, 'read again once the gap has passed, once for both replies');
  assert.equal(cell.ctx.infoTokens, 3000);
  cell.noteUsage(usage(3000));
  await advance(10000);
  assert.equal(asked.length, 2, 'the same size is not read again inside 30 seconds');
});

test('with the popup closed a turn reads nothing, mid-turn or at its end, once the details are known', async () => {
  const { cell, asked, advance, usage } = harness();
  cell.noteUsage(usage(1000));
  await advance(0);
  for (let i = 2; i < 10; i++) { cell.noteUsage(usage(i * 1000)); await advance(6000); }
  assert.equal(asked.length, 1, 'no reads mid-turn with nothing on screen');
  assert.equal(cell.ctx.tokens, 9000, 'the ring still moved with every request');
  cell.noteResult({ type: 'result', total_cost_usd: 1, modelUsage: { 'claude-opus-5-5': { contextWindow: 400000, inputTokens: 1 } } });
  await advance(6000);
  assert.equal(asked.length, 1, 'the end of a turn asks nothing: every session used to ask after every turn');
  await cell.refreshContext(false);
  assert.equal(asked.length, 2, 'a hover reads the details as they are now');
});

test('a turn that ends before the details are known reads them once', async () => {
  const { cell, asked, advance } = harness({ answer: () => null });
  cell.ctx.failed = false;
  cell.noteResult({ type: 'result', modelUsage: {} });
  await advance(6000);
  assert.equal(asked.length, 1);
});

test('a change of model reads the details again, for its window', async () => {
  const { cell, asked, advance, usage } = harness();
  cell.noteUsage(usage(1000));
  await advance(0);
  assert.equal(asked.length, 1);
  cell.noteUsage(usage(2000));
  await advance(6000);
  assert.equal(asked.length, 1, 'same model: nothing to read');
  const other = usage(3000);
  other.message.model = 'claude-sonnet-5-5';
  cell.noteUsage(other);
  await advance(6000);
  assert.equal(asked.length, 2, 'read again for the new model');
});

test('a replayed transcript reads nothing', async () => {
  const { cell, asked, advance, usage } = harness();
  cell.replaying = true;
  cell.noteUsage(usage(1000));
  cell.noteResult({ type: 'result', modelUsage: {} });
  await advance(10000);
  assert.equal(asked.length, 0);
});

test('an agent that does not answer is not asked again on every reply', async () => {
  const { cell, asked, advance, usage } = harness({ answer: () => null });
  cell.noteUsage(usage(1000));
  await advance(0);
  for (let i = 2; i < 6; i++) { cell.noteUsage(usage(i * 1000)); await advance(6000); }
  cell.noteResult({ type: 'result', modelUsage: {} });
  await advance(6000);
  assert.equal(asked.length, 1);
  await cell.refreshContext(false);
  assert.equal(asked.length, 2, 'a hover still asks');
});

test('no process, no reads', async () => {
  const { cell, asked, advance, usage } = harness();
  cell.proc = null;
  cell.noteUsage(usage(1000));
  await advance(10000);
  assert.equal(asked.length, 0);
});

// ---------- the rows ----------

const categories = [
  { name: 'System prompt', tokens: 3100, color: 'promptBorder', kind: 'used' },
  { name: 'System tools', tokens: 18000, color: 'inactive', kind: 'used' },
  { name: 'Free space', tokens: 100000, color: 'promptBorder', kind: 'free' },
  { name: 'Autocompact buffer', tokens: 33000, color: 'inactive', kind: 'buffer' },
  { name: 'Skills', tokens: 226, color: 'warning', kind: 'used' },
  { name: 'Messages', tokens: 223000, color: 'purple', kind: 'used' },
  { name: 'Memory files', tokens: 4900, color: 'claude', kind: 'used' },
  { name: 'Custom agents', tokens: 454, color: 'permission', kind: 'used' },
];

test('the rows come largest share first, and keep their names', () => {
  const { ctx } = harness();
  const info = ctx.sanitizeContext(reply(categories).response);
  assert.deepEqual(info.categories.map(c => c.name), ['Messages', 'System tools', 'Memory files', 'System prompt', 'Custom agents', 'Skills']);
  assert.deepEqual(info.categories.map(c => c.tokens), [223000, 18000, 4900, 3100, 454, 226]);
});

test('each row shows a share of the window, small ones with a decimal', () => {
  const { ctx } = harness();
  assert.equal(ctx.shareText(223000, 400000), '56');
  assert.equal(ctx.shareText(3100, 400000), '0.8');
  assert.equal(ctx.shareText(226, 400000), '0.1');
  assert.equal(ctx.shareText(0, 400000), '0');
});

test('the popup draws a name, a count and a share in each row, in order', () => {
  const kids = (tag, attrs, ...children) => ({ tag, attrs: attrs || {}, children: children.flat().filter(c => c != null && c !== false) });
  const pop = { classList: { contains: () => false }, offsetHeight: 100, offsetWidth: 300, style: {}, replaceChildren(...p) { this.parts = p; } };
  const { cell, ctx } = harness();
  Object.assign(ctx, {
    h: kids, ctxPop: pop,
    floatNear: () => ({ innerHeight: 800, innerWidth: 1200 }),
  });
  cell.ctxBtn = { getBoundingClientRect: () => ({ top: 500, bottom: 520, left: 10 }) };
  cell.ctx.tokens = 261000;
  cell.ctx.info = ctx.sanitizeContext(reply(categories).response);
  ctx.ctxPopCell = cell;
  vm.runInContext('renderContextPop()', ctx);
  const rows = pop.parts.filter(p => p.attrs.class === 'ctx-cat');
  assert.equal(rows.length, 6);
  const span = (row, cls) => row.children.find(c => c.attrs.class === cls);
  assert.deepEqual(rows.map(r => span(r, 'ctx-name').attrs.text), ['Messages', 'System tools', 'Memory files', 'System prompt', 'Custom agents', 'Skills']);
  assert.deepEqual(rows.map(r => span(r, 'ctx-share').attrs.text), ['56%', '5%', '1%', '0.8%', '0.1%', '0.1%']);
  assert.equal(span(rows[0], 'ctx-tokens').attrs.text, '223k');
  for (const row of rows) {
    for (const c of row.children) assert.ok(/^ctx-/.test(c.attrs.class), `row part "${c.attrs.class}" has a class of its own`);
  }
});

// ---------- style.css: nothing else sizes the row's parts ----------

/** The rule bodies whose selector list names `.cls` as a whole class (not `.cls-more`). */
function rulesFor(cls) {
  const out = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sels = m[1].split(',').map(s => s.trim());
    if (sels.some(s => new RegExp(`\\.${cls}(?![\\w-])`).test(s))) out.push({ sels, body: m[2] });
  }
  return out;
}

test('the row\'s parts take no rule meant for another part of the page', () => {
  for (const cls of ['ctx-swatch', 'ctx-name', 'ctx-tokens', 'ctx-share']) {
    for (const r of rulesFor(cls)) {
      assert.ok(r.sels.every(s => s.startsWith(`.${cls}`) || s.startsWith('.ctx-cat')), `only the popup styles .${cls}: ${r.sels.join(', ')}`);
    }
  }
});

test('the name takes the room and the count and share keep their own width', () => {
  const body = cls => rulesFor(cls).map(r => r.body).join(';');
  assert.match(body('ctx-name'), /flex:\s*1/);
  assert.match(body('ctx-name'), /min-width:\s*0/);
  assert.match(body('ctx-tokens'), /flex:\s*none/);
  assert.doesNotMatch(body('ctx-tokens'), /width:\s*\d/);
  assert.match(body('ctx-share'), /flex:\s*none/);
  assert.match(body('ctx-swatch'), /width:\s*8px/);
});
