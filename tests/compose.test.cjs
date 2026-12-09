const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// ---------- wrapping the selection in the prompt box (ui/compose.js) ----------

const composeSource = fs.readFileSync(path.join(__dirname, '../ui/compose.js'), 'utf8');

/** Runs compose.js in a context with a fake document whose insert command is `exec`. */
function compose(exec) {
  const context = vm.createContext({ document: { execCommand: exec || (() => false) }, Event: class { constructor(type, o) { this.type = type; Object.assign(this, o); } } });
  vm.runInContext(`${composeSource}\nthis.api = { WRAP_PAIRS, wrapSelection, wrapKeydown };`, context);
  return context.api;
}
const C = compose();
const plain = v => JSON.parse(JSON.stringify(v));

/** A textarea that keeps a value and a selection, as the browser's does. */
function field(value, start, end) {
  return {
    value, selectionStart: start, selectionEnd: end, events: [],
    setRangeText(text, a, b) { this.value = this.value.slice(0, a) + text + this.value.slice(b); this.selectionStart = this.selectionEnd = a + text.length; },
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
    dispatchEvent(ev) { this.events.push(ev.type); },
  };
}
function key(k, mods = {}) {
  return { key: k, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, defaultPrevented: false, ...mods, preventDefault() { this.defaultPrevented = true; } };
}

test('each wrapping key wraps the selection in its pair', () => {
  const pairs = { "'": "'x'", '"': '"x"', '`': '`x`', '(': '(x)', '[': '[x]', '{': '{x}' };
  for (const [k, want] of Object.entries(pairs)) {
    assert.equal(C.wrapSelection('a x b', 2, 3, k).value, `a ${want} b`, k);
  }
});

test('the wrapped text stays selected inside the pair, so a second key wraps it again', () => {
  const w = C.wrapSelection('say hi now', 4, 6, '`');
  assert.deepEqual(plain(w), { insert: '`hi`', value: 'say `hi` now', start: 5, end: 7 });
  const again = C.wrapSelection(w.value, w.start, w.end, '`');
  assert.equal(again.value, 'say ``hi`` now');
});

test('nothing selected, or a key that does not wrap, is left to type as usual', () => {
  assert.equal(C.wrapSelection('abc', 1, 1, '('), null);
  for (const k of [')', ']', '}', '<', 'a', 'Enter', 'Dead', '~', 'constructor', 'toString']) assert.equal(C.wrapSelection('abc', 0, 3, k), null, k);
});

test('a selection made backwards and a selection over several lines wrap the same way', () => {
  assert.equal(C.wrapSelection('abcd', 3, 1, '[').value, 'a[bc]d');
  assert.equal(C.wrapSelection('one\ntwo\n', 0, 7, '"').value, '"one\ntwo"\n');
});

test('the keydown wraps through the insert command, so one undo takes it back', () => {
  const inserted = [];
  const api = compose(function (cmd, _ui, text) {
    inserted.push([cmd, text]);
    f.setRangeText(text, Math.min(f.selectionStart, f.selectionEnd), Math.max(f.selectionStart, f.selectionEnd));
    return true;
  });
  const f = field('fix the bug', 4, 7);
  const e = key("'");
  assert.equal(api.wrapKeydown(f, e), true);
  assert.equal(e.defaultPrevented, true);
  assert.deepEqual(inserted, [['insertText', "'the'"]]);
  assert.equal(f.value, "fix 'the' bug");
  assert.deepEqual([f.selectionStart, f.selectionEnd], [5, 8]);
  assert.deepEqual(f.events, []); // the insert command sends its own input event
});

test('without the insert command the text is set directly and the draft is still saved', () => {
  const f = field('fix the bug', 4, 7);
  assert.equal(C.wrapKeydown(f, key('{')), true);
  assert.equal(f.value, 'fix {the} bug');
  assert.deepEqual([f.selectionStart, f.selectionEnd], [5, 8]);
  assert.deepEqual(f.events, ['input']);
});

test('shortcuts, an IME composition and an empty selection are not wrapped', () => {
  for (const mods of [{ ctrlKey: true }, { metaKey: true }, { isComposing: true }, { defaultPrevented: true }]) {
    const f = field('abc', 0, 3);
    assert.equal(C.wrapKeydown(f, key('[', mods)), false, JSON.stringify(mods));
    assert.equal(f.value, 'abc');
  }
  const f = field('abc', 1, 1);
  const e = key('(');
  assert.equal(C.wrapKeydown(f, e), false);
  assert.equal(e.defaultPrevented, false);
});

test('AltGr (Ctrl+Alt) and Option still wrap, as they type { and [ on many keyboards', () => {
  const f = field('abc', 0, 3);
  assert.equal(C.wrapKeydown(f, key('{', { ctrlKey: true, altKey: true })), true);
  assert.equal(f.value, '{abc}');
  const g = field('abc', 0, 3);
  assert.equal(C.wrapKeydown(g, key('[', { altKey: true })), true);
  assert.equal(g.value, '[abc]');
});

test('the prompt box runs the wrap before Enter sends, and the page loads compose.js', () => {
  const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
  const i = app.indexOf('if (wrapKeydown(this.input, e)) return;');
  assert.ok(i > 0 && i < app.indexOf('this.submit();', i));
  assert.match(fs.readFileSync(path.join(__dirname, '../ui/index.html'), 'utf8'), /<script src="compose\.js" defer><\/script>/);
});

// ---------- code in your own messages (ui/render.js) ----------

const renderSource = fs.readFileSync(path.join(__dirname, '../ui/render.js'), 'utf8');
const from = renderSource.indexOf('const USER_FENCE');
const partsCode = renderSource.slice(from, renderSource.indexOf('/** The text of a message you sent', from));
const R = vm.createContext({});
vm.runInContext(`${partsCode}\nthis.parts = userCodeParts;`, R);
const parts = t => plain(R.parts(t));

test('a message without code is one text part, Markdown marks and all', () => {
  assert.deepEqual(parts('**not bold** # not a heading\n- not a list'), [{ type: 'text', text: '**not bold** # not a heading\n- not a list' }]);
  assert.deepEqual(parts(''), []);
});

test('inline code spans are found, and the text around them is kept', () => {
  assert.deepEqual(parts('run `npm test` then `git push`.'), [
    { type: 'text', text: 'run ' }, { type: 'code', text: 'npm test' }, { type: 'text', text: ' then ' }, { type: 'code', text: 'git push' }, { type: 'text', text: '.' },
  ]);
});

test('a code span closes on a run of the same length, so it can hold backticks', () => {
  assert.deepEqual(parts('a ``x ` y`` b'), [{ type: 'text', text: 'a ' }, { type: 'code', text: 'x ` y' }, { type: 'text', text: ' b' }]);
  assert.deepEqual(parts('`` `tick` ``'), [{ type: 'code', text: '`tick`' }]);
});

test('a backtick with no partner is plain text', () => {
  assert.deepEqual(parts("it's a ` stray"), [{ type: 'text', text: "it's a ` stray" }]);
  assert.deepEqual(parts('``a`'), [{ type: 'text', text: '``a`' }]);
});

test('a code span can wrap onto the next line but not past a blank line', () => {
  assert.deepEqual(parts('`a\nb`'), [{ type: 'code', text: 'a b' }]);
  assert.deepEqual(parts('`a\n\nb`'), [{ type: 'text', text: '`a\n\nb`' }]);
});

test('a fenced block is found with its language, and the line breaks around it go', () => {
  assert.deepEqual(parts('look:\n```js\nconst a = `x`;\n```\nthanks'), [
    { type: 'text', text: 'look:' }, { type: 'block', text: 'const a = `x`;', lang: 'js' }, { type: 'text', text: 'thanks' },
  ]);
  assert.deepEqual(parts('a\n\n```\nb\n```\n\nc'), [{ type: 'text', text: 'a' }, { type: 'block', text: 'b', lang: '' }, { type: 'text', text: 'c' }]);
});

test('a fence closes on the same mark at least as long, and a missing close runs to the end', () => {
  assert.deepEqual(parts('````md\n```\ninner\n```\n````'), [{ type: 'block', text: '```\ninner\n```', lang: 'md' }]);
  assert.deepEqual(parts('~~~\n```\n~~~'), [{ type: 'block', text: '```', lang: '' }]);
  assert.deepEqual(parts('```py\nprint(1)'), [{ type: 'block', text: 'print(1)', lang: 'py' }]);
});

test('an indented fence takes its indent off the lines inside; four spaces in is not a fence', () => {
  assert.deepEqual(parts('  ```\n    x\n  ```'), [{ type: 'block', text: '  x', lang: '' }]);
  assert.deepEqual(parts('    ```\nx'), [{ type: 'text', text: '    ```\nx' }]);
});

test('a line like ```a` b``` is inline code, not a fence', () => {
  assert.deepEqual(parts('```a` b```'), [{ type: 'code', text: 'a` b' }]);
});

test('Windows line endings fence the same way', () => {
  assert.deepEqual(parts('x\r\n```sh\r\nls\r\n```\r\ny'), [{ type: 'text', text: 'x' }, { type: 'block', text: 'ls', lang: 'sh' }, { type: 'text', text: 'y' }]);
});

test('your messages are drawn through the code view, not as one plain text node', () => {
  const bubble = renderSource.slice(renderSource.indexOf('function userBubble'));
  assert.match(bubble.slice(0, bubble.indexOf('\n}\n')), /userTextView\(text\)/);
});
