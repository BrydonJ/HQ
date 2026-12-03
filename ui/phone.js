'use strict';

// ======================================================================================
// The phone app: HQ from an Android phone, anywhere, through the user's own relay
// ======================================================================================
//
// HQ keeps one WebSocket open to a relay the user deployed to their own Cloudflare account
// (relay/, Settings > Phone). The phone app connects to the same relay, so neither side needs an
// open port, a VPN or anyone else's server. The relay only forwards frames: HQ and each phone
// encrypt everything end to end (phonelink.js), and the relay never sees a key.
//
// This side owns the cells, so it does the real work. While a phone is connected it publishes the
// board to it (checked every PHONE_TICK_MS, sent only when it changed): the full board while the app
// is on screen, a light one (states and prompts, which the app needs for its notifications) while it
// runs in the background. What a phone asks runs through the same paths the desktop uses: a message
// is sent as if typed in the cell, a prompt is answered through its own card, a new or resumed session
// opens as a cell here too. Masked prompts (passwords, codes) are never offered to the phone.
//
// Relay frames (JSON text):
//   HQ -> relay   {to: cid, d}  {close: cid}           relay -> HQ  {peers: [cid]}  {join: cid}  {leave: cid}  {from: cid, d}
// `d` is the phone link's own frame (phonelink.js). "ping" is answered "pong" by the relay itself.

const PHONE_TICK_MS = 1000;
const PHONE_PING_MS = 30000;
const PHONE_PAIR_MS = 10 * 60 * 1000;   // how long a pairing QR code works
const PHONE_PAIR_TRIES = 5;             // wrong pairing attempts that end the code
const PHONE_MAX = 10;                   // paired phones
const PHONE_REPLIES = 3;                // the latest replies of each session sent to the phone
const PHONE_REPLY_MAX = 6000;           // characters of each
const PHONE_DETAIL_MAX = 4000;          // characters of a permission's command or input
const PHONE_PLAN_MAX = 20000;
const PHONE_TEXT_MAX = 100000;          // the longest message a phone may send
const PHONE_FOLDERS = 30;
const PHONE_RESUME_LIMIT = 40;
const PHONE_AGENTS = ['claude', 'hermes', 'codex']; // the agents a phone may start (cloud needs setup at the computer)
const PHONE_DEPLOY_URL = 'https://deploy.workers.cloudflare.com/?url=https://github.com/BrydonJ/HQ/tree/main/relay';
const PHONE_APP_URL = 'https://github.com/BrydonJ/HQ#phone-app';

const phoneLink = {
  identity: null,    // { keys, room, token, pubRaw }, from IndexedDB
  identityError: '',
  ws: null,
  status: 'off',     // 'off' | 'connecting' | 'on' | 'error'
  error: '',
  retryMs: 2000,
  retryTimer: 0,
  pingTimer: 0,
  conns: new Map(),  // cid -> { cid, state: 'new' | 'confirming' | 'open', phone, channel, visible, last, queue }
  pairing: null,     // { code, expiresMs, tries, link }
  ticker: null,      // a Worker that ticks: a hidden window's own timers are slowed to once a minute
  resumable: new Map(), // sessionId -> the session info last listed to a phone, so a resume uses HQ's own record
};

const phoneClip = (text, max) => {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}\n… (cut)` : s;
};

// ---------- the relay address ----------

/** The relay's origin from what the user pasted ("hq-relay.me.workers.dev" or a full link), or null. */
function phoneRelayOrigin(text) {
  let t = String(text || '').trim();
  if (!t) return null;
  if (!/^[a-z]+:\/\//i.test(t)) t = `https://${t}`;
  try {
    const url = new URL(t);
    if (url.protocol !== 'https:' || !url.hostname.includes('.') || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

// ---------- HQ's own key, room and token ----------

function phoneDb(run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('hq-phone', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('keys', 'readwrite');
      const req = run(tx.objectStore('keys'));
      tx.oncomplete = () => { db.close(); resolve(req ? req.result : undefined); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  });
}

/** HQ's long-term key pair (private half non-extractable), its room on the relay and its relay token; made on first use. */
async function phoneIdentity() {
  if (phoneLink.identity) return phoneLink.identity;
  let rec = await phoneDb(s => s.get('identity'));
  if (!rec || !rec.keys || !rec.room || !rec.token) {
    rec = { keys: await PhoneLink.generate(false), room: PhoneLink.b64u(PhoneLink.random(16)), token: PhoneLink.b64u(PhoneLink.random(32)), createdMs: Date.now() };
    await phoneDb(s => s.put(rec, 'identity'));
  }
  phoneLink.identity = { ...rec, pubRaw: await PhoneLink.publicRaw(rec.keys) };
  return phoneLink.identity;
}

// ---------- the relay connection ----------

/** Connects to the relay or lets go of it, to match Settings; called as settings are applied. */
async function phoneApply() {
  const origin = app.settings.phoneEnabled ? phoneRelayOrigin(app.settings.phoneRelay) : null;
  const wanted = origin && `${origin.replace(/^https/, 'wss')}/v1/`;
  if (phoneLink.ws && phoneLink.ws.wanted === wanted) return;
  phoneDisconnect();
  if (!wanted) {
    phoneLink.status = 'off';
    phoneSettingsChanged();
    return;
  }
  try {
    await phoneIdentity();
  } catch (err) {
    phoneLink.identityError = `HQ could not keep its phone key: ${err && err.message || err}`;
    phoneLink.status = 'error';
    phoneLink.error = phoneLink.identityError;
    phoneSettingsChanged();
    return;
  }
  phoneConnect(wanted);
}

function phoneConnect(wanted) {
  const { room, token } = phoneLink.identity;
  let ws;
  try {
    ws = new WebSocket(`${wanted}${room}/hq?t=${encodeURIComponent(token)}`);
  } catch (err) {
    phoneLink.status = 'error';
    phoneLink.error = `That relay address does not work: ${err.message}`;
    phoneSettingsChanged();
    return;
  }
  ws.wanted = wanted;
  phoneLink.ws = ws;
  phoneLink.status = 'connecting';
  phoneSettingsChanged();
  ws.onopen = () => {
    if (ws !== phoneLink.ws) return;
    phoneLink.status = 'on';
    phoneLink.error = '';
    phoneLink.retryMs = 2000;
    clearInterval(phoneLink.pingTimer);
    phoneLink.pingTimer = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('ping'); }, PHONE_PING_MS);
    phoneSettingsChanged();
  };
  ws.onmessage = e => { if (ws === phoneLink.ws) phoneOnRelay(e.data); };
  ws.onclose = e => {
    if (ws !== phoneLink.ws) return; // replaced on purpose
    phoneDropAll();
    clearInterval(phoneLink.pingTimer);
    phoneLink.ws = null;
    phoneLink.status = 'error';
    phoneLink.error = e.code === 4001
      ? 'This relay already belongs to another copy of HQ. Use Start over below to make a new link, then pair your phone again.'
      : phoneLink.status === 'connecting' || e.code === 1006
        ? 'HQ cannot reach the relay. Check the address, and that you are online. Trying again…'
        : 'The relay closed the connection. Trying again…';
    phoneSettingsChanged();
    if (e.code === 4001) return;
    clearTimeout(phoneLink.retryTimer);
    phoneLink.retryTimer = setTimeout(() => { if (!phoneLink.ws) phoneConnect(wanted); }, phoneLink.retryMs);
    phoneLink.retryMs = Math.min(phoneLink.retryMs * 2, 60000);
  };
}

function phoneDisconnect() {
  clearTimeout(phoneLink.retryTimer);
  clearInterval(phoneLink.pingTimer);
  const ws = phoneLink.ws;
  phoneLink.ws = null;
  phoneDropAll();
  if (ws) try { ws.close(1000); } catch { /* already closed */ }
}

function phoneRelaySend(frame) {
  const ws = phoneLink.ws;
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
}

function phoneOnRelay(data) {
  if (data === 'pong') return;
  let frame;
  try {
    frame = JSON.parse(data);
  } catch {
    return;
  }
  if (Array.isArray(frame.peers)) {
    phoneDropAll();
    for (const cid of frame.peers) phoneConnFor(cid);
  } else if (typeof frame.join === 'string') {
    phoneConnFor(frame.join);
  } else if (typeof frame.leave === 'string') {
    phoneDrop(frame.leave);
  } else if (typeof frame.from === 'string' && typeof frame.d === 'string') {
    const conn = phoneConnFor(frame.from);
    conn.queue = conn.queue.then(() => phoneOnFrame(conn, frame.d)).catch(err => {
      console.warn('phone link', err);
      phoneRefuse(conn, 'broken');
    });
  }
}

function phoneConnFor(cid) {
  let conn = phoneLink.conns.get(cid);
  if (!conn) {
    conn = { cid, state: 'new', phone: null, channel: null, visible: false, last: '', queue: Promise.resolve() };
    phoneLink.conns.set(cid, conn);
  }
  return conn;
}

function phoneDrop(cid) {
  const had = phoneLink.conns.get(cid);
  phoneLink.conns.delete(cid);
  if (had && had.state === 'open') phoneSettingsChanged();
  phoneTick();
}

function phoneDropAll() {
  phoneLink.conns.clear();
  phoneTick();
}

/** Turns a phone away: says why (in the clear: there may be no keys yet), then has the relay hang up. */
function phoneRefuse(conn, why) {
  phoneRelaySend({ to: conn.cid, d: JSON.stringify({ t: 'refused', why }) });
  phoneRelaySend({ close: conn.cid });
  phoneLink.conns.delete(conn.cid);
}

function phoneSeal(conn, message) {
  return conn.channel.send(message, d => phoneRelaySend({ to: conn.cid, d }));
}

// ---------- the handshake ----------

async function phoneOnFrame(conn, d) {
  if (conn.state === 'new') {
    let hello;
    try {
      hello = JSON.parse(d);
    } catch {
      return phoneRefuse(conn, 'broken');
    }
    if (!hello || hello.t !== 'hello') return phoneRefuse(conn, 'broken');
    return phoneHello(conn, hello);
  }
  let msg;
  try {
    msg = await conn.channel.open(d);
  } catch {
    return phoneRefuse(conn, 'broken');
  }
  if (conn.state === 'confirming') {
    if (!msg || msg.t !== 'hi') return phoneRefuse(conn, 'broken');
    conn.state = 'open';
    const name = typeof msg.name === 'string' && msg.name.trim() ? msg.name.trim().slice(0, 40) : 'Phone';
    const others = (app.settings.phones || []).filter(p => p.id !== conn.phone.id);
    const known = (app.settings.phones || []).find(p => p.id === conn.phone.id);
    changeSetting('phones', [...others, { ...(known || conn.phone), name: conn.pairing ? name : (known || conn.phone).name, seenMs: Date.now() }]);
    if (conn.pairing) phoneLink.pairing = null;
    conn.visible = !!msg.visible;
    phoneSettingsChanged();
    phoneTick();
    return;
  }
  return phoneOnMessage(conn, msg);
}

async function phoneHello(conn, hello) {
  const L = PhoneLink;
  const id = phoneLink.identity;
  if (hello.v !== L.VERSION) return phoneRefuse(conn, 'version');
  let phoneEphRaw, peerEph;
  try {
    phoneEphRaw = L.unb64u(hello.e, L.PUBLIC_LEN);
    peerEph = await L.importPublic(phoneEphRaw);
  } catch {
    return phoneRefuse(conn, 'broken');
  }
  let phone;
  if (hello.pair) {
    const p = phoneLink.pairing;
    if (!p || p.expiresMs < Date.now()) return phoneRefuse(conn, 'expired');
    if ((app.settings.phones || []).length >= PHONE_MAX) return phoneRefuse(conn, 'full');
    let pub, proof;
    try {
      pub = L.unb64u(hello.pub, L.PUBLIC_LEN);
      proof = L.unb64u(hello.pair, 32);
      await L.importPublic(pub);
    } catch {
      return phoneRefuse(conn, 'broken');
    }
    if (!L.same(proof, await L.pairProof(p.code, pub, phoneEphRaw, id.pubRaw))) {
      if (++p.tries >= PHONE_PAIR_TRIES) { phoneLink.pairing = null; phoneSettingsChanged(); }
      return phoneRefuse(conn, 'code');
    }
    phoneLink.pairing = null; // one phone per code
    phone = { id: await L.phoneId(pub), name: 'Phone', pub: L.b64u(pub), createdMs: Date.now(), seenMs: Date.now() };
    conn.pairing = true;
  } else {
    phone = (app.settings.phones || []).find(p => p.id === hello.id);
    if (!phone) return phoneRefuse(conn, 'unknown');
  }
  const eph = await L.generate(false);
  const hqEphRaw = await L.publicRaw(eph);
  const keys = await L.sessionKeys({
    ephPriv: eph.privateKey, staticPriv: id.keys.privateKey,
    peerEph, peerStatic: await L.importPublic(L.unb64u(phone.pub, L.PUBLIC_LEN)), phoneEphRaw, hqEphRaw,
  });
  conn.channel = new L.Channel(keys.toPhone, keys.toHq);
  conn.phone = phone;
  conn.state = 'confirming';
  phoneRelaySend({ to: conn.cid, d: JSON.stringify({ t: 'welcome', v: L.VERSION, e: L.b64u(hqEphRaw), name: build.profile ? `HQ (${build.profile})` : 'HQ' }) });
  phoneSeal(conn, { t: 'ok' });
}

async function phoneOnMessage(conn, msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'visible') {
    conn.visible = !!msg.visible;
    phoneTick();
  } else if (msg.t === 'call') {
    const reply = await phoneRun(msg.action, msg.args);
    phoneSeal(conn, { t: 'reply', id: msg.id, reply });
    phoneTick(); // the phone sees the result at once
  } else if (msg.t === 'forget') {
    phoneRemove(conn.phone.id);
  }
}

// ---------- publishing the board ----------

/** Starts or stops the ticker to match whether any phone is connected. */
function phoneTick() {
  const open = [...phoneLink.conns.values()].some(c => c.state === 'open');
  if (open && !phoneLink.ticker) {
    try {
      phoneLink.ticker = new Worker('phone-ticker.js');
      phoneLink.ticker.onmessage = phonePublish;
    } catch {
      phoneLink.ticker = { terminate: clearInterval.bind(null, setInterval(phonePublish, PHONE_TICK_MS)) };
    }
  } else if (!open && phoneLink.ticker) {
    phoneLink.ticker.terminate();
    phoneLink.ticker = null;
  }
  if (open) phonePublish();
}

function phonePublish() {
  const conns = [...phoneLink.conns.values()].filter(c => c.state === 'open');
  if (!conns.length) return;
  const json = {};
  const board = full => {
    const key = full ? 'full' : 'lite';
    if (json[key] == null) {
      try {
        json[key] = JSON.stringify(phoneSnapshot(full));
      } catch (err) {
        console.warn('phone snapshot failed', err);
        json[key] = '';
      }
    }
    return json[key];
  };
  for (const conn of conns) {
    const text = board(conn.visible);
    if (!text || text === conn.last) continue;
    conn.last = text;
    phoneSeal(conn, { t: 'board', board: JSON.parse(text) });
  }
}

function phoneSnapshot(full) {
  const folders = [];
  const seen = new Set();
  for (const path of [...app.cells.map(c => c.cwd), ...app.recent]) {
    if (!path || seen.has(projectKey(path))) continue;
    seen.add(projectKey(path));
    folders.push(path);
  }
  return {
    version: build.version,
    lite: !full,
    agents: availableBackends().filter(a => PHONE_AGENTS.includes(a)).map(a => ({ id: a, name: AGENT_NAMES[a] || a })),
    folders: full ? folders.slice(0, PHONE_FOLDERS) : [],
    afk: !!app.afk,
    cells: app.cells.map(c => phoneCell(c, full)),
  };
}

function phoneCell(cell, full) {
  const working = mcpWorking(cell);
  const prompts = [...cell.pending].map(([id, card]) => phonePrompt(cell, id, card));
  const base = {
    id: cell.hqId,
    title: mcpName(cell),
    folder: cell.cwd,
    agent: cell.backend,
    agentName: AGENT_NAMES[cell.backend] || cell.backend,
    state: mcpState(cell),
    working,
    held: cell.held ? cell.held.length : 0,
    missing: !!cell.missing,
  };
  // The light board keeps what the app's notifications need: who waits, on what, and who finished.
  if (!full) return { ...base, prompts: prompts.map(p => ({ id: p.id, kind: p.kind, title: p.title })) };
  return {
    ...base,
    tool: working && cell.currentTool ? cell.currentTool.name : null,
    toolSummary: working && cell.currentTool ? phoneClip(cell.currentTool.summary || '', 200) : null,
    tasks: cell.taskItems().filter(t => t && t.subject).slice(0, 30).map(t => ({ task: String(t.subject), status: t.status || 'pending' })),
    lastMessage: cell.lastUserText ? phoneClip(cell.lastUserText, 1000) : null,
    replies: mcpLatest(cell, PHONE_REPLIES).map(r => phoneClip(r, PHONE_REPLY_MAX)),
    prompts,
  };
}

/** What a prompt card asks, in a form the phone can draw and answer. */
function phonePrompt(cell, id, card) {
  const kind = card.dataset.kind || 'permission';
  if (card.phone) return { id, kind, ...card.phone.describe() };
  if (kind === 'masked') return { id, kind, title: card.afkReq?.display_name || 'A masked prompt', atComputer: true };
  const req = card.afkReq;
  if (!req) return { id, kind, title: 'A prompt waits in this session', atComputer: true };
  const input = req.input || {};
  if (kind === 'question') {
    const questions = (Array.isArray(input.questions) ? input.questions : []).map(q => ({
      question: String(q.question || ''),
      header: q.header ? String(q.header) : null,
      multi: !!q.multiSelect,
      options: (Array.isArray(q.options) ? q.options : []).map(o => ({ label: String(o.label || ''), description: o.description ? String(o.description) : null })),
    }));
    return { id, kind, title: 'Question', questions };
  }
  if (kind === 'plan') return { id, kind, title: 'Plan ready: start coding?', detail: phoneClip(input.plan || '', PHONE_PLAN_MAX), markdown: true };
  const name = req.display_name || req.tool_name || 'this tool';
  const path = input.file_path ? relPath(input.file_path, cell.cwd) : '';
  let detail = input.command ? String(input.command) : path;
  if (!detail) detail = JSON.stringify(input, null, 2);
  return {
    id, kind,
    title: `Allow ${name}?`,
    description: req.description ? phoneClip(req.description, 500) : null,
    reason: req.decision_reason ? phoneClip(req.decision_reason, 500) : null,
    detail: phoneClip(detail, PHONE_DETAIL_MAX),
  };
}

// ---------- actions ----------

class PhoneError extends Error {}
const phoneFail = text => { throw new PhoneError(text); };

function phoneCellFor(id) {
  const cell = app.cells.find(c => c.hqId === id);
  if (!cell) phoneFail('That session is no longer open in HQ.');
  return cell;
}

function phoneText(v, name) {
  if (typeof v !== 'string' || !v.trim()) phoneFail(`${name} is empty.`);
  if (v.length > PHONE_TEXT_MAX) phoneFail(`${name} is too long.`);
  return v.trim();
}

/** Sends a message as if typed in the cell, without touching what is in its composer here. */
function phoneSend(cell, text) {
  if (cell.missing) phoneFail('This session\'s folder is missing, so it cannot run.');
  if (cell.holdsMessage()) cell.holdMessage(text, [], false);
  else cell.submit(null, '', { text, images: [] });
}

const PHONE_ACTIONS = {
  send(a) {
    const cell = phoneCellFor(a.cell);
    phoneSend(cell, phoneText(a.text, 'The message'));
    return { cell: cell.hqId };
  },

  stop(a) {
    const cell = phoneCellFor(a.cell);
    if (!mcpWorking(cell) && !cell.pending.size) return { cell: cell.hqId, note: 'It was not working.' };
    cell.interrupt();
    return { cell: cell.hqId };
  },

  answer(a) {
    const cell = phoneCellFor(a.cell);
    const card = cell.pending.get(a.prompt);
    if (!card) phoneFail('That prompt was already answered, or it was withdrawn.');
    if (card.phone) {
      card.phone.answer(a);
      return { cell: cell.hqId };
    }
    const kind = card.dataset.kind;
    const req = card.afkReq;
    if (kind === 'masked' || !req) phoneFail('Answer this one on your computer.');
    const message = typeof a.message === 'string' ? a.message.trim().slice(0, 4000) : '';
    if (kind === 'question') {
      if (a.choice === 'skip') {
        cell.answer(a.prompt, { behavior: 'deny', message: 'The user declined to answer.' });
        return { cell: cell.hqId };
      }
      const input = req.input || {};
      const given = a.answers && typeof a.answers === 'object' ? a.answers : {};
      const answers = {};
      for (const q of Array.isArray(input.questions) ? input.questions : []) {
        const v = given[q.question];
        answers[q.question] = typeof v === 'string' ? v.slice(0, 4000) : Array.isArray(v) ? v.filter(x => typeof x === 'string').join(', ').slice(0, 4000) : '';
      }
      cell.answer(a.prompt, { behavior: 'allow', updatedInput: { ...input, answers } });
      return { cell: cell.hqId };
    }
    if (a.choice === 'yes') {
      if (!card.notifyAnswers) phoneFail('Answer this one on your computer.');
      card.notifyAnswers.approve();
    } else if (a.choice === 'no') {
      const fallback = kind === 'plan' ? 'The user wants to keep planning.' : 'The user denied this tool use.';
      cell.answer(a.prompt, { behavior: 'deny', message: message || fallback });
    } else {
      phoneFail('Choose yes or no.');
    }
    return { cell: cell.hqId };
  },

  async new(a) {
    const folder = phoneText(a.folder, 'The folder');
    const agent = typeof a.agent === 'string' ? a.agent : 'claude';
    if (!PHONE_AGENTS.includes(agent) || !availableBackends().includes(agent)) phoneFail(`${AGENT_NAMES[agent] || agent} is not available in this HQ.`);
    if (!(await invoke('folder_exists', { path: folder }).catch(() => false))) phoneFail(`That folder does not exist on your computer: ${folder}`);
    const prompt = typeof a.prompt === 'string' ? a.prompt.trim() : '';
    if (prompt.length > PHONE_TEXT_MAX) phoneFail('The message is too long.');
    rememberFolder(folder);
    const cell = addNewCell({ cwd: folder, backend: agent }, { background: true });
    if (prompt) phoneSend(cell, prompt);
    return { cell: cell.hqId };
  },

  /** The computer's new-session picker: its recent folders that still exist, its order and its agent. */
  async folders() {
    const exists = await Promise.all(app.recent.map(p => invoke('folder_exists', { path: p }).catch(() => false)));
    return {
      folders: app.recent.filter((_, i) => exists[i]).slice(0, PHONE_FOLDERS).map(path => ({ path, name: baseName(path) || path })),
      sort: app.pickerSort === 'name' ? 'name' : 'recent',
      agent: pickerBackend(),
    };
  },

  /** One folder's subfolders, or home and the drives: the phone's stand-in for the computer's Browse dialog. */
  async browse(a) {
    const path = typeof a.path === 'string' && a.path.trim() ? a.path.trim() : null;
    try {
      return await invoke('list_folders', { path });
    } catch (err) {
      phoneFail(String(err));
    }
  },

  async sessions(a) {
    const folder = typeof a.folder === 'string' && a.folder.trim() ? a.folder.trim() : null;
    const lists = [invoke('list_sessions', { limit: PHONE_RESUME_LIMIT, cwd: folder, agents: false }).catch(() => [])];
    const others = otherSessions(folder);
    if (others) lists.push(others.list.catch(() => []));
    const all = (await Promise.all(lists)).flat().filter(s => s && s.sessionId)
      .sort((x, y) => (y.modifiedMs || 0) - (x.modifiedMs || 0)).slice(0, PHONE_RESUME_LIMIT);
    phoneLink.resumable = new Map(all.map(s => [s.sessionId, s]));
    return {
      sessions: all.map(s => ({
        sessionId: s.sessionId,
        agent: s.backend || 'claude',
        agentName: AGENT_NAMES[s.backend || 'claude'] || s.backend,
        folder: s.cwd,
        title: phoneClip(s.title || s.lastPrompt || '(no prompt)', 200),
        prompt: s.title && s.lastPrompt ? phoneClip(s.lastPrompt, 200) : '',
        lastFolder: s.lastCwd || '',
        modifiedMs: s.modifiedMs || 0,
        exists: s.cwdExists !== false,
        active: Date.now() - (s.modifiedMs || 0) < RECENTLY_ACTIVE_MS,
        open: app.cells.some(c => c.sessionId === s.sessionId),
      })),
    };
  },

  resume(a) {
    const info = phoneLink.resumable.get(a.sessionId);
    if (!info) phoneFail('List the sessions again, then pick one.');
    const open = app.cells.find(c => c.sessionId === info.sessionId);
    if (open) return { cell: open.hqId, note: 'It was already open.' };
    if (info.cwdExists === false) phoneFail(`Its folder is not on your computer any more: ${info.cwd}`);
    rememberFolder(info.cwd);
    const cell = addNewCell({ cwd: info.cwd, sessionId: info.sessionId, title: info.title || info.lastPrompt || '', backend: info.backend }, { restore: true, background: true });
    if (Date.now() - (info.modifiedMs || 0) < RECENTLY_ACTIVE_MS) {
      cell.resumeWarning = `This session changed ${timeAgo(info.modifiedMs)}. If it is still open in VS Code or a terminal, close it there before you send a message here.`;
    }
    return { cell: cell.hqId };
  },
};

/** Runs one action a phone asked for; never throws, the reply says what went wrong. */
async function phoneRun(action, args) {
  try {
    if (!app.settings.phoneEnabled) phoneFail('The phone app is turned off in HQ\'s settings.');
    const handler = Object.prototype.hasOwnProperty.call(PHONE_ACTIONS, action) ? PHONE_ACTIONS[action] : null;
    if (!handler) phoneFail('HQ does not know that action.');
    return { ok: true, result: await handler(args && typeof args === 'object' ? args : {}) };
  } catch (err) {
    if (!(err instanceof PhoneError)) console.error('phone action failed', action, err);
    return { ok: false, error: err instanceof PhoneError ? err.message : `HQ hit an error: ${err && err.message || err}` };
  }
}

// ---------- pairing and unpairing ----------

async function phoneStartPairing() {
  const id = await phoneIdentity();
  const code = PhoneLink.random(PhoneLink.CODE_LEN);
  phoneLink.pairing = {
    code, tries: 0, expiresMs: Date.now() + PHONE_PAIR_MS,
    link: PhoneLink.pairLink({ relay: phoneRelayOrigin(app.settings.phoneRelay), room: id.room, hqPub: id.pubRaw, code, name: build.profile ? `HQ (${build.profile})` : 'HQ' }),
  };
  phoneSettingsChanged();
}

/** Forgets a phone (or all, for null): it loses access at once, open connections included. */
function phoneRemove(id) {
  changeSetting('phones', id ? (app.settings.phones || []).filter(p => p.id !== id) : []);
  for (const conn of [...phoneLink.conns.values()]) {
    if (conn.phone && (!id || conn.phone.id === id)) phoneRefuse(conn, 'unknown');
  }
  phoneTick();
  phoneSettingsChanged();
}

/** A new key, room and token: every phone has to pair again. For a relay that another copy of HQ took over. */
async function phoneStartOver() {
  phoneDisconnect();
  phoneLink.identity = null;
  phoneLink.pairing = null;
  try {
    await phoneDb(s => s.delete('identity'));
  } catch (err) {
    console.warn('phone key reset', err);
  }
  changeSetting('phones', []);
  phoneLink.ws = null;
  await phoneApply();
}

// ---------- Settings > Phone ----------

function phoneSettingsChanged() {
  if (typeof settingsPanel !== 'undefined' && !settingsPanel.classList.contains('hidden') && settingsTab === 'phone') renderSettings();
}

/** The rows of Settings > Phone. */
function phoneSettingsRows(row, toggle) {
  const on = app.settings.phoneEnabled;
  const rows = [
    h('div', { class: 'settings-section', text: 'Phone app' }),
    row('Use HQ from your phone', 'With the HQ app on an Android phone you can see your sessions from anywhere, answer questions and approvals, send messages, and start or resume sessions, and you get a notification when a session needs you or finishes. HQ has to be open on this computer.',
      toggle(on, v => { changeSetting('phoneEnabled', v); phoneApply(); })),
  ];
  if (!on) return rows;

  rows.push(h('div', { class: 'settings-section', text: '1. Your relay' }));
  rows.push(row('Make your free relay', 'HQ and your phone meet at a small relay in your own free Cloudflare account, so nothing runs on anyone else\'s server and you need no VPN. It takes about two minutes: press the button, sign in or sign up to Cloudflare (free, no card), connect your GitHub account when it asks (Cloudflare keeps the relay\'s code there) and press Deploy. The relay only passes messages along: HQ and your phone encrypt everything, so it cannot read them.',
    h('button', { class: 'btn', text: 'Make my relay', onclick: () => invoke('open_url', { url: PHONE_DEPLOY_URL }).catch(() => {}) })));
  const relay = h('input', { type: 'text', placeholder: 'hq-relay.yourname.workers.dev', value: app.settings.phoneRelay || '', spellcheck: 'false', class: 'phone-relay' });
  const save = () => {
    const origin = phoneRelayOrigin(relay.value);
    if (relay.value.trim() && !origin) {
      phoneLink.status = 'error';
      phoneLink.error = 'That is not a relay address. It looks like hq-relay.yourname.workers.dev, and the relay\'s own page shows it.';
      renderSettings();
      return;
    }
    changeSetting('phoneRelay', origin || '');
    phoneApply();
  };
  relay.addEventListener('change', save);
  relay.addEventListener('keydown', e => { if (e.key === 'Enter') relay.blur(); });
  rows.push(row('Relay address', 'When the deploy is done, open your relay\'s address: its page shows the address to copy. Paste it here.', relay));
  const status = phoneLink.status === 'on' ? 'Connected to your relay.'
    : phoneLink.status === 'connecting' ? 'Connecting…'
      : phoneLink.status === 'error' ? phoneLink.error
        : app.settings.phoneRelay ? 'Not connected.' : 'Paste your relay\'s address above.';
  rows.push(row('Status', status, null));
  if (phoneLink.status !== 'on') return rows;

  rows.push(h('div', { class: 'settings-section', text: '2. Your phone' }));
  const phones = app.settings.phones || [];
  const p = phoneLink.pairing && phoneLink.pairing.expiresMs > Date.now() ? phoneLink.pairing : null;
  if (p) {
    rows.push(h('div', { class: 'setting column' },
      h('div', { class: 'setting-main' }, h('span', { class: 'name', text: 'Scan this with the HQ app' }),
        h('span', { class: 'desc', text: `Open the HQ app on your phone and press Scan. The code works once, until ${new Date(p.expiresMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. Keep it to yourself: whoever scans it gets access to HQ.` })),
      h('div', { class: 'phone-qr' }, phoneQr(p.link)),
      h('button', { class: 'link-btn', text: 'Hide the code', onclick: () => { phoneLink.pairing = null; renderSettings(); } })));
  } else {
    rows.push(row(phones.length ? 'Pair another phone' : 'Pair your phone',
      `Install the HQ app on your Android phone (see ${PHONE_APP_URL.replace('https://', '')}), open it, then show the code here and scan it.`,
      h('button', { class: 'btn primary', text: 'Show pairing code', onclick: () => phoneStartPairing().catch(err => console.warn('pairing', err)) })));
  }
  rows.push(row('Keep the app running', 'Notifications come while the HQ app keeps running on your phone: it shows a small "Connected to HQ" notification for that. Swiping the app away from recent apps is fine; pressing Disconnect in that notification stops the alerts.', null));
  if (phones.length) {
    const live = new Set([...phoneLink.conns.values()].filter(c => c.state === 'open').map(c => c.phone.id));
    rows.push(h('div', { class: 'setting column' },
      h('div', { class: 'setting-main' }, h('span', { class: 'name', text: 'Paired phones' }),
        h('span', { class: 'desc', text: 'Remove a phone you lost or no longer use: it loses access at once.' })),
      h('div', { class: 'phone-devices' }, phones.map(d => h('div', { class: 'phone-device' },
        h('span', { class: 'name', text: d.name }),
        h('span', { class: 'desc', text: live.has(d.id) ? 'Connected now' : `Paired ${shortDateTime(d.createdMs)} · last seen ${timeAgo(d.seenMs)}` }),
        h('button', { class: 'btn', text: 'Remove', onclick: () => phoneRemove(d.id) })))),
      phones.length > 1 ? h('button', { class: 'link-btn', text: 'Remove all', onclick: () => phoneRemove(null) }) : null));
  }
  rows.push(row('Start over', 'Makes a new link: every phone has to pair again. Use it if you think someone else paired, or the relay says it belongs to another HQ.',
    h('button', { class: 'btn', text: 'Start over', onclick: () => phoneStartOver().catch(err => console.warn('phone reset', err)) })));
  return rows;
}

/** The pairing link as a QR code, black on white whatever the theme, so any camera reads it. */
function phoneQr(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const scale = 5;
  const quiet = 4;
  const canvas = h('canvas', { width: String((n + quiet * 2) * scale), height: String((n + quiet * 2) * scale), 'aria-label': 'Pairing code' });
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000000';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
  return canvas;
}

if (typeof module !== 'undefined') module.exports = { phoneRelayOrigin, phoneOnRelay, phoneLink, phoneRun, phoneSnapshot, phoneRemove, PHONE_ACTIONS, PhoneError };
