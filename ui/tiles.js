'use strict';

// ======================================================================================
// Free layout geometry: cells as rectangles on a snap grid
// ======================================================================================
//
// In the free layout (layout.js) each open cell has a rectangle on a TILE_COLS x TILE_ROWS grid
// of units: { x, y, w, h }, kept on the cell and saved with the board. These functions work on a
// map of id -> rectangle and know nothing of the page, so tests/tiles.test.cjs runs them as they are.
//
// - A new cell takes the largest empty space, or else half of its starter, a cell of its own
//   project, or the biggest cell (tilePlace).
// - A cell that leaves hands its space to a neighbour that shares a whole edge with it (tileRemove).
// - Dragging an edge moves the cells on the other side of that line with it (tileMoveEdge).

const TILE_COLS = 24;
const TILE_ROWS = 24;
const TILE_MINW = 3;          // the narrowest a cell can be dragged, in units
const TILE_MINH = 3;          // and the shortest
const TILE_NEW_MIN = 6;       // an empty space at least this big in both directions takes a new cell whole
const TILE_SPLIT_W = 300;     // splitting a cell keeps both halves at least this wide, in pixels, when it can
const TILE_SPLIT_H = 200;     // and this tall

const tileClamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const tileOverlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const tileInBounds = r => Number.isInteger(r.x) && Number.isInteger(r.y) && Number.isInteger(r.w) && Number.isInteger(r.h)
  && r.x >= 0 && r.y >= 0 && r.w >= 1 && r.h >= 1 && r.x + r.w <= TILE_COLS && r.y + r.h <= TILE_ROWS;
const tileCopy = rects => Object.fromEntries(Object.entries(rects).map(([k, r]) => [k, { ...r }]));
const tileSame = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

/** A saved rectangle, or null when it is not one. */
function sanitizeTile(v) {
  if (!v || typeof v !== 'object') return null;
  const r = { x: v.x, y: v.y, w: v.w, h: v.h };
  return tileInBounds(r) ? r : null;
}

/** Whether `r` lies on the grid clear of every rectangle but `self`'s. */
function tileFits(rects, r, self = null) {
  return tileInBounds(r) && Object.keys(rects).every(k => k === self || !tileOverlap(r, rects[k]));
}

/** The largest empty rectangle at least `mw` x `mh` units, or null. */
function tileFindFree(rects, mw, mh) {
  let best = null;
  for (let y = 0; y < TILE_ROWS; y++) {
    for (let x = 0; x < TILE_COLS; x++) {
      for (let w = TILE_COLS - x; w >= mw; w--) {
        for (let h = TILE_ROWS - y; h >= mh; h--) {
          if (best && w * h <= best.w * best.h) break;
          const r = { x, y, w, h };
          if (tileFits(rects, r)) { best = r; break; }
        }
      }
    }
  }
  return best;
}

/** Which way a cell splits: across its longer side on screen. `unit` is a unit's size in pixels. */
const tileWide = (r, unit) => r.w * unit.w >= r.h * unit.h;
const tileCanSplit = (r, unit) => (tileWide(r, unit) ? r.w >= 2 * TILE_MINW && r.h >= TILE_MINH : r.h >= 2 * TILE_MINH && r.w >= TILE_MINW);
/** Both halves stay comfortably usable. */
const tileGoodSplit = (r, unit) => tileCanSplit(r, unit) && (tileWide(r, unit)
  ? (r.w / 2) * unit.w >= TILE_SPLIT_W && r.h * unit.h >= TILE_SPLIT_H
  : (r.h / 2) * unit.h >= TILE_SPLIT_H && r.w * unit.w >= TILE_SPLIT_W);

/**
 * Gives `id` a rectangle in `rects` (changed in place). The largest empty space if one is big
 * enough; else half of its starter (`starter`), else of the last cell of its own project (`kin`, in
 * board order), else of the biggest cell. Returns false when the grid has no room at all.
 */
function tilePlace(rects, id, { starter = null, kin = [], unit = { w: 1, h: 1 } } = {}) {
  const open = tileFindFree(rects, Math.min(TILE_NEW_MIN, TILE_COLS), Math.min(TILE_NEW_MIN, TILE_ROWS));
  if (open) { rects[id] = open; return true; }
  const keys = Object.keys(rects).filter(k => k !== id);
  const bySize = (a, b) => rects[b].w * rects[b].h - rects[a].w * rects[a].h;
  let host = starter && rects[starter] && tileGoodSplit(rects[starter], unit) ? starter : null;
  if (!host) host = kin.filter(k => rects[k] && k !== id && tileGoodSplit(rects[k], unit)).pop() || null;
  if (!host) host = keys.filter(k => tileGoodSplit(rects[k], unit)).sort(bySize)[0] || null;
  if (!host) host = keys.filter(k => tileCanSplit(rects[k], unit)).sort(bySize)[0] || null;
  if (!host) {
    const any = tileFindFree(rects, 1, 1);
    if (any) rects[id] = any;
    return !!any;
  }
  const r = rects[host];
  if (tileWide(r, unit)) {
    const a = Math.ceil(r.w / 2);
    rects[id] = { x: r.x + a, y: r.y, w: r.w - a, h: r.h };
    r.w = a;
  } else {
    const a = Math.ceil(r.h / 2);
    rects[id] = { x: r.x, y: r.y + a, w: r.w, h: r.h - a };
    r.h = a;
  }
  return true;
}

/**
 * Takes `gone` (a rectangle that was a cell's) back into the board: a neighbour that shares a
 * whole edge with it grows over it, `prefer` (its starter) first. Changes `rects` in place; returns
 * the id that grew, or null when none could (the space stays empty).
 */
function tileAbsorb(rects, gone, prefer = null) {
  const keys = Object.keys(rects).sort((a, b) => (b === prefer) - (a === prefer));
  for (const k of keys) {
    const n = rects[k];
    if (n.y === gone.y && n.h === gone.h && (n.x + n.w === gone.x || gone.x + gone.w === n.x)) {
      n.x = Math.min(n.x, gone.x);
      n.w += gone.w;
      return k;
    }
    if (n.x === gone.x && n.w === gone.w && (n.y + n.h === gone.y || gone.y + gone.h === n.y)) {
      n.y = Math.min(n.y, gone.y);
      n.h += gone.h;
      return k;
    }
  }
  return null;
}

/** Grows cells into the empty space beside them, a unit at a time, until none can grow. In place. */
function tileFill(rects) {
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of Object.keys(rects)) {
      for (const edge of ['r', 'b', 'l', 't']) {
        const c = { ...rects[id] };
        if (edge === 'r') c.w++;
        if (edge === 'b') c.h++;
        if (edge === 'l') { c.x--; c.w++; }
        if (edge === 't') { c.y--; c.h++; }
        if (tileFits(rects, c, id)) { rects[id] = c; changed = true; }
      }
    }
  }
  return rects;
}

/** Splits `total` units into `n` whole parts as even as they can be. */
function tileShares(total, n) {
  const base = Math.floor(total / n), extra = total % n;
  return Array.from({ length: n }, (_, i) => base + (i < extra ? 1 : 0));
}

/** Rows of cells filling the grid, `counts[r]` cells in row r: one rectangle per cell, in order. */
function tileRows(counts) {
  const out = [];
  let y = 0;
  tileShares(TILE_ROWS, counts.length).forEach((h, r) => {
    let x = 0;
    for (const w of tileShares(TILE_COLS, counts[r])) {
      out.push({ x, y, w, h });
      x += w;
    }
    y += h;
  });
  return out;
}

/**
 * Moves one edge of `id` by `delta` units: 'l', 'r', 't' or 'b'. Cells whose edge sits on the
 * same line beside it move with it (so the gap between them stays shut); cells in the way stop
 * it, and every cell keeps at least the minimum size. Returns new rectangles; `rects` is unchanged.
 */
function tileMoveEdge(rects, id, edge, delta) {
  const r = tileCopy(rects), a = r[id];
  if (!a) return r;
  const hz = edge === 'l' || edge === 'r';
  const lo = hz ? 'x' : 'y', sz = hz ? 'w' : 'h', olo = hz ? 'y' : 'x', osz = hz ? 'h' : 'w';
  const MN = hz ? TILE_MINW : TILE_MINH, MX = hz ? TILE_COLS : TILE_ROWS;
  const across = (p, q) => p[olo] < q[olo] + q[osz] && q[olo] < p[olo] + p[osz];
  const others = Object.keys(r).filter(k => k !== id);
  const end = k => r[k][lo] + r[k][sz];
  if (edge === 'r' || edge === 'b') {
    const line = a[lo] + a[sz];
    let t = tileClamp(line + delta, a[lo] + MN, MX);
    let fol = others.filter(k => r[k][lo] === line && across(r[k], a));
    for (const f of fol) t = Math.min(t, end(f) - MN);
    for (const k of others) if (!fol.includes(k) && across(r[k], a) && r[k][lo] >= line) t = Math.min(t, r[k][lo]);
    // Shrinking: a follower only moves back if nothing would be left uncovered behind it.
    if (t < line) fol = fol.filter(f => others.every(k => k === f || !across(r[k], r[f]) || end(k) <= t || end(k) > line || fol.includes(k)));
    t = Math.max(t, a[lo] + MN);
    a[sz] = t - a[lo];
    for (const f of fol) { r[f][sz] = end(f) - t; r[f][lo] = t; }
  } else {
    const line = a[lo];
    let t = tileClamp(line + delta, 0, line + a[sz] - MN);
    let fol = others.filter(k => end(k) === line && across(r[k], a));
    for (const f of fol) t = Math.max(t, r[f][lo] + MN);
    for (const k of others) if (!fol.includes(k) && across(r[k], a) && end(k) <= line) t = Math.max(t, end(k));
    if (t > line) fol = fol.filter(f => others.every(k => k === f || !across(r[k], r[f]) || r[k][lo] >= t || r[k][lo] < line || fol.includes(k)));
    t = Math.min(t, line + a[sz] - MN);
    a[sz] = line + a[sz] - t;
    a[lo] = t;
    for (const f of fol) r[f][sz] = t - r[f][lo];
  }
  // A move that would overlap (followers that could not all follow) changes nothing.
  const keys = Object.keys(r);
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) if (tileOverlap(r[keys[i]], r[keys[j]])) return tileCopy(rects);
  }
  return r;
}

/** The empty parts of the grid, as rectangles that cover them (largest runs first, row by row). */
function tileGaps(rects) {
  const used = Array.from({ length: TILE_ROWS }, () => Array(TILE_COLS).fill(false));
  for (const r of Object.values(rects)) {
    for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) used[y][x] = true;
  }
  const out = [];
  for (let y = 0; y < TILE_ROWS; y++) {
    for (let x = 0; x < TILE_COLS; x++) {
      if (used[y][x]) continue;
      let w = 0;
      while (x + w < TILE_COLS && !used[y][x + w]) w++;
      let h = 1;
      while (y + h < TILE_ROWS && used[y + h].slice(x, x + w).every(v => !v)) h++;
      for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) used[yy][xx] = true;
      out.push({ x, y, w, h });
    }
  }
  return out;
}

/**
 * Equal sizes, keeping the arrangement: the board is cut along lines no cell crosses (side by
 * side first, then one above another), each part gets an even share, and each part is cut the same
 * way in turn. Empty space is shared out too. Returns new rectangles, or null when a group of cells
 * has no such line (cells wound round each other) or a share would fall below the minimum size;
 * `rects` is unchanged. 24 units do not always split evenly, so 5 in a row come out 5/5/5/5/4.
 */
function tileEven(rects) {
  const out = {};
  const groups = (ids, lo, sz) => {
    const sorted = [...ids].sort((a, b) => rects[a][lo] - rects[b][lo]);
    const parts = [];
    let end = -1;
    for (const id of sorted) {
      if (rects[id][lo] >= end) parts.push([]);
      parts[parts.length - 1].push(id);
      end = Math.max(end, rects[id][lo] + rects[id][sz]);
    }
    return parts;
  };
  const place = (ids, box) => {
    if (ids.length === 1) { out[ids[0]] = box; return true; }
    for (const [lo, sz, min] of [['x', 'w', TILE_MINW], ['y', 'h', TILE_MINH]]) {
      const parts = groups(ids, lo, sz);
      if (parts.length < 2) continue;
      const shares = tileShares(box[sz], parts.length);
      if (shares.some(s => s < min)) return false;
      let at = box[lo];
      return parts.every((p, i) => { const b = { ...box, [lo]: at, [sz]: shares[i] }; at += shares[i]; return place(p, b); });
    }
    return false;
  };
  const ids = Object.keys(rects);
  if (!ids.length) return {};
  return place(ids, { x: 0, y: 0, w: TILE_COLS, h: TILE_ROWS }) && tileValid(out) ? out : null;
}

/** Whether every rectangle is on the grid, at least the minimum size, and clear of the others. */
function tileValid(rects) {
  const keys = Object.keys(rects);
  return keys.every((k, i) => tileInBounds(rects[k]) && rects[k].w >= TILE_MINW && rects[k].h >= TILE_MINH
    && keys.slice(i + 1).every(o => !tileOverlap(rects[k], rects[o])));
}

/**
 * Docks `id` against a side ('l', 'r', 't' or 'b'): of cell `target`, which it splits, the dragged
 * cell taking that half; or, with `target` null, of the whole board, where it takes a full-height
 * (or full-width) half and the other cells are scaled into the rest. The space `id` leaves goes to
 * a neighbour first (tileAbsorb), then to the cells beside it (tileFill). Returns new rectangles,
 * or null when the dock would push a cell below the minimum size; `rects` is unchanged.
 */
function tileDock(rects, id, target, side) {
  if (!rects[id] || id === target || (target && !rects[target]) || !['l', 'r', 't', 'b'].includes(side)) return null;
  const r = tileCopy(rects);
  const gone = r[id];
  delete r[id];
  tileAbsorb(r, gone, target);
  tileFill(r);
  const hz = side === 'l' || side === 'r';
  const lo = hz ? 'x' : 'y', sz = hz ? 'w' : 'h';
  if (target) {
    const t = r[target];
    const half = Math.floor(t[sz] / 2);
    const mine = { ...t, [sz]: half };
    if (side === 'l' || side === 't') t[lo] += half;
    else mine[lo] = t[lo] + t[sz] - half;
    t[sz] -= half;
    r[id] = mine;
  } else {
    const MX = hz ? TILE_COLS : TILE_ROWS;
    const half = Math.floor(MX / 2);
    // Scale every other cell into the other half with one map, so shared edges stay shared.
    const start = side === 'l' || side === 't' ? half : 0;
    const map = v => start + Math.round((v * (MX - half)) / MX);
    for (const k of Object.keys(r)) {
      const a = map(r[k][lo]), b = map(r[k][lo] + r[k][sz]);
      r[k][lo] = a;
      r[k][sz] = b - a;
    }
    r[id] = hz ? { x: start ? 0 : MX - half, y: 0, w: half, h: TILE_ROWS } : { x: 0, y: start ? 0 : MX - half, w: TILE_COLS, h: half };
  }
  return tileValid(r) ? r : null;
}
