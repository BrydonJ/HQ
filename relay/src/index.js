// The relay between HQ and its phone app.
//
// Each person deploys their own copy to their own Cloudflare account (free plan), so nobody hosts a
// relay for anyone else. HQ and the phone both connect out to it, which is why neither needs an open
// port or a VPN. It only passes frames along: HQ and the phone encrypt everything end to end
// (ui/phonelink.js in HQ, Link.kt in the app), so the relay never sees a key or a word of a session.
//
// One Durable Object per HQ ("room", named by a random id HQ makes), using the WebSocket
// Hibernation API: while nothing is said the object sleeps and costs nothing, and the keep-alive
// "ping" is answered by Cloudflare itself without waking it.
//
//   wss://<relay>/v1/<room>/hq?t=<token>   HQ. The first token a room sees owns it.
//   wss://<relay>/v1/<room>/phone          a phone. Only to a room some HQ owns.
//
// Frames are JSON text:
//   HQ -> relay     {to: cid, d}    {close: cid}
//   relay -> HQ     {peers: [cid]}  {join: cid}  {leave: cid}  {from: cid, d}
//   phone <-> relay {d}             relay -> phone {hq: true|false}
// `d` is opaque to the relay.

import { DurableObject } from 'cloudflare:workers';

const MAX_PHONES = 10;              // connections per room at once
const MAX_FRAME = 4 * 1024 * 1024;  // characters of one frame
const SOCKET = /^\/v1\/([A-Za-z0-9_-]{22,64})\/(hq|phone)$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const socket = url.pathname.match(SOCKET);
    if (socket) {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('This address takes a WebSocket.', { status: 426 });
      return env.ROOMS.get(env.ROOMS.idFromName(socket[1])).fetch(request);
    }
    if (url.pathname === '/') return page(homePage(url.origin));
    if (url.pathname === '/pair') return page(pairPage());
    if (url.pathname === '/health') return Response.json({ hqRelay: 1 });
    return new Response('Not found', { status: 404 });
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    const url = new URL(request.url);
    const role = url.pathname.endsWith('/hq') ? 'hq' : 'phone';
    const owner = await this.ctx.storage.get('owner');
    if (role === 'hq') {
      const token = url.searchParams.get('t') || '';
      if (token.length < 32 || token.length > 200) return refuse(4004, 'Bad request');
      const hash = await sha256(token);
      if (owner && owner !== hash) return refuse(4001, 'This room belongs to another HQ');
      if (!owner) await this.ctx.storage.put('owner', hash);
      for (const old of this.ctx.getWebSockets('hq')) close(old, 4002, 'Replaced by a newer connection');
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, ['hq']);
      server.send(JSON.stringify({ peers: this.phones().map(cidOf) }));
      for (const p of this.phones()) send(p, { hq: true });
      return new Response(null, { status: 101, webSocket: client });
    }
    if (!owner) return refuse(4004, 'No HQ uses this room');
    if (this.phones().length >= MAX_PHONES) return refuse(4005, 'Too many phones');
    const cid = randomId();
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, ['phone', `cid:${cid}`]);
    server.serializeAttachment({ cid });
    const hq = this.hq();
    send(server, { hq: !!hq });
    if (hq) send(hq, { join: cid });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') return;
    if (message.length > MAX_FRAME) return close(ws, 1009, 'Frame too big');
    let frame;
    try {
      frame = JSON.parse(message);
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;
    if (this.ctx.getTags(ws).includes('hq')) {
      if (typeof frame.to === 'string' && typeof frame.d === 'string') {
        const phone = this.phone(frame.to);
        if (phone) send(phone, { d: frame.d });
      } else if (typeof frame.close === 'string') {
        const phone = this.phone(frame.close);
        if (phone) close(phone, 4003, 'Not paired');
      }
    } else if (typeof frame.d === 'string') {
      const hq = this.hq();
      if (hq) send(hq, { from: cidOf(ws), d: frame.d });
    }
  }

  async webSocketClose(ws, code, reason) {
    this.gone(ws);
    close(ws, code === 1005 || code === 1006 ? 1000 : code, reason);
  }

  async webSocketError(ws) {
    this.gone(ws);
  }

  gone(ws) {
    if (this.ctx.getTags(ws).includes('hq')) {
      if (!this.hq(ws)) for (const p of this.phones()) send(p, { hq: false });
    } else {
      const hq = this.hq();
      if (hq) send(hq, { leave: cidOf(ws) });
    }
  }

  /** The open HQ connection, other than `except`. */
  hq(except = null) {
    return this.ctx.getWebSockets('hq').find(w => w !== except && w.readyState === WebSocket.OPEN) || null;
  }

  phones() {
    return this.ctx.getWebSockets('phone').filter(w => w.readyState === WebSocket.OPEN);
  }

  phone(cid) {
    return this.ctx.getWebSockets(`cid:${cid}`).find(w => w.readyState === WebSocket.OPEN) || null;
  }
}

/** Accepts the WebSocket only to close it with a code, which a browser sees (an HTTP error it does not). */
function refuse(code, reason) {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

function send(ws, frame) {
  try {
    ws.send(JSON.stringify(frame));
  } catch {
    // closing already
  }
}

function close(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch {
    // closed already
  }
}

function cidOf(ws) {
  const a = ws.deserializeAttachment();
  return a && a.cid;
}

function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_');
}

async function sha256(text) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...digest].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ---------- the two pages a person may open ----------

function page(body) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>HQ relay</title><style>
body{font:16px/1.5 system-ui,sans-serif;background:#181818;color:#e8e8e8;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{max-width:34rem;padding:2rem}h1{font-size:1.4rem}code{display:block;font-size:1.1rem;padding:.8rem 1rem;background:#2a2a2a;border-radius:6px;word-break:break-all;user-select:all}
button{margin-top:.8rem;font:inherit;padding:.5rem 1.2rem;border:0;border-radius:6px;background:#d97757;color:#fff;cursor:pointer}p.small{color:#999;font-size:.9rem}
</style></head><body><main>${body}</main></body></html>`, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store' },
  });
}

function homePage(origin) {
  const shown = origin.replace(/^https:\/\//, '');
  return `<h1>Your HQ relay is running</h1>
<p>Copy this address, then paste it in HQ on your computer: Settings &gt; Phone &gt; Relay address.</p>
<code id="addr">${shown}</code>
<button onclick="navigator.clipboard.writeText(document.getElementById('addr').textContent).then(()=>{this.textContent='Copied'})">Copy</button>
<p class="small">This relay only passes messages between your HQ and your phone. They are encrypted end to end, so the relay cannot read them. It runs on Cloudflare's free plan.</p>`;
}

function pairPage() {
  return `<h1>This is an HQ pairing code</h1>
<p>Open the HQ app on your phone and scan the code from there, using its Scan button.</p>`;
}
