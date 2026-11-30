'use strict';

// ======================================================================================
// Phone access: the board on a phone, over Tailscale
// ======================================================================================
//
// remote.rs serves the phone page (phone/) on this computer's Tailscale address and pairs phones.
// This side owns the cells, so it does the real work: it publishes a snapshot of the board while
// phone access is on (remote_publish, checked every REMOTE_TICK_MS and sent only when it changed),
// and carries out what a phone asks (`remote-call`, answered with remote_reply) through the same
// paths the desktop uses: a message is sent as if typed in the cell, a prompt is answered through
// its own card, a new or resumed session opens as a cell here too.
//
// Hermes' masked prompts (passwords, codes) are never offered to the phone: they stay at the computer.

const REMOTE_DEFAULT_PORT = 8765; // remote.rs DEFAULT_PORT
const REMOTE_TICK_MS = 1000;
const REMOTE_REPLIES = 3;            // the latest replies of each session sent to the phone
const REMOTE_REPLY_MAX = 6000;       // characters of each
const REMOTE_DETAIL_MAX = 4000;      // characters of a permission's command or input
const REMOTE_PLAN_MAX = 20000;
const REMOTE_TEXT_MAX = 100000;      // the longest message a phone may send
const REMOTE_FOLDERS = 30;
const REMOTE_RESUME_LIMIT = 40;
const REMOTE_AGENTS = ['claude', 'hermes', 'codex']; // the agents a phone may start (cloud needs setup at the computer)

const phoneAccess = {
  status: null,      // remote_status's answer: { enabled, port, url, error, devices, pairing, connected }
  timer: 0,
  last: '',          // the snapshot last published
  resumable: new Map(), // sessionId -> the session info last listed to a phone, so a resume uses HQ's own record
};

const remoteClip = (text, max) => {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}\n… (cut)` : s;
};

/** Turns phone access on or off to match Settings; called as settings are applied. */
async function remoteApply() {
  const { remoteEnabled: enabled, remotePort: port } = app.settings;
  try {
    phoneAccess.status = await invoke('remote_configure', { enabled, port });
  } catch (err) {
    console.warn('phone access', err);
  }
  clearInterval(phoneAccess.timer);
  phoneAccess.timer = 0;
  phoneAccess.last = '';
  if (enabled) {
    phoneAccess.timer = setInterval(remotePublish, REMOTE_TICK_MS);
    remotePublish();
  }
}

function remotePublish() {
  let json;
  try {
    json = JSON.stringify(remoteSnapshot());
  } catch (err) {
    console.warn('phone snapshot failed', err);
    return;
  }
  if (json === phoneAccess.last) return;
  phoneAccess.last = json;
  invoke('remote_publish', { json }).catch(() => {});
}

// ---------- the snapshot ----------

function remoteSnapshot() {
  const folders = [];
  const seen = new Set();
  for (const path of [...app.cells.map(c => c.cwd), ...app.recent]) {
    if (!path || seen.has(projectKey(path))) continue;
    seen.add(projectKey(path));
    folders.push(path);
  }
  return {
    version: build.version,
    agents: availableBackends().filter(a => REMOTE_AGENTS.includes(a)).map(a => ({ id: a, name: AGENT_NAMES[a] || a })),
    folders: folders.slice(0, REMOTE_FOLDERS),
    afk: !!app.afk,
    cells: app.cells.map(remoteCell),
  };
}

function remoteCell(cell) {
  const working = mcpWorking(cell);
  const replies = mcpLatest(cell, REMOTE_REPLIES).map(r => remoteClip(r, REMOTE_REPLY_MAX));
  return {
    id: cell.hqId,
    title: mcpName(cell),
    folder: cell.cwd,
    agent: cell.backend,
    agentName: AGENT_NAMES[cell.backend] || cell.backend,
    state: mcpState(cell),
    working,
    tool: working && cell.currentTool ? cell.currentTool.name : null,
    toolSummary: working && cell.currentTool ? remoteClip(cell.currentTool.summary || '', 200) : null,
    tasks: cell.taskItems().filter(t => t && t.subject).slice(0, 30).map(t => ({ task: String(t.subject), status: t.status || 'pending' })),
    lastMessage: cell.lastUserText ? remoteClip(cell.lastUserText, 1000) : null,
    replies,
    held: cell.held ? cell.held.length : 0,
    missing: !!cell.missing,
    prompts: [...cell.pending].map(([id, card]) => remotePrompt(cell, id, card)),
  };
}

/** What a prompt card asks, in a form the phone can draw and answer. */
function remotePrompt(cell, id, card) {
  const kind = card.dataset.kind || 'permission';
  if (card.remote) return { id, kind, ...card.remote.describe() };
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
  if (kind === 'plan') return { id, kind, title: 'Plan ready: start coding?', detail: remoteClip(input.plan || '', REMOTE_PLAN_MAX), markdown: true };
  const name = req.display_name || req.tool_name || 'this tool';
  const path = input.file_path ? relPath(input.file_path, cell.cwd) : '';
  let detail = input.command ? String(input.command) : path;
  if (!detail) detail = JSON.stringify(input, null, 2);
  return {
    id, kind,
    title: `Allow ${name}?`,
    description: req.description ? remoteClip(req.description, 500) : null,
    reason: req.decision_reason ? remoteClip(req.decision_reason, 500) : null,
    detail: remoteClip(detail, REMOTE_DETAIL_MAX),
  };
}

// ---------- actions ----------

class RemoteError extends Error {}
const remoteFail = text => { throw new RemoteError(text); };

function remoteCellFor(id) {
  const cell = app.cells.find(c => c.hqId === id);
  if (!cell) remoteFail('That session is no longer open in HQ.');
  return cell;
}

function remoteText(v, name) {
  if (typeof v !== 'string' || !v.trim()) remoteFail(`${name} is empty.`);
  if (v.length > REMOTE_TEXT_MAX) remoteFail(`${name} is too long.`);
  return v.trim();
}

/** Sends a message as if typed in the cell, without touching what is in its composer here. */
function remoteSend(cell, text) {
  if (cell.missing) remoteFail('This session\'s folder is missing, so it cannot run.');
  if (cell.holdsMessage()) cell.holdMessage(text, [], false);
  else cell.submit(null, '', { text, images: [] });
}

const REMOTE_ACTIONS = {
  send(a) {
    const cell = remoteCellFor(a.cell);
    remoteSend(cell, remoteText(a.text, 'The message'));
    return { cell: cell.hqId };
  },

  stop(a) {
    const cell = remoteCellFor(a.cell);
    if (!mcpWorking(cell) && !cell.pending.size) return { cell: cell.hqId, note: 'It was not working.' };
    cell.interrupt();
    return { cell: cell.hqId };
  },

  answer(a) {
    const cell = remoteCellFor(a.cell);
    const card = cell.pending.get(a.prompt);
    if (!card) remoteFail('That prompt was already answered, or it was withdrawn.');
    if (card.remote) {
      card.remote.answer(a);
      return { cell: cell.hqId };
    }
    const kind = card.dataset.kind;
    const req = card.afkReq;
    if (kind === 'masked' || !req) remoteFail('Answer this one on your computer.');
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
      if (!card.notifyAnswers) remoteFail('Answer this one on your computer.');
      card.notifyAnswers.approve();
    } else if (a.choice === 'no') {
      const fallback = kind === 'plan' ? 'The user wants to keep planning.' : 'The user denied this tool use.';
      cell.answer(a.prompt, { behavior: 'deny', message: message || fallback });
    } else {
      remoteFail('Choose yes or no.');
    }
    return { cell: cell.hqId };
  },

  async new(a) {
    const folder = remoteText(a.folder, 'The folder');
    const agent = typeof a.agent === 'string' ? a.agent : 'claude';
    if (!REMOTE_AGENTS.includes(agent) || !availableBackends().includes(agent)) remoteFail(`${AGENT_NAMES[agent] || agent} is not available in this HQ.`);
    if (!(await invoke('folder_exists', { path: folder }).catch(() => false))) remoteFail(`That folder does not exist on your computer: ${folder}`);
    const prompt = typeof a.prompt === 'string' ? a.prompt.trim() : '';
    if (prompt.length > REMOTE_TEXT_MAX) remoteFail('The message is too long.');
    rememberFolder(folder);
    const cell = addNewCell({ cwd: folder, backend: agent }, { background: true });
    if (prompt) remoteSend(cell, prompt);
    return { cell: cell.hqId };
  },

  /** The computer's new-session picker: its recent folders that still exist, its order and its agent. */
  async folders() {
    const exists = await Promise.all(app.recent.map(p => invoke('folder_exists', { path: p }).catch(() => false)));
    return {
      folders: app.recent.filter((_, i) => exists[i]).slice(0, REMOTE_FOLDERS).map(path => ({ path, name: baseName(path) || path })),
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
      remoteFail(String(err));
    }
  },

  async sessions(a) {
    const folder = typeof a.folder === 'string' && a.folder.trim() ? a.folder.trim() : null;
    const lists = [invoke('list_sessions', { limit: REMOTE_RESUME_LIMIT, cwd: folder, agents: false }).catch(() => [])];
    const others = otherSessions(folder);
    if (others) lists.push(others.list.catch(() => []));
    const all = (await Promise.all(lists)).flat().filter(s => s && s.sessionId)
      .sort((x, y) => (y.modifiedMs || 0) - (x.modifiedMs || 0)).slice(0, REMOTE_RESUME_LIMIT);
    phoneAccess.resumable = new Map(all.map(s => [s.sessionId, s]));
    return {
      sessions: all.map(s => ({
        sessionId: s.sessionId,
        agent: s.backend || 'claude',
        agentName: AGENT_NAMES[s.backend || 'claude'] || s.backend,
        folder: s.cwd,
        title: remoteClip(s.title || s.lastPrompt || '(no prompt)', 200),
        prompt: s.title && s.lastPrompt ? remoteClip(s.lastPrompt, 200) : '',
        lastFolder: s.lastCwd || '',
        modifiedMs: s.modifiedMs || 0,
        exists: s.cwdExists !== false,
        active: Date.now() - (s.modifiedMs || 0) < RECENTLY_ACTIVE_MS,
        open: app.cells.some(c => c.sessionId === s.sessionId),
      })),
    };
  },

  resume(a) {
    const info = phoneAccess.resumable.get(a.sessionId);
    if (!info) remoteFail('List the sessions again, then pick one.');
    const open = app.cells.find(c => c.sessionId === info.sessionId);
    if (open) return { cell: open.hqId, note: 'It was already open.' };
    if (info.cwdExists === false) remoteFail(`Its folder is not on your computer any more: ${info.cwd}`);
    rememberFolder(info.cwd);
    const cell = addNewCell({ cwd: info.cwd, sessionId: info.sessionId, title: info.title || info.lastPrompt || '', backend: info.backend }, { restore: true, background: true });
    if (Date.now() - (info.modifiedMs || 0) < RECENTLY_ACTIVE_MS) {
      cell.resumeWarning = `This session changed ${timeAgo(info.modifiedMs)}. If it is still open in VS Code or a terminal, close it there before you send a message here.`;
    }
    return { cell: cell.hqId };
  },
};

async function onRemoteCall({ payload }) {
  const { id, action, args } = payload || {};
  let reply;
  try {
    if (!app.settings.remoteEnabled) remoteFail('Phone access is turned off in HQ\'s settings.');
    const handler = REMOTE_ACTIONS[action];
    if (!handler) remoteFail('HQ does not know that action.');
    const result = await handler(args && typeof args === 'object' ? args : {});
    reply = { ok: true, result };
  } catch (err) {
    reply = { ok: false, error: err instanceof RemoteError ? err.message : `HQ hit an error: ${err && err.message || err}` };
    if (!(err instanceof RemoteError)) console.error('phone action failed', action, err);
  }
  invoke('remote_reply', { id, reply }).catch(() => {});
  remotePublish(); // the phone sees the result at once
}

// ---------- Settings ----------

/** The Phone access rows of Settings > General. */
function remoteSettingsRows(row, toggle) {
  const s = phoneAccess.status;
  const on = app.settings.remoteEnabled;
  const rows = [
    h('div', { class: 'settings-section', text: 'Phone access' }),
    row('Phone access over Tailscale', 'Use HQ from your phone, anywhere: see your sessions, answer questions and approvals, send messages, start and resume sessions. HQ listens only on this computer\'s Tailscale address, never on your network or the internet, and each phone pairs once with a code. Needs Tailscale on this computer and your phone, signed in to the same account, and HQ open.',
      toggle(on, v => { changeSetting('remoteEnabled', v); remoteApply().then(renderSettingsIfOpen); })),
  ];
  if (!on) return rows;
  const port = h('input', { type: 'number', min: '1024', max: '65535', step: '1', value: String(app.settings.remotePort) });
  port.addEventListener('change', () => {
    const n = Math.round(Number(port.value));
    const v = n >= 1024 && n <= 65535 ? n : REMOTE_DEFAULT_PORT;
    port.value = String(v);
    changeSetting('remotePort', v);
    remoteApply().then(renderSettingsIfOpen);
  });
  if (!s) rows.push(row('Status', 'Starting…', null));
  else if (s.url) rows.push(row('Open on your phone', s.connected ? `${s.connected} phone${s.connected === 1 ? '' : 's'} connected now.` : 'Type this address in your phone\'s browser, with Tailscale on. Add it to your home screen to open it like an app.',
    h('code', { class: 'remote-url', text: s.url })));
  else rows.push(row('Not listening', s.error || 'Starting…', null));
  rows.push(row('Port', 'The port HQ listens on, on the Tailscale address.', port));
  if (s && s.url) rows.push(row('Pair a phone', 'Shows a code to type on the phone. It works once, for 10 minutes.', remotePairControl()));
  if (s && s.devices.length) {
    rows.push(h('div', { class: 'setting column' },
      h('div', { class: 'setting-main' }, h('span', { class: 'name', text: 'Paired phones' }),
        h('span', { class: 'desc', text: 'Remove a phone you lost or no longer use: it loses access at once.' })),
      h('div', { class: 'remote-devices' }, s.devices.map(d => h('div', { class: 'remote-device' },
        h('span', { class: 'name', text: d.name }),
        h('span', { class: 'desc', text: `Paired ${shortDateTime(d.createdMs)} · last used ${timeAgo(d.seenMs)}` }),
        h('button', { class: 'btn', text: 'Remove', onclick: () => remoteUnpair(d.id) }))),
        s.devices.length > 1 ? h('button', { class: 'link-btn', text: 'Remove all', onclick: () => remoteUnpair(null) }) : null)));
  }
  return rows;
}

function remotePairControl() {
  const p = phoneAccess.status && phoneAccess.status.pairing;
  if (p && p.expiresMs > Date.now()) {
    return h('div', { class: 'remote-pair' },
      h('span', { class: 'remote-code', text: `${p.code.slice(0, 4)} ${p.code.slice(4)}` }),
      h('span', { class: 'desc', text: `Until ${new Date(p.expiresMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` }));
  }
  return h('button', { class: 'btn', text: 'Show a code', onclick: async () => {
    try {
      phoneAccess.status = await invoke('remote_pair_code');
    } catch (err) {
      phoneAccess.status = { ...phoneAccess.status, error: String(err) };
    }
    renderSettingsIfOpen();
  } });
}

async function remoteUnpair(id) {
  phoneAccess.status = await invoke('remote_unpair', { id }).catch(() => phoneAccess.status);
  renderSettingsIfOpen();
}

function renderSettingsIfOpen() {
  if (!settingsPanel.classList.contains('hidden')) renderSettings();
}

window.__TAURI__.event.listen('remote-call', onRemoteCall).catch(err => console.error('phone listener failed', err));
window.__TAURI__.event.listen('remote-status', ({ payload }) => {
  phoneAccess.status = payload;
  renderSettingsIfOpen();
}).catch(() => {});
