// Revive: a broken Hermes cell gets a new process on the same session, and nothing is sent again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const slice = (from, to) => {
  const start = source.indexOf(from);
  assert.ok(start >= 0, from);
  return source.slice(start, source.indexOf(to, start));
};
const methods = slice('  /** Whether Revive can open this cell\'s Hermes session again. */', '  async resetSession(name) {');
const broken = slice('const HERMES_BROKEN', '\n');

function harness(props = {}) {
  const context = vm.createContext({
    h: (tag, attrs) => ({ tag, ...attrs }),
    withTimeout: p => p,
    invoke: () => {},
  });
  vm.runInContext(`${broken}\nclass ReviveCell { ${methods} }\nthis.HERMES_BROKEN = HERMES_BROKEN;`, context);
  const cell = vm.runInContext('new ReviveCell()', context);
  const log = [];
  Object.assign(cell, {
    backend: 'hermes', agent: 'Hermes', sessionId: 'abc', fork: false, missing: false, closing: false, proc: 7,
    notices: [],
    notice(text, isError) { const n = { text, isError, kids: [], append(...k) { this.kids.push(...k); } }; this.notices.push(n); return n; },
    async stopQuietly() { log.push('stop'); this.proc = null; return true; },
    async ensureProcess() { log.push('spawn'); this.proc = 8; return true; },
    write(m) { log.push(['write', m]); },
    submit() { log.push('submit'); },
  }, props);
  return { cell, log, context };
}

test('revive stops the process, then opens the same session without sending anything', async () => {
  const { cell, log } = harness();
  assert.equal(await cell.revive(), true);
  assert.deepEqual(log, ['stop', 'spawn']);
  assert.equal(cell.sessionId, 'abc', 'the same session is opened');
  assert.equal(cell.reviving, false);
});

test('revive works when the process is already gone', async () => {
  const { cell, log } = harness({ proc: null });
  assert.equal(await cell.revive(), true);
  assert.deepEqual(log, ['stop', 'spawn']);
});

test('revive says so and spawns nothing when Hermes will not stop', async () => {
  const { cell, log } = harness();
  cell.stopQuietly = async () => { log.push('stop'); return false; };
  assert.equal(await cell.revive(), false);
  assert.deepEqual(log, ['stop']);
  assert.ok(cell.notices.some(n => n.isError && /did not stop/.test(n.text)));
});

test('only a Hermes cell with a session of its own can be revived', async () => {
  for (const props of [{ backend: 'claude' }, { sessionId: null }, { fork: true }, { missing: true }, { closing: true }]) {
    const { cell, log } = harness(props);
    assert.equal(cell.canRevive(), false, JSON.stringify(props));
    assert.equal(await cell.revive(), false);
    assert.deepEqual(log, []);
  }
});

test('a second press while reviving does nothing', async () => {
  const { cell, log } = harness();
  const first = cell.revive();
  assert.equal(await cell.revive(), false);
  await first;
  assert.deepEqual(log, ['stop', 'spawn']);
});

test('a Revive button goes on the note only where it can work', () => {
  const { cell } = harness();
  const note = cell.notice('Error: x', true);
  cell.offerRevive(note);
  assert.equal(note.kids.filter(k => k.text === 'Revive').length, 1);
  const { cell: fork } = harness({ fork: true });
  const other = fork.notice('Error: x', true);
  fork.offerRevive(other);
  assert.equal(other.kids.length, 0);
});

test('the errors from the screenshot offer Revive; ordinary ones do not', () => {
  const { context } = harness();
  const re = context.HERMES_BROKEN;
  assert.ok(re.test('Gateway disconnected; turn outcome is unknown. Resume the printed session ID'));
  assert.ok(re.test('Hermes could not start the session: Internal error'));
  assert.ok(re.test('Hermes lost its link to its gateway during this turn'));
  assert.ok(!re.test('The model refused the request'));
});
