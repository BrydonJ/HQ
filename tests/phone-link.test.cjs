// The phone app's link (ui/phonelink.js, ui/phone.js): the crypto against the vectors the Android app
// also checks, and HQ's side of pairing, the handshake and actions as a phone would drive them.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const L = require('../ui/phonelink.js');
const V = require('./phone-link-vectors.json');

const subtle = globalThis.crypto.subtle;
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
const importPrivate = b64 => subtle.importKey('pkcs8', Buffer.from(b64, 'base64'), ECDH, true, ['deriveBits']);
const hex = b => Buffer.from(b).toString('hex');

test('the shared vectors: keys, phone id, pairing proof, session keys and sealed frames', async () => {
  const [hqStatic, phoneStatic, hqEph, phoneEph] = await Promise.all([V.hqStatic, V.phoneStatic, V.hqEph, V.phoneEph].map(importPrivate));
  const pub = async k => L.b64u(new Uint8Array(await subtle.exportKey('raw', await subtle.importKey('jwk', { ...(await subtle.exportKey('jwk', k)), d: undefined, key_ops: [] }, ECDH, true, []))));
  assert.equal(await pub(hqStatic), V.hqStaticPub);
  assert.equal(await pub(phoneStatic), V.phoneStaticPub);
  const raw = s => L.unb64u(s, 65);
  assert.equal(await L.phoneId(raw(V.phoneStaticPub)), V.phoneId);
  assert.equal(L.b64u(await L.pairProof(L.unb64u(V.code), raw(V.phoneStaticPub), raw(V.phoneEphPub), raw(V.hqStaticPub))), V.pairProof);
  const imp = async s => L.importPublic(raw(s));
  const fromPhone = await L.sessionKeys({ ephPriv: phoneEph, staticPriv: phoneStatic, peerEph: await imp(V.hqEphPub), peerStatic: await imp(V.hqStaticPub), phoneEphRaw: raw(V.phoneEphPub), hqEphRaw: raw(V.hqEphPub) });
  const fromHq = await L.sessionKeys({ ephPriv: hqEph, staticPriv: hqStatic, peerEph: await imp(V.phoneEphPub), peerStatic: await imp(V.phoneStaticPub), phoneEphRaw: raw(V.phoneEphPub), hqEphRaw: raw(V.hqEphPub) });
  for (const k of [fromPhone, fromHq]) {
    assert.equal(L.b64u(k.toHq), V.toHq);
    assert.equal(L.b64u(k.toPhone), V.toPhone);
  }
  // The phone opens HQ's frames, and sealing the same text again gives the same frame (the counter is the nonce).
  const phone = new L.Channel(fromPhone.toHq, fromPhone.toPhone);
  for (const f of V.hqFrames) assert.deepEqual(await phone.open(f.frame), JSON.parse(f.plain));
  const hq = new L.Channel(fromHq.toPhone, fromHq.toHq);
  for (const f of V.phoneFrames) assert.deepEqual(await hq.open(f.frame), JSON.parse(f.plain));
  const out = [];
  await new L.Channel(fromHq.toPhone, fromHq.toHq).send(JSON.parse(V.hqFrames[0].plain), f => out.push(f));
  assert.equal(out[0], V.hqFrames[0].frame);
});

test('a frame that is replayed, reordered or changed breaks the link', async () => {
  const key1 = L.random(32), key2 = L.random(32);
  const frames = [];
  const a = new L.Channel(key1, key2);
  await Promise.all([a.send({ n: 1 }, f => frames.push(f)), a.send({ n: 2 }, f => frames.push(f))]);
  assert.deepEqual(await new L.Channel(key2, key1).open(frames[0]), { n: 1 });

  const replay = new L.Channel(key2, key1);
  await replay.open(frames[0]);
  await assert.rejects(replay.open(frames[0]));
  await assert.rejects(replay.open(frames[1]), 'a broken link stays broken');

  await assert.rejects(new L.Channel(key2, key1).open(frames[1]), 'out of order');
  const changed = JSON.parse(frames[0]);
  changed.c = changed.c.slice(0, -2) + (changed.c.endsWith('AA') ? 'BA' : 'AA');
  await assert.rejects(new L.Channel(key2, key1).open(JSON.stringify(changed)));
});

test('the pairing link round-trips and rejects anything else', () => {
  const p = L.readPairLink(V.pairLink);
  assert.equal(p.relay, 'https://hq-relay.example.workers.dev');
  assert.equal(p.room, 'AAAAAAAAAAAAAAAAAAAAAA');
  assert.equal(L.b64u(p.hqPub), V.hqStaticPub);
  assert.equal(L.b64u(p.code), V.code);
  assert.equal(L.readPairLink(V.pairLink.replace('https:', 'http:')), null);
  assert.equal(L.readPairLink(V.pairLink.replace('/pair#', '/other#')), null);
  assert.equal(L.readPairLink('hello'), null);
  assert.equal(L.readPairLink(V.pairLink.replace(/c=[^&]+/, 'c=AAAA')), null);
});

// ---------- HQ's side, driven as a phone would ----------

const phoneSource = fs.readFileSync(path.join(__dirname, '../ui/phone.js'), 'utf8');

async function hqHarness() {
  const sent = [];
  const submitted = [];
  const cell = {
    hqId: 'c1', cwd: '/work/proj', backend: 'claude', pending: new Map(), held: [], missing: false, lastUserText: 'hello',
    currentTool: null, taskItems: () => [], holdsMessage: () => false,
    submit: (p, r, typed) => submitted.push(typed.text), interrupt() {},
  };
  const ctx = vm.createContext({
    console, PhoneLink: L, URL, module: { exports: {} }, Promise, JSON, Date, Map, Set, setTimeout, clearTimeout, setInterval, clearInterval,
    WebSocket: { OPEN: 1 },
    Worker: class { terminate() {} },
    app: { cells: [cell], recent: ['/work/proj'], afk: null, pickerSort: 'recent', settings: { phoneEnabled: true, phoneRelay: 'https://relay.example.dev', phones: [] } },
    build: { version: 't', profile: null },
    AGENT_NAMES: { claude: 'Claude' },
    availableBackends: () => ['claude'],
    projectKey: p => p.toLowerCase(),
    mcpWorking: () => false, mcpState: () => 'idle', mcpName: c => `session ${c.hqId}`, mcpLatest: () => ['the last reply'],
    relPath: p => p, baseName: p => p.split('/').pop(),
    changeSetting(k, v) { ctx.app.settings = { ...ctx.app.settings, [k]: v }; },
    invoke: () => Promise.resolve(true),
  });
  vm.runInContext(phoneSource, ctx);
  const api = ctx.module.exports;
  const keys = await L.generate(false);
  api.phoneLink.identity = { keys, room: 'ROOMROOMROOMROOMROOMRO', token: 'x', pubRaw: await L.publicRaw(keys) };
  api.phoneLink.ws = { readyState: 1, send: f => sent.push(JSON.parse(f)) };
  return { ctx, api, sent, submitted, cell };
}

/** A phone of the test's own: pairs (with the code) or reconnects, as the Android app does. */
async function phone(h, { code = null, keys = null } = {}) {
  const statics = keys || await L.generate(true);
  const staticPub = await L.publicRaw(statics);
  const eph = await L.generate(false);
  const ephPub = await L.publicRaw(eph);
  const cid = `p${Math.random().toString(36).slice(2, 8)}`;
  const deliver = d => h.api.phoneOnRelay(JSON.stringify({ from: cid, d }));
  const settle = () => new Promise(r => setTimeout(r, 30));
  const hello = { t: 'hello', v: 1, id: await L.phoneId(staticPub), e: L.b64u(ephPub) };
  if (code) Object.assign(hello, { pub: L.b64u(staticPub), pair: L.b64u(await L.pairProof(code, staticPub, ephPub, h.api.phoneLink.identity.pubRaw)) });
  h.api.phoneOnRelay(JSON.stringify({ join: cid }));
  deliver(JSON.stringify(hello));
  await settle();
  const toMe = () => h.sent.filter(f => f.to === cid).map(f => JSON.parse(f.d));
  const first = toMe()[0];
  if (first.t !== 'welcome') return { refused: first, closed: h.sent.some(f => f.close === cid) };
  const hqEphRaw = L.unb64u(first.e, 65);
  const keysNow = await L.sessionKeys({ ephPriv: eph.privateKey, staticPriv: statics.privateKey, peerEph: await L.importPublic(hqEphRaw), peerStatic: await L.importPublic(h.api.phoneLink.identity.pubRaw), phoneEphRaw: ephPub, hqEphRaw });
  const ch = new L.Channel(keysNow.toHq, keysNow.toPhone);
  let read = 1;
  const inbox = async () => {
    const out = [];
    const frames = h.sent.filter(f => f.to === cid).map(f => f.d);
    for (; read < frames.length; read++) out.push(await ch.open(frames[read]));
    return out;
  };
  const send = async m => { await ch.send(m, deliver); await settle(); };
  return { cid, statics, inbox, send, settle };
}

test('a phone pairs with the QR code, gets the board and runs an action', async () => {
  const h = await hqHarness();
  // No code shown: pairing is refused.
  const code = L.random(16);
  const early = await phone(h, { code });
  assert.equal(early.refused.why, 'expired');
  assert.ok(early.closed);

  h.api.phoneLink.pairing = { code, tries: 0, expiresMs: Date.now() + 60000 };
  const p = await phone(h, { code });
  assert.deepEqual((await p.inbox())[0], { t: 'ok' });
  await p.send({ t: 'hi', name: 'Pixel 9', visible: true });
  assert.equal(h.ctx.app.settings.phones.length, 1);
  assert.equal(h.ctx.app.settings.phones[0].name, 'Pixel 9');
  assert.equal(h.api.phoneLink.pairing, null, 'one phone per code');

  const boards = (await p.inbox()).filter(m => m.t === 'board');
  assert.equal(boards.length, 1);
  assert.equal(boards[0].board.lite, false);
  assert.deepEqual(boards[0].board.cells[0].replies, ['the last reply']);

  await p.send({ t: 'call', id: 7, action: 'send', args: { cell: 'c1', text: '  run the tests ' } });
  assert.deepEqual(h.submitted, ['run the tests']);
  const reply = (await p.inbox()).find(m => m.t === 'reply');
  assert.deepEqual(reply, { t: 'reply', id: 7, reply: { ok: true, result: { cell: 'c1' } } });

  await p.send({ t: 'call', id: 8, action: 'nope', args: {} });
  assert.equal((await p.inbox()).find(m => m.t === 'reply').reply.ok, false);

  // In the background the app gets the light board: states and prompts, no replies.
  await p.send({ t: 'visible', visible: false });
  const lite = (await p.inbox()).filter(m => m.t === 'board').pop();
  assert.equal(lite.board.lite, true);
  assert.equal(lite.board.cells[0].replies, undefined);
});

test('a paired phone reconnects without a code; an unknown or removed one is turned away', async () => {
  const h = await hqHarness();
  const code = L.random(16);
  h.api.phoneLink.pairing = { code, tries: 0, expiresMs: Date.now() + 60000 };
  const first = await phone(h, { code });
  await first.send({ t: 'hi', name: 'Pixel', visible: false });

  const again = await phone(h, { keys: first.statics });
  assert.deepEqual((await again.inbox())[0], { t: 'ok' });

  const stranger = await phone(h);
  assert.equal(stranger.refused.why, 'unknown');

  h.api.phoneRemove(h.ctx.app.settings.phones[0].id);
  assert.equal(h.ctx.app.settings.phones.length, 0);
  assert.ok(h.sent.some(f => f.close === again.cid), 'a removed phone is cut off at once');
  assert.equal((await phone(h, { keys: first.statics })).refused.why, 'unknown');
});

test('a wrong pairing proof is refused, and five end the code', async () => {
  const h = await hqHarness();
  h.api.phoneLink.pairing = { code: L.random(16), tries: 0, expiresMs: Date.now() + 60000 };
  for (let i = 0; i < 5; i++) assert.equal((await phone(h, { code: L.random(16) })).refused.why, 'code');
  assert.equal(h.api.phoneLink.pairing, null);
});

test('a phone that cannot prove its key never gets past the handshake', async () => {
  const h = await hqHarness();
  const code = L.random(16);
  h.api.phoneLink.pairing = { code, tries: 0, expiresMs: Date.now() + 60000 };
  const p = await phone(h, { code });
  // A frame sealed with some other key: HQ drops the phone and never saves it.
  const bogus = new L.Channel(L.random(32), L.random(32));
  await bogus.send({ t: 'hi', name: 'Mallory' }, d => h.api.phoneOnRelay(JSON.stringify({ from: p.cid, d })));
  await p.settle();
  assert.equal(h.ctx.app.settings.phones.length, 0);
  assert.ok(h.sent.some(f => f.close === p.cid));
});

test('relay addresses', async () => {
  const h = await hqHarness();
  const o = h.api.phoneRelayOrigin;
  assert.equal(o('hq-relay.me.workers.dev'), 'https://hq-relay.me.workers.dev');
  assert.equal(o(' https://hq-relay.me.workers.dev/some/page '), 'https://hq-relay.me.workers.dev');
  assert.equal(o('http://hq-relay.me.workers.dev'), null);
  assert.equal(o('localhost'), null);
  assert.equal(o(''), null);
});
