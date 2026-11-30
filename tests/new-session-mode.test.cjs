// The one mode every session runs in (SESSION_MODE), however it starts, and the live mode,
// model and effort that list_sessions and read_session report (mcpBrief).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
// Windows checkouts have CRLF line ends; the slices below match on \n.
const read = file => fs.readFileSync(path.join(__dirname, '../ui', file), 'utf8').replace(/\r\n/g, '\n');
const app = read('app.js');
const mcp = read('mcp.js');
const slice = (source, from, to) => {
  const start = source.indexOf(from);
  assert.ok(start >= 0, from);
  const end = source.indexOf(to, start);
  assert.ok(end > start, to);
  return source.slice(start, end);
};

const context = vm.createContext({});
vm.runInContext([
  slice(app, 'const SESSION_MODE =', '/** Opens a new session'),
  'function mcpState() { return "idle"; }',
  slice(mcp, 'function mcpBrief(', '\n}\n') + '\n}',
  'this.out = { SESSION_MODE, mcpBrief };',
].join('\n'), context);
const { SESSION_MODE, mcpBrief } = context.out;

test('every agent runs in one mode that never prompts', () => {
  assert.deepEqual({ ...SESSION_MODE }, { claude: 'auto', hermes: 'bypassPermissions', codex: 'bypassPermissions', cloud: 'bypassPermissions' });
});

test('no permission mode can be picked or saved any more', () => {
  assert.doesNotMatch(app, /NEW_SESSION_MODE|LAUNCH_MODES|permissionItems|modeSel|modeOwn/);
  assert.doesNotMatch(mcp, /mcpSpawnMode|MCP_MODE_RANK|a\.permission_mode/);
  assert.doesNotMatch(slice(app, 'cells: app.cells.map(c => ({', '}))'), /permissionMode/);
});

test('list_sessions and read_session report the live mode, model and effort', () => {
  const cell = { hqId: 's1', backend: 'hermes', cwd: 'C:/x', displayTitle: () => 'T', permissionMode: 'bypassPermissions', resolvedModel: 'm1', effort: 'high' };
  const info = mcpBrief(cell, {});
  assert.equal(info.permissionMode, 'bypassPermissions');
  assert.equal(info.model, 'm1');
  assert.equal(info.effort, 'high');
  assert.equal(mcpBrief({ ...cell, resolvedModel: null, modelChoice: null, effort: null }, {}).model, 'default');
});
