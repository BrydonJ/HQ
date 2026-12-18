const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../ui/tiles.js'), 'utf8');

const t = vm.createContext({});
vm.runInContext(`${source}\nthis.api = { TILE_COLS, TILE_ROWS, TILE_MINW, TILE_MINH, sanitizeTile, tileFits, tileFindFree, tilePlace, tileAbsorb, tileFill, tileRows, tileMoveEdge, tileGaps, tileOverlap, tileDock, tileValid, tileEven };`, t);
const T = t.api;
const plain = v => JSON.parse(JSON.stringify(v));
const BIG = { w: 80, h: 40 };   // a unit on a 1920 x 960 board
const TINY = { w: 10, h: 5 };   // a small window: nothing splits comfortably

function noOverlap(rects) {
  const keys = Object.keys(rects);
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) assert.ok(!T.tileOverlap(rects[keys[i]], rects[keys[j]]), `${keys[i]} overlaps ${keys[j]}`);
  }
}
const area = rects => Object.values(rects).reduce((a, r) => a + r.w * r.h, 0);
const FULL = T.TILE_COLS * T.TILE_ROWS;

test('rows fill the whole grid, one rectangle per cell', () => {
  for (const counts of [[1], [2], [3, 2], [2, 2, 2], [4, 3, 3]]) {
    const rects = Object.fromEntries(T.tileRows(counts).map((r, i) => [`c${i}`, r]));
    assert.equal(Object.keys(rects).length, counts.reduce((a, n) => a + n, 0));
    noOverlap(rects);
    assert.equal(area(rects), FULL);
  }
});

test('a saved rectangle must sit on the grid', () => {
  assert.deepEqual(plain(T.sanitizeTile({ x: 0, y: 0, w: 12, h: 24 })), { x: 0, y: 0, w: 12, h: 24 });
  assert.equal(T.sanitizeTile({ x: 20, y: 0, w: 12, h: 24 }), null);
  assert.equal(T.sanitizeTile({ x: 0.5, y: 0, w: 12, h: 24 }), null);
  assert.equal(T.sanitizeTile(null), null);
  assert.equal(T.sanitizeTile({ x: 0, y: 0, w: 0, h: 3 }), null);
});

test('a new cell takes an empty space when there is one', () => {
  const rects = { a: { x: 0, y: 0, w: 12, h: 24 } };
  T.tilePlace(rects, 'b', { unit: BIG });
  assert.deepEqual(plain(rects.b), { x: 12, y: 0, w: 12, h: 24 });
});

test('a started session splits its starter, which keeps the first half', () => {
  const rects = Object.fromEntries(T.tileRows([2]).map((r, i) => [['s', 'o'][i], r]));
  T.tilePlace(rects, 'kid', { starter: 's', unit: { w: 80, h: 60 } }); // s is 960 x 1440: it splits top and bottom
  noOverlap(rects);
  assert.equal(area(rects), FULL);
  assert.deepEqual(plain(rects.s), { x: 0, y: 0, w: 12, h: 12 });
  assert.deepEqual(plain(rects.kid), { x: 0, y: 12, w: 12, h: 12 });
  assert.deepEqual(plain(rects.o), { x: 12, y: 0, w: 12, h: 24 });
  T.tilePlace(rects, 'k2', { starter: 'o', unit: BIG }); // o is 960 x 960: side by side
  assert.deepEqual(plain(rects.o), { x: 12, y: 0, w: 6, h: 24 });
  assert.deepEqual(plain(rects.k2), { x: 18, y: 0, w: 6, h: 24 });
});

test('a started session goes elsewhere rather than leave its starter too small', () => {
  const rects = { s: { x: 0, y: 0, w: 6, h: 12 }, k1: { x: 0, y: 12, w: 6, h: 12 }, o: { x: 6, y: 0, w: 18, h: 24 } };
  T.tilePlace(rects, 'k2', { starter: 's', unit: BIG }); // halves of s would be 240 px wide
  noOverlap(rects);
  assert.equal(area(rects), FULL);
  assert.deepEqual(plain(rects.s), { x: 0, y: 0, w: 6, h: 12 });
  assert.deepEqual(plain(rects.k2), { x: 15, y: 0, w: 9, h: 24 });
});

test('with no comfortable split it still finds room, and never overlaps', () => {
  const rects = Object.fromEntries(T.tileRows([1]).map(r => ['a', r]));
  for (let i = 0; i < 20; i++) assert.ok(T.tilePlace(rects, `n${i}`, { starter: 'a', unit: TINY }));
  noOverlap(rects);
  assert.equal(area(rects), FULL);
});

test('a cell that leaves hands its space to a neighbour sharing a whole edge, its starter first', () => {
  const rects = {
    a: { x: 0, y: 0, w: 12, h: 12 }, s: { x: 0, y: 12, w: 12, h: 12 },
    kid: { x: 12, y: 0, w: 12, h: 12 }, b: { x: 12, y: 12, w: 12, h: 12 },
  };
  const gone = rects.kid;
  delete rects.kid;
  assert.equal(T.tileAbsorb(rects, gone, 'b'), 'b');
  assert.deepEqual(plain(rects.b), { x: 12, y: 0, w: 12, h: 24 });
  noOverlap(rects);
  assert.equal(area(rects), FULL);
});

test('with no neighbour on a whole edge the space stays empty, and filling gaps closes it', () => {
  const rects = { a: { x: 0, y: 0, w: 24, h: 12 }, b: { x: 0, y: 12, w: 8, h: 12 }, c: { x: 16, y: 12, w: 8, h: 12 } };
  assert.equal(T.tileAbsorb({ ...rects }, { x: 8, y: 6, w: 8, h: 6 }), null);
  assert.equal(T.tileGaps(rects).length, 1);
  T.tileFill(rects);
  noOverlap(rects);
  assert.equal(area(rects), FULL);
  assert.equal(T.tileGaps(rects).length, 0);
});

test('dragging a shared edge moves both cells and keeps the line shut', () => {
  const rects = Object.fromEntries(T.tileRows([2, 2]).map((r, i) => [`c${i}`, r]));
  const out = T.tileMoveEdge(rects, 'c0', 'r', 4);
  assert.equal(out.c0.w, 16);
  assert.equal(out.c1.x, 16);
  assert.equal(out.c1.w, 8);
  assert.equal(out.c2.w, 12); // the row below has its own line
  noOverlap(out);
  assert.equal(area(out), FULL);
  assert.equal(rects.c0.w, 12); // the input is left as it was
});

test('an edge stops at the minimum size of the cell it pushes', () => {
  const rects = Object.fromEntries(T.tileRows([2]).map((r, i) => [`c${i}`, r]));
  const out = T.tileMoveEdge(rects, 'c0', 'r', 100);
  assert.equal(out.c1.w, T.TILE_MINW);
  assert.equal(out.c0.w + out.c1.w, T.TILE_COLS);
  const back = T.tileMoveEdge(rects, 'c0', 'r', -100);
  assert.equal(back.c0.w, T.TILE_MINW);
});

test('moving a top edge works the same way', () => {
  const rects = Object.fromEntries(T.tileRows([1, 1]).map((r, i) => [`c${i}`, r]));
  const out = T.tileMoveEdge(rects, 'c1', 't', -4);
  assert.equal(out.c0.h, 8);
  assert.equal(out.c1.y, 8);
  assert.equal(out.c1.h, 16);
  noOverlap(out);
});

test('an edge with empty space beside it grows into the space and stops at the next cell', () => {
  const rects = { a: { x: 0, y: 0, w: 8, h: 24 }, b: { x: 16, y: 0, w: 8, h: 24 } };
  const out = T.tileMoveEdge(rects, 'a', 'r', 20);
  assert.equal(out.a.w, 16);
  assert.deepEqual(plain(out.b), plain(rects.b));
});

test('random edge drags never overlap and never break the minimum size', () => {
  let seed = 7;
  const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  let rects = Object.fromEntries(T.tileRows([3, 2, 3]).map((r, i) => [`c${i}`, r]));
  for (let i = 0; i < 500; i++) {
    const id = `c${rnd(8)}`, edge = 'lrtb'[rnd(4)], d = rnd(13) - 6;
    rects = T.tileMoveEdge(rects, id, edge, d);
    noOverlap(rects);
    for (const r of Object.values(rects)) {
      assert.ok(r.w >= T.TILE_MINW && r.h >= T.TILE_MINH, `${JSON.stringify(r)} is under the minimum`);
      assert.ok(T.sanitizeTile(r));
    }
  }
});

const board = counts => Object.fromEntries(T.tileRows(counts).map((r, i) => [String.fromCharCode(97 + i), r]));
const full = rects => { assert.ok(T.tileValid(rects)); assert.equal(T.tileGaps(rects).length, 0, 'the board has a gap'); };

test('docking on a side of a cell splits it and the dragged cell takes that half', () => {
  const out = T.tileDock(board([2]), 'b', 'a', 'b');
  assert.deepEqual(plain(out.a), { x: 0, y: 0, w: 24, h: 12 });
  assert.deepEqual(plain(out.b), { x: 0, y: 12, w: 24, h: 12 });
  full(out);
});

test('docking on a board edge takes a full-height half and scales the rest', () => {
  const out = T.tileDock(board([3, 2]), 'a', null, 'l');
  assert.deepEqual(plain(out.a), { x: 0, y: 0, w: 12, h: 24 });
  full(out);
});

test('a dock that would squeeze a cell under the minimum is refused', () => {
  const rects = { a: { x: 0, y: 0, w: 3, h: 24 }, b: { x: 3, y: 0, w: 3, h: 24 }, c: { x: 6, y: 0, w: 18, h: 24 } };
  assert.equal(T.tileDock(rects, 'c', 'a', 'l'), null);
  assert.equal(T.tileDock(rects, 'a', 'a', 'l'), null);
});

test('one tall column on the left and a 2x2 grid on the right can be reached', () => {
  let r = T.tileDock(board([3, 2]), 'a', null, 'l');
  // Line the right side up into two even columns.
  r = T.tileMoveEdge(r, 'b', 'r', 18 - (r.b.x + r.b.w));
  r = T.tileMoveEdge(r, 'd', 'r', 18 - (r.d.x + r.d.w));
  full(r);
  assert.deepEqual(plain(r.a), { x: 0, y: 0, w: 12, h: 24 });
  for (const k of ['b', 'c', 'd', 'e']) assert.equal(r[k].w, 6, `${k} is not a quarter`);
  assert.equal(r.b.x + r.b.w, r.c.x);
  assert.equal(r.d.x + r.d.w, r.e.x);
});

test('two big columns on top and small cells below can be reached', () => {
  let r = T.tileDock(board([3, 3]), 'a', null, 't');
  r = T.tileDock(r, 'b', 'a', 'r');
  r = T.tileDock(r, 'c', 'f', 'r');
  full(r);
  assert.equal(r.a.y, 0);
  assert.equal(r.b.y, 0);
  assert.equal(r.a.w, 12);
  assert.equal(r.b.w, 12);
  assert.equal(r.a.h, r.b.h);
  for (const k of ['c', 'd', 'e', 'f']) assert.ok(r[k].y === r.a.h && r[k].w < 12, `${k} is not a small cell below`);
});

test('random docks never overlap and never break the minimum size', () => {
  let seed = 11;
  const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  let rects = board([3, 3]);
  const ids = Object.keys(rects);
  for (let i = 0; i < 300; i++) {
    const id = ids[rnd(6)], tg = rnd(7) === 6 ? null : ids[rnd(6)];
    const out = T.tileDock(rects, id, tg, 'lrtb'[rnd(4)]);
    if (out) { assert.ok(T.tileValid(out)); assert.equal(Object.keys(out).length, 6); rects = out; }
  }
});

test('equal sizes: three uneven sessions side by side come out 8/8/8', () => {
  const r = T.tileEven({ a: { x: 0, y: 0, w: 4, h: 24 }, b: { x: 4, y: 0, w: 14, h: 24 }, c: { x: 18, y: 0, w: 6, h: 24 } });
  assert.deepEqual(plain(r), { a: { x: 0, y: 0, w: 8, h: 24 }, b: { x: 8, y: 0, w: 8, h: 24 }, c: { x: 16, y: 0, w: 8, h: 24 } });
});

test('equal sizes keeps the arrangement: two on top, one below', () => {
  const r = T.tileEven({ a: { x: 0, y: 0, w: 5, h: 16 }, b: { x: 5, y: 0, w: 19, h: 16 }, c: { x: 0, y: 16, w: 24, h: 8 } });
  assert.deepEqual(plain(r), { a: { x: 0, y: 0, w: 12, h: 12 }, b: { x: 12, y: 0, w: 12, h: 12 }, c: { x: 0, y: 12, w: 24, h: 12 } });
});

test('equal sizes evens a stack beside a tall session, and shares out empty space', () => {
  const r = T.tileEven({ a: { x: 0, y: 0, w: 10, h: 24 }, b: { x: 10, y: 0, w: 8, h: 4 }, c: { x: 10, y: 4, w: 8, h: 14 } });
  assert.deepEqual(plain(r), { a: { x: 0, y: 0, w: 12, h: 24 }, b: { x: 12, y: 0, w: 12, h: 12 }, c: { x: 12, y: 12, w: 12, h: 12 } });
});

test('equal sizes gives up on sessions wound round each other, and on too many in a line', () => {
  const pinwheel = { a: { x: 0, y: 0, w: 16, h: 8 }, b: { x: 16, y: 0, w: 8, h: 16 }, c: { x: 8, y: 16, w: 16, h: 8 }, d: { x: 0, y: 8, w: 8, h: 16 }, e: { x: 8, y: 8, w: 8, h: 8 } };
  assert.equal(T.tileEven(pinwheel), null);
  const many = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`c${i}`, { x: (i % 8) * 3, y: i < 8 ? 0 : 3, w: 3, h: 3 }]));
  assert.ok(T.tileEven(many), 'eight across with one below still fits');
  const nine = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`c${i}`, { x: i * 2, y: 0, w: 2, h: 24 }]));
  assert.equal(T.tileEven(nine), null);
  assert.deepEqual(plain(T.tileEven({})), {});
});

test('equal sizes never overlaps on random boards it accepts', () => {
  let seed = 7;
  const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  let rects = board([3, 3]);
  const ids = Object.keys(rects);
  for (let i = 0; i < 300; i++) {
    const out = T.tileDock(rects, ids[rnd(6)], rnd(7) === 6 ? null : ids[rnd(6)], 'lrtb'[rnd(4)]);
    if (out) rects = out;
    const even = T.tileEven(rects);
    if (even) { assert.ok(T.tileValid(even)); assert.equal(Object.keys(even).length, 6); }
  }
});
