// The relay, run locally by Wrangler (workerd), with real WebSockets as HQ and phones.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { unstable_dev } from 'wrangler';

let worker;
let base;

before(async () => {
  worker = await unstable_dev('src/index.js', { experimental: { disableExperimentalWarning: true }, logLevel: 'error' });
  base = `ws://${worker.address}:${worker.port}`;
});
after(async () => { await worker?.stop(); });

const room = () => `room${Math.random().toString(36).slice(2)}${'x'.repeat(20)}`.slice(0, 30);
const TOKEN = 't'.repeat(43);

/** A WebSocket with a queue of what it received and how it closed. */
function open(path) {
  const ws = new WebSocket(`${base}${path}`);
  const got = [];
  const waiters = [];
  ws.closed = new Promise(resolve => ws.addEventListener('close', e => resolve({ code: e.code, reason: e.reason })));
  ws.addEventListener('message', e => {
    const v = e.data === 'pong' ? 'pong' : JSON.parse(e.data);
    const w = waiters.shift();
    if (w) w(v); else got.push(v);
  });
  ws.next = () => (got.length ? Promise.resolve(got.shift()) : new Promise(r => waiters.push(r)));
  ws.ready = new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
  return ws;
}

test('HQ and a phone meet in a room and pass frames both ways', async () => {
  const r = room();
  const hq = open(`/v1/${r}/hq?t=${TOKEN}`);
  assert.deepEqual(await hq.next(), { peers: [] });
  const phone = open(`/v1/${r}/phone`);
  assert.deepEqual(await phone.next(), { hq: true });
  const { join } = await hq.next();
  assert.equal(typeof join, 'string');

  phone.send(JSON.stringify({ d: 'hello from the phone' }));
  assert.deepEqual(await hq.next(), { from: join, d: 'hello from the phone' });
  hq.send(JSON.stringify({ to: join, d: 'hello from HQ' }));
  assert.deepEqual(await phone.next(), { d: 'hello from HQ' });

  phone.send('ping');
  assert.equal(await phone.next(), 'pong');

  // HQ hangs up on a phone it does not know.
  hq.send(JSON.stringify({ close: join }));
  assert.equal((await phone.closed).code, 4003);
  assert.deepEqual(await hq.next(), { leave: join });
  hq.close();
});

test('a room belongs to the first HQ token; a newer connection of the same HQ replaces the old', async () => {
  const r = room();
  const first = open(`/v1/${r}/hq?t=${TOKEN}`);
  await first.next();
  const thief = open(`/v1/${r}/hq?t=${'z'.repeat(43)}`);
  assert.equal((await thief.closed).code, 4001);

  const phone = open(`/v1/${r}/phone`);
  await phone.next();
  await first.next(); // join

  const second = open(`/v1/${r}/hq?t=${TOKEN}`);
  assert.equal((await second.next()).peers.length, 1);
  assert.equal((await first.closed).code, 4002);
  assert.deepEqual(await phone.next(), { hq: true });

  second.close();
  assert.deepEqual(await phone.next(), { hq: false });
  phone.close();
});

test('phones cannot use a room no HQ owns, and short tokens are refused', async () => {
  assert.equal((await open(`/v1/${room()}/phone`).closed).code, 4004);
  assert.equal((await open(`/v1/${room()}/hq?t=short`).closed).code, 4004);
});

test('the home page shows the address to paste into HQ', async () => {
  const res = await worker.fetch('/');
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(html, /Your HQ relay is running/);
  assert.equal((await worker.fetch('/v1/abc/hq')).status, 404);
  assert.equal((await (await worker.fetch('/health')).json()).hqRelay, 1);
});
