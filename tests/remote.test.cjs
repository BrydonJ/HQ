// Phone access (ui/remote.js): what a phone sees of a prompt, and what its actions do to a cell.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../ui/remote.js'), 'utf8');

function load() {
  const calls = [];
  const listeners = {};
  const ctx = {
    console,
    window: { __TAURI__: { event: { listen: (name, fn) => { listeners[name] = fn; return Promise.resolve(); } } } },
    invoke: (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'folder_exists') return Promise.resolve(!String(args.path).includes('gone'));
      if (cmd === 'list_sessions') return Promise.resolve(ctx.sessions || []);
      if (cmd === 'list_folders') return args.path === '/bad' ? Promise.reject('HQ could not open that folder') : Promise.resolve({ path: args.path, parent: null, folders: [], more: false });
      return Promise.resolve(null);
    },
    app: { cells: [], recent: [], settings: { remoteEnabled: true, remotePort: 8765 }, afk: null, pickerSort: 'name' },
    baseName: p => p.split('/').pop(),
    pickerBackend: () => 'hermes',
    otherSessions: () => null,
    rememberFolder: () => {},
    RECENTLY_ACTIVE_MS: 5 * 60 * 1000,
    build: { version: 'test' },
    AGENT_NAMES: { claude: 'Claude', hermes: 'Hermes', codex: 'Codex', cloud: 'Cloud' },
    availableBackends: () => ['claude', 'hermes', 'cloud'],
    projectKey: p => p.toLowerCase(),
    relPath: (p, base) => p.startsWith(base + '/') ? p.slice(base.length + 1) : p,
    mcpWorking: c => c.status === 'running',
    mcpState: c => (c.pending.size ? 'waiting on the user' : c.status === 'running' ? 'working' : 'idle'),
    mcpName: c => c.title || c.hqId,
    mcpLatest: (c, n) => c.replyLog.slice(-n),
    setInterval: () => 1, clearInterval: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(source, ctx);
  const run = expr => vm.runInContext(expr, ctx);
  return { ctx, calls, listeners, run };
}

function cell(extra = {}) {
  const log = [];
  return {
    hqId: 's1234', title: 'Fix the build', cwd: '/w/hq', backend: 'claude', status: 'idle', pending: new Map(), replyLog: ['Done.'],
    currentTool: null, held: [], lastUserText: 'go', missing: false, log,
    taskItems: () => [{ subject: 'Build', status: 'completed' }],
    holdsMessage: () => false,
    holdMessage: (text, images, fromComposer) => log.push(['hold', text, fromComposer]),
    submit: (prompt, restore, typed) => log.push(['submit', prompt, typed]),
    interrupt: () => log.push(['interrupt']),
    answer: (id, response) => log.push(['answer', id, response]),
    ...extra,
  };
}

// Objects made inside the vm have its own prototypes, so compare plain copies.
const plain = v => JSON.parse(JSON.stringify(v));

function card(kind, req, extra = {}) {
  return { dataset: { kind }, afkReq: req, ...extra };
}

test('a permission card is described with its command, and Yes goes through the card', async () => {
  const { ctx, run } = load();
  const approved = [];
  const c = cell({ status: 'running' });
  c.pending.set('r1', card('permission', { tool_name: 'Bash', input: { command: 'cargo test' }, description: 'Run the tests' },
    { notifyAnswers: { approve: () => approved.push('r1') } }));
  ctx.app.cells.push(c);
  const snap = run('remoteSnapshot()');
  const p = snap.cells[0].prompts[0];
  assert.equal(p.title, 'Allow Bash?');
  assert.equal(p.detail, 'cargo test');
  assert.equal(p.description, 'Run the tests');
  await run('REMOTE_ACTIONS').answer({ cell: 's1234', prompt: 'r1', choice: 'yes' });
  assert.deepEqual(approved, ['r1']);
});

test('No denies with the phone\'s words, or the usual reason', async () => {
  const { ctx, run } = load();
  const c = cell();
  c.pending.set('r1', card('permission', { tool_name: 'Write', input: { file_path: '/w/hq/a.txt' } }));
  c.pending.set('r2', card('plan', { tool_name: 'ExitPlanMode', input: { plan: '1. Do it' } }));
  ctx.app.cells.push(c);
  const actions = run('REMOTE_ACTIONS');
  await actions.answer({ cell: 's1234', prompt: 'r1', choice: 'no', message: ' use b.txt ' });
  await actions.answer({ cell: 's1234', prompt: 'r2', choice: 'no' });
  assert.deepEqual(plain(c.log), [
    ['answer', 'r1', { behavior: 'deny', message: 'use b.txt' }],
    ['answer', 'r2', { behavior: 'deny', message: 'The user wants to keep planning.' }],
  ]);
});

test('a question is answered with the phone\'s picks, keyed by question', async () => {
  const { ctx, run } = load();
  const c = cell();
  const questions = [{ question: 'Which DB?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }, { question: 'Tests?', multiSelect: true, options: [{ label: 'Unit' }] }];
  c.pending.set('q1', card('question', { tool_name: 'AskUserQuestion', input: { questions } }));
  ctx.app.cells.push(c);
  const p = run('remoteSnapshot()').cells[0].prompts[0];
  assert.equal(p.questions.length, 2);
  assert.equal(p.questions[1].multi, true);
  await run('REMOTE_ACTIONS').answer({ cell: 's1234', prompt: 'q1', choice: 'submit', answers: { 'Which DB?': 'Postgres', 'Tests?': ['Unit', 'E2E'], 'Injected?': 'x' } });
  assert.deepEqual(plain(c.log[0][2]), { behavior: 'allow', updatedInput: { questions, answers: { 'Which DB?': 'Postgres', 'Tests?': 'Unit, E2E' } } });
});

test('a masked prompt stays at the computer', async () => {
  const { ctx, run } = load();
  const c = cell();
  c.pending.set('m1', card('masked', { display_name: 'sudo password' }));
  ctx.app.cells.push(c);
  const p = run('remoteSnapshot()').cells[0].prompts[0];
  assert.equal(p.atComputer, true);
  assert.equal(p.detail, undefined);
  await assert.rejects(() => Promise.resolve().then(() => run('REMOTE_ACTIONS').answer({ cell: 's1234', prompt: 'm1', choice: 'yes' })), /computer/);
  assert.deepEqual(c.log, []);
});

test('a message is sent as typed, or held without touching the composer', async () => {
  const { ctx, run } = load();
  const c = cell();
  ctx.app.cells.push(c);
  const actions = run('REMOTE_ACTIONS');
  await actions.send({ cell: 's1234', text: ' hello ' });
  c.holdsMessage = () => true;
  await actions.send({ cell: 's1234', text: 'later' });
  assert.deepEqual(plain(c.log), [['submit', null, { text: 'hello', images: [] }], ['hold', 'later', false]]);
  await assert.rejects(() => Promise.resolve().then(() => actions.send({ cell: 's1234', text: '   ' })), /empty/);
  await assert.rejects(() => Promise.resolve().then(() => actions.send({ cell: 'nope', text: 'x' })), /no longer open/);
});

test('actions are refused while phone access is off, and unknown ones always', async () => {
  const { ctx, calls, listeners } = load();
  ctx.app.cells.push(cell());
  ctx.app.settings.remoteEnabled = false;
  await listeners['remote-call']({ payload: { id: 7, action: 'stop', args: { cell: 's1234' } } });
  ctx.app.settings.remoteEnabled = true;
  await listeners['remote-call']({ payload: { id: 8, action: 'eval', args: {} } });
  const replies = calls.filter(([cmd]) => cmd === 'remote_reply').map(([, a]) => a);
  assert.equal(replies[0].id, 7);
  assert.equal(replies[0].reply.ok, false);
  assert.match(replies[0].reply.error, /turned off/);
  assert.equal(replies[1].reply.ok, false);
  assert.equal(ctx.app.cells[0].log.length, 0);
});

test('only agents a phone may start are offered, and resume needs a listed session', async () => {
  const { run } = load();
  const snap = run('remoteSnapshot()');
  assert.deepEqual(plain(snap.agents.map(a => a.id)), ['claude', 'hermes']);
  await assert.rejects(() => Promise.resolve().then(() => run('REMOTE_ACTIONS').resume({ sessionId: 'abc' })), /List the sessions/);
  await assert.rejects(() => run('REMOTE_ACTIONS').new({ folder: '/w/hq', agent: 'cloud' }), /not available/);
});

test('the new-session picker gets the computer\'s recent folders that still exist, its order and its agent', async () => {
  const { ctx, run } = load();
  ctx.app.recent = ['/w/hq', '/w/gone', '/w/fly'];
  const result = await run('REMOTE_ACTIONS').folders();
  assert.deepEqual(plain(result), { folders: [{ path: '/w/hq', name: 'hq' }, { path: '/w/fly', name: 'fly' }], sort: 'name', agent: 'hermes' });
});

test('browse lists a folder through the backend, or says why it could not', async () => {
  const { calls, run } = load();
  const actions = run('REMOTE_ACTIONS');
  assert.equal((await actions.browse({ path: '  ' })).path, null);
  await actions.browse({ path: '/w' });
  assert.deepEqual(plain(calls.filter(([c]) => c === 'list_folders').map(([, a]) => a)), [{ path: null }, { path: '/w' }]);
  await assert.rejects(() => actions.browse({ path: '/bad' }), /could not open/);
});

test('resume refuses a session whose folder is gone', async () => {
  const { ctx, run } = load();
  ctx.sessions = [{ sessionId: 'a', cwd: '/w/gone', cwdExists: false, title: 'Old', lastPrompt: 'do it', modifiedMs: 1 }];
  const actions = run('REMOTE_ACTIONS');
  const { sessions } = await actions.sessions({});
  assert.equal(sessions[0].exists, false);
  assert.equal(sessions[0].prompt, 'do it');
  await assert.rejects(() => Promise.resolve().then(() => actions.resume({ sessionId: 'a' })), /not on your computer/);
});
