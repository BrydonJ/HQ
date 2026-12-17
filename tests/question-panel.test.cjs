// A question card with several questions: Submit and Skip must stay reachable however many wait.
// Runs the real questionCard from app.js on stand-in elements, and reads the real rules in style.css.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const appSource = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = fs.readFileSync(path.join(__dirname, '../ui/style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

// ---------- app.js: the card's shape ----------

const method = appSource.slice(appSource.indexOf('  questionCard(requestId, req) {'), appSource.indexOf('  planCard(requestId, req) {'));

function element(tag, attrs = {}) {
  const classes = new Set(String(attrs.class || '').split(/\s+/).filter(Boolean));
  const el = {
    tag, attrs, children: [], dataset: {}, listeners: {}, value: '', scrolled: 0,
    classList: { contains: c => classes.has(c), toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); } },
    addEventListener(name, fn) { this.listeners[name] = fn; },
    scrollIntoView() { this.scrolled++; },
    click() { if (this.run) this.run(); },
    querySelectorAll(sel) {
      const cls = sel.replace(/^\./, '');
      const out = [];
      const walk = n => { for (const k of n.children) { if (k.classList.contains(cls)) out.push(k); walk(k); } };
      walk(this);
      return out;
    },
  };
  return el;
}

function card(questions) {
  const answers = [];
  const ctx = vm.createContext({
    h: (tag, attrs, ...kids) => { const el = element(tag, attrs); el.children = kids.flat().filter(Boolean).filter(k => typeof k === 'object'); return el; },
    choice: (key, label, desc, run) => { const b = element('button', { class: 'choice' }); b.run = run; return b; },
  });
  vm.runInContext(`class Q { ${method} }`, ctx);
  const cell = vm.runInContext('new Q()', ctx);
  cell.answer = (id, response) => answers.push({ id, response });
  return { card: cell.questionCard('r1', { input: { questions } }), answers };
}

const ask = n => Array.from({ length: n }, (_, i) => ({
  header: `Q${i + 1}`, question: `Question ${i + 1}?`,
  options: [{ label: 'Yes', description: 'do it' }, { label: 'No', description: 'leave it' }],
}));

const cls = (el, c) => el.classList.contains(c);

test('the questions sit in their own list, and Submit and Skip sit outside it, under it', () => {
  const { card: c } = card(ask(4));
  assert.equal(c.children.length, 2);
  const [list, actions] = c.children;
  assert.ok(cls(list, 'qlist'), 'the first child is the questions list');
  assert.equal(list.children.length, 4);
  assert.ok(list.children.every(b => cls(b, 'qblock')));
  assert.ok(cls(actions, 'actions'), 'the actions row comes after the list, not inside it');
  assert.deepEqual(actions.children.map(b => b.children.length ? '' : b.attrs.class), ['btn primary', 'btn']);
});

test('answering one question brings the next unanswered one into view in the list', () => {
  const { card: c, answers } = card(ask(3));
  const blocks = c.children[0].children;
  blocks[0].querySelectorAll('.choice')[1].click();
  assert.ok(cls(blocks[1], 'qfocus'));
  assert.equal(blocks[1].scrolled, 1);
  assert.equal(answers.length, 0, 'several questions wait for Submit');
  // The number keys still answer the focused question, and Submit still sends every answer.
  c.hotkeys[0]();
  blocks[2].querySelectorAll('.choice')[0].click();
  c.children[1].children[0].attrs.onclick();
  assert.deepEqual({ ...answers[0].response.updatedInput.answers }, { 'Question 1?': 'No', 'Question 2?': 'Yes', 'Question 3?': 'Yes' });
});

test('a lone question still sends on its first pick', () => {
  const { card: c, answers } = card(ask(1));
  c.children[0].children[0].querySelectorAll('.choice')[0].click();
  assert.equal(answers.length, 1);
  assert.equal(c.children[0].children[0].scrolled, 0);
});

// ---------- style.css: the list scrolls; the card never clips Submit away ----------

function decls(selector) {
  const out = {};
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sels = m[1].split(',').map(s => s.trim().replace(/\s+/g, ' '));
    if (!sels.includes(selector)) continue;
    for (const d of m[2].split(';')) {
      const i = d.indexOf(':');
      if (i > 0) out[d.slice(0, i).trim()] = d.slice(i + 1).trim();
    }
  }
  return out;
}

test('the lone-card layout that keeps a preview short still holds the fixed parts (the reason Submit was cut off)', () => {
  // The prompts area caps its height and hides overflow when it holds one card, and the card's parts keep their size.
  assert.equal(decls('.prompts:where(:has(> .prompt:only-child))').overflow, 'hidden');
  assert.equal(decls('.prompts > .prompt:only-child > *').flex, 'none');
});

test('in a lone card the questions list shrinks and scrolls, and outranks the rule that keeps parts their size', () => {
  const d = decls('.prompts > .prompt:only-child > .qlist');
  assert.match(d.flex || '', /^0 1 /, 'the list may shrink');
  assert.match(d['overflow-y'] || '', /^(auto|scroll)$/, 'the list scrolls');
  assert.ok(d['min-height'] && d['min-height'] !== '0', 'the list keeps some height');
  // .prompts > .prompt:only-child > .qlist is [0,4,0] against [0,3,0] for "> *", whatever their order.
});

test('a lone card scrolls rather than clipping when even its fixed parts do not fit', () => {
  const d = decls('.prompts > .prompt:only-child');
  assert.match(d['overflow-y'] || '', /^(auto|scroll)$/);
});

test('with several cards, a long questions list stays short and scrolls by itself', () => {
  const d = decls('.prompts > .prompt:not(:only-child) > .qlist');
  assert.ok(d['max-height']);
  assert.match(d['overflow-y'] || '', /^(auto|scroll)$/);
});
