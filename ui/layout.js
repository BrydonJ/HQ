'use strict';

// ======================================================================================
// Board layout: the free layout, the By project view, splitters, groups, moving cells, motion
// ======================================================================================
//
// Three views (boardSizes.view, picked from the layout button in the top bar):
// - Free ('free', the default): each open cell has a rectangle on a snap grid (tiles.js), kept on
//   the cell as `rect`. Drag a header onto the middle of another cell to swap the two, onto a
//   cell's outer band to split it and take that side, onto the board's edge to take a full-height
//   (or full-width) half, or into empty space to move it there; drag a cell's edges or corners to resize it (cells sharing that edge follow).
//   A new cell takes empty space or half of its starter; a cell that leaves gives its space to a
//   neighbour. Fill gaps and Auto arrange tidy the board.
// Equal sizes (the layout menu, or right-click a header) evens out every open cell in any view,
// keeping where each one is (evenSizes).
// - By project, in rows ('rows') or columns ('cols'): one lane per project (a started session wears
//   its starter's project), its cells side by side, with splitters between lanes and between cells.
//   A row folds down to its headers. Cells move within their own lane.
// Sessions pinned as orchestrators take precedence over the view: each gets a full-height column,
// side by side, with the rest stacked in a strip beside them.
// Docked sessions sit in the dock under the grid, or in their starter's tray while it is open.
// Cells in a group are ringed in its colour.
//
// Every change the user makes glides into place (FLIP: measure each cell, lay out, then animate it
// from where it was). Window resizes and the startup restore lay out at once.
//
// Loaded after tiles.js and before app.js; its functions use app.js's globals (app, grid, dock,
// board, menuState, focusCell, saveState, renderSidebar, refreshMenu, closeMenu, menuCheck,
// projectKey, baseName) only once called.

const LAYOUT_MS = 240;
const LAYOUT_EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
const MIN_W = 220;            // the narrowest a splitter drag leaves a cell or the strip
const MIN_H = 110;            // and the shortest
const DRAG_START_PX = 5;      // a header press moves this far before it becomes a drag (clicks still rename, expand, maximize)
const DEFAULT_STRIP = 0.28;   // the strip's share of the board's width beside orchestrator columns
const FREE_GAP = 6;           // the gap between cells (and round the board) in the free layout, in pixels
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

// The board's own settings: the view, the strip's share of the width beside orchestrator columns,
// each project lane's weight (projectKey -> weight), and the lanes folded to their headers.
const boardSizes = { view: 'free', strip: DEFAULT_STRIP, lanes: {}, folded: [] };
const splitPool = new Map();           // key -> splitter element, kept while the layout uses it
const spotMain = h('div', { class: 'spot-main' });   // the orchestrator columns
const spotStrip = h('div', { class: 'spot-strip' }); // and the strip of other sessions beside them
const freeUnder = h('div', { class: 'free-under' }); // the free layout's empty spaces, under the cells
const freeOver = h('div', { class: 'free-over' });   // and its resize handles, over them
const lanePool = new Map();            // projectKey -> { el, rail, cells }: a By project lane
let freePlaced = new Map();            // cell -> the rectangle it had in the last free layout
const flips = new Map();               // element -> its running layout animation
let cellDrag = null;                   // a cell being dragged to a new place
let dropSlot = null;                   // the outline of where the dragged cell lands

/**
 * Picks how many rows to use so cells stay as close to square as possible, then fills the
 * rows left to right. Rows can hold different counts, so there are never empty slots.
 */
function chooseRows(n, width, height) {
  let best = 1;
  let bestScore = Infinity;
  for (let rows = 1; rows <= n; rows++) {
    const perRow = distribute(n, rows);
    const cellH = height / rows;
    let score = 0;
    for (const count of perRow) {
      const cellW = width / count;
      score += count * Math.abs(Math.log(cellW / cellH));
      if (cellW < 380) score += count * 2; // chat becomes unreadable when too narrow
      if (cellH < 260) score += count * 2;
    }
    score /= n;
    if (score < bestScore - 1e-9) { bestScore = score; best = rows; }
  }
  return best;
}

function distribute(n, rows) {
  const base = Math.floor(n / rows);
  const extra = n % rows;
  return Array.from({ length: rows }, (_, i) => base + (i < extra ? 1 : 0));
}

/** Replaces an element's children only when they differ: re-parenting a chat resets its scroll and focus. */
function setKids(parent, kids) {
  if (parent.children.length === kids.length && kids.every((el, i) => parent.children[i] === el)) return;
  parent.replaceChildren(...kids);
}

/**
 * Lays the board out. `animate` (the default, for anything the user did) glides every cell from
 * where it was; the window's resize and the startup restore pass false.
 */
function layout(animate = true) {
  $('#empty').classList.toggle('hidden', app.cells.length > 0);
  const motion = animate && !reducedMotion.matches && !document.hidden;
  const before = motion ? measureCells() : null;
  if (!motion) stopFlips();
  const active = document.activeElement;

  // Collapsed cells sit in the dock as bare headers, or in the tray of the open session that
  // started them; the grid lays out the rest. A popped-out cell is in a window of its own (popout.js).
  const shown = app.cells.filter(c => !c.collapsed && !c.win);
  const docked = app.cells.filter(c => c.collapsed && !c.win);
  const trayOf = c => { const p = c.parentCell(); return p && !p.collapsed ? p : null; };
  for (const c of docked) c.el.style.flexGrow = ''; // the dock sizes its headers itself
  setKids(dock, docked.filter(c => !trayOf(c)).map(c => c.el));
  // A tray lists its sessions as rows of its own, not their cells: the starter's state classes
  // would restyle a cell nested in it. Their prompts move into the rows, to be answered there.
  for (const c of docked) if (trayOf(c) && c.el.isConnected) c.el.remove();
  for (const c of app.cells) c.placePrompts(c.collapsed && !!trayOf(c));
  for (const p of app.cells) setKids(p.trayList, docked.filter(c => trayOf(c) === p).map(c => c.trayRow()));
  grid.classList.toggle('all-collapsed', !shown.length && docked.length > 0);
  grid.classList.toggle('all-popped', !shown.length && !docked.length && app.cells.length > 0);
  grid.classList.toggle('maximized', !!app.maximized);

  // Preserve scroll positions: re-parenting a scroller can reset it.
  const scrolls = shown.map(c => [c, c.msgs.scrollTop, c.stickToBottom]);
  const used = new Set();
  const orchs = shown.filter(c => c.orch);
  const columns = orchs.length > 0;
  const view = columns ? 'columns' : boardSizes.view;
  grid.classList.toggle('columns', columns);
  grid.classList.toggle('free', view === 'free');
  grid.classList.toggle('lanes', view === 'rows' || view === 'cols');
  grid.classList.toggle('lanes-cols', view === 'cols');
  if (columns) {
    // Each orchestrator a full-height column with its progress on top; the rest down the strip.
    const rest = shown.filter(c => !c.orch);
    setKids(spotMain, orchColumns(orchs, used));
    if (rest.length) {
      const share = boardSizes.strip;
      setKids(spotStrip, chain(rest, 'y', used));
      spotMain.style.flexGrow = 2 * (1 - share); // averaging 1, as asGrows does
      spotStrip.style.flexGrow = 2 * share;
      setKids(grid, [spotMain, splitter('strip', 'x', used), spotStrip]);
    } else {
      spotMain.style.flexGrow = 1;
      setKids(grid, [spotMain]);
    }
  } else if (view === 'free') {
    for (const c of shown) c.el.style.flexGrow = '';
    freeLayout(shown);
    setKids(grid, [freeUnder, ...shown.map(c => c.el), freeOver]);
  } else {
    setKids(grid, laneLayout(shown, view === 'cols', used));
  }
  for (const key of splitPool.keys()) if (!used.has(key)) splitPool.delete(key);

  // Maximized: only the maximized cell and the boxes around it stay on screen (style.css).
  const max = app.maximized && app.maximized.el;
  const boxes = [spotMain, spotStrip, ...app.cells.map(c => c.colEl).filter(Boolean), ...[...lanePool.values()].flatMap(l => [l.el, l.cells])];
  for (const box of boxes) box.classList.toggle('has-max', !!max && box.contains(max));
  for (const c of shown) c.el.classList.toggle('max', c.el === max);
  // A move or a closed cell can change which session leads a group, and so its colour.
  for (const c of app.cells) if (c.group) c.applyGroup();
  for (const c of app.cells) c.renderLineage(); // a cell came or went: starter links and counts follow

  // Writes only: a scrollTop past the end is clamped, so scrollHeight is not read once per cell.
  for (const [c, top, stick] of scrolls) c.msgs.scrollTop = stick ? 1e9 : top;
  // Moving an element blurs whatever had focus inside it.
  if (active && active !== document.activeElement && active.isConnected) active.focus({ preventScroll: true });
  // Rings are measured at the cells' new places, so running moves stop first; glide() replays
  // every move from the places measured at the start.
  stopFlips();
  if (cellDrag) placeDragged();
  placeRings(motion);
  if (before) glide(before);
  if (menuState.anchor) refreshMenu();
}

// ---------- group rings ----------

const ringPool = [];

/**
 * Draws one ring around each group's cells, in the gaps outside them, so the cells inside a group
 * have no line between them. A group whose cells are not all neighbours (or that sits in both the
 * orchestrator columns and the strip) gets a ring per run of neighbours. `smooth`: the rings glide with the cells.
 */
function placeRings(smooth) {
  const b = board.getBoundingClientRect();
  const runs = [];
  let run = null;
  for (const c of app.maximized ? [] : app.cells) { // a maximized cell stands alone
    if (c.win) { run = null; continue; } // in a window of its own
    const r = cellDrag && c === cellDrag.cell ? cellDrag.slot : c.el.getBoundingClientRect();
    if (!c.group || !r.width || !r.height) { run = null; continue; }
    const p = run && run.last;
    // Side by side with the same height, or stacked with the same width, and touching (in the free
    // layout two cells can line up with another between them).
    const touch = (a, b) => Math.abs(a - b) < 2 * FREE_GAP;
    const nextTo = p && run.group === c.group && p.parent === c.el.parentElement
      && ((Math.abs(p.r.top - r.top) < 1 && Math.abs(p.r.height - r.height) < 1 && (touch(p.r.right, r.left) || touch(r.right, p.r.left)))
        || (Math.abs(p.r.left - r.left) < 1 && Math.abs(p.r.width - r.width) < 1 && (touch(p.r.bottom, r.top) || touch(r.bottom, p.r.top))));
    if (nextTo) {
      Object.assign(run, { left: Math.min(run.left, r.left), top: Math.min(run.top, r.top), right: Math.max(run.right, r.right), bottom: Math.max(run.bottom, r.bottom) });
    } else {
      run = { group: c.group, color: groupColor(c.group), left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      runs.push(run);
    }
    run.last = { r, parent: c.el.parentElement };
  }
  const OUT = 3; // half the 6px gap: the ring's line sits between neighbouring cells
  runs.forEach((g, i) => {
    let ring = ringPool[i];
    const fresh = !ring;
    if (fresh) ring = ringPool[i] = h('div', { class: 'group-ring' });
    if (!ring.isConnected) board.append(ring);
    ring.classList.toggle('smooth', smooth && !fresh && ring.classList.contains('on'));
    ring.style.setProperty('--group', g.color);
    Object.assign(ring.style, {
      transform: `translate(${g.left - b.left - OUT}px, ${g.top - b.top - OUT}px)`,
      width: `${g.right - g.left + 2 * OUT}px`, height: `${g.bottom - g.top + 2 * OUT}px`,
    });
    ring.classList.add('on');
  });
  for (const ring of ringPool.slice(runs.length)) { ring.classList.remove('on', 'smooth'); ring.remove(); }
  watchRings();
}

let ringWatch = null;
let ringFrame = 0;

/**
 * Rings are measured in layout(), but the dock can change height without one (a header wraps to a
 * second line, say), and the grid gives up or takes back that room: the cells move and a ring would
 * stay where they were, across its neighbours. So a change in the dock's size places the rings
 * again on the next frame. A glide or a drag in progress places them itself.
 */
function watchRings() {
  if (ringWatch || typeof ResizeObserver !== 'function') return;
  ringWatch = new ResizeObserver(() => {
    if (ringFrame) return;
    ringFrame = requestAnimationFrame(() => {
      ringFrame = 0;
      if (!flips.size && !cellDrag) placeRings(false);
    });
  });
  ringWatch.observe(dock);
}

// ---------- the free layout ----------

/** One grid unit's size in pixels on the board as it is now. */
function tileUnit() {
  const r = grid.getBoundingClientRect();
  return { w: Math.max(1, (r.width - FREE_GAP) / TILE_COLS), h: Math.max(1, (r.height - FREE_GAP) / TILE_ROWS) };
}

/** A rectangle's place on screen, as getBoundingClientRect gives one (style.css draws it the same way). */
function tileToPx(t) {
  const g = grid.getBoundingClientRect(), u = tileUnit();
  const left = g.left + FREE_GAP + t.x * u.w, top = g.top + FREE_GAP + t.y * u.h;
  const width = t.w * u.w - FREE_GAP, height = t.h * u.h - FREE_GAP;
  return { left, top, width, height, right: left + width, bottom: top + height };
}

/** Puts an element on its rectangle: style.css turns these into a position (#grid.free). */
function setTileVars(el, t) {
  el.style.setProperty('--tx', t.x / TILE_COLS);
  el.style.setProperty('--ty', t.y / TILE_ROWS);
  el.style.setProperty('--tw', t.w / TILE_COLS);
  el.style.setProperty('--th', t.h / TILE_ROWS);
}

/** The cells' rectangles, by hqId, as tiles.js takes them. */
const tileMap = cells => Object.fromEntries(cells.filter(c => c.rect).map(c => [c.hqId, { ...c.rect }]));

/**
 * Gives every open cell a rectangle. Saved ones stay; the space of a cell that left (collapsed,
 * closed, pinned) goes to a neighbour; a cell without one is placed (tiles.js). A board with no
 * rectangles at all (the first run, or Auto arrange) is laid out in rows that keep cells near square.
 */
function syncTiles(shown) {
  const unit = tileUnit();
  const rects = {};
  for (const c of shown) {
    const t = sanitizeTile(c.rect);
    if (t && tileFits(rects, t)) rects[c.hqId] = t;
  }
  const open = new Set(shown);
  if (Object.keys(rects).length) {
    for (const [c, t] of freePlaced) {
      if (open.has(c) || Object.values(rects).some(o => tileOverlap(o, t))) continue;
      const starter = c.parentCell();
      tileAbsorb(rects, t, starter ? starter.hqId : null);
    }
    for (const c of shown) {
      if (rects[c.hqId]) continue;
      const starter = c.parentCell();
      const key = projectKey(c.colorCwd || c.cwd);
      const kin = shown.filter(o => o !== c && rects[o.hqId] && projectKey(o.colorCwd || o.cwd) === key).map(o => o.hqId);
      if (!tilePlace(rects, c.hqId, { starter: starter && starter.hqId, kin, unit })) { for (const k of Object.keys(rects)) delete rects[k]; break; }
    }
  }
  if (shown.length && !Object.keys(rects).length) {
    const r = grid.getBoundingClientRect();
    const counts = distribute(shown.length, chooseRows(shown.length, r.width || 1200, r.height || 800));
    tileRows(counts).forEach((t, i) => { rects[shown[i].hqId] = t; });
  }
  for (const c of app.cells) c.rect = open.has(c) ? rects[c.hqId] || null : null;
  freePlaced = new Map(shown.filter(c => c.rect).map(c => [c, { ...c.rect }]));
}

/** Lays the open cells on their rectangles, with the empty spaces marked and a resize handle on every edge. */
function freeLayout(shown) {
  syncTiles(shown);
  for (const c of shown) if (c.rect) setTileVars(c.el, c.rect);
  // Empty spaces, so the board shows where a cell can go.
  const gaps = shown.length ? tileGaps(tileMap(shown)).filter(t => t.w >= TILE_MINW && t.h >= TILE_MINH) : [];
  const gapEls = gaps.map((t, i) => {
    const el = freeUnder.children[i] || h('div', { class: 'free-gap' }, h('span', { text: 'Empty: drag a session here, or Fill gaps from the layout button' }));
    setTileVars(el, t);
    return el;
  });
  setKids(freeUnder, gapEls);
  setKids(freeOver, app.maximized ? [] : shown.filter(c => c.rect).map(c => { const f = resizeFrame(c); setTileVars(f, c.rect); return f; }));
}

/** A cell's resize handles: its four edges and four corners, laid over the gap around it. */
function resizeFrame(cell) {
  if (!cell.rzFrame) {
    cell.rzFrame = h('div', { class: 'rz-frame' }, ...['t', 'b', 'l', 'r', 'tl', 'tr', 'bl', 'br'].map(edge => h('div', { class: `rz rz-${edge}`, 'data-edge': edge })));
    cell.rzFrame.addEventListener('pointerdown', e => {
      const handle = e.target.closest('.rz');
      if (handle) resizeTile(e, cell, handle);
    });
  }
  return cell.rzFrame;
}

/**
 * Drags an edge or corner of a cell in the free layout, a grid unit at a time. Cells whose edge
 * sits on the same line move with it, so a shared edge resizes both; a cell in the way stops it.
 */
function resizeTile(e, cell, handle) {
  if (e.button !== 0 || app.maximized || cellDrag || !cell.rect) return;
  e.preventDefault();
  e.stopPropagation();
  stopFlips();
  const edge = handle.dataset.edge;
  const cells = app.cells.filter(c => !c.collapsed && c.rect);
  const snap = tileMap(cells);
  const unit = tileUnit();
  const x0 = e.clientX, y0 = e.clientY;
  handle.setPointerCapture(e.pointerId);
  const cursor = edge === 'l' || edge === 'r' ? 'x' : edge === 't' || edge === 'b' ? 'y' : edge === 'tl' || edge === 'br' ? 'nwse' : 'nesw';
  document.body.classList.add(`resizing-${cursor}`);
  handle.classList.add('active');
  let frame = 0, last = e, changed = false;
  const apply = () => {
    frame = 0;
    const du = Math.round((last.clientX - x0) / unit.w), dv = Math.round((last.clientY - y0) / unit.h);
    let r = snap;
    if (edge.includes('l')) r = tileMoveEdge(r, cell.hqId, 'l', du);
    if (edge.includes('r')) r = tileMoveEdge(r, cell.hqId, 'r', du);
    if (edge.includes('t')) r = tileMoveEdge(r, cell.hqId, 't', dv);
    if (edge.includes('b')) r = tileMoveEdge(r, cell.hqId, 'b', dv);
    let moved = false;
    for (const c of cells) if (r[c.hqId] && !tileSame(c.rect, r[c.hqId])) { c.rect = r[c.hqId]; moved = true; }
    if (moved) { changed = true; layout(false); }
  };
  const move = ev => { last = ev; if (!frame) frame = requestAnimationFrame(apply); };
  const up = () => {
    if (frame) { cancelAnimationFrame(frame); apply(); }
    for (const type of ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) handle.removeEventListener(type, type === 'pointermove' ? move : up);
    handle.classList.remove('active');
    document.body.classList.remove(`resizing-${cursor}`);
    if (changed) saveState();
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', up);
  handle.addEventListener('pointercancel', up);
  handle.addEventListener('lostpointercapture', up);
}

/** Layout menu: grows cells into the empty spaces beside them. */
function fillGaps() {
  const shown = app.cells.filter(c => !c.collapsed && c.rect);
  const rects = tileFill(tileMap(shown));
  for (const c of shown) c.rect = rects[c.hqId];
  layout();
  saveState();
}

/** Layout menu: lays the open cells out afresh, in rows, in board order. */
function autoArrange() {
  for (const c of app.cells) c.rect = null;
  freePlaced = new Map();
  layout();
  saveState();
}

/**
 * Gives every open cell an equal share, keeping the arrangement. In the free layout cells split
 * the board evenly along the lines between them (tileEven); a layout with no such lines (cells
 * wound round each other) is laid out afresh, as Auto arrange does. In the other views every
 * weight goes back to 1, as double-clicking each splitter would.
 */
function evenSizes() {
  const shown = app.cells.filter(c => !c.collapsed && !c.win);
  if (boardSizes.view === 'free' && !shown.some(c => c.orch)) {
    const placed = shown.filter(c => c.rect);
    const rects = tileEven(tileMap(placed));
    if (!rects) { autoArrange(); return; }
    for (const c of placed) c.rect = rects[c.hqId];
  } else {
    for (const c of app.cells) { c.flexW = 1; c.flexH = 1; c.laneW = 1; }
    boardSizes.lanes = {};
    boardSizes.strip = DEFAULT_STRIP;
  }
  layout();
  saveState();
}

// ---------- By project ----------

/** The lane a cell sits in: its project, or its starter's (Cell.colorCwd). */
const laneKey = c => projectKey(c.colorCwd || c.cwd);

/**
 * One lane per project, in the order the projects come on the board: a rail with the project's
 * name (and, in rows, a fold button), then its cells side by side, with splitters between them.
 */
function laneLayout(shown, cols, used) {
  const keys = [];
  for (const c of shown) { const k = laneKey(c); if (!keys.includes(k)) keys.push(k); }
  const folded = k => !cols && boardSizes.folded.includes(k);
  const grows = asGrows(keys.map(k => boardSizes.lanes[k] || 1));
  const out = [];
  keys.forEach((k, i) => {
    const cells = shown.filter(c => laneKey(c) === k);
    const lane = laneOf(k);
    const name = baseName(cells[0].colorCwd || cells[0].cwd) || cells[0].cwd;
    const isFolded = folded(k);
    lane.el.style.setProperty('--proj', cells[0].color);
    lane.el.classList.toggle('folded', isFolded);
    lane.el.style.flexGrow = grows[i];
    lane.rail.title = `${cells[0].colorCwd || cells[0].cwd}\n${cells.length} session${cells.length === 1 ? '' : 's'}`;
    lane.rail.replaceChildren(...[
      cols ? null : h('button', {
        class: 'icon-btn lane-fold', type: 'button', title: isFolded ? 'Unfold this row' : 'Fold this row to its headers',
        'aria-label': isFolded ? `Unfold ${name}` : `Fold ${name}`, onclick: () => toggleLaneFold(k),
      }, icon(isFolded ? 'chevron-right' : 'chevron-down')),
      h('span', { class: 'lane-name', text: name }),
      h('span', { class: 'lane-count', text: String(cells.length) }),
    ].filter(Boolean));
    setKids(lane.cells, chain(cells, cols ? 'y' : 'x', used, c => c.laneW));
    if (i) {
      const split = splitter(`lane-${k}`, cols ? 'x' : 'y', used);
      split.classList.toggle('off', isFolded || folded(keys[i - 1])); // a folded row keeps its height
      out.push(split);
    }
    out.push(lane.el);
  });
  return out;
}

function laneOf(key) {
  let lane = lanePool.get(key);
  if (!lane) {
    const rail = h('div', { class: 'lane-rail' });
    const cells = h('div', { class: 'lane-cells' });
    lane = { el: h('div', { class: 'lane', 'data-lane': key }, rail, cells), rail, cells };
    lanePool.set(key, lane);
  }
  return lane;
}

/** Folds a project's row down to its sessions' headers, or opens it again. */
function toggleLaneFold(key) {
  const i = boardSizes.folded.indexOf(key);
  if (i >= 0) boardSizes.folded.splice(i, 1);
  else boardSizes.folded.push(key);
  layout();
  saveState();
}

// ---------- the layout menu ----------

/** Picks the board's view: 'free', 'rows' or 'cols'. */
function setBoardView(view) {
  if (boardSizes.view === view) return;
  boardSizes.view = view;
  layout();
  saveState();
}

/** The layout button's menu, in the top bar: the view, and tidying the free layout. */
function buildLayoutMenu(menuEl) {
  const v = boardSizes.view;
  const item = (name, desc, ico, run) => h('button', { class: 'menu-item', onclick: () => { closeMenu(); run(); } },
    icon(ico), h('span', { class: 'menu-main' }, h('span', { class: 'name', text: name }), h('span', { class: 'desc', text: desc })));
  const pinned = app.cells.some(c => c.orch && !c.collapsed);
  menuEl.append(...[
    h('div', { class: 'menu-title', text: 'Layout' }),
    menuCheck(v === 'free', 'Free', 'Drag headers to move, edges to resize', () => setBoardView('free')),
    menuCheck(v === 'rows', 'By project: rows', 'One row per project', () => setBoardView('rows')),
    menuCheck(v === 'cols', 'By project: columns', 'One column per project', () => setBoardView('cols')),
    pinned ? h('div', { class: 'menu-empty', text: 'Orchestrator columns take the board while a session is pinned.' }) : null,
    h('div', { class: 'menu-title', text: 'Tidy' }),
    item('Equal sizes', 'Give every open session the same size, keeping where it is', 'split-horizontal', evenSizes),
    v === 'free' && !pinned ? item('Fill gaps', 'Grow sessions into the empty space beside them', 'arrow-both', fillGaps) : null,
    v === 'free' && !pinned ? item('Auto arrange', 'Lay every open session out again in even rows', 'layout', autoArrange) : null,
  ].filter(Boolean));
}

/** Cells in a line ('x' across, 'y' down), each sized by its own weight (`weight`), with splitters between them. */
function chain(cells, axis, used, weight = c => (axis === 'x' ? c.flexW : c.flexH)) {
  const out = [];
  const grow = asGrows(cells.map(weight));
  cells.forEach((c, i) => {
    c.el.style.flexGrow = grow[i];
    if (i) out.push(splitter(`${axis}-${c.hqId}`, axis, used));
    out.push(c.el);
  });
  return out;
}

/** The orchestrators' columns, side by side: each its progress head over its cell, sized by the cell's width weight. */
function orchColumns(cells, used) {
  const out = [];
  const grow = asGrows(cells.map(c => c.flexW));
  cells.forEach((c, i) => {
    if (!c.colEl) {
      c.colHead = h('div', { class: 'orch-head' });
      c.colEl = h('div', { class: 'orch-col' });
    }
    c.el.style.flexGrow = '';
    setKids(c.colEl, [c.colHead, c.el]);
    c.colEl.style.setProperty('--proj', c.color);
    c.colEl.style.flexGrow = grow[i];
    if (i) out.push(splitter(`o-${c.hqId}`, 'x', used));
    out.push(c.colEl);
  });
  return out;
}

/**
 * Weights scaled to average 1. Flexbox hands out only a share of the free space when the grows
 * add up to less than 1, so a lone cell weighted 0.7 (dragged smaller, then moved to a row of its
 * own) would leave a gap beside it.
 */
function asGrows(weights) {
  const sum = weights.reduce((a, w) => a + w, 0);
  return sum > 0 ? weights.map(w => w * weights.length / sum) : weights.map(() => 1);
}

// ---------- motion ----------

/** Where each cell is on screen now, mid-animation included, so an interrupted move carries on from there. */
function measureCells() {
  const at = new Map();
  for (const c of app.cells) {
    if ((cellDrag && c === cellDrag.cell) || c.win) continue;
    const r = c.el.getBoundingClientRect();
    if (r.width && r.height) at.set(c.el, { r, docked: c.collapsed });
  }
  return at;
}

function stopFlips() {
  for (const anim of flips.values()) anim.cancel();
  flips.clear();
}

/** Plays every cell from where it was (`before`) to where the layout put it. */
function glide(before) {
  stopFlips(); // the new places are read without the old animations' offsets
  for (const c of app.cells) {
    if ((cellDrag && c === cellDrag.cell) || c.win) continue;
    const el = c.el;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const was = before.get(el);
    let frames;
    if (!was) {
      // Newly on screen (added, or back from behind a maximized cell): it settles in.
      frames = [{ opacity: 0, transform: 'scale(0.97)' }, { opacity: 1, transform: 'none' }];
    } else {
      const dx = was.r.left - r.left, dy = was.r.top - r.top;
      const sx = was.r.width / r.width, sy = was.r.height / r.height;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(sx - 1) < 0.005 && Math.abs(sy - 1) < 0.005) continue;
      // Into or out of the dock the cell changes shape entirely: stretching a bare header would look
      // wrong, so it travels and fades instead.
      frames = was.docked !== c.collapsed
        ? [{ transformOrigin: '0 0', transform: `translate(${dx}px, ${dy}px)`, opacity: 0.25 }, { transformOrigin: '0 0', transform: 'none', opacity: 1 }]
        : [{ transformOrigin: '0 0', transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` }, { transformOrigin: '0 0', transform: 'none' }];
    }
    play(el, frames);
  }
}

function play(el, frames, done) {
  const anim = el.animate(frames, { duration: LAYOUT_MS, easing: LAYOUT_EASE });
  flips.set(el, anim);
  const end = () => { if (flips.get(el) === anim) flips.delete(el); if (done) done(); };
  anim.addEventListener('finish', end);
  anim.addEventListener('cancel', end);
}

// ---------- moving a cell by its header ----------

/**
 * A header press that moves past DRAG_START_PX picks the cell up; Esc puts it back. Let go outside
 * HQ's window, the cell tears out into a window of its own there (popout.js).
 */
function wireCellDrag(cell) {
  const head = cell.el.querySelector('.cell-head');
  head.addEventListener('pointerdown', e => {
    // In a pop-out the OS title bar moves the window; the header does nothing.
    if (e.button !== 0 || cellDrag || app.maximized || cell.win || e.target.closest('button, input, select, textarea, .cell-rename')) return;
    const id = e.pointerId;
    const start = { x: e.clientX, y: e.clientY };
    let frame = 0, last = null, lifted = false;
    const move = ev => {
      if (ev.pointerId !== id) return;
      if (!lifted) {
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < DRAG_START_PX) return;
        if (!liftCell(cell, start)) { stopMoving(); off(); return; }
        lifted = true;
        // Keeps the moves coming once the pointer leaves the window, to see where it is let go.
        try { head.setPointerCapture(id); } catch { /* the press already ended */ }
      }
      last = ev;
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (cellDrag && cellDrag.cell === cell && last) dragCellTo(last.clientX, last.clientY); });
    };
    const up = ev => {
      if (ev.pointerId !== id) return;
      stopMoving();
      off();
      const d = cellDrag && cellDrag.cell === cell ? cellDrag : null;
      if (d && ev.type === 'pointerup' && outsideView(ev.clientX, ev.clientY, window.innerWidth, window.innerHeight)) {
        const at = tearRect({
          sx: ev.screenX, sy: ev.screenY, fx: d.fx, gy: d.gy, width: d.size.w, height: d.size.h,
          avail: { w: screen.availWidth, h: screen.availHeight },
        });
        dropCell(true);
        popOut(cell, at);
      } else if (d) dropCell(ev.type === 'pointercancel');
      // The release that ends a drag (or follows an Esc) must not also click: rename, expand, open the colour menu.
      if (lifted) swallowNextClick();
    };
    const key = ev => {
      if (ev.key !== 'Escape' || !cellDrag || cellDrag.cell !== cell) return;
      ev.preventDefault();
      ev.stopPropagation(); // Esc would otherwise interrupt the focused session
      stopMoving(); // the button is still down: `up` stays to swallow its click
      dropCell(true);
    };
    const stopMoving = () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('keydown', key, true);
    };
    const off = () => {
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    window.addEventListener('keydown', key, true);
  });
}

function liftCell(cell, start) {
  if (cell.renaming) return false;
  const running = flips.get(cell.el);
  if (running) running.cancel();
  const r = cell.el.getBoundingClientRect();
  cellDrag = {
    cell, x: start.x, y: start.y, skip: null, slot: r,
    fx: (start.x - r.left) / r.width, fy: (start.y - r.top) / r.height, // where the header was grabbed, as a share of the cell
    gy: start.y - r.top, size: { w: r.width, h: r.height }, // and in pixels, with the cell's size: a tear-out opens at that size
    order: app.cells.slice(), orchs: new Map(app.cells.map(c => [c, c.orch])),
    rects: new Map(app.cells.map(c => [c, c.rect && { ...c.rect }])),
    // In the free layout a cell swaps with the one it is dropped on, or moves into empty space (`to`).
    free: !cell.collapsed && grid.classList.contains('free'), to: null, dockAt: null, dock: null,
  };
  if (menuState.anchor) closeMenu();
  focusCell(cell, false);
  cell.el.classList.add('lifted');
  document.body.classList.add('cell-dragging');
  if (!dropSlot) dropSlot = h('div', { class: 'drop-slot' });
  board.append(dropSlot);
  placeSlot(r, false);
  requestAnimationFrame(() => dropSlot && dropSlot.classList.add('on'));
  return true;
}

/**
 * The cell follows the pointer; over another cell it takes that cell's place and the rest make
 * room. In the free layout the two swap rectangles; in By project a cell stays in its own lane.
 */
function dragCellTo(x, y) {
  const d = cellDrag;
  d.x = x;
  d.y = y;
  if (!app.cells.includes(d.cell)) { dropCell(false); return; } // closed while held (an agent can close sessions)
  // Outside the window it is torn out on release: nothing on the board moves for it.
  const out = outsideView(x, y, window.innerWidth, window.innerHeight);
  d.cell.el.classList.toggle('tearing', out);
  document.body.classList.toggle('cell-tearing', out);
  if (out) {
    d.dockAt = null;
    const el = d.cell.el;
    el.style.transform = '';
    d.slot = el.getBoundingClientRect();
    el.style.transform = `translate(${x - d.slot.left - d.fx * d.slot.width}px, ${y - d.slot.top - d.fy * d.slot.height}px)`;
    d.dock = d.to = null;
    placeSlot(d.slot, true);
    return;
  }
  const lanes = !d.cell.collapsed && grid.classList.contains('lanes');
  const target = app.cells.find(c => c !== d.cell && !c.win && c.collapsed === d.cell.collapsed && (!lanes || laneKey(c) === laneKey(d.cell))
    && (!d.free || (c.rect && !c.orch)) && inside(c.el.getBoundingClientRect(), x, y));
  if (d.free) {
    // Nothing moves until the drop: the outline shows what will happen. Near a board edge the cell
    // docks against the whole board; on a cell's outer band it splits that cell and takes that
    // side; in a cell's middle the two swap.
    const edge = boardEdge(x, y);
    const side = !edge && target ? dockSide(target.el.getBoundingClientRect(), x, y) : null;
    d.dockAt = edge ? { target: null, side: edge } : target ? { target: target.hqId, side: side || 'swap' } : null;
    placeDragged();
    return;
  }
  // Cells that just moved slide under the pointer as they make room: they must not swap straight
  // back. They count again once the pointer is over something else.
  if (d.skip && !(target && d.skip.has(target))) d.skip = null;
  if (target && !d.skip) {
    const was = app.cells.slice();
    moveCell(d.cell, target);
    d.skip = new Set(app.cells.filter((c, i) => c !== was[i] && c !== d.cell));
    if (d.skip.size) layout();
    else { d.skip = null; placeDragged(); }
  } else {
    placeDragged();
  }
}

const inside = (r, x, y) => x >= r.left && x < r.right && y >= r.top && y < r.bottom;

const DOCK_BAND = 0.3;    // the outer share of a cell that docks onto that side of it rather than swapping
const BOARD_BAND = 28;    // pixels from the board's edge that dock onto the whole board

/** The side of cell rectangle `r` the point is on, when it is in that side's outer band; else null. */
function dockSide(r, x, y) {
  const fx = (x - r.left) / r.width, fy = (y - r.top) / r.height;
  const near = [['l', fx], ['r', 1 - fx], ['t', fy], ['b', 1 - fy]].sort((a, b) => a[1] - b[1])[0];
  return near[1] < DOCK_BAND ? near[0] : null;
}

/** The board edge the point is next to, or null. */
function boardEdge(x, y) {
  const g = grid.getBoundingClientRect();
  if (!inside(g, x, y)) return null;
  const near = [['l', x - g.left], ['r', g.right - x], ['t', y - g.top], ['b', g.bottom - y]].sort((a, b) => a[1] - b[1])[0];
  return near[1] < BOARD_BAND ? near[0] : null;
}

/**
 * Puts `cell` where `target` is. Into or out of the orchestrator columns the two trade places. A
 * grouped cell brings its group along when it leaves it, and the groups stay whole.
 */
function moveCell(cell, target) {
  const cells = app.cells;
  const from = cells.indexOf(cell), to = cells.indexOf(target);
  if (cell.orch !== target.orch) {
    [cell.orch, target.orch] = [target.orch, cell.orch];
    cells[from] = target;
    cells[to] = cell;
    cell.applyOrch();
    target.applyOrch();
  } else {
    // Out of its group, a cell takes the whole group along in its order; onto another group, it
    // goes past that whole group rather than into it.
    const outside = target.group !== cell.group;
    const mine = outside && cell.group ? cells.filter(c => c.group === cell.group) : [cell];
    const theirs = outside && target.group ? cells.filter(c => c.group === target.group) : [target];
    for (const c of mine) cells.splice(cells.indexOf(c), 1);
    cells.splice(from < to ? cells.indexOf(theirs.at(-1)) + 1 : cells.indexOf(theirs[0]), 0, ...mine);
  }
  keepGroupsTogether(cell);
}

/**
 * Keeps the dragged cell under the pointer, measured against its slot in the layout. In the free
 * layout, over empty space, the outline shows where it would land (`to`), snapped to the grid.
 */
function placeDragged() {
  const d = cellDrag;
  const el = d.cell.el;
  el.style.transform = '';
  d.slot = el.getBoundingClientRect();
  el.style.transform = `translate(${d.x - d.slot.left - d.fx * d.slot.width}px, ${d.y - d.slot.top - d.fy * d.slot.height}px)`;
  d.dock = null;
  if (d.free && d.dockAt && d.cell.rect) {
    const rects = tileMap(app.cells.filter(c => !c.collapsed && c.rect && !c.orch));
    const { target, side } = d.dockAt;
    if (side !== 'swap') d.dock = tileDock(rects, d.cell.hqId, target, side);
    else if (rects[target]) {
      [rects[d.cell.hqId], rects[target]] = [rects[target], rects[d.cell.hqId]];
      d.dock = rects;
    }
  }
  d.to = d.free && !d.dock ? freeSpot(d) : null;
  placeSlot(d.dock ? tileToPx(d.dock[d.cell.hqId]) : d.to ? tileToPx(d.to) : d.slot, true);
}

/**
 * Where the dragged cell would land in empty space: at its own size where it is now, snapped to
 * the grid, if that is clear; else the empty space under the pointer, if it is big enough.
 */
function freeSpot(d) {
  const r = d.cell.rect;
  if (!r || inside(d.slot, d.x, d.y)) return null;
  const others = tileMap(app.cells.filter(c => c !== d.cell && !c.collapsed && c.rect));
  const g = grid.getBoundingClientRect(), u = tileUnit();
  const at = {
    x: tileClamp(Math.round((d.x - d.fx * d.slot.width - g.left - FREE_GAP) / u.w), 0, TILE_COLS - r.w),
    y: tileClamp(Math.round((d.y - d.fy * d.slot.height - g.top - FREE_GAP) / u.h), 0, TILE_ROWS - r.h),
    w: r.w, h: r.h,
  };
  if (!tileSame(at, r) && tileFits(others, at)) return at;
  const px = Math.floor((d.x - g.left - FREE_GAP / 2) / u.w), py = Math.floor((d.y - g.top - FREE_GAP / 2) / u.h);
  // The empty spaces with this cell gone, so its own place does not count as a space to move into.
  const mine = tileMap([d.cell])[d.cell.hqId];
  const gap = tileGaps({ ...others, [d.cell.hqId]: mine }).find(t => px >= t.x && px < t.x + t.w && py >= t.y && py < t.y + t.h);
  return gap && gap.w >= TILE_MINW && gap.h >= TILE_MINH ? gap : null;
}

function placeSlot(r, smooth) {
  if (!dropSlot) return;
  const b = board.getBoundingClientRect();
  dropSlot.classList.toggle('smooth', smooth);
  Object.assign(dropSlot.style, { transform: `translate(${r.left - b.left}px, ${r.top - b.top}px)`, width: `${r.width}px`, height: `${r.height}px` });
}

/** Lands the cell in its slot (or back where it started, on Esc). */
function dropCell(cancel) {
  const d = cellDrag;
  const el = d.cell.el;
  const from = el.getBoundingClientRect();
  if (cancel) {
    // Back to the order it started from, leaving out cells closed meanwhile and keeping any added.
    const kept = d.order.filter(c => app.cells.includes(c));
    app.cells.splice(0, app.cells.length, ...kept, ...app.cells.filter(c => !d.order.includes(c)));
    for (const c of kept) if (c.orch !== d.orchs.get(c)) { c.orch = d.orchs.get(c); c.applyOrch(); }
    for (const c of kept) if (d.rects.has(c)) c.rect = d.rects.get(c);
  } else if (d.dock && app.cells.includes(d.cell)) {
    for (const c of app.cells) if (d.dock[c.hqId]) c.rect = d.dock[c.hqId];
  } else if (d.to && app.cells.includes(d.cell)) {
    d.cell.rect = d.to;
  }
  cellDrag = null;
  el.style.transform = '';
  el.classList.remove('tearing');
  document.body.classList.remove('cell-dragging', 'cell-tearing');
  if (cancel || d.to || d.dock) layout();
  const slot = dropSlot;
  dropSlot = null;
  if (slot) { slot.classList.remove('on'); setTimeout(() => slot.remove(), LAYOUT_MS); }
  const land = () => el.classList.remove('lifted');
  const r = el.getBoundingClientRect();
  const running = flips.get(el);
  if (running) running.cancel();
  if (reducedMotion.matches || !r.width) land();
  else play(el, [{ transformOrigin: '0 0', transform: `translate(${from.left - r.left}px, ${from.top - r.top}px) scale(${from.width / r.width}, ${from.height / r.height})` },
    { transformOrigin: '0 0', transform: 'none' }], land);
  const moved = d.order.some((c, i) => app.cells[i] !== c) || app.cells.some(c => d.rects.has(c) && !tileSame(c.rect, d.rects.get(c)) && (c.rect || d.rects.get(c)));
  if (!cancel && moved) {
    renderSidebar();
    saveState();
  }
}

/** Called from a pointerup: the click the browser fires right after it, in the same task, is dropped. */
function swallowNextClick() {
  const swallow = e => { e.stopPropagation(); e.preventDefault(); };
  window.addEventListener('click', swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
}

// ---------- splitters ----------

function splitter(key, axis, used) {
  used.add(key);
  let el = splitPool.get(key);
  if (!el) {
    el = h('div', { class: `split split-${axis}` });
    el.addEventListener('pointerdown', e => resizeFrom(e, el, axis));
    el.addEventListener('dblclick', () => evenOut(el));
    splitPool.set(key, el);
  }
  return el;
}

/**
 * Drags the gap between two neighbours: one grows by what the other gives up, the rest stay put.
 * A layout() during the drag (a session collapses, say) re-applies the saved weights, so the drag
 * snaps back for a frame; cosmetic, and the next pointer move puts it right.
 */
function resizeFrom(e, el, axis) {
  const a = el.previousElementSibling, b = el.nextElementSibling;
  if (e.button !== 0 || !a || !b) return;
  e.preventDefault();
  stopFlips();
  el.setPointerCapture(e.pointerId);
  const size = x => { const r = x.getBoundingClientRect(); return axis === 'x' ? r.width : r.height; };
  const pa = size(a), both = pa + size(b);
  const total = (Number(a.style.flexGrow) || 1) + (Number(b.style.flexGrow) || 1);
  const least = Math.min(axis === 'x' ? MIN_W : MIN_H, both / 2);
  const start = axis === 'x' ? e.clientX : e.clientY;
  el.classList.add('active');
  document.body.classList.add(`resizing-${axis}`);
  let frame = 0, at = start;
  const apply = () => {
    frame = 0;
    const na = Math.max(least, Math.min(both - least, pa + at - start));
    a.style.flexGrow = total * na / both;
    b.style.flexGrow = total * (both - na) / both;
    placeRings(false);
  };
  const move = ev => {
    at = axis === 'x' ? ev.clientX : ev.clientY;
    if (!frame) frame = requestAnimationFrame(apply);
  };
  const box = el.parentElement;
  const up = () => {
    if (frame) { cancelAnimationFrame(frame); apply(); }
    for (const type of ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) el.removeEventListener(type, type === 'pointermove' ? move : up);
    el.classList.remove('active');
    document.body.classList.remove(`resizing-${axis}`);
    if (box && box.isConnected) keepWeights(box, axis);
    saveState();
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  el.addEventListener('lostpointercapture', up); // a layout took the splitter away mid-drag
}

/**
 * Reads the dragged flex-grows back into the cells, rows or strip of one line. The whole line is
 * read, not just the two neighbours: layout() scales a line's weights (asGrows), so mixing scaled
 * and saved values would change the others' sizes.
 */
function keepWeights(box, axis) {
  if (box === grid && grid.classList.contains('columns')) {
    const strip = Number(spotStrip.style.flexGrow) || DEFAULT_STRIP, main = Number(spotMain.style.flexGrow) || 1 - DEFAULT_STRIP;
    boardSizes.strip = strip / (strip + main);
    return;
  }
  const lanes = [];
  for (const kid of box.children) {
    const g = Number(kid.style.flexGrow) || 1;
    const cell = app.cells.find(c => c.el === kid || c.colEl === kid);
    if (cell) {
      if (box.classList.contains('lane-cells')) cell.laneW = g;
      else if (axis === 'x') cell.flexW = g;
      else cell.flexH = g;
    } else if (kid.classList.contains('lane')) {
      lanes.push(kid);
    }
  }
  // Lanes keep their weights by project; a folded one's weight stays as it was.
  for (const lane of lanes) if (!lane.classList.contains('folded')) boardSizes.lanes[lane.dataset.lane] = Number(lane.style.flexGrow) || 1;
}

/** Double-clicking a splitter gives everything beside it an equal share again. */
function evenOut(el) {
  const box = el.parentElement;
  if (!box) return;
  if (box === grid && grid.classList.contains('columns')) {
    boardSizes.strip = DEFAULT_STRIP;
  } else {
    for (const kid of box.children) {
      const cell = app.cells.find(c => c.el === kid || c.colEl === kid);
      if (cell) {
        if (box.classList.contains('lane-cells')) cell.laneW = 1;
        else if (el.classList.contains('split-x')) cell.flexW = 1;
        else cell.flexH = 1;
      } else if (kid.classList.contains('lane')) {
        delete boardSizes.lanes[kid.dataset.lane];
      }
    }
  }
  layout();
  saveState();
}

const sanitizeWeight = w => (Number.isFinite(w) && w >= 0.05 && w <= 20 ? w : 1);

function sanitizeBoardSizes(v) {
  const view = v && ['free', 'rows', 'cols'].includes(v.view) ? v.view : 'free';
  const strip = v && Number.isFinite(v.strip) && v.strip >= 0.1 && v.strip <= 0.6 ? v.strip : DEFAULT_STRIP;
  const lanes = {};
  const saved = v && typeof v.lanes === 'object' && v.lanes && !Array.isArray(v.lanes) ? v.lanes : {};
  for (const [key, w] of Object.entries(saved).slice(0, 200)) if (key.length <= 1024) lanes[key] = sanitizeWeight(w);
  const folded = v && Array.isArray(v.folded) ? [...new Set(v.folded.filter(k => typeof k === 'string' && k.length <= 1024))].slice(0, 200) : [];
  return { view, strip, lanes, folded };
}

// ---------- orchestrator columns ----------

/** Pins a session as an orchestrator (a column of its own), or puts it back among the rest. */
function toggleOrch(cell) {
  if (cell.collapsed) cell.setCollapsed(false);
  cell.orch = !cell.orch;
  cell.applyOrch();
  if (app.maximized && app.maximized !== cell) app.maximized = null;
  layout();
  focusCell(cell, true);
  saveState();
}

/**
 * An orchestrator column's head: how many of the sessions it started are done, as a count and a
 * bar, amber while one waits on the user. Called from renderLineage, so it follows their states.
 */
function renderOrchHead(cell, kids, waiting) {
  if (!cell.colHead) return;
  const done = kids.filter(c => !c.busy() && c.status !== 'running').length;
  const fill = h('span');
  fill.style.width = kids.length ? `${Math.round(100 * done / kids.length)}%` : '0%';
  cell.colHead.classList.toggle('attention', waiting > 0);
  cell.colHead.replaceChildren(
    h('span', { class: 'orch-tag', text: 'Orchestrator' }),
    h('span', { class: 'orch-count', text: !kids.length ? 'No sessions started yet' : waiting ? `${waiting} waiting on you · ${done} of ${kids.length} done` : `${done} of ${kids.length} done` }),
    h('span', { class: 'orch-bar' }, fill),
    h('button', { class: 'icon-btn orch-unpin', type: 'button', title: 'Unpin', 'aria-label': 'Unpin this orchestrator', onclick: () => toggleOrch(cell) }, icon('close')));
}

// ---------- groups ----------

/**
 * A group's colour: its first session's project colour, so a group started from Framework wears
 * Framework's colour. With no session left in it, one picked from the palette by its id.
 */
function groupColor(id) {
  const first = app.cells.find(c => c.group === id);
  if (first) return first.color;
  let n = 0;
  for (const ch of id) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return PROJECT_COLORS[n % PROJECT_COLORS.length];
}

function newGroupId() {
  let id;
  do id = `g${Math.random().toString(36).slice(2, 7)}`; while (app.cells.some(c => c.group === id));
  return id;
}

/**
 * Reorders the board so each group's cells sit together, in their own order. A group goes where
 * `anchor` is when the anchor belongs to it (the cell being dragged), else where its first cell is.
 */
function keepGroupsTogether(anchor = null) {
  const out = [], done = new Set();
  for (const c of app.cells) {
    if (!c.group) { out.push(c); continue; }
    if (done.has(c.group) || (anchor && anchor.group === c.group && c !== anchor)) continue;
    done.add(c.group);
    out.push(...app.cells.filter(m => m.group === c.group));
  }
  app.cells.splice(0, app.cells.length, ...out);
}

/** A group of one is no group: its ring goes. */
function tidyGroups() {
  for (const c of app.cells) {
    if (c.group && !app.cells.some(m => m !== c && m.group === c.group)) { c.group = null; c.applyGroup(); }
  }
}

function joinGroup(cell, other) {
  if (!other.group) { other.group = newGroupId(); other.applyGroup(); }
  cell.group = other.group;
  cell.applyGroup();
  tidyGroups();
  keepGroupsTogether(other);
  afterGroupChange();
}

function leaveGroup(cell) {
  cell.group = null;
  cell.applyGroup();
  tidyGroups();
  afterGroupChange();
}

function afterGroupChange() {
  layout();
  renderSidebar();
  saveState();
}

/** The Group button's menu: join any other session's group, or leave this one. */
function buildGroupMenu(menuEl, cell) {
  const item = (name, desc, ico, color, run) => h('button', { class: 'menu-item', onclick: () => { closeMenu(); run(); } },
    h('span', { class: 'group-swatch', style: color ? `--group:${color}` : null }, icon(ico)),
    h('span', { class: 'menu-main' }, h('span', { class: 'name', text: name }), desc ? h('span', { class: 'desc', text: desc }) : null));
  const others = app.cells.filter(c => c !== cell && (!cell.group || c.group !== cell.group));
  // append() writes a null as the text "null": the optional rows are filtered out first.
  menuEl.append(...[h('div', { class: 'menu-title', text: cell.group ? 'Group · move to another' : 'Group with…' }),
    ...others.map(c => item(c.displayTitle() || 'New session', baseName(c.cwd) || c.cwd, c.group ? 'layers-active' : 'layers', c.group && groupColor(c.group), () => joinGroup(cell, c))),
    others.length ? null : h('div', { class: 'menu-empty', text: 'No other sessions are open.' }),
    cell.group ? item('Leave the group', null, 'close', null, () => leaveGroup(cell)) : null].filter(Boolean));
}
