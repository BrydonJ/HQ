// A permission card on a collapsed (docked) cell, and the group rings round docked cells.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// ---------- style.css: nothing may show the prompts where a collapsed cell or a minimized area hides them ----------

const css = fs.readFileSync(path.join(__dirname, '../ui/style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Innermost rules, @media's included: [selector list, declarations]. */
function rules(text) {
  const out = [];
  for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) out.push([m[1].trim(), m[2]]);
  return out;
}

/** Splits at top-level commas (not those inside parentheses). */
function splitTop(s) {
  const parts = [];
  let depth = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') depth--;
    else if (s[i] === ',' && !depth) { parts.push(s.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(s.slice(start).trim());
  return parts.filter(Boolean);
}

const add = (x, y) => [x[0] + y[0], x[1] + y[1], x[2] + y[2]];
const cmp = (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2];

/** Selectors Level 4 specificity as [ids, classes, types]. */
function specificity(sel) {
  let sp = [0, 0, 0];
  let i = 0;
  const ident = () => { const m = /^[-\w]+/.exec(sel.slice(i)); i += m ? m[0].length : 0; return m ? m[0] : ''; };
  while (i < sel.length) {
    const ch = sel[i];
    if (ch === '#') { i++; ident(); sp = add(sp, [1, 0, 0]); }
    else if (ch === '.') { i++; ident(); sp = add(sp, [0, 1, 0]); }
    else if (ch === '[') { i = sel.indexOf(']', i) + 1; sp = add(sp, [0, 1, 0]); }
    else if (ch === ':' && sel[i + 1] === ':') { i += 2; ident(); sp = add(sp, [0, 0, 1]); }
    else if (ch === ':') {
      i++;
      const name = ident();
      if (sel[i] === '(') {
        let depth = 1, j = i + 1;
        while (depth) { if (sel[j] === '(') depth++; else if (sel[j] === ')') depth--; j++; }
        const arg = sel.slice(i + 1, j - 1);
        i = j;
        if (name === 'where') continue;
        if (['is', 'not', 'has'].includes(name)) {
          sp = add(sp, splitTop(arg.replace(/^\s*[>+~]\s*/, '')).map(specificity).reduce((a, b) => (cmp(a, b) >= 0 ? a : b), [0, 0, 0]));
        } else sp = add(sp, [0, 1, 0]); // :nth-child() and the like
      } else sp = add(sp, ['before', 'after', 'first-line', 'first-letter'].includes(name) ? [0, 0, 1] : [0, 1, 0]);
    } else if (/[a-zA-Z]/.test(ch)) { ident(); sp = add(sp, [0, 0, 1]); }
    else i++; // combinators, whitespace, *
  }
  return sp;
}

/** The last compound of a selector: the element the rule styles. */
function subject(sel) {
  let depth = 0, cut = 0;
  for (let i = 0; i < sel.length; i++) {
    if (sel[i] === '(') depth++;
    else if (sel[i] === ')') depth--;
    else if (!depth && /[\s>+~]/.test(sel[i])) cut = i + 1;
  }
  return sel.slice(cut);
}

test('specificity counts :has() and :is() arguments and nothing for :where()', () => {
  assert.deepEqual(specificity('.prompts:has(> .prompt:only-child)'), [0, 3, 0]);
  assert.deepEqual(specificity('.prompts:where(:has(> .prompt:only-child))'), [0, 1, 0]);
  assert.deepEqual(specificity('.cell.collapsed .prompts'), [0, 3, 0]);
  assert.deepEqual(specificity('#dock .cell'), [1, 1, 0]);
  assert.deepEqual(specificity('div.a:not(.b, #c)::after'), [1, 1, 2]);
});

test('a lone prompt card stays hidden in a collapsed cell and in a minimized prompts area', () => {
  const all = rules(css).flatMap(([list, body]) => splitTop(list).map(sel => [sel, body]));
  const display = body => (/(?:^|;)\s*display\s*:\s*([^;!]+)/.exec(body) || [])[1];
  const hides = ['.cell.collapsed .prompts', '.cell.prompts-min > .prompts'];
  for (const sel of hides) {
    const found = all.find(([s, body]) => s.replace(/\s+/g, ' ') === sel && display(body) && display(body).trim() === 'none');
    assert.ok(found, `style.css hides the prompts with "${sel}"`);
  }
  const shows = all.filter(([sel, body]) => {
    const subj = subject(sel);
    return /(^|[^-\w])\.prompts(?![-\w])/.test(subj.replace(/:(where|has|not|is)\(.*$/, '')) && display(body) && display(body).trim() !== 'none';
  });
  assert.ok(shows.length > 0, 'the lone-card rule is found');
  for (const [sel] of shows) {
    for (const hide of hides) {
      assert.ok(cmp(specificity(sel), specificity(hide)) < 0,
        `"${sel}" (${specificity(sel)}) must rank below "${hide}" (${specificity(hide)}), or it shows a card the cell hides`);
    }
  }
});

// ---------- layout.js: group rings follow the dock when it changes size without a layout() ----------

function loadLayout() {
  const observers = [];
  const frames = [];
  const fake = (rect = { left: 0, top: 0, width: 0, height: 0 }) => {
    const el = {
      rect, style: { setProperty(k, v) { this[k] = v; } }, isConnected: false, parentElement: null,
      classList: { set: new Set(), add(...n) { n.forEach(x => this.set.add(x)); }, remove(...n) { n.forEach(x => this.set.delete(x)); },
        toggle(n, on) { if (on) this.set.add(n); else this.set.delete(n); }, contains(n) { return this.set.has(n); } },
      getBoundingClientRect() { const r = this.rect; return { ...r, right: r.left + r.width, bottom: r.top + r.height }; },
      append(child) { child.isConnected = true; child.parentElement = this; },
      remove() { this.isConnected = false; },
    };
    return el;
  };
  const ctx = vm.createContext({
    window: { matchMedia: () => ({ matches: true }) },
    h: () => fake(),
    ResizeObserver: class { constructor(cb) { this.cb = cb; observers.push(this); } observe(el) { this.el = el; } },
    requestAnimationFrame: fn => { frames.push(fn); return frames.length; },
  });
  ctx.board = fake({ left: 0, top: 0, width: 1200, height: 1000 });
  ctx.dock = fake({ left: 0, top: 960, width: 1200, height: 40 });
  ctx.app = { cells: [], maximized: null, settings: {} };
  const src = fs.readFileSync(path.join(__dirname, '../ui/layout.js'), 'utf8');
  vm.runInContext(`${src}\nthis.api = { placeRings, ringPool, flips };`, ctx);
  const cell = (left, group) => {
    const el = fake({ left, top: 966, width: 300, height: 32 });
    el.parentElement = ctx.dock;
    return { el, group, color: '#c3a6e8' };
  };
  return { ctx, api: ctx.api, observers, frames, cell };
}

test('a group ring follows its docked cells when the dock grows without a layout', () => {
  const { ctx, api, observers, frames, cell } = loadLayout();
  const kids = [cell(6, 'g1'), cell(312, 'g1'), cell(618, 'g1')];
  ctx.app.cells = kids;
  api.placeRings(false);
  const ring = api.ringPool[0];
  assert.ok(ring && ring.classList.contains('on'), 'one ring round the three headers');
  assert.equal(ring.style.height, '38px');
  assert.equal(observers.length, 1, 'the dock is watched once');
  assert.equal(observers[0].el, ctx.dock);

  // The dock grows (a header wraps, say): the cells move up and grow, with no layout().
  ctx.dock.rect = { left: 0, top: 740, width: 1200, height: 260 };
  for (const k of kids) Object.assign(k.el.rect, { top: 746, height: 254 });
  observers[0].cb();
  observers[0].cb(); // several changes in a frame place the rings once
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(ring.style.height, '260px', 'the ring is measured again');
  assert.match(ring.style.transform, /, 743px\)$/);

  // While a glide runs, layout() has placed the rings for where the cells end up: leave them.
  api.flips.set({}, {});
  ctx.dock.rect = { left: 0, top: 960, width: 1200, height: 40 };
  for (const k of kids) Object.assign(k.el.rect, { top: 966, height: 32 });
  observers[0].cb();
  frames.shift()();
  assert.equal(ring.style.height, '260px');
});
