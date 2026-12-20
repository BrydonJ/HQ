const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// ---------- catch-up mode's geometry and "where you left off" (ui/catchup.js) ----------

const catchupSource = fs.readFileSync(path.join(__dirname, '../ui/catchup.js'), 'utf8');
function catchup(extra = {}) {
  const applied = [];
  const context = vm.createContext({ app: { settings: {}, cells: [] }, ...extra });
  vm.runInContext(`${catchupSource}\nthis.api = { catchupLine, catchupLevel, catchupMark, catchupTouch, CATCHUP_AWAY_MS, CATCHUP_LINE };`, context);
  // catchupApply needs the DOM; touch only needs to know it was called.
  context.catchupApply = cell => applied.push(cell);
  vm.runInContext('this.api.catchupTouch = catchupTouch;', context);
  return { ...context.api, applied };
}
const C = catchup();

test('the reading line sits a third of the way down while there is room to scroll', () => {
  assert.equal(C.catchupLine(0, 5000, 600), 600 * C.CATCHUP_LINE);
  assert.equal(C.catchupLine(2000, 5000, 600), 600 * C.CATCHUP_LINE);
});

test('the reading line slides down at the end, so the newest messages can reach it', () => {
  const end = C.catchupLine(4400, 5000, 600); // scrolled to the bottom
  assert.ok(Math.abs(end - 600 * 0.9) < 1e-9);
  const near = C.catchupLine(4300, 5000, 600); // 100px left
  assert.ok(near > 600 * C.CATCHUP_LINE && near < end);
  assert.ok(Math.abs(C.catchupLine(0, 300, 600) - 600 * 0.9) < 1e-9, 'a chat that does not scroll lights its end');
  assert.equal(C.catchupLine(0, 0, 0), 0);
});

test('brightness falls off with distance from the line', () => {
  assert.equal(C.catchupLevel(0, 600), 0);
  assert.equal(C.catchupLevel(50, 600), 0);
  assert.equal(C.catchupLevel(100, 600), 1);
  assert.equal(C.catchupLevel(200, 600), 2);
  assert.equal(C.catchupLevel(400, 600), 3);
  assert.equal(C.catchupLevel(-5, 600), 0, 'inside the message');
});

test('new means after you last looked, or else since your last prompt', () => {
  const items = [{ ts: 100, user: true }, { ts: 200 }, { ts: 300, user: true }, { ts: 400 }];
  assert.equal(C.catchupMark(250, items), 250);
  assert.equal(C.catchupMark(0, items), 299, 'the last prompt counts as new');
  assert.equal(C.catchupMark(0, [{ ts: 5 }]), 0);
});

test('coming back after a while moves where you left off; reading on does not', () => {
  const { catchupTouch, CATCHUP_AWAY_MS, applied } = catchup();
  const cell = { seenAt: 0, lookedAt: 0, catchUp: true };
  catchupTouch(cell, 1000);
  assert.equal(cell.lookedAt, 0, 'the first touch has nothing to compare with');
  catchupTouch(cell, 1000 + CATCHUP_AWAY_MS - 1);
  assert.equal(cell.lookedAt, 0, 'still here');
  const back = 1000 + CATCHUP_AWAY_MS - 1 + CATCHUP_AWAY_MS + 5;
  catchupTouch(cell, back);
  assert.equal(cell.lookedAt, 1000 + CATCHUP_AWAY_MS - 1, 'the last touch before stepping away');
  assert.equal(applied.length, 1, 'the mode redraws its marks');
  assert.equal(cell.seenAt, back);
  cell.catchUp = false;
  catchupTouch(cell, back + CATCHUP_AWAY_MS * 2);
  assert.equal(applied.length, 1, 'off: nothing to redraw');
});

// ---------- which task each message belongs to (Cell.trackTaskCall, taskEntries) ----------

const appSource = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8').replace(/\r\n/g, '\n'); // a Windows checkout has CRLF
const slice = (from, to) => appSource.slice(appSource.indexOf(from), appSource.indexOf(to, appSource.indexOf(from)));
const methods = slice('  taskItems() {', '  /** TaskCreate\'s result names the new task');

function taskCell() {
  const context = vm.createContext({});
  vm.runInContext(`class TaskCell { ${methods} }`, context);
  const cell = vm.runInContext('new TaskCell()', context);
  Object.assign(cell, { tasks: new Map(), taskCreates: new Map(), tasksStale: false, taskGen: 0, curTask: '' });
  return cell;
}
const call = (name, input, id = 'tu') => ({ name, input, id });

test('a task set in progress becomes the task new messages belong to', () => {
  const cell = taskCell();
  cell.trackTaskCall(call('TaskCreate', { subject: 'A' }, 'c1'));
  cell.tasks.set('1', cell.taskCreates.get('c1')); cell.taskCreates.delete('c1');
  cell.trackTaskCall(call('TaskCreate', { subject: 'B' }, 'c2'));
  assert.equal(cell.curTask, '');
  cell.trackTaskCall(call('TaskUpdate', { taskId: '1', status: 'in_progress' }));
  assert.equal(cell.curTask, '0:1');
  assert.equal(cell.taskNumber('0:1'), 1);
  assert.equal(cell.taskEntries().map(([k]) => k).join(' '), '0:1 0:c:c2');
  cell.trackTaskCall(call('TaskUpdate', { taskId: '1', status: 'completed' }));
  assert.equal(cell.curTask, '0:1', 'messages after it finished still belong to it until the next one starts');
});

test('a new list after a finished one counts up, so old messages do not point at the new tasks', () => {
  const cell = taskCell();
  cell.trackTaskCall(call('TaskUpdate', { taskId: '1', subject: 'A', status: 'in_progress' }));
  assert.equal(cell.curTask, '0:1');
  cell.tasksStale = true;
  cell.trackTaskCall(call('TaskCreate', { subject: 'Next job' }, 'c9'));
  assert.equal(cell.taskGen, 1);
  assert.equal(cell.curTask, '');
  assert.equal(cell.taskNumber('0:1'), 0, 'from the earlier list');
});

test('TodoWrite names the task in progress by its place in the list', () => {
  const cell = taskCell();
  cell.trackTaskCall(call('TodoWrite', { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }] }));
  assert.equal(cell.curTask, '0:1');
  assert.equal(cell.taskNumber('0:1'), 2);
  cell.tasksStale = true;
  cell.trackTaskCall(call('TodoWrite', { todos: [{ content: 'x', status: 'in_progress' }] }));
  assert.equal(cell.curTask, '1:0');
});

// ---------- the header button and saved settings ----------

test('the catch-up button is pinned once on boards saved before it, and its style is kept', () => {
  const start = appSource.indexOf('function sanitizeSettings(x)');
  const body = appSource.slice(start, appSource.indexOf('\napp.settings = sanitizeSettings(null);', start));
  const consts = ['FILE_MANAGER', 'HEAD_BUTTONS', 'DEFAULT_PINNED', 'ALWAYS_PINNED_ONCE', 'THEMES', 'CUSTOM_COLORS', 'HEX', 'DEFAULT_MAX_AGENTS', 'MAX_AGENTS_CAP']
    .map(n => n === 'FILE_MANAGER' ? "const FILE_MANAGER = 'Explorer';" : appSource.slice(appSource.indexOf(`const ${n} = `), appSource.indexOf(';\n', appSource.indexOf(`const ${n} = `)) + 2)).join('\n');
  const context = vm.createContext({ MCP_MAX_SPAWNED_CAP: 20, MCP_DEFAULT_MAX_SPAWNED: 6 });
  vm.runInContext(`${consts}\n${body}\nthis.sanitize = sanitizeSettings;`, context);
  const old = context.sanitize({ pinnedButtons: ['act-close'], pinsMigrated: true });
  assert.ok(old.pinnedButtons.includes('act-catchup'));
  assert.equal(old.catchUpStyle, 'focus');
  const unpinned = context.sanitize({ pinnedButtons: ['act-close'], pinsMigrated: true, catchupPinned: true, catchUpStyle: 'new' });
  assert.ok(!unpinned.pinnedButtons.includes('act-catchup'), 'unpinning it sticks');
  assert.equal(unpinned.catchUpStyle, 'new');
  assert.equal(context.sanitize({ catchUpStyle: 'weird' }).catchUpStyle, 'focus');
});
