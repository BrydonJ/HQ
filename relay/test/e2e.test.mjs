// End to end through a local relay: HQ's own ui/phone.js on one side, a phone speaking the link
// protocol (as the Android app's Link.kt does) on the other.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { unstable_dev } from 'wrangler';

const require = createRequire(import.meta.url);
const L = require('../../ui/phonelink.js');
const phoneSource = fs.readFileSync(new URL('../../ui/phone.js', import.meta.url), 'utf8');

let worker;
before(async () => { worker = await unstable_dev('src/index.js', { experimental: { disableExperimentalWarning: true }, logLevel: 'error' }); });
after(async () => { await worker?.stop(); });

const until = async (check, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await check(); if (v) return v; await new Promise(r => setTimeout(r, 20)); }
  throw new Error('timed out');
};

test('pair a phone through the relay, then drive a session from it', async () => {
  const submitted = [];
  const cell = { hqId: 'c1', cwd: '/work/proj', backend: 'claude', pending: new Map(), held: [], missing: false, lastUserText: '', currentTool: null,
    taskItems: () => [], holdsMessage: () => false, submit: (p, r, typed) => submitted.push(typed.text), interrupt() {} };
  const ctx = vm.createContext({
    console, PhoneLink: L, URL, WebSocket, Worker: class { terminate() {} }, module: { exports: {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    app: { cells: [cell], recent: [], afk: null, settings: { phoneEnabled: true, phoneRelay: 'https://x.example', phones: [] } },
    build: { version: 't', profile: null }, AGENT_NAMES: { claude: 'Claude' }, availableBackends: () => ['claude'],
    projectKey: p => p, mcpWorking: () => false, mcpState: () => 'idle', mcpName: () => 'My session', mcpLatest: () => ['done'],
    relPath: p => p, baseName: p => p, changeSetting(k, v) { ctx.app.settings = { ...ctx.app.settings, [k]: v }; }, invoke: async () => true,
  });
  vm.runInContext(phoneSource, ctx);
  const hq = ctx.module.exports;
  const keys = await L.generate(false);
  hq.phoneLink.identity = { keys, room: L.b64u(L.random(16)), token: L.b64u(L.random(32)), pubRaw: await L.publicRaw(keys) };
  const wsBase = `ws://${worker.address}:${worker.port}`;
  ctx.phoneConnect(`${wsBase}/v1/`);
  await until(() => hq.phoneLink.status === 'on');

  // HQ shows the QR code; the phone reads it.
  const code = L.random(16);
  hq.phoneLink.pairing = { code, tries: 0, expiresMs: Date.now() + 60000 };
  const qr = L.readPairLink(L.pairLink({ relay: 'https://relay.example', room: hq.phoneLink.identity.room, hqPub: hq.phoneLink.identity.pubRaw, code, name: 'HQ' }));

  // The phone: its keys, the socket, the hello.
  const statics = await L.generate(true);
  const staticPub = await L.publicRaw(statics);
  const eph = await L.generate(false);
  const ephPub = await L.publicRaw(eph);
  const ws = new WebSocket(`${wsBase}/v1/${qr.room}/phone`);
  const inbox = [];
  ws.addEventListener('message', e => inbox.push(JSON.parse(e.data)));
  await until(() => inbox.length);
  assert.deepEqual(inbox.shift(), { hq: true });
  ws.send(JSON.stringify({ d: JSON.stringify({ t: 'hello', v: 1, id: await L.phoneId(staticPub), e: L.b64u(ephPub), pub: L.b64u(staticPub),
    pair: L.b64u(await L.pairProof(qr.code, staticPub, ephPub, qr.hqPub)) }) }));
  await until(() => inbox.length >= 2);
  const welcome = JSON.parse(inbox.shift().d);
  assert.equal(welcome.t, 'welcome');
  const hqEphRaw = L.unb64u(welcome.e, 65);
  const k = await L.sessionKeys({ ephPriv: eph.privateKey, staticPriv: statics.privateKey, peerEph: await L.importPublic(hqEphRaw),
    peerStatic: await L.importPublic(qr.hqPub), phoneEphRaw: ephPub, hqEphRaw });
  const ch = new L.Channel(k.toHq, k.toPhone);
  assert.deepEqual(await ch.open(inbox.shift().d), { t: 'ok' });
  const say = m => ch.send(m, d => ws.send(JSON.stringify({ d })));
  await say({ t: 'hi', name: 'Test phone', visible: true });

  await until(() => inbox.length);
  const board = await ch.open(inbox.shift().d);
  assert.equal(board.t, 'board');
  assert.equal(board.board.cells[0].title, 'My session');
  assert.equal(ctx.app.settings.phones[0].name, 'Test phone');

  await say({ t: 'call', id: 1, action: 'send', args: { cell: 'c1', text: 'from the phone' } });
  await until(() => submitted.length);
  assert.deepEqual(submitted, ['from the phone']);
  let reply;
  await until(async () => { while (inbox.length) { const m = await ch.open(inbox.shift().d); if (m.t === 'reply') reply = m; } return reply; });
  assert.equal(reply.reply.ok, true);

  // Removed in HQ: the relay hangs up on the phone.
  const closed = new Promise(r => ws.addEventListener('close', e => r(e.code)));
  hq.phoneRemove(ctx.app.settings.phones[0].id);
  assert.equal(await closed, 4003);
  ctx.phoneDisconnect();
});
