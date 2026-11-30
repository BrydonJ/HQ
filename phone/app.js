'use strict';

// HQ on a phone. The computer's HQ (ui/remote.js) publishes the board as server-sent events on
// /api/events and carries out each action posted to /api/action; this page only draws and asks.
// Every string from the board goes in with textContent, never as HTML.

const $ = id => document.getElementById(id);
const view = $('view');

const state = {
  board: null,        // the latest snapshot
  screen: 'list',     // 'pair' | 'list' | 'session' | 'new' | 'resume'
  cell: null,         // the session shown
  drafts: new Map(),  // session id -> unsent text
  drawn: {},          // section -> the JSON it was last drawn from, so typing in a card survives updates
  events: null,
  resume: { folder: '', list: null, loading: false, error: '' },
  waiting: 0,         // prompts waiting, for the title and a buzz when one arrives
};

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'text') node.textContent = v;
    else if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}

const baseName = p => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(p || '');

function ago(ms) {
  if (!ms) return '';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

let toastTimer = 0;
function toast(text, bad = false) {
  const t = $('toast');
  t.textContent = text;
  t.className = bad ? 'bad' : '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), bad ? 6000 : 2500);
}

async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
  if (res.status === 401) { showPair(); throw new Error('This phone is not paired.'); }
  if (!res.ok) throw new Error(`HQ answered ${res.status}.`);
  return res.json();
}

/** Runs an action on the computer; resolves with its result, or shows why it failed and resolves null. */
async function act(action, args = {}) {
  try {
    const reply = await post('/api/action', { action, ...args });
    if (!reply.ok) { toast(reply.error || 'That did not work.', true); return null; }
    return reply.result || {};
  } catch (err) {
    toast(String(err.message || err), true);
    return null;
  }
}

// ---------- connection ----------

async function start() {
  let paired = false;
  try {
    paired = (await (await fetch('/api/me', { credentials: 'same-origin' })).json()).paired;
  } catch {
    setConn('off');
  }
  if (paired) connect();
  else showPair();
}

function setConn(kind) {
  const c = $('conn');
  c.className = `dot ${kind}`;
  c.title = kind === 'on' ? 'Connected to HQ' : kind === 'off' ? 'Not connected: is HQ open, and Tailscale on?' : 'Connecting';
}

function connect() {
  if (state.events) state.events.close();
  setConn('wait');
  const es = new EventSource('/api/events');
  state.events = es;
  es.addEventListener('board', e => {
    setConn('on');
    try {
      state.board = JSON.parse(e.data);
    } catch {
      return;
    }
    if (state.screen === 'pair') state.screen = 'list';
    onBoard();
  });
  es.onopen = () => setConn('on');
  es.onerror = async () => {
    setConn('off');
    if (es.readyState !== EventSource.CLOSED) return; // the browser tries again by itself
    try {
      const me = await (await fetch('/api/me', { credentials: 'same-origin' })).json();
      if (!me.paired) { showPair(); return; }
    } catch { /* HQ is away: try again shortly */ }
    setTimeout(() => { if (state.events === es) connect(); }, 5000);
  };
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.screen !== 'pair' && (!state.events || state.events.readyState === EventSource.CLOSED)) connect();
});

// ---------- drawing ----------

function cellById(id) {
  return state.board && state.board.cells.find(c => c.id === id) || null;
}

function onBoard() {
  const waiting = state.board.cells.reduce((n, c) => n + c.prompts.length, 0);
  if (waiting > state.waiting && navigator.vibrate) navigator.vibrate(120);
  state.waiting = waiting;
  document.title = waiting ? `(${waiting}) HQ` : 'HQ';
  if (state.screen === 'list') drawList();
  else if (state.screen === 'session') drawSession();
}

function setBar(title, { back = false, action = null } = {}) {
  $('title').textContent = title;
  $('back').classList.toggle('hidden', !back);
  const a = $('action');
  a.classList.toggle('hidden', !action);
  a.textContent = action ? action.label : '';
  a.className = `pill${action ? '' : ' hidden'}${action && action.danger ? ' danger' : ''}`;
  a.onclick = action ? action.run : null;
}

function go(screen, cell = null) {
  state.screen = screen;
  state.cell = cell;
  state.drawn = {};
  view.replaceChildren();
  $('composer').classList.toggle('hidden', screen !== 'session');
  window.scrollTo(0, 0);
  if (screen === 'list') drawList();
  else if (screen === 'session') { loadDraft(); drawSession(); }
  else if (screen === 'new') drawNew();
  else if (screen === 'resume') drawResume();
}

$('back').addEventListener('click', () => { saveDraft(); go('list'); });

function stateClass(c) {
  if (c.prompts.length) return 'needs';
  if (c.working) return 'busy';
  if (c.state === 'stopped' || c.missing) return 'off';
  return 'idle';
}

function stateText(c) {
  if (c.prompts.length) return c.prompts.length === 1 ? 'Needs you' : `${c.prompts.length} need you`;
  if (c.working) return c.tool ? `Working: ${c.tool}` : 'Working';
  return c.state.charAt(0).toUpperCase() + c.state.slice(1);
}

function drawList() {
  setBar('HQ', { action: { label: '+ New', run: () => go('new') } });
  if (!state.board) {
    view.replaceChildren(el('p', { class: 'empty', text: 'Waiting for HQ…' }));
    return;
  }
  const order = c => (c.prompts.length ? 0 : c.working ? 1 : 2);
  const cells = [...state.board.cells].sort((a, b) => order(a) - order(b));
  const list = cells.map(c => el('button', { class: `card session ${stateClass(c)}`, onclick: () => go('session', c.id) },
    el('div', { class: 'row' }, el('span', { class: 'name', text: c.title }), el('span', { class: `badge ${stateClass(c)}`, text: stateText(c) })),
    el('div', { class: 'meta', text: `${baseName(c.folder)} · ${c.agentName}` }),
    c.replies.length && !c.working ? el('div', { class: 'snippet', text: c.replies[c.replies.length - 1].slice(0, 160) }) : null));
  view.replaceChildren(
    state.board.afk ? el('div', { class: 'note', text: 'AFK is on in HQ: it answers prompts for you after a minute.' }) : null,
    ...(list.length ? list : [el('p', { class: 'empty', text: 'No sessions are open in HQ.' })]),
    el('button', { class: 'wide', text: 'Resume a session…', onclick: () => go('resume') }));
}

/** Draws one part of the session view only when what it shows has changed. */
function section(key, data, draw) {
  const json = JSON.stringify(data);
  let box = view.querySelector(`[data-part="${key}"]`);
  if (!box) {
    box = el('section', { 'data-part': key });
    view.append(box);
  }
  if (state.drawn[key] === json) return;
  state.drawn[key] = json;
  box.replaceChildren(...[draw(data)].flat().filter(Boolean));
}

function drawSession() {
  const c = cellById(state.cell);
  if (!c) {
    setBar('Closed', { back: true });
    view.replaceChildren(el('p', { class: 'empty', text: 'This session was closed in HQ.' }));
    $('composer').classList.add('hidden');
    return;
  }
  setBar(c.title, { back: true, action: c.working || c.prompts.length ? { label: 'Stop', danger: true, run: () => act('stop', { cell: c.id }) } : null });
  section('head', [c.folder, c.agentName, stateText(c), c.toolSummary, c.held], () => [
    el('div', { class: 'meta', text: `${c.folder} · ${c.agentName}` }),
    el('div', { class: `status ${stateClass(c)}`, text: c.working && c.toolSummary ? `${stateText(c)} · ${c.toolSummary}` : stateText(c) }),
    c.held ? el('div', { class: 'note', text: `${c.held} message${c.held === 1 ? '' : 's'} waiting to go when this turn ends.` }) : null,
  ]);
  section('prompts', c.prompts, prompts => prompts.map(p => promptCard(c, p)));
  section('tasks', c.tasks, tasks => tasks.length ? el('details', { class: 'card tasks', open: tasks.some(t => t.status !== 'completed') },
    el('summary', { text: `Tasks (${tasks.filter(t => t.status === 'completed').length}/${tasks.length} done)` }),
    el('ul', null, tasks.map(t => el('li', { class: t.status, text: t.task })))) : null);
  section('chat', [c.lastMessage, c.replies], () => [
    ...c.replies.map((r, i) => el('div', { class: `msg reply${i === c.replies.length - 1 ? ' latest' : ''}`, text: r })),
    c.lastMessage ? el('div', { class: 'msg mine', text: c.lastMessage }) : null,
    !c.replies.length && !c.lastMessage ? el('p', { class: 'empty', text: 'No replies yet.' }) : null,
  ]);
  $('input').disabled = !!c.missing;
}

function promptCard(c, p) {
  const card = el('div', { class: `card prompt ${p.kind}` }, el('div', { class: 'ptitle', text: p.title }));
  if (p.description) card.append(el('div', { class: 'desc', text: p.description }));
  if (p.reason) card.append(el('div', { class: 'desc', text: p.reason }));
  if (p.detail) card.append(el('pre', { class: p.markdown ? 'plan' : 'code', text: p.detail }));
  if (p.atComputer) {
    card.append(el('div', { class: 'desc', text: 'Answer this one on your computer.' }));
    return card;
  }
  const answer = async args => {
    for (const b of card.querySelectorAll('button')) b.disabled = true;
    const done = await act('answer', { cell: c.id, prompt: p.id, ...args });
    if (!done) for (const b of card.querySelectorAll('button')) b.disabled = false;
  };
  if (p.questions) {
    const picks = p.questions.map(() => new Set());
    const others = [];
    p.questions.forEach((q, qi) => {
      const buttons = q.options.map(o => el('button', { class: 'choice', onclick: e => {
        if (q.multi) picks[qi].has(o.label) ? picks[qi].delete(o.label) : picks[qi].add(o.label);
        else { picks[qi].clear(); picks[qi].add(o.label); }
        for (const b of e.currentTarget.parentNode.children) b.classList.toggle('on', picks[qi].has(b.dataset.label));
      } }, el('span', { text: o.label }), o.description ? el('small', { text: o.description }) : null));
      buttons.forEach((b, i) => { b.dataset.label = q.options[i].label; });
      others[qi] = el('input', { type: 'text', placeholder: 'Other…' });
      card.append(el('div', { class: 'question' },
        q.header ? el('div', { class: 'qhead', text: q.header }) : null,
        el('div', { class: 'qtext', text: q.question }),
        el('div', { class: 'choices' }, buttons), others[qi]));
    });
    card.append(el('div', { class: 'actions' },
      el('button', { class: 'primary', text: 'Submit', onclick: () => {
        const answers = {};
        p.questions.forEach((q, qi) => {
          const chosen = [...picks[qi]];
          if (others[qi].value.trim()) chosen.push(others[qi].value.trim());
          answers[q.question] = chosen.join(', ');
        });
        answer({ choice: 'submit', answers });
      } }),
      el('button', { text: 'Skip', onclick: () => answer({ choice: 'skip' }) })));
    return card;
  }
  if (p.options) {
    // HQ's own cards (a question from a session, or a message to approve): pick by number, or type.
    const typed = p.text ? el('input', { type: 'text', placeholder: p.text }) : null;
    card.append(el('div', { class: 'choices' }, p.options.map((o, i) => el('button', { class: i === 0 && !p.text ? 'primary' : 'choice', text: o, onclick: () => answer({ option: i }) }))));
    if (typed) {
      card.append(typed, el('div', { class: 'actions' },
        el('button', { class: 'primary', text: 'Send answer', onclick: () => typed.value.trim() && answer({ text: typed.value }) }),
        p.skip ? el('button', { text: 'Skip', onclick: () => answer({ choice: 'skip' }) }) : null));
    }
    return card;
  }
  // A permission or a plan: yes, or no with an optional word on what to do instead.
  const why = el('input', { type: 'text', placeholder: p.kind === 'plan' ? 'What to change (optional)' : 'What to do instead (optional)' });
  card.append(el('div', { class: 'actions' },
    el('button', { class: 'primary', text: p.kind === 'plan' ? 'Approve' : 'Yes', onclick: () => answer({ choice: 'yes' }) }),
    el('button', { class: 'danger', text: p.kind === 'plan' ? 'Keep planning' : 'No', onclick: () => answer({ choice: 'no', message: why.value }) })), why);
  return card;
}

// ---------- composer ----------

const input = $('input');

function loadDraft() {
  input.value = state.drafts.get(state.cell) || '';
  grow();
}

function saveDraft() {
  if (state.cell == null) return;
  if (input.value) state.drafts.set(state.cell, input.value);
  else state.drafts.delete(state.cell);
}

function grow() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
}

input.addEventListener('input', () => { grow(); saveDraft(); });

$('send').addEventListener('click', async () => {
  const text = input.value.trim();
  if (!text || state.cell == null) return;
  $('send').disabled = true;
  const done = await act('send', { cell: state.cell, text });
  $('send').disabled = false;
  if (done) {
    input.value = '';
    grow();
    saveDraft();
    toast('Sent');
  }
});

// ---------- new and resume ----------

function drawNew() {
  setBar('New session', { back: true });
  const board = state.board || { folders: [], agents: [] };
  const folder = el('select', null, board.folders.map(f => el('option', { value: f, text: `${baseName(f)} — ${f}` })), el('option', { value: '', text: 'Another folder…' }));
  const path = el('input', { type: 'text', placeholder: 'Full path on your computer', class: board.folders.length ? 'hidden' : null });
  folder.addEventListener('change', () => path.classList.toggle('hidden', folder.value !== ''));
  const agent = el('select', null, board.agents.map(a => el('option', { value: a.id, text: a.name })));
  const prompt = el('textarea', { rows: '5', placeholder: 'What should it do? (optional: you can also write later)' });
  const startBtn = el('button', { class: 'primary wide', text: 'Start', onclick: async () => {
    const where = folder.value || path.value.trim();
    if (!where) { toast('Pick a folder.', true); return; }
    startBtn.disabled = true;
    const done = await act('new', { folder: where, agent: agent.value, prompt: prompt.value });
    startBtn.disabled = false;
    if (done && done.cell) go('session', done.cell);
  } });
  view.replaceChildren(el('div', { class: 'form' },
    el('label', null, 'Folder', folder), path,
    board.agents.length > 1 ? el('label', null, 'Agent', agent) : null,
    el('label', null, 'Message', prompt),
    startBtn));
}

async function loadResume() {
  const r = state.resume;
  r.loading = true;
  r.error = '';
  drawResume();
  const result = await act('sessions', { folder: r.folder || null });
  r.loading = false;
  r.list = result ? result.sessions : [];
  if (!result) r.error = 'HQ could not list the sessions.';
  if (state.screen === 'resume') drawResume();
}

function drawResume() {
  setBar('Resume', { back: true });
  const r = state.resume;
  const folders = state.board ? state.board.folders : [];
  const pick = el('select', null, el('option', { value: '', text: 'All folders' }), folders.map(f => el('option', { value: f, text: baseName(f) })));
  pick.value = r.folder;
  pick.addEventListener('change', () => { r.folder = pick.value; loadResume(); });
  const rows = r.loading ? [el('p', { class: 'empty', text: 'Loading…' })]
    : r.error ? [el('p', { class: 'empty', text: r.error })]
    : !r.list ? []
    : r.list.length ? r.list.map(s => el('button', { class: 'card session', onclick: async () => {
      const done = await act('resume', { sessionId: s.sessionId });
      if (done && done.cell) go('session', done.cell);
    } },
      el('div', { class: 'row' }, el('span', { class: 'name', text: s.title }), s.open ? el('span', { class: 'badge idle', text: 'Open' }) : null),
      el('div', { class: 'meta', text: `${baseName(s.folder)} · ${s.agentName} · ${ago(s.modifiedMs)}` })))
    : [el('p', { class: 'empty', text: 'No sessions found.' })];
  view.replaceChildren(el('div', { class: 'form' }, pick), ...rows);
  if (!r.list && !r.loading) loadResume();
}

// ---------- pairing ----------

function showPair() {
  if (state.events) { state.events.close(); state.events = null; }
  state.screen = 'pair';
  $('composer').classList.add('hidden');
  setBar('Pair with HQ');
  setConn('off');
  const code = el('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '9', placeholder: '1234 5678', class: 'code' });
  const name = el('input', { type: 'text', placeholder: 'Name for this phone (optional)', maxlength: '40' });
  const pairBtn = el('button', { class: 'primary wide', text: 'Pair', onclick: async () => {
    pairBtn.disabled = true;
    try {
      const reply = await post('/api/pair', { code: code.value, name: name.value });
      if (reply.ok) { connect(); go('list'); }
      else toast(reply.error, true);
    } catch (err) {
      toast(String(err.message || err), true);
    }
    pairBtn.disabled = false;
  } });
  view.replaceChildren(el('div', { class: 'form' },
    el('p', { text: 'In HQ on your computer, open Settings, find Phone access and press Show a code. Type the code here.' }),
    code, name, pairBtn,
    el('p', { class: 'desc', text: 'Added HQ to your home screen? Pair from the home screen app too: it keeps its own sign-in.' })));
  code.focus();
}

start();
