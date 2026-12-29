//! Hermes Agent cells: one `hermes acp` child process per cell, spoken to over ACP (JSON-RPC 2.0
//! on stdio) and translated to and from the stream-json lines the frontend already speaks.
//!
//! Unlike the claude path this backend has to interpret messages, so all of that lives here: the
//! frontend sees Claude-shaped lines, and session.rs sees one more child process whose stdin and
//! stdout are this translator's. Deleting this file, its `mod` line, the `hermes` feature and
//! `ui/hermes.js` (with the hooks that call it) removes Hermes support entirely.
//!
//! Hermes keeps its own sessions, memory and skills in its own state folder; HQ only adds a
//! Claude-shaped copy of each conversation under its own config folder, so a restored cell can
//! draw its history without starting Hermes.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, PipeReader, PipeWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager};

use crate::session::{hide_console, Sessions, SpawnOptions};
use crate::store::{self, TranscriptChunk};

/// ACP version spoken; Hermes 0.21 answers 1.
const PROTOCOL_VERSION: u64 = 1;
/// Hermes' masked prompts: the sudo password, a skill's missing credential, the browser vault's
/// unlock, save-login and one-time-code panels (Hermes' `acp_adapter/masked_prompts.py`). Hermes
/// sends them only to a client that opts in with `clientCapabilities._meta.hermes.maskedPrompts`;
/// without it they never reach the cell and the tool gives up.
const MASKED_PROMPT: &str = "_hermes/masked_prompt";
/// Hermes withdrew one: another of its viewers answered it, the turn ended, or it timed out.
const MASKED_PROMPT_CANCEL: &str = "_hermes/masked_prompt_cancel";

/// Starts every note HQ adds to a prompt (this one, and the composer's task-list nudge), so a copy
/// rebuilt from Hermes' history can cut them off.
const TASK_HINT_PREFIX: &str = "(HQ: track this work";
/// The composer's one-off nudge for a Hermes cell (`HERMES_TASK_HINT` in ui/app.js).
const COMPOSER_TASK_HINT: &str = "(HQ: track this work with your todo tool so the user can follow progress.)";
/// What Claude gets as an appended system prompt. ACP has no system prompt, so it rides on the
/// first prompt a process sends instead; Hermes keeps it in the session's history from there.
const TASK_PROMPT: &str = "(HQ: track this work with your todo tool when it has three or more steps or will take more than a few minutes: the user watches several sessions at once in HQ and judges progress from your todo list. Write the list before starting and keep it current, marking each item in_progress as you start it and completed as soon as it is done. Skip the list for questions and quick single-step jobs. This applies to the rest of the session.)";

/// HQ's one-sentence skill (skills.rs installs it for Claude). Hermes has no such command, so `/1s`
/// and `/one-sentence` are sent as the skill's own text; the cell then trails each prompt with
/// `ONE_SENTENCE_HINT` (ui/hermes.js) so a long session does not drift back to long replies.
const ONE_SENTENCE_SKILL: &str = include_str!("../skills/one-sentence/SKILL.md");
const ONE_SENTENCE_ON: &str = "(HQ: one-sentence mode on. The user typed /1s: follow these rules for this reply and every reply after it, until they type /1s off.";
const ONE_SENTENCE_OFF: &str = "(HQ: one-sentence mode off. The user typed /1s off: answer at your normal length from now on.)";
/// The trailing reminder; `ONE_SENTENCE_HINT` in ui/hermes.js is the same text.
const ONE_SENTENCE_HINT: &str = "(HQ: one-sentence mode is on: reply in one sentence, two only if the question has two parts, under 40 words of prose, with no preamble, recap or offer. Several separate items go in a bullet list, bold name first, 15 words or fewer each. Code, command output and lists the user asked for don't count.)";

/// The `hermes` executable: `HQ_HERMES` when set, otherwise whatever is on PATH. Windows installs
/// of Hermes 0.22 ship only `hermes.cmd`, which `Command` never finds by bare name (it only
/// tries `.exe`), so PATH is searched here.
pub(crate) fn hermes_program() -> PathBuf {
    if let Some(p) = std::env::var_os("HQ_HERMES").filter(|p| !p.is_empty()) {
        return p.into();
    }
    #[cfg(windows)]
    if let Some(p) = find_on_path() {
        return p;
    }
    "hermes".into()
}

/// The `hermes` executable on the PATH children are started with, if there is one.
fn find_on_path() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    let path = Some(crate::macos::path());
    #[cfg(not(target_os = "macos"))]
    let path = std::env::var_os("PATH");
    let names: &[&str] = if cfg!(windows) { &["hermes.exe", "hermes.cmd", "hermes.bat"] } else { &["hermes"] };
    std::env::split_paths(&path?).flat_map(|dir| names.iter().map(move |n| dir.join(n))).find(|p| p.is_file())
}

/// Whether Hermes Agent is installed, so the UI offers it. Read once, when the UI loads: a Hermes
/// installed later shows after HQ restarts (on Windows, it also needs the PATH HQ started with).
pub fn installed() -> bool {
    match std::env::var_os("HQ_HERMES").filter(|p| !p.is_empty()) {
        Some(p) => Path::new(&p).is_file(),
        None => find_on_path().is_some(),
    }
}

/// Where HQ keeps its display copy of Hermes conversations, next to board.json.
fn mirror_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(store::state_path(app)?.with_file_name("hermes"))
}

fn valid_session_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Where the HQ token a session's MCP spec was frozen with is kept, beside HQ's copy of it.
fn token_path(mirror: &Path, session: &str) -> PathBuf {
    mirror.join(format!("{session}.mcp-token"))
}

/// The HQ tool token an earlier process of this session was given, so a reopened cell hands Hermes
/// the same MCP spec. Hermes fingerprints the whole spec, token included, and swaps a changed one
/// only while the session is idle (`acp_mcp_policy_conflict`, then a `session.mutate editor_mcp`
/// refused as `session_busy`), so with a fresh token a session whose turn still runs in the gateway
/// could not be reopened at all: "Hermes could not start the session: Internal error". It also
/// keeps HQ's tools working for that running turn, whose MCP bridge still holds the token.
fn stored_grant(mirror: &Path, opts: &SpawnOptions) -> Option<crate::mcp::Grant> {
    let session = opts.resume.as_deref().filter(|id| !opts.fork && valid_session_id(id))?;
    let token = fs::read_to_string(token_path(mirror, session)).ok()?;
    crate::mcp::Grant::reuse(token.trim())
}

/// Starts `hermes acp` for a cell. Returns the same process id `Sessions::spawn` does, and the
/// frontend talks to it the same way.
pub fn spawn(app: &AppHandle, opts: SpawnOptions, events: Channel<InvokeResponseBody>) -> Result<u64, String> {
    if !Path::new(&opts.cwd).is_dir() {
        return Err(format!("Folder does not exist: {}", opts.cwd));
    }
    let mirror = mirror_dir(app)?;
    let mut cmd = Command::new(hermes_program());
    cmd.arg("acp")
        .current_dir(&opts.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_console(&mut cmd);
    let failed = |e: &dyn std::fmt::Display| format!("Could not start `{} acp` ({e}). Is Hermes Agent installed and on PATH?", hermes_program().display());
    // HQ's MCP server, through the stdio bridge: ACP agents must take a command, HTTP is optional.
    let grant = if opts.mcp { stored_grant(&mirror, &opts).or_else(crate::mcp::Grant::issue) } else { None };
    let mcp_servers = Value::Array(grant.iter().map(|g| g.acp_server()).collect());
    // A session host runs it, translator and all, so it outlives HQ (host.rs).
    if let Some(conn) = app.state::<crate::hostlink::Link>().primary(app) {
        let meta = json!({
            "cellKey": opts.cell_key,
            "backend": "hermes",
            "mcpToken": grant.as_ref().map(|g| g.token().to_owned()),
            "mcpPort": crate::mcp::port(),
        });
        let mut msg = crate::hostlink::spawn_message("hermes", &cmd, meta);
        msg["hermes"] = json!({ "opts": opts, "mirror": mirror.to_string_lossy(), "mcpServers": mcp_servers });
        match app.state::<Sessions>().spawn_hosted(&conn, msg, events.clone()) {
            Ok(id) => {
                if let Some(grant) = grant {
                    grant.bind(id);
                }
                // It may have ended already: its token goes now.
                if !app.state::<Sessions>().tracks(id) {
                    crate::mcp::release(id);
                }
                return Ok(id);
            }
            Err(crate::session::HostError::Spawn(e)) => return Err(failed(&e)),
            Err(crate::session::HostError::Link) => {} // run it here instead
        }
    }
    let mut child = cmd.spawn().map_err(|e| failed(&e))?;
    let pipes = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    let (Some(stdin), Some(stdout), Some(stderr)) = pipes else {
        crate::session::kill_group(child.id());
        let _ = child.kill();
        return Err("hermes pipes unavailable".into());
    };
    match translate(stdin, stdout, mirror, opts, mcp_servers) {
        Ok((input, lines)) => {
            let id = app.state::<Sessions>().register(app, child, Some(input), lines, stderr, events);
            if let Some(grant) = grant {
                grant.bind(id);
            }
            Ok(id)
        }
        Err(e) => {
            crate::session::kill_group(child.id());
            let _ = child.kill();
            Err(e)
        }
    }
}

/// How long `hermes sessions discard` may take; it waits on Hermes' gateway.
const DISCARD_TIMEOUT: Duration = Duration::from_secs(60);

/// How long Hermes may stay silent before the cell's session is open (and its model and mode
/// set) before HQ gives up on it. Longer than `DISCARD_TIMEOUT`, which can fall inside the wait.
/// Without it a `session/new` Hermes never answers leaves the cell "working" for good, every
/// message held in `early`.
/// Hermes starts in seconds and a load streams its replay as it goes, so two minutes of
/// silence means it is stuck, not slow.
const OPEN_QUIET: Duration = Duration::from_secs(120);

/// Unit tests shorten the waits below. The live tests must not: a nudge every 300 ms buries a real
/// Hermes in `session/list` calls and holds its turns up for minutes, so they build with HQ_LIVE=1.
const QUICK: bool = cfg!(test) && option_env!("HQ_LIVE").is_none();

/// The waits before HQ reattaches a session whose gateway link dropped (see `Bridge::schedule_reattach`).
/// A `session/load` is what makes `hermes acp` dial its gateway again (and start it if it died):
/// `session/list`, the nudge, reads a local catalog and never does.
const REATTACH_WAITS: [Duration; 6] = if QUICK {
    [Duration::from_millis(50); 6]
} else {
    [Duration::from_secs(2), Duration::from_secs(5), Duration::from_secs(15), Duration::from_secs(30), Duration::from_secs(60), Duration::from_secs(120)]
};
/// How Hermes' ACP adapter words a turn whose gateway link dropped before its outcome arrived
/// (`hermes_cli/gateway_client.py` `DISCONNECTED`, and the reconnect's own wording).
const GATEWAY_LOST: &str = "Gateway disconnected";
const GATEWAY_LOST_TURN: &str = "Hermes lost its link to its gateway during this turn, so HQ cannot tell yet whether the turn finished; the gateway may still be running it. HQ is reconnecting to the session and will show what Hermes did. Nothing was sent again.";
const REATTACHED: &str = "Reconnected to Hermes. If it is still working on that turn, its progress shows here; nothing was sent again.";
const CAUGHT_UP: &str = "Hermes finished this while HQ was not connected to the session:";
const ATTACHED_WITHOUT_TOOLS: &str = "Hermes is busy with a turn in this session, so HQ reattached to it without updating the session's HQ tools. If HQ's tools fail in this session, revive it again once that turn is over.";

/// Leads a side question asked in a fresh session, which has none of the conversation.
const SIDE_FRESH_PREFACE: &str = "(HQ: you are answering a side question about another Hermes session that is busy with a turn. You cannot see its conversation; answer only from what follows, and do not use tools or carry on its work.)";

/// How long a turn Hermes started itself must go without news, with no tool or question open,
/// before HQ takes it as over: Hermes reports no end for a turn HQ did not send.
const OWN_TURN_QUIET: Duration = if QUICK { Duration::from_millis(300) } else { Duration::from_secs(30) };

/// How long a turn HQ sent may go without a line from Hermes before HQ writes it a harmless
/// request (`session/list`, which Hermes answers from its own catalog). Hermes' ACP adapter has
/// been seen holding a whole turn's updates for hours (its gateway link up, the turn long done)
/// and handing them all over the moment HQ next wrote to it; a line now and then keeps that from
/// waiting on the user. A long tool is silent too, so this only writes, never ends the turn.
const TURN_NUDGE: Duration = if QUICK { Duration::from_millis(300) } else { Duration::from_secs(60) };

/// How long an open session with no turn of HQ's may go without a line from Hermes before HQ
/// writes it a request that makes `hermes acp` check its gateway link (see `LINK_CHECK_OPTION`).
/// When that link drops (a keepalive timeout on a loaded machine), `hermes acp` says nothing and
/// reconnects only on the editor's next call that needs the gateway; `session/list`, the nudge
/// above, is not one. Until then the session runs on in the gateway unseen: the cell shows idle
/// through turns Hermes starts itself, and their approvals time out with no card to answer.
const LINK_CHECK: Duration = if QUICK { Duration::from_millis(300) } else { Duration::from_secs(120) };

/// The config option the link check sets. Hermes' gateway adapter accepts an id it does not know
/// and changes nothing, but first takes its gateway client, which re-opens a dropped link and
/// re-attaches every session (`acp_adapter/gateway_server.py`, `set_config_option` and
/// `_client`). An older Hermes may refuse the call; its answer and error are both ignored.
const LINK_CHECK_OPTION: &str = "hq_link_check";

/// How long a held model or mode change waits before HQ asks again, after Hermes said it was busy
/// while HQ saw no turn (one Hermes started itself, not yet reported), and how many times it asks.
const HELD_RETRY: Duration = if QUICK { Duration::from_millis(300) } else { Duration::from_secs(10) };
const HELD_TRIES: u32 = 3;
/// How long a sent held change may go unanswered before HQ gives up on it, so a lost answer does
/// not keep the queued prompts waiting for good.
const HELD_ANSWER: Duration = Duration::from_secs(60);

/// How Hermes reports a turn it took and then failed, whatever the cause.
const TURN_FAILED: &str = "admitted_turn_failed";
/// The waits before HQ sends a turn again that Hermes failed before it ran any tool. Hermes' gateway
/// fails a turn before it starts when the session's MCP servers (HQ's bridge among them) do not answer
/// within 5s, which a loaded machine can make them miss; the next turn usually gets through. Such a
/// lost turn was most often a wake-up or a session's notice, and nothing would send it again. Hermes
/// names no cause, so any failure before the first tool call is retried: one that ran no tool did
/// nothing outside Hermes. Each try leaves the prompt and a failure notice in Hermes' history, so the
/// tries stay few.
const UNSTARTED_RETRIES: [Duration; 3] = if QUICK {
    [Duration::from_millis(50); 3]
} else {
    [Duration::from_secs(5), Duration::from_secs(15), Duration::from_secs(30)]
};

/// The waits before HQ asks Hermes again for a session its gateway was too slow to open. Each call
/// `hermes acp` makes to its gateway has a 30 s budget (`hermes_cli/gateway_client.py`,
/// `DEFAULT_RPC_TIMEOUT`) and opening a session makes several, so a gateway busy with other sessions'
/// turns fails the open though nothing is wrong with the session. Ending the cell there lost the
/// message the user had typed, and a revive met the same busy gateway and failed the same way.
const OPEN_RETRIES: [Duration; 5] = if QUICK {
    [Duration::from_millis(50); 5]
} else {
    [Duration::from_secs(5), Duration::from_secs(15), Duration::from_secs(30), Duration::from_secs(60), Duration::from_secs(60)]
};
/// How Hermes words an answer its gateway did not give in time (`hermes_cli/gateway_client.py`,
/// `NO_ANSWER`), and a gateway still starting.
const GATEWAY_SLOW: &str = "taking too long to answer";
const GATEWAY_STARTING: &str = "Gateway starting";
/// What ends a session HQ could not open in `OPEN_RETRIES` tries, and what the user can do next: a
/// session that exists is still there to revive, one never made has nothing to come back to.
const OPEN_GAVE_UP: &str = "Hermes' gateway is too slow or not answering, and HQ's retries are spent.";
const GATEWAY_RESTART_HINT: &str = "If it keeps happening, run `hermes gateway restart` once your other Hermes sessions are idle.";
const REVIVE_HINT: &str = "Nothing you sent reached Hermes, but the session itself is not lost: right-click this cell's header and choose Revive session, then send your message again.";
const NEW_CELL_HINT: &str = "Nothing you sent reached Hermes: close this cell and start a new one.";
/// A gateway too busy to accept the socket at all, one restarting, and one that did not come up in
/// time (`hermes_cli/gateway_client.py`).
const GATEWAY_UNREACHED: [&str; 3] = ["Gateway connection failed", "Gateway draining", "Gateway bootstrap timed out"];

/// Stop's answer during a turn Hermes started itself. Hermes' gateway cancels only the prompts
/// this connection sent (`acp_adapter/gateway_server.py`, `cancel`) and refuses `/stop`, and the
/// turn runs in the gateway, so ending `hermes acp` (Force stop) leaves it running too.
const OWN_TURN_STOP: &str = "Hermes started this turn itself, to act on a background task or watch notice, and Hermes lets HQ stop only the turns HQ sent. It runs on in Hermes, and this cell shows it until it ends; denying its next approval ends it sooner.";

/// A turn's end when Hermes accepted its prompt and then lost it in a gateway restart.
const LOST_ACCEPTED_TURN: &str = "Hermes lost this turn when its gateway restarted, after it had started on your message, so it may have run in part. HQ cleared the lost turn; check what was done and send again to continue.";

/// Why a session will not open while Hermes holds a turn it lost, and what clears it by hand.
fn lost_turn_message(session: &str, why: &str) -> String {
    format!(
        "Hermes could not start the session: a turn it lost when its gateway restarted blocks it, and HQ could not clear it ({why}). Run `hermes sessions discard {session} --yes` in a terminal, then reopen it."
    )
}

/// Runs `hermes sessions discard`, which acknowledges the turn a session lost when Hermes' gateway
/// restarted without replaying it. Err says why Hermes did not accept. Run off the bridge thread.
/// On a timeout only the launcher is killed (`kill_group` does nothing on Windows), which is
/// acceptable for a rare, bounded wait.
fn discard_lost_turn(session: &str, cwd: &str) -> Result<(), String> {
    let mut cmd = Command::new(hermes_program());
    cmd.args(["sessions", "discard", "--yes", "--", session])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    hide_console(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("could not run hermes: {e}"))?;
    let (tx, rx) = mpsc::channel::<String>();
    if let Some(mut stderr) = child.stderr.take() {
        std::thread::spawn(move || {
            let mut text = String::new();
            let _ = stderr.read_to_string(&mut text);
            let _ = tx.send(text);
        });
    }
    let deadline = Instant::now() + DISCARD_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => {
                let text = rx.recv_timeout(Duration::from_secs(2)).unwrap_or_default();
                let last = text.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("no message");
                return Err(format!("exit {}: {}", status.code().map_or("?".into(), |c| c.to_string()), last.chars().take(200).collect::<String>()));
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(100)),
            Ok(None) => {
                crate::session::kill_group(child.id());
                let _ = child.kill();
                let _ = child.wait();
                return Err("timed out".into());
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// Starts the translator between Hermes' pipes and the frontend. Returns where the frontend's
/// lines go in, and the pipe its Claude-shaped lines come out of.
pub(crate) fn translate(stdin: ChildStdin, stdout: impl Read + Send + 'static, mirror: PathBuf, opts: SpawnOptions, mcp_servers: Value) -> Result<(mpsc::Sender<String>, PipeReader), String> {
    let (lines, writer) = std::io::pipe().map_err(|e| e.to_string())?;
    let (events_tx, events_rx) = mpsc::channel::<Event>();
    let bridge_tx = events_tx.clone();
    let (input_tx, input_rx) = mpsc::channel::<String>();
    {
        let tx = events_tx.clone();
        std::thread::spawn(move || {
            for line in input_rx {
                if tx.send(Event::Frontend(line)).is_err() {
                    return;
                }
            }
            let _ = tx.send(Event::FrontendClosed);
        });
    }
    std::thread::spawn(move || {
        // Bytes, not `lines()`: a stray invalid UTF-8 byte must not end the session.
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&buf).trim().to_owned();
                    if events_tx.send(Event::Hermes(line)).is_err() {
                        return;
                    }
                }
            }
        }
        let _ = events_tx.send(Event::HermesClosed);
    });
    let bridge = Bridge::new(stdin, writer, mirror, opts, mcp_servers, bridge_tx);
    std::thread::spawn(move || bridge.run(events_rx));
    Ok((input_tx, lines))
}

/// A Hermes conversation's history for the frontend, read from HQ's own copy of it. A session HQ
/// has no copy of (one started in an editor, say) is copied from Hermes first, when `cwd` is given.
pub fn load_transcript(app: &AppHandle, session_id: &str, cwd: Option<&str>, before: Option<u64>) -> Result<TranscriptChunk, String> {
    if !valid_session_id(session_id) {
        return Err("invalid session id".into());
    }
    let path = mirror_dir(app)?.join(format!("{session_id}.jsonl"));
    if !path.is_file() {
        match cwd.filter(|c| before.is_none() && Path::new(c).is_dir()) {
            Some(cwd) => import(&path, session_id, cwd)?,
            None => return Ok(TranscriptChunk::default()),
        }
    }
    if !path.is_file() {
        return Ok(TranscriptChunk::default());
    }
    store::read_transcript(&path, before).map_err(|e| e.to_string())
}

/// Writes HQ's copy of a conversation from the history Hermes replays when the session loads.
fn import(path: &Path, session_id: &str, cwd: &str) -> Result<(), String> {
    let mut hermes = OneShot::start(Some(cwd))?;
    let mut replay = Replay::default();
    let params = json!({ "sessionId": session_id, "cwd": cwd, "mcpServers": [] });
    let loaded = hermes.ask("session/load", params, |msg| {
        if msg["method"] == "session/update" && msg["params"]["sessionId"] == session_id {
            replay.push(&msg["params"]["update"]);
        }
    })?;
    if loaded.as_object().is_none_or(|r| r.is_empty()) {
        return Err(format!("Hermes has no session {session_id}"));
    }
    let lines = replay.finish();
    if lines.is_empty() {
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    // Written aside and moved in, so a reader never sees half of it.
    let partial = path.with_extension("jsonl.part");
    let stamp = now_iso();
    let text: String = lines
        .into_iter()
        .map(|mut line| {
            line["timestamp"] = json!(stamp);
            format!("{line}\n")
        })
        .collect();
    fs::write(&partial, text).and_then(|_| fs::rename(&partial, path)).map_err(|e| e.to_string())
}

/// Hermes' history replay, as the Claude-shaped lines a cell records.
#[derive(Default)]
struct Replay {
    lines: Vec<Value>,
    user: String,
    text: String,
    seq: u64,
    todos: Todos,
    /// Todo calls, which are drawn as TodoWrite and whose own updates are dropped.
    todo_ids: HashSet<String>,
}

impl Replay {
    fn push(&mut self, u: &Value) {
        let chunk = u["content"]["text"].as_str().unwrap_or_default();
        match u["sessionUpdate"].as_str().unwrap_or_default() {
            "user_message_chunk" => {
                self.flush_text();
                self.user.push_str(chunk);
            }
            "agent_message_chunk" => {
                self.flush_user();
                self.text.push_str(chunk);
            }
            "tool_call" => {
                self.flush_user();
                self.flush_text();
                let Some(id) = u["toolCallId"].as_str() else { return };
                if merge_todo_call(&mut self.todos, u) {
                    self.todo_ids.insert(id.to_owned());
                    self.assistant(json!([todo_write_block(id, todo_items(&self.todos))]));
                    self.lines.push(todo_result_line(&None, id));
                    return;
                }
                let (name, input) = tool_use(u);
                self.assistant(json!([{ "type": "tool_use", "id": id, "name": name, "input": input }]));
            }
            "tool_call_update" => {
                let status = u["status"].as_str().unwrap_or_default();
                let Some(id) = u["toolCallId"].as_str().filter(|_| status == "completed" || status == "failed") else { return };
                if self.todo_ids.contains(id) {
                    return;
                }
                self.flush_user();
                self.flush_text();
                let content = json!([{ "type": "tool_result", "tool_use_id": id, "content": tool_text(u), "is_error": status == "failed" }]);
                self.lines.push(json!({ "type": "user", "message": { "role": "user", "content": content } }));
            }
            _ => {}
        }
    }

    fn flush_user(&mut self) {
        let mut text = std::mem::take(&mut self.user);
        if let Some(typed) = unrewrite(&text) {
            text = typed;
        }
        // HQ's notes come last, after what the user wrote.
        for note in [TASK_PROMPT, COMPOSER_TASK_HINT, ONE_SENTENCE_HINT] {
            if let Some(at) = text.find(note) {
                text.replace_range(text[..at].trim_end().len()..at + note.len(), "");
            }
        }
        if !text.trim().is_empty() {
            self.lines.push(json!({ "type": "user", "message": { "role": "user", "content": text } }));
        }
    }

    fn flush_text(&mut self) {
        let text = std::mem::take(&mut self.text);
        if !text.trim().is_empty() {
            self.assistant(json!([{ "type": "text", "text": text.trim() }]));
        }
    }

    fn assistant(&mut self, content: Value) {
        self.seq += 1;
        let id = format!("hermes-import-{}", self.seq);
        self.lines.push(json!({ "type": "assistant", "message": { "id": id, "type": "message", "role": "assistant", "content": content } }));
    }

    fn finish(mut self) -> Vec<Value> {
        self.flush_user();
        self.flush_text();
        self.lines
    }

    /// The text the history ends with, when its last message is a reply in words (a turn that
    /// finished), not a tool call or the user's prompt (one still running, or not yet answered).
    fn final_reply(self) -> Option<String> {
        let last = self.finish().pop()?;
        let content = last["message"]["content"].as_array().filter(|_| last["type"] == "assistant")?;
        match content.as_slice() {
            [block] if block["type"] == "text" => block["text"].as_str().map(str::to_owned).filter(|t| !t.trim().is_empty()),
            _ => None,
        }
    }
}

/// Starts the id of every note HQ writes in a Hermes chat, so `mirror_replies` can tell them apart.
const NOTE_ID: &str = "hermes-note-";

/// The last replies in words HQ's copy of a conversation holds, oldest first, read from its end;
/// HQ's own notes are left out.
fn mirror_replies(path: &Path) -> Vec<String> {
    const TAIL: u64 = 1024 * 1024;
    const KEEP: usize = 20;
    let Ok(mut file) = File::open(path) else { return Vec::new() };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut bytes = Vec::new();
    use std::io::{Seek, SeekFrom};
    if file.seek(SeekFrom::Start(len.saturating_sub(TAIL))).is_err() || file.read_to_end(&mut bytes).is_err() {
        return Vec::new();
    }
    let mut replies: Vec<String> = String::from_utf8_lossy(&bytes)
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|v| v["type"] == "assistant" && !v["message"]["id"].as_str().is_some_and(|id| id.starts_with(NOTE_ID)))
        .filter_map(|v| {
            let text: String = v["message"]["content"].as_array()?.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect();
            Some(text).filter(|t| !t.trim().is_empty())
        })
        .collect();
    let skip = replies.len().saturating_sub(KEEP);
    replies.drain(..skip);
    replies
}

/// Whether HQ already showed `reply`: as one message, or as the last of the messages Hermes'
/// history joins into one (a reply cut by commentary between model calls). A short text alone
/// ("Done.") must match whole.
fn reply_seen(reply: &str, shown: &str) -> bool {
    let (reply, shown) = (reply.trim(), shown.trim());
    reply == shown || (shown.chars().count() >= 20 && reply.ends_with(shown))
}

/// Whether Hermes failed a call because `hermes acp` lost its gateway link (see `GATEWAY_LOST`).
fn gateway_lost(error: &str, details: Option<&str>) -> bool {
    error.contains(GATEWAY_LOST) || details.is_some_and(|d| d.contains(GATEWAY_LOST))
}

/// Hermes' ACP sessions, newest first, for the resume list: each one's `sessionId`, `cwd`,
/// `title` and `updatedAt` as Hermes reports them, plus whether the folder still exists.
pub fn list_sessions(cwd: Option<&str>, limit: usize) -> Result<Vec<Value>, String> {
    let mut hermes = OneShot::start(None)?;
    let mut sessions = Vec::new();
    let mut cursor: Option<String> = None;
    for page in 0.. {
        let mut params = json!({});
        if let Some(cwd) = cwd {
            params["cwd"] = json!(cwd);
        }
        if let Some(c) = &cursor {
            params["cursor"] = json!(c);
        }
        let reply = hermes.ask("session/list", params, |_| {})?;
        for s in reply["sessions"].as_array().into_iter().flatten() {
            let (Some(id), Some(cwd)) = (s["sessionId"].as_str(), s["cwd"].as_str()) else { continue };
            if valid_session_id(id) {
                sessions.push(json!({ "sessionId": id, "cwd": cwd, "cwdExists": Path::new(cwd).is_dir(), "title": s["title"], "updatedAt": s["updatedAt"] }));
            }
        }
        let next = reply["nextCursor"].as_str().map(str::to_owned);
        if next.is_none() || next == cursor || sessions.len() >= limit || page >= 20 {
            break;
        }
        cursor = next;
    }
    sessions.truncate(limit);
    Ok(sessions)
}

/// A short-lived `hermes acp`, asked a few questions and ended when dropped.
struct OneShot {
    child: Child,
    stdin: Option<ChildStdin>,
    rx: mpsc::Receiver<Value>,
    next: u64,
    /// When the whole exchange gives up; Python starts slowly, so it is generous.
    deadline: Instant,
}

impl OneShot {
    fn start(cwd: Option<&str>) -> Result<Self, String> {
        let mut cmd = Command::new(hermes_program());
        cmd.arg("acp").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        if let Some(cwd) = cwd {
            cmd.current_dir(cwd);
        }
        hide_console(&mut cmd);
        let mut child = cmd.spawn().map_err(|e| format!("Could not start `{} acp` ({e})", hermes_program().display()))?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            crate::session::kill_group(child.id());
            let _ = child.kill();
            return Err("hermes pipes unavailable".into());
        };
        let (tx, rx) = mpsc::channel::<Value>();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if let Ok(msg) = serde_json::from_str::<Value>(&line) {
                    if tx.send(msg).is_err() {
                        break;
                    }
                }
            }
        });
        let mut hermes = OneShot { child, stdin: Some(stdin), rx, next: 0, deadline: Instant::now() + Duration::from_secs(120) };
        let init = json!({ "protocolVersion": PROTOCOL_VERSION, "clientCapabilities": {}, "clientInfo": { "name": "hq", "version": env!("CARGO_PKG_VERSION") } });
        hermes.ask("initialize", init, |_| {})?;
        Ok(hermes)
    }

    /// Sends a request and waits for its answer, handing every message before it to `notice`.
    fn ask(&mut self, method: &str, params: Value, mut notice: impl FnMut(&Value)) -> Result<Value, String> {
        self.next += 1;
        let id = self.next;
        let stdin = self.stdin.as_mut().ok_or("hermes closed")?;
        writeln!(stdin, "{}", json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })).map_err(|e| e.to_string())?;
        loop {
            let left = self.deadline.saturating_duration_since(Instant::now());
            let msg = self.rx.recv_timeout(left).map_err(|_| "Hermes did not answer".to_string())?;
            if msg["id"].as_u64() == Some(id) && msg.get("method").is_none() {
                return match msg.get("error") {
                    Some(err) => Err(err["message"].as_str().unwrap_or("Hermes reported an error").to_owned()),
                    None => Ok(msg["result"].clone()),
                };
            }
            notice(&msg);
        }
    }
}

impl Drop for OneShot {
    fn drop(&mut self) {
        // Stdin closes first: if the kill only reaches a launcher shim, Python still sees EOF and ends.
        drop(self.stdin.take());
        crate::session::kill_group(self.child.id());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

enum Event {
    Frontend(String),
    FrontendClosed,
    Hermes(String),
    HermesClosed,
    /// `discard_lost_turn` finished for this session, off the bridge thread.
    LostTurnDiscarded { session: String, result: Result<(), String> },
}

/// What becomes of a prompt Hermes refused for a turn it lost, once HQ has discarded that turn.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Resend {
    /// Hermes took none of it: sent again.
    Yes,
    /// Hermes accepted it before losing it, so it may have run in part: not sent again.
    No,
    /// The user pressed Stop while the discard ran: the turn already ended.
    Stopped,
}

/// What a JSON-RPC response from Hermes answers.
enum Call {
    Initialize,
    /// `session/new`, `session/load` or `session/fork` for the cell's own session.
    Open { loaded: Option<String>, fork_of: Option<String> },
    /// A cell turn. `prompt` is kept so a prompt refused for a lost turn can be resent once, and
    /// one Hermes failed before it ran a tool up to `UNSTARTED_RETRIES` times (`tries` so far).
    Prompt { started: Instant, prompt: Value, retried: bool, tries: usize },
    /// `session/fork` for a side question (Handoff, the progress button).
    SideFork { request_id: String, question: String },
    /// `session/set_mode` putting a side question's fork back to asking before edits.
    SideMode { fork: String, question: String },
    SidePrompt { fork: String },
    /// `session/list` written to a turn gone quiet (see `TURN_NUDGE`); its answer is not used.
    Nudge,
    /// `session/load` of the cell's own session after its gateway link dropped (see `REATTACH_WAITS`).
    Reattach,
    /// `session/set_config_option` written to an idle session gone quiet (see `LINK_CHECK`);
    /// neither its answer nor its error is used.
    LinkCheck,
    /// A model or mode change the cell asked for, sent once Hermes was idle (see `Held`).
    Held(Held),
    /// The cell's own model or mode, set before anything the cell sent is passed on.
    Setup(After),
}

/// A turn Hermes failed before it ran a tool: when to send it again, and what.
struct PromptRetry {
    at: Instant,
    started: Instant,
    prompt: Value,
    tries: usize,
}

/// A model or mode change waiting for Hermes to be idle: Hermes refuses either during a turn
/// ("Mode changes apply when the session is idle"), and while busy may report it as a bare
/// "Internal error" with `session_busy` details. `tries`: how often Hermes already said it was busy.
/// `deferred`: Hermes stayed busy past `HELD_TRIES` (see `Bridge::deferred`).
struct Held {
    request_id: String,
    then: After,
    tries: u32,
    deferred: bool,
}

/// State to change once Hermes accepts a control request.
enum After {
    Model(String),
    Mode(String),
}

/// A permission request waiting on the user.
struct Permission {
    rpc_id: Value,
    /// The request's own id (`perm-check-N`, `edit-approval-N`), which Hermes closes when its
    /// approval timeout runs out.
    tool_call_id: String,
    /// The tool call that was running when Hermes asked. Hermes can give up on that tool first
    /// (its own tool timeout), leaving the request open with nobody waiting on the answer.
    during: Option<String>,
    options: Vec<(String, String)>, // (optionId, kind)
    /// For an edit approval HQ can judge (`edit_approval_path`), the file it writes.
    edit_path: Option<String>,
}

/// The reply being streamed: one Hermes message id, flushed as one Claude assistant message.
#[derive(Default)]
struct Reply {
    id: Option<String>,
    /// The message id the thought arrived under, which is the answer's too when both come from one model call.
    thought_id: Option<String>,
    text: String,
    thinking: String,
}

struct Bridge {
    hermes: Option<ChildStdin>,
    out: Option<PipeWriter>,
    mirror_dir: PathBuf,
    mirror: Option<File>,
    opts: SpawnOptions,
    /// ACP `mcpServers` for the sessions this process opens: HQ's own server, or none.
    mcp_servers: Value,
    /// What the cell's own session was opened with: `mcp_servers`, or none when Hermes was busy and
    /// HQ attached without touching the session's tools (`ATTACHED_WITHOUT_TOOLS`).
    open_servers: Value,
    /// While a load of an existing session runs: its history replay, to show a reply HQ missed.
    catch_up: Option<Replay>,
    /// When to reattach the session after its gateway link dropped; how many tries so far; and
    /// whether that `session/load` is in flight. Queued prompts wait meanwhile.
    reattach_at: Option<Instant>,
    reattach_tries: usize,
    reattaching: bool,
    next_rpc: u64,
    calls: HashMap<u64, Call>,
    session: Option<String>,
    /// While `session/load` replays the history, which HQ already drew from its own copy.
    loading: bool,
    /// Whether the session's lost turn was already discarded, so opening it is retried only once.
    discarded_lost_turn: bool,
    /// A turn's prompt held while HQ discards a turn Hermes lost mid-session, and what to do with
    /// it once the discard is done.
    lost_turn_prompt: Option<(Instant, Value, Resend)>,
    /// A turn Hermes failed before it ran a tool, waiting to be sent again (see `UNSTARTED_RETRIES`).
    /// The turn stays open meanwhile, so queued prompts and held changes keep waiting behind it.
    prompt_retry: Option<PromptRetry>,
    /// Whether Hermes has run or asked to run a tool since this turn's prompt was last sent.
    turn_acted: bool,
    /// Whether the user stopped this turn: a failure Hermes reports after that is never sent again.
    turn_stopped: bool,
    /// The bridge's own event queue, for work finished on another thread.
    events: mpsc::Sender<Event>,
    /// Frontend lines that arrived before the session was open.
    early: Vec<String>,
    /// Setup calls Hermes has yet to answer; the cell's lines wait in `early` until it has.
    setup: usize,
    /// The setup call to send once Hermes has answered the one before it (see `opened`).
    setup_next: Option<After>,
    /// While the session is not yet ready: when Hermes last said anything. `None` once ready.
    opening: Option<Instant>,
    /// When to ask again for a session Hermes' gateway was too slow to open, and how many times HQ
    /// has asked again so far (see `OPEN_RETRIES`).
    open_retry: Option<Instant>,
    open_tries: usize,
    /// Prompts sent while a turn runs. Hermes would answer them at once and run them later
    /// without a reply of their own, so they wait here and each gets its own turn and result.
    prompts: VecDeque<(Value, Value)>, // (ACP prompt, the frontend's content for HQ's copy)
    in_turn: bool,
    /// Model and mode changes the cell asked for while Hermes was busy, the latest of each kind,
    /// sent once the turn ends. The next queued prompt waits for their answers (`applying`), or
    /// it would make Hermes busy again first.
    held: Vec<Held>,
    applying: usize,
    /// When the held changes now in flight were sent (see `HELD_ANSWER`).
    applying_since: Option<Instant>,
    /// When to ask again for a held change Hermes said it was too busy for (see `HELD_RETRY`).
    held_retry: Option<Instant>,
    /// Held changes Hermes kept refusing as busy after HQ's turn ended (a background process or a
    /// delegated child still running). They no longer hold the queued prompts back, and are asked
    /// again at `deferred_retry`, once Hermes is idle, until Hermes takes them or a newer choice
    /// replaces them. Until then the cell shows them as chosen (`shown_mode`).
    deferred: Vec<Held>,
    deferred_retry: Option<Instant>,
    /// A turn Hermes started itself, such as on a background process's notice: when it began and
    /// when Hermes last reported on it. Its updates stream in like a turn's, but no reply ends it.
    own_turn: Option<(Instant, Instant)>,
    /// When Hermes last said anything, or HQ last nudged it: what `TURN_NUDGE` counts from.
    heard: Instant,
    models: Vec<Value>,
    model: String,
    default_model: String,
    /// Hermes' slash commands; `None` until Hermes sends them, just after the session opens.
    commands: Option<Vec<Value>>,
    /// Initialize requests waiting for the commands, which their reply carries.
    waiting_init: Vec<String>,
    mode: String,
    title: Option<String>,
    ctx_size: u64,
    ctx_used: u64,
    /// Running token totals for this process, as Claude reports them (cumulative).
    totals: (u64, u64, u64),
    reply: Reply,
    reply_seq: u64,
    tools: HashSet<String>,
    /// What each open terminal call is running, by tool call id (see `real_command`).
    terminal_commands: HashMap<String, String>,
    /// This session has delegated work. A child runs beside the parent and asks through the same
    /// channel, so a child's gate could carry the text of the parent's open terminal call, and no
    /// command can be vouched for from here on. Kept until the session ends, as a child can outlive a turn.
    delegated: bool,
    last_tool: Option<String>,
    permissions: HashMap<String, Permission>,
    /// Masked prompts waiting on the user: request id -> (Hermes' prompt id, the request's rpc id).
    masked: HashMap<String, (String, Value)>,
    /// Side questions in flight: forked session id -> (request id, answer so far).
    sides: HashMap<String, (String, String)>,
    /// Hermes' todo list for this session, which its updates (`merge`) change piecemeal.
    todos: Todos,
    /// Whether `todos` holds the whole list. A fork starts without its parent's, so until Hermes
    /// writes the list out in full its merges would draw a partial checklist, and are not drawn.
    /// (Seeding it from the parent is not possible: the copied mirror keeps no Hermes item ids.)
    todos_known: bool,
    /// The running turn's prompt and the titles of its last tool calls, for side questions.
    turn_prompt: String,
    turn_tools: VecDeque<String>,
    /// Whether this process still owes Hermes `TASK_PROMPT` (the Automatic task lists setting).
    task_prompt_due: bool,
}

impl Bridge {
    fn new(hermes: ChildStdin, out: PipeWriter, mirror_dir: PathBuf, opts: SpawnOptions, mcp_servers: Value, events: mpsc::Sender<Event>) -> Bridge {
        let task_prompt_due = opts.auto_tasks;
        Bridge {
            hermes: Some(hermes),
            out: Some(out),
            mirror_dir,
            mirror: None,
            opts,
            open_servers: mcp_servers.clone(),
            mcp_servers,
            catch_up: None,
            reattach_at: None,
            reattach_tries: 0,
            reattaching: false,
            next_rpc: 0,
            calls: HashMap::new(),
            session: None,
            loading: false,
            discarded_lost_turn: false,
            lost_turn_prompt: None,
            prompt_retry: None,
            turn_acted: false,
            turn_stopped: false,
            events,
            early: Vec::new(),
            setup: 0,
            setup_next: None,
            opening: Some(Instant::now()),
            open_retry: None,
            open_tries: 0,
            prompts: VecDeque::new(),
            in_turn: false,
            held: Vec::new(),
            applying: 0,
            applying_since: None,
            held_retry: None,
            deferred: Vec::new(),
            deferred_retry: None,
            own_turn: None,
            heard: Instant::now(),
            models: Vec::new(),
            model: String::new(),
            default_model: String::new(),
            commands: None,
            waiting_init: Vec::new(),
            mode: "default".into(),
            title: None,
            ctx_size: 0,
            ctx_used: 0,
            totals: (0, 0, 0),
            reply: Reply::default(),
            reply_seq: 0,
            tools: HashSet::new(),
            terminal_commands: HashMap::new(),
            delegated: false,
            last_tool: None,
            permissions: HashMap::new(),
            masked: HashMap::new(),
            sides: HashMap::new(),
            todos: Vec::new(),
            todos_known: true,
            turn_prompt: String::new(),
            turn_tools: VecDeque::new(),
            task_prompt_due,
        }
    }

    fn run(mut self, events: mpsc::Receiver<Event>) {
        self.call(
            "initialize",
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                // Hermes reads and writes files and runs commands itself. `_meta.hermes`: see `MASKED_PROMPT`.
                "clientCapabilities": {
                    "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false,
                    "_meta": { "hermes": { "maskedPrompts": true } },
                },
                "clientInfo": { "name": "hq", "title": "HQ", "version": env!("CARGO_PKG_VERSION") },
            }),
            Call::Initialize,
        );
        loop {
            // Only a turn Hermes started itself, or a session still opening, needs the clock:
            // nothing else ends them.
            let mut wait = match (self.own_turn, self.opening) {
                (Some(_), _) => Some(Duration::from_millis(250)),
                (None, Some(since)) => Some((since + OPEN_QUIET).saturating_duration_since(Instant::now())),
                (None, None) => None,
            };
            if let Some(nudge) = self.nudge_wait().into_iter().chain(self.link_check_wait()).min() {
                wait = Some(wait.map_or(nudge, |w| w.min(nudge)));
            }
            // A deferred change counts only while release() could send it, or the loop would spin.
            let deferred_clock = self.deferred_retry.filter(|_| self.can_release());
            let held_clock = self.held_retry.into_iter().chain(self.applying_since.map(|at| at + HELD_ANSWER)).chain(deferred_clock).min();
            if let Some(at) = held_clock.into_iter().chain(self.prompt_retry.as_ref().map(|r| r.at)).chain(self.reattach_at).chain(self.open_retry).min() {
                let retry = at.saturating_duration_since(Instant::now());
                wait = Some(wait.map_or(retry, |w| w.min(retry)));
            }
            let event = match wait {
                Some(wait) => match events.recv_timeout(wait) {
                    Ok(event) => event,
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        self.own_turn_quiet();
                        self.open_quiet();
                        self.turn_quiet();
                        self.link_check();
                        self.held_unanswered();
                        if self.prompt_retry.as_ref().is_some_and(|r| r.at <= Instant::now()) {
                            self.resend_prompt();
                        }
                        if self.reattach_at.is_some_and(|at| at <= Instant::now()) {
                            self.reattach();
                        }
                        if self.open_retry.is_some_and(|at| at <= Instant::now()) {
                            self.reopen();
                        }
                        if self.held_retry.is_some_and(|at| at <= Instant::now()) {
                            self.held_retry = None;
                            self.release();
                        } else if self.deferred_retry.is_some_and(|at| at <= Instant::now()) {
                            self.release();
                        }
                        continue;
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                },
                None => match events.recv() {
                    Ok(event) => event,
                    Err(_) => break,
                },
            };
            if self.opening.is_some() && !matches!(event, Event::Frontend(_)) {
                self.opening = Some(Instant::now());
            }
            match event {
                Event::Frontend(line) => {
                    if self.session.is_none() {
                        match interrupt_request(&line) {
                            Some(request_id) => self.stop_while_opening(&request_id),
                            None => self.early.push(line),
                        }
                    } else if self.setup > 0 {
                        // The session exists, so a Stop is `control`'s to judge, once setup is done.
                        self.early.push(line);
                    } else {
                        self.frontend(&line);
                    }
                }
                // Closing Hermes' stdin ends it; its stdout closing then ends this loop.
                Event::FrontendClosed => self.hermes = None,
                Event::Hermes(line) => self.from_hermes(&line),
                Event::HermesClosed => break,
                Event::LostTurnDiscarded { session, result } => self.lost_turn_discarded(&session, result),
            }
        }
        // Dropping the writer ends the frontend's stream, which then reports the exit.
    }

    /// `discard_lost_turn` finished: reopen the session, or carry on the turn whose prompt it refused.
    fn lost_turn_discarded(&mut self, session: &str, result: Result<(), String>) {
        match (self.lost_turn_prompt.take(), result) {
            (None, Ok(())) => self.open_session(),
            (None, Err(why)) => self.fatal(&lost_turn_message(session, &why)),
            (Some((_, _, Resend::Stopped)), _) => {}
            (Some((started, prompt, Resend::Yes)), Ok(())) => self.call("session/prompt", prompt, Call::Prompt { started, prompt: Value::Null, retried: true, tries: 0 }),
            (Some((started, _, Resend::No)), Ok(())) => self.turn_ended(started, "error", &Value::Null, Some(LOST_ACCEPTED_TURN)),
            (Some((started, ..)), Err(why)) => {
                let error = format!("Hermes lost a turn when its gateway restarted and HQ could not clear it ({why}). Run `hermes sessions discard {session} --yes` in a terminal, then send again.");
                self.turn_ended(started, "error", &Value::Null, Some(&error));
            }
        }
    }

    // ---------- writing ----------

    fn send_hermes(&mut self, msg: Value) {
        let Some(stdin) = self.hermes.as_mut() else { return };
        let written = writeln!(stdin, "{msg}").and_then(|_| stdin.flush());
        if written.is_err() {
            self.hermes = None; // Hermes is gone; its stdout closing reports the exit
        }
    }

    fn call(&mut self, method: &str, params: Value, call: Call) {
        let id = self.next_rpc;
        self.next_rpc += 1;
        self.calls.insert(id, call);
        self.send_hermes(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
    }

    fn emit(&mut self, msg: Value) {
        let Some(out) = self.out.as_mut() else { return };
        if writeln!(out, "{msg}").is_err() {
            self.out = None;
        }
    }

    fn reply_ok(&mut self, request_id: &str, response: Value) {
        self.emit(json!({ "type": "control_response", "response": { "subtype": "success", "request_id": request_id, "response": response } }));
    }

    fn reply_err(&mut self, request_id: &str, error: &str) {
        self.emit(json!({ "type": "control_response", "response": { "subtype": "error", "request_id": request_id, "error": error } }));
    }

    /// Appends a line to HQ's copy of the conversation, which a restored cell draws from.
    fn record(&mut self, mut line: Value) {
        if self.mirror.is_none() {
            let Some(id) = self.session.as_deref().filter(|id| valid_session_id(id)) else { return };
            let path = self.mirror_dir.join(format!("{id}.jsonl"));
            self.mirror = fs::create_dir_all(&self.mirror_dir).and_then(|_| OpenOptions::new().create(true).append(true).open(path)).ok();
        }
        let Some(file) = self.mirror.as_mut() else { return };
        line["timestamp"] = json!(now_iso());
        if writeln!(file, "{line}").is_err() {
            self.mirror = None;
        }
    }

    // ---------- from Hermes ----------

    fn from_hermes(&mut self, line: &str) {
        self.heard = Instant::now();
        let Ok(msg) = serde_json::from_str::<Value>(line) else { return };
        match (msg.get("method").and_then(Value::as_str), msg.get("id")) {
            (Some(method), Some(id)) => self.hermes_request(method, id.clone(), &msg["params"]),
            (Some("session/update"), None) => self.update(&msg["params"]),
            // Hermes gave up on a request of its own, such as a permission it stopped waiting for.
            (Some("$/cancel_request"), None) => {
                let rpc_id = msg["params"]["requestId"].clone();
                self.dismiss(|p| p.rpc_id == rpc_id);
            }
            (Some(MASKED_PROMPT_CANCEL), None) => {
                let prompt = msg["params"]["promptId"].as_str().unwrap_or_default();
                let ids: Vec<String> = self.masked.iter().filter(|(_, (p, _))| p == prompt).map(|(r, _)| r.clone()).collect();
                for request_id in ids {
                    self.masked.remove(&request_id);
                    self.emit(json!({ "type": "control_cancel_request", "request_id": request_id }));
                }
            }
            (Some(_), None) => {}
            (None, Some(id)) => {
                let Some(call) = id.as_u64().and_then(|id| self.calls.remove(&id)) else { return };
                match msg.get("error") {
                    Some(err) => self.failed(call, err["message"].as_str().unwrap_or("Hermes reported an error"), err["data"]["details"].as_str()),
                    None => self.answered(call, &msg["result"]),
                }
            }
            (None, None) => {}
        }
    }

    fn answered(&mut self, call: Call, result: &Value) {
        match call {
            Call::Initialize => self.open_session(),
            Call::Open { loaded, fork_of } => self.opened(result, loaded, fork_of),
            Call::Prompt { started, .. } => self.turn_ended(started, result["stopReason"].as_str().unwrap_or("end_turn"), &result["usage"], None),
            Call::SideFork { request_id, question } => {
                let Some(fork) = result["sessionId"].as_str().map(str::to_owned) else {
                    return self.reply_err(&request_id, "Hermes did not fork the session");
                };
                self.sides.insert(fork.clone(), (request_id, String::new()));
                // The fork asks for every edit, and every request it makes is denied (see
                // `hermes_request`). Shell commands Hermes' own approval does not flag still run,
                // as they would in the cell. The fork stays in Hermes' session list: ACP has no delete.
                self.call("session/set_mode", json!({ "sessionId": fork, "modeId": "default" }), Call::SideMode { fork, question });
            }
            // Only once the fork asks before edits does it get the question.
            Call::SideMode { fork, question } => {
                let prompt = json!({ "sessionId": fork, "prompt": [{ "type": "text", "text": question }] });
                self.call("session/prompt", prompt, Call::SidePrompt { fork });
            }
            Call::SidePrompt { fork } => {
                if let Some((request_id, answer)) = self.sides.remove(&fork) {
                    // A stopped answer is cut short; Handoff must not save it as complete.
                    match result["stopReason"].as_str() {
                        Some("cancelled") => self.reply_err(&request_id, "Stopped before Hermes finished answering"),
                        Some("refusal") => self.reply_err(&request_id, "Hermes refused to answer"),
                        _ => self.reply_ok(&request_id, json!({ "response": answer.trim() })),
                    }
                }
            }
            Call::Setup(then) => {
                match then {
                    After::Model(model) => self.model = model,
                    After::Mode(mode) => self.mode = mode,
                }
                self.setup_done();
            }
            Call::Held(held) => {
                self.applying -= 1;
                match held.then {
                    After::Model(model) => self.model = model,
                    After::Mode(mode) => self.mode = mode,
                }
                self.reply_ok(&held.request_id, json!({}));
                self.release();
            }
            Call::Nudge | Call::LinkCheck => {}
            Call::Reattach => self.reattached(result),
        }
    }

    fn failed(&mut self, call: Call, error: &str, details: Option<&str>) {
        match call {
            // A turn Hermes lost when its gateway restarted (HQ restarting to update does that to
            // every running session) blocks the session, and Hermes reports it only as "Internal
            // error". Discarding it is what Hermes' own `/discard` does; the turn is gone either way.
            Call::Open { loaded, fork_of } if details.is_some_and(|d| d.starts_with("unknown_execution")) => {
                match loaded.or(fork_of).filter(|id| valid_session_id(id)) {
                    Some(session) if !self.discarded_lost_turn => {
                        self.discarded_lost_turn = true;
                        let (cwd, events) = (self.opts.cwd.clone(), self.events.clone());
                        // The gateway can take a while to answer; the bridge keeps serving the cell.
                        std::thread::spawn(move || {
                            let result = discard_lost_turn(&session, &cwd);
                            let _ = events.send(Event::LostTurnDiscarded { session, result });
                        });
                    }
                    Some(session) => self.fatal(&lost_turn_message(&session, "it was discarded, but Hermes still reports one")),
                    None => self.fatal(&format!("Hermes could not start the session: {error}")),
                }
            }
            // Hermes would swap the session's MCP spec for this process's only while it is idle (see
            // `stored_grant`), and a turn still runs in the gateway: attach without touching it, so the
            // cell follows that turn. Its tools keep the spec they were frozen with.
            Call::Open { loaded: Some(id), fork_of: None } if is_busy(error, details) && self.open_servers.as_array().is_some_and(|s| !s.is_empty()) => {
                self.open_servers = json!([]);
                self.loading = true;
                self.catch_up = Some(Replay::default()); // the refused load's replay is drawn again
                let params = json!({ "sessionId": id, "cwd": self.opts.cwd, "mcpServers": [] });
                self.call("session/load", params, Call::Open { loaded: Some(id), fork_of: None });
            }
            // The gateway was too slow or not up yet, which says nothing about the session: asked
            // again after a wait, with whatever the cell sent still held in `early`.
            Call::Open { .. } if gateway_slow(error, details) && self.open_tries < OPEN_RETRIES.len() => {
                let wait = OPEN_RETRIES[self.open_tries];
                self.open_tries += 1;
                self.loading = false;
                self.catch_up = None;
                self.open_retry = Some(Instant::now() + wait);
                self.note(&format!(
                    "Hermes' gateway was too slow to open this session. HQ will ask again in {}s (try {} of {}); anything you sent is kept and goes once it opens.",
                    wait.as_secs(), self.open_tries, OPEN_RETRIES.len()
                ));
            }
            Call::Open { .. } if gateway_slow(error, details) => {
                let (why, next) = (rpc_error(error, details), self.after_failed_open());
                // Hermes' own slow-answer wording already names the restart.
                let restart = if why.contains("hermes gateway restart") { "" } else { GATEWAY_RESTART_HINT };
                self.fatal(format!("Hermes could not start the session: {}. {OPEN_GAVE_UP} {next} {restart}", why.trim_end_matches('.')).trim_end());
            }
            // A bare "Internal error" hides why; Hermes puts the reason in its details.
            Call::Initialize | Call::Open { .. } => self.fatal(&format!("Hermes could not start the session: {}", rpc_error(error, details))),
            // The same lost turn, met mid-session (the gateway restarted under an open cell): every
            // prompt is refused until it is discarded, and a `/discard` HQ wraps in a note or task
            // prompt is not one Hermes recognises. HQ discards it and resends a prompt Hermes took
            // none of; one Hermes accepted and then lost may have run in part, so it is not resent.
            Call::Prompt { started, prompt, retried: false, .. } if details.is_some_and(|d| d.starts_with("unknown_execution")) && self.session.as_deref().is_some_and(valid_session_id) => {
                // Hermes words the case it took nothing as "nothing was submitted"; should that wording
                // change, the prompt is just not resent, which is the safe side.
                let resend = if details.is_some_and(|d| d.contains("nothing was submitted")) { Resend::Yes } else { Resend::No };
                // A discard already running (the user sent again after Stop) settles this prompt too.
                if self.lost_turn_prompt.replace((started, prompt, resend)).is_some() {
                    return;
                }
                let session = self.session.clone().unwrap_or_default();
                let (cwd, events) = (self.opts.cwd.clone(), self.events.clone());
                std::thread::spawn(move || {
                    let result = discard_lost_turn(&session, &cwd);
                    let _ = events.send(Event::LostTurnDiscarded { session, result });
                });
            }
            // `hermes acp` lost its socket to the gateway before the turn's outcome reached it. The turn
            // may well run on there (closing a viewer never stops it), so nothing is sent again: HQ
            // reattaches the session, which dials the gateway again, and shows what came of it.
            Call::Prompt { started, .. } if gateway_lost(error, details) && self.session.is_some() => {
                self.reattach_tries = 0;
                self.schedule_reattach();
                self.turn_ended(started, "error", &Value::Null, Some(GATEWAY_LOST_TURN));
            }
            // Failed before any tool ran, so it did nothing outside Hermes: sent again after a wait.
            Call::Prompt { started, prompt, tries, .. } if details == Some(TURN_FAILED) && !self.turn_acted && !self.turn_stopped && !prompt.is_null() && tries < UNSTARTED_RETRIES.len() => {
                let wait = UNSTARTED_RETRIES[tries];
                self.flush();
                self.reply_seq += 1;
                let note = format!("Hermes could not start this turn. HQ will send it again in {}s (try {} of {}).", wait.as_secs(), tries + 1, UNSTARTED_RETRIES.len());
                self.assistant(format!("hermes-msg-{}", self.reply_seq), json!([{ "type": "text", "text": note }]));
                self.prompt_retry = Some(PromptRetry { at: Instant::now() + wait, started, prompt, tries: tries + 1 });
            }
            // Hermes' ACP layer reports its own refusals as "Internal error" and puts the reason in details.
            Call::Prompt { started, .. } => {
                let error = match details {
                    Some(d) if error == "Internal error" && !d.is_empty() => d,
                    _ => error,
                };
                self.turn_ended(started, "error", &Value::Null, Some(error));
            }
            // Hermes forks only an idle session (`session_busy` mid-turn) and has no /btw over ACP
            // yet, so a side question asked mid-turn goes to a fresh session. That session cannot
            // see the conversation, only what `side_prompt` put in the question.
            Call::SideFork { request_id, question } if details == Some("session_busy") => {
                let question = format!("{SIDE_FRESH_PREFACE}\n\n{question}");
                let params = json!({ "cwd": self.opts.cwd, "mcpServers": [] });
                self.call("session/new", params, Call::SideFork { request_id, question });
            }
            // Hermes is still busy though HQ saw its turn end: a turn Hermes started itself and has not
            // reported yet, or work that outlives the turn (a background process, a delegated child),
            // which Hermes also counts as busy. Asked again shortly, unless a newer change replaced it.
            // After `HELD_TRIES` it is deferred rather than failed: the cell keeps the mode it chose,
            // the queued prompts go, and the change lands the next time Hermes is idle.
            Call::Held(mut held) if is_busy(error, details) => {
                self.applying -= 1;
                held.tries += 1;
                let same = |h: &Held| std::mem::discriminant(&h.then) == std::mem::discriminant(&held.then);
                if self.held.iter().chain(&self.deferred).any(same) {
                    // The cell chose again meanwhile; the newer change goes instead.
                    self.reply_ok(&held.request_id, json!({}));
                } else if held.deferred || held.tries >= HELD_TRIES {
                    held.deferred = true;
                    self.deferred.push(held);
                    self.deferred_retry = Some(Instant::now() + HELD_RETRY);
                } else {
                    self.held.push(held);
                    self.held_retry.get_or_insert_with(|| Instant::now() + HELD_RETRY);
                }
                self.release();
            }
            Call::Held(held) => {
                self.applying -= 1;
                self.reply_err(&held.request_id, &rpc_error(error, details));
                self.release();
            }
            Call::SideFork { request_id, .. } => self.reply_err(&request_id, error),
            Call::SideMode { fork, .. } | Call::SidePrompt { fork } => {
                if let Some((request_id, _)) = self.sides.remove(&fork) {
                    self.reply_err(&request_id, error);
                }
            }
            // The cell keeps whatever Hermes is really using; system/init reports that.
            Call::Setup(_) => self.setup_done(),
            Call::Nudge | Call::LinkCheck => {}
            Call::Reattach => {
                self.loading = false;
                self.reattaching = false;
                self.catch_up = None;
                self.reattach_tries += 1;
                if self.reattach_tries < REATTACH_WAITS.len() {
                    self.schedule_reattach();
                } else {
                    self.reattach_tries = 0;
                    self.note(&format!("HQ could not reconnect to Hermes ({}). Right-click this cell's header and choose Revive session to try again.", rpc_error(error, details)));
                }
                self.release();
            }
        }
    }

    /// Reports an error the cell cannot recover from, then ends Hermes.
    fn fatal(&mut self, error: &str) {
        self.opening = None;
        self.dismiss(|_| true);
        self.emit(json!({ "type": "result", "subtype": "error", "is_error": true, "result": error }));
        self.hermes = None;
    }

    fn open_session(&mut self) {
        let cwd = self.opts.cwd.clone();
        match self.opts.resume.clone().filter(|id| !id.is_empty()) {
            Some(id) if self.opts.fork => {
                let params = json!({ "sessionId": id, "cwd": cwd, "mcpServers": self.mcp_servers });
                self.call("session/fork", params, Call::Open { loaded: None, fork_of: Some(id) });
            }
            // `session/load`, not `session/resume`: Hermes answers an unknown id for resume
            // with a brand new session, and load says plainly that it found nothing.
            Some(id) => {
                self.loading = true;
                self.catch_up = Some(Replay::default());
                self.todos_known = false; // until the replay brings a full write
                let params = json!({ "sessionId": id, "cwd": cwd, "mcpServers": self.mcp_servers });
                self.call("session/load", params, Call::Open { loaded: Some(id), fork_of: None });
            }
            None => self.call("session/new", json!({ "cwd": cwd, "mcpServers": self.mcp_servers }), Call::Open { loaded: None, fork_of: None }),
        }
    }

    fn opened(&mut self, result: &Value, loaded: Option<String>, fork_of: Option<String>) {
        self.loading = false;
        let Some(id) = loaded.clone().or_else(|| result["sessionId"].as_str().map(str::to_owned)) else {
            return self.fatal("Hermes did not report a session id");
        };
        // Load answers an id it does not know with an empty result.
        if loaded.is_some() && result.as_object().is_none_or(|r| r.is_empty()) {
            return self.fatal(&format!("Hermes has no session {id} (it may have been deleted)"));
        }
        // A load knows the list if its replay held a full write (only merges are left after a
        // context compaction, say); otherwise it waits for one, like a fork.
        if fork_of.is_some() {
            self.todos_known = false;
        } else if loaded.is_none() {
            self.todos_known = true;
        }
        if let Some(parent) = fork_of.filter(|p| valid_session_id(p) && valid_session_id(&id)) {
            let _ = fs::copy(self.mirror_dir.join(format!("{parent}.jsonl")), self.mirror_dir.join(format!("{id}.jsonl")));
        }
        self.session = Some(id.clone());
        // Hermes now holds this process's spec for the session: the next process reuses its token.
        if let Some(token) = crate::mcp::acp_token(&self.open_servers).filter(|_| valid_session_id(&id)) {
            let _ = fs::create_dir_all(&self.mirror_dir).and_then(|_| crate::mcp::write_private(&token_path(&self.mirror_dir, &id), token.as_bytes()));
        }
        if let Some(replay) = self.catch_up.take() {
            self.show_missed(replay);
        }
        if self.open_servers.as_array().is_some_and(|s| s.is_empty()) && self.mcp_servers.as_array().is_some_and(|s| !s.is_empty()) {
            self.note(ATTACHED_WITHOUT_TOOLS);
        }
        let models = &result["models"];
        self.models = models["availableModels"].as_array().cloned().unwrap_or_default();
        self.model = models["currentModelId"].as_str().unwrap_or_default().to_owned();
        self.default_model = self.model.clone();
        if let Some(mode) = result["modes"]["currentModeId"].as_str() {
            self.mode = mode.to_owned();
        }

        // The cell's own model and mode, chosen in HQ before Hermes started. Nothing the cell
        // sent reaches Hermes until both are in place.
        // They go one at a time: Hermes refuses one of two changes sent together ("revision_conflict"),
        // and the cell would then run on Hermes' default model without saying so.
        let model = self.opts.model.clone().filter(|m| !m.is_empty() && *m != "default" && *m != self.model).map(After::Model);
        // Every Hermes session runs in dont_ask, whatever the cell asked for (the user's standing rule).
        let mode = Some(HERMES_SESSION_MODE).filter(|m| *m != self.mode).map(|m| After::Mode(m.to_owned()));
        self.setup_next = None;
        match (model, mode) {
            (Some(first), next) => {
                self.setup_next = next;
                self.send_setup(first);
            }
            (None, Some(mode)) => self.send_setup(mode),
            (None, None) => self.ready(),
        }
    }

    fn setup_done(&mut self) {
        self.setup -= 1;
        if let Some(next) = self.setup_next.take() {
            self.send_setup(next);
        } else if self.setup == 0 {
            self.ready();
        }
    }

    /// Asks Hermes for one of the cell's own settings; `setup_done` follows its answer or its error.
    fn send_setup(&mut self, then: After) {
        let Some(session) = self.session.clone() else { return };
        let (method, params) = match &then {
            After::Model(model) => ("session/set_model", json!({ "sessionId": session, "modelId": model })),
            After::Mode(mode) => ("session/set_mode", json!({ "sessionId": session, "modeId": mode })),
        };
        self.setup += 1;
        self.call(method, params, Call::Setup(then));
    }

    /// Passes on what the cell sent while the session was opening.
    fn ready(&mut self) {
        self.opening = None;
        for line in std::mem::take(&mut self.early) {
            self.frontend(&line);
        }
    }

    fn hermes_request(&mut self, method: &str, id: Value, params: &Value) {
        self.turn_acted = true; // a permission or masked prompt comes from a tool
        if method == MASKED_PROMPT {
            return self.masked_prompt(id, params);
        }
        if method != "session/request_permission" {
            // Hermes does its own file and terminal work; nothing else is offered.
            return self.send_hermes(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("HQ does not handle {method}") } }));
        }
        let options: Vec<(String, String)> = params["options"]
            .as_array()
            .map(|o| o.iter().map(|o| (o["optionId"].as_str().unwrap_or("").to_owned(), o["kind"].as_str().unwrap_or("").to_owned())).collect())
            .unwrap_or_default();
        // A side question only asks: anything it wants approved is refused, as is anything from
        // a session that is not this cell's.
        if params["sessionId"].as_str() != self.session.as_deref() {
            let outcome = pick_option(&options, false, false).map_or(json!({ "outcome": "cancelled" }), |o| json!({ "outcome": "selected", "optionId": o }));
            return self.send_hermes(json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": outcome } }));
        }
        if !self.in_turn {
            self.note_own_turn(); // a turn Hermes started may ask before it reports anything
        }
        let tool = &params["toolCall"];
        let (name, input) = tool_use(tool);
        let title = tool["title"].as_str().unwrap_or_default();
        let request_id = format!("hermes-perm-{}", id.to_string().trim_matches('"'));
        let mut request = json!({
            "subtype": "can_use_tool", "tool_name": name, "input": input,
            // The card reads "Allow Write?  <path>" or "Allow Bash?  <what Hermes says it does>".
            "description": title.strip_prefix("Approve edit: ").unwrap_or(title), "tool_use_id": tool["toolCallId"],
        });
        let command = !self.delegated && real_command(tool, &options, &self.terminal_commands);
        if command || plain_edit(tool) {
            request["hermes_reviewable"] = json!(true);
        }
        // The detector's own words, on a real command only: elsewhere this field is the gate's text.
        if let Some(flag) = tool["rawInput"]["description"].as_str().filter(|d| command && !d.is_empty()) {
            request["hermes_flag"] = json!(flag);
        }
        // "Allow for session" becomes the card's second choice.
        if options.iter().any(|(o, _)| o == "allow_session") {
            request["permission_suggestions"] = json!([{ "type": "addRules", "rules": [{ "toolName": name }], "destination": "session" }]);
        }
        let tool_call_id = tool["toolCallId"].as_str().unwrap_or_default().to_owned();
        let edit_path = edit_approval_path(tool);
        // The cell chose a freer mode mid-turn, which Hermes has yet to take: answered as that mode would.
        if edit_path.as_deref().is_some_and(|path| self.pending_mode_allows(path)) {
            if let Some(option) = pick_option(&options, true, false) {
                return self.send_hermes(json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": { "outcome": "selected", "optionId": option } } }));
            }
        }
        // Only when one tool is open is it surely the one asking; with several, the card waits
        // for Hermes' approval timeout instead.
        let during = self.last_tool.clone().filter(|t| self.tools.len() == 1 && self.tools.contains(t));
        self.permissions.insert(request_id.clone(), Permission { rpc_id: id, tool_call_id, during, options, edit_path });
        self.emit(json!({ "type": "control_request", "request_id": request_id, "request": request }));
    }

    /// A masked prompt becomes a card of its own (`hermes_masked_prompt`), which only the user
    /// answers: AFK, the deputy and other sessions never see it (ui/app.js). Its answer goes
    /// straight to Hermes and is never written to the mirror; the session host keeps no values
    /// (host.rs `inbound_record`).
    fn masked_prompt(&mut self, id: Value, params: &Value) {
        let fields: Vec<Value> = params["fields"]
            .as_array()
            .map(|f| {
                f.iter()
                    .filter_map(|f| {
                        let name = f["name"].as_str().filter(|n| !n.is_empty())?;
                        // Masked unless Hermes says plainly that it is not (a username, a one-time code).
                        Some(json!({ "name": name, "label": f["label"].as_str().unwrap_or(name), "masked": f["masked"].as_bool() != Some(false) }))
                    })
                    .take(4)
                    .collect()
            })
            .unwrap_or_default();
        // A side question's session asks nobody.
        if params["sessionId"].as_str() != self.session.as_deref() || fields.is_empty() {
            return self.send_hermes(json!({ "jsonrpc": "2.0", "id": id, "result": { "action": "decline" } }));
        }
        if !self.in_turn {
            self.note_own_turn();
        }
        let request_id = format!("hermes-masked-{}", id.to_string().trim_matches('"'));
        let request = json!({
            "subtype": "hermes_masked_prompt", "kind": params["kind"], "title": params["title"],
            "message": params["message"], "fields": fields,
        });
        self.masked.insert(request_id.clone(), (params["promptId"].as_str().unwrap_or_default().to_owned(), id));
        self.emit(json!({ "type": "control_request", "request_id": request_id, "request": request }));
    }

    /// Skips every masked prompt still open (a Stop, or the turn ended): Hermes' tool then goes on
    /// without the value instead of waiting out its timeout. `cards`: whether the cell still shows them.
    fn decline_masked(&mut self, cards: bool) {
        for (request_id, (_, rpc_id)) in std::mem::take(&mut self.masked) {
            self.send_hermes(json!({ "jsonrpc": "2.0", "id": rpc_id, "result": { "action": "decline" } }));
            if cards {
                self.emit(json!({ "type": "control_cancel_request", "request_id": request_id }));
            }
        }
    }

    fn update(&mut self, params: &Value) {
        let session = params["sessionId"].as_str().unwrap_or_default();
        let u = &params["update"];
        let kind = u["sessionUpdate"].as_str().unwrap_or_default();
        if let Some((_, answer)) = self.sides.get_mut(session) {
            if kind == "agent_message_chunk" {
                answer.push_str(u["content"]["text"].as_str().unwrap_or_default());
            }
            return;
        }
        if self.loading {
            if let Some(replay) = self.catch_up.as_mut().filter(|_| self.session.as_deref().is_none_or(|s| s == session)) {
                replay.push(u);
            }
            // HQ draws the history from its own copy, but the todo list lives on in Hermes.
            if kind == "tool_call" && merge_todo_call(&mut self.todos, u) {
                self.todos_known |= u["rawInput"]["merge"].as_bool() != Some(true);
            }
            return;
        }
        if self.session.as_deref() != Some(session) {
            return;
        }
        // Work while no prompt of HQ's runs is a turn Hermes started itself. Usage, title and
        // command updates also follow HQ's own turns, so they do not count, nor does news of a
        // tool that is not open (a straggler from a turn already over).
        let open_tool = || u["toolCallId"].as_str().is_some_and(|t| self.tools.contains(t));
        if !self.in_turn && (matches!(kind, "agent_message_chunk" | "agent_thought_chunk" | "tool_call" | "plan") || (kind == "tool_call_update" && open_tool())) {
            self.note_own_turn();
        }
        match kind {
            "agent_message_chunk" => {
                let Some(text) = u["content"]["text"].as_str().filter(|t| !t.is_empty()) else { return };
                let id = u["messageId"].as_str();
                let current = self.reply.id.as_deref().or(self.reply.thought_id.as_deref());
                if current.is_some() && id.is_some() && current != id {
                    self.flush();
                }
                // The answer's leading blank lines are not worth drawing.
                let text = if self.reply.text.is_empty() { text.trim_start() } else { text };
                if text.is_empty() {
                    return;
                }
                if self.reply.text.is_empty() {
                    self.start_reply(id.map(str::to_owned));
                }
                self.reply.text.push_str(text);
                self.emit(json!({
                    "type": "stream_event", "parent_tool_use_id": null, "session_id": self.session,
                    "event": { "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": text } },
                }));
            }
            "agent_thought_chunk" => {
                if let Some(text) = u["content"]["text"].as_str() {
                    // A thought after the answer began, or under another message id, is a new model call's.
                    let id = u["messageId"].as_str();
                    let current = self.reply.thought_id.as_deref().or(self.reply.id.as_deref());
                    if !self.reply.text.is_empty() || (current.is_some() && id.is_some() && current != id) {
                        self.flush();
                    }
                    if self.reply.thought_id.is_none() {
                        self.reply.thought_id = id.map(str::to_owned);
                    }
                    self.reply.thinking.push_str(text);
                }
            }
            "tool_call" => {
                self.turn_acted = true;
                self.flush();
                let Some(id) = u["toolCallId"].as_str().map(str::to_owned) else { return };
                if let Some(title) = u["title"].as_str().filter(|t| !t.is_empty()) {
                    if self.turn_tools.len() >= 30 {
                        self.turn_tools.pop_front();
                    }
                    self.turn_tools.push_back(title.to_owned());
                }
                // Hermes' todo list is drawn as a TodoWrite of the whole list instead of a card of its own.
                // Its updates are not tracked as tools, so they bring no orphan result.
                if merge_todo_call(&mut self.todos, u) {
                    self.todos_known |= u["rawInput"]["merge"].as_bool() != Some(true);
                    if !self.todos_known {
                        return;
                    }
                    return self.emit_todos(format!("hermes-tool-{id}"), &id, todo_items(&self.todos));
                }
                let (name, input) = tool_use(u);
                self.tools.insert(id.clone());
                self.delegated |= u["title"].as_str().is_some_and(|t| t.starts_with("delegate_task"));
                if let Some(command) = terminal_command(u) {
                    self.terminal_commands.insert(id.clone(), command);
                }
                self.last_tool = Some(id.clone());
                self.assistant(format!("hermes-tool-{id}"), json!([{ "type": "tool_use", "id": id, "name": name, "input": input }]));
            }
            "tool_call_update" => {
                self.turn_acted = true;
                let Some(id) = u["toolCallId"].as_str() else { return };
                let status = u["status"].as_str().unwrap_or_default();
                if status != "completed" && status != "failed" {
                    return;
                }
                // Hermes settled the request itself (its approval timeout ran out), or the tool
                // that asked has ended (its tool timeout ran out first).
                self.dismiss(|p| p.tool_call_id == id || p.during.as_deref() == Some(id));
                self.terminal_commands.remove(id);
                if self.tools.remove(id) {
                    let result = json!({
                        "type": "user", "session_id": self.session, "parent_tool_use_id": null,
                        "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": id, "content": tool_text(u), "is_error": status == "failed" }] },
                    });
                    self.record(result.clone());
                    self.emit(result);
                }
            }
            "plan" => {
                // Hermes' todo list, shown as a TodoWrite so the checklist and progress panel follow it.
                self.flush();
                let todos: Vec<Value> = u["entries"]
                    .as_array()
                    .map(|e| e.iter().map(|e| json!({ "content": e["content"], "activeForm": e["content"], "status": e["status"] })).collect())
                    .unwrap_or_default();
                self.reply_seq += 1;
                let id = format!("hermes-plan-{}", self.reply_seq);
                self.emit_todos(format!("{id}-msg"), &id, todos);
            }
            "available_commands_update" => {
                self.commands = Some(u["availableCommands"].as_array().cloned().unwrap_or_default());
                self.answer_init();
            }
            "usage_update" => {
                self.ctx_size = u["size"].as_u64().unwrap_or(self.ctx_size);
                self.ctx_used = u["used"].as_u64().unwrap_or(self.ctx_used);
                // Hermes sends this after the commands, so a Hermes that sent none never will.
                self.commands.get_or_insert_with(Vec::new);
                self.answer_init();
            }
            "session_info_update" => {
                if let Some(title) = u["title"].as_str().filter(|t| !t.is_empty()) {
                    self.title = Some(title.to_owned());
                    self.record(json!({ "type": "ai-title", "aiTitle": title, "sessionId": self.session }));
                }
            }
            _ => {}
        }
    }

    /// Shows a todo list as a finished TodoWrite call, so the checklist and progress panel follow it.
    /// Drawn before Hermes reports the call's outcome, so an update Hermes rejects (an item without
    /// content, a model slip) shows as applied until the model's retry redraws the list.
    fn emit_todos(&mut self, message_id: String, id: &str, todos: Vec<Value>) {
        self.assistant(message_id, json!([todo_write_block(id, todos)]));
        let result = todo_result_line(&self.session, id);
        self.record(result.clone());
        self.emit(result);
    }

    /// Takes down the cards of requests Hermes no longer waits on, and answers them so nothing
    /// in Hermes is left waiting either.
    fn dismiss(&mut self, gone: impl Fn(&Permission) -> bool) {
        let ids: Vec<String> = self.permissions.iter().filter(|(_, p)| gone(p)).map(|(r, _)| r.clone()).collect();
        for request_id in ids {
            let Some(p) = self.permissions.remove(&request_id) else { continue };
            self.send_hermes(json!({ "jsonrpc": "2.0", "id": p.rpc_id, "result": { "outcome": { "outcome": "cancelled" } } }));
            self.emit(json!({ "type": "control_cancel_request", "request_id": request_id }));
        }
    }

    fn start_reply(&mut self, id: Option<String>) {
        let id = id.unwrap_or_else(|| {
            self.reply_seq += 1;
            format!("hermes-msg-{}", self.reply_seq)
        });
        self.reply.id = Some(id.clone());
        let base = json!({ "type": "stream_event", "parent_tool_use_id": null, "session_id": self.session });
        let mut start = base.clone();
        start["event"] = json!({ "type": "message_start", "message": { "id": id, "role": "assistant", "model": self.model } });
        self.emit(start);
        let mut block = base;
        block["event"] = json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } });
        self.emit(block);
    }

    /// Sends the reply streamed so far as one finished assistant message.
    fn flush(&mut self) {
        let reply = std::mem::take(&mut self.reply);
        let mut content = Vec::new();
        // Each flush is one model call, so its thought is a block of its own; Hermes pads both
        // the thought and the answer with blank lines.
        let (thinking, text) = (reply.thinking.trim(), reply.text.trim());
        if !thinking.is_empty() {
            content.push(json!({ "type": "thinking", "thinking": thinking }));
        }
        if !text.is_empty() {
            content.push(json!({ "type": "text", "text": text }));
        }
        if content.is_empty() {
            return;
        }
        let id = reply.id.unwrap_or_else(|| {
            self.reply_seq += 1;
            format!("hermes-msg-{}", self.reply_seq)
        });
        self.assistant(id, Value::Array(content));
    }

    fn assistant(&mut self, id: String, content: Value) {
        let msg = json!({
            "type": "assistant", "session_id": self.session, "parent_tool_use_id": null,
            "message": {
                "id": id, "type": "message", "role": "assistant", "model": self.model, "content": content,
                "usage": { "input_tokens": self.ctx_used },
            },
        });
        self.record(msg.clone());
        self.emit(msg);
    }

    /// The mode the cell shows: a held change's, as the cell chose it, so a turn starting
    /// meanwhile does not set its picker back.
    fn shown_mode(&self) -> &str {
        fn mode(h: &Held) -> Option<&str> {
            match &h.then {
                After::Mode(mode) => Some(mode.as_str()),
                After::Model(_) => None,
            }
        }
        let sent = self.calls.values().filter_map(|c| match c {
            Call::Held(h) => Some(h),
            _ => None,
        });
        self.held.iter().rev().chain(self.deferred.iter().rev()).chain(sent).find_map(mode).unwrap_or(&self.mode)
    }

    /// Whether the cell chose a mode Hermes has yet to take that lets this edit go ahead where
    /// Hermes' own mode asks. Hermes takes a mode only between turns, so until then HQ answers such
    /// edits as Hermes would under the chosen mode (`edit_auto_allowed`); anything else still asks.
    fn pending_mode_allows(&self, path: &str) -> bool {
        let pending = self.shown_mode();
        edit_rank(pending) > edit_rank(&self.mode) && edit_auto_allowed(path, pending, &self.opts.cwd)
    }

    /// Answers the open edit cards the newly chosen mode lets go ahead, and takes them down.
    fn allow_pending_edits(&mut self) {
        let ids: Vec<String> = self
            .permissions
            .iter()
            .filter(|(_, p)| p.edit_path.as_deref().is_some_and(|path| self.pending_mode_allows(path)))
            .map(|(r, _)| r.clone())
            .collect();
        for request_id in ids {
            let Some(p) = self.permissions.remove(&request_id) else { continue };
            let Some(option) = pick_option(&p.options, true, false) else {
                self.permissions.insert(request_id, p);
                continue;
            };
            self.send_hermes(json!({ "jsonrpc": "2.0", "id": p.rpc_id, "result": { "outcome": { "outcome": "selected", "optionId": option } } }));
            self.emit(json!({ "type": "control_cancel_request", "request_id": request_id }));
        }
    }

    /// Hermes reported on a turn it started itself; the first report shows the cell working.
    fn note_own_turn(&mut self) {
        let now = Instant::now();
        match &mut self.own_turn {
            Some((_, last)) => *last = now,
            None => {
                self.own_turn = Some((now, now));
                self.deferred_due_after_turn();
                self.emit(json!({
                    "type": "system", "subtype": "init", "session_id": self.session, "model": self.model,
                    "permissionMode": claude_mode(self.shown_mode()), "cwd": self.opts.cwd,
                }));
            }
        }
    }

    /// Ends a turn Hermes started itself once it has gone quiet. A tool still running or a
    /// question still open is not quiet, however long it takes.
    fn own_turn_quiet(&mut self) {
        let Some((started, last)) = self.own_turn else { return };
        if !self.tools.is_empty() || !self.permissions.is_empty() || !self.masked.is_empty() {
            self.own_turn = Some((started, Instant::now()));
        } else if last.elapsed() >= OWN_TURN_QUIET {
            self.turn_ended(started, "end_turn", &Value::Null, None);
        }
    }

    /// Whether a nudge can be written (see `TURN_NUDGE`): `None` otherwise, so a turn whose
    /// Hermes stdin is gone does not wake the loop for nothing.
    fn nudge_wait(&self) -> Option<Duration> {
        (self.in_turn && self.hermes.is_some()).then(|| (self.heard + TURN_NUDGE).saturating_duration_since(Instant::now()))
    }

    /// Writes Hermes a harmless request when a turn HQ sent has gone quiet (see `TURN_NUDGE`).
    fn turn_quiet(&mut self) {
        if self.nudge_wait() == Some(Duration::ZERO) {
            self.heard = Instant::now(); // once a `TURN_NUDGE`, whether or not Hermes answers
            // A Hermes that holds its output holds the answers too, so only the latest nudge is
            // kept: each write may be the one that frees it, and the calls stay bounded. A late
            // answer to a forgotten one matches no call and is dropped.
            self.calls.retain(|_, c| !matches!(c, Call::Nudge));
            // Narrowed to the cell's folder, so Hermes reads less of its catalog to answer.
            let params = json!({ "cwd": self.opts.cwd });
            self.call("session/list", params, Call::Nudge);
        }
    }

    /// Whether a link check can be written (see `LINK_CHECK`): an open session, no turn of HQ's
    /// (a prompt already learns of a lost link from its own failure), and Hermes' stdin still there,
    /// so the loop does not wake for nothing.
    fn link_check_wait(&self) -> Option<Duration> {
        let open = self.session.is_some() && self.opening.is_none() && !self.loading;
        (open && !self.in_turn && self.hermes.is_some()).then(|| (self.heard + LINK_CHECK).saturating_duration_since(Instant::now()))
    }

    /// Writes Hermes a link check once an idle session has gone quiet. Only the latest is kept, as
    /// with the nudge, so a Hermes that holds its answers cannot grow the calls.
    fn link_check(&mut self) {
        if self.link_check_wait() == Some(Duration::ZERO) {
            self.heard = Instant::now(); // once a `LINK_CHECK`, whether or not Hermes answers
            self.calls.retain(|_, c| !matches!(c, Call::LinkCheck));
            let params = json!({ "sessionId": self.session, "configId": LINK_CHECK_OPTION, "value": "1" });
            self.call("session/set_config_option", params, Call::LinkCheck);
        }
    }

    /// Gives up on a session Hermes went silent while opening. What the cell sent meanwhile is
    /// dropped with it; the error tells the user to send it again (see `after_failed_open`).
    fn open_quiet(&mut self) {
        let Some(since) = self.opening else { return };
        if since.elapsed() >= OPEN_QUIET {
            let secs = OPEN_QUIET.as_secs();
            let next = self.after_failed_open();
            self.fatal(&format!("Hermes did not open the session within {secs} s. {next} Once this cell is closed, any error Hermes printed is in ~/.hq/hosts/host.log."));
        }
    }

    /// Stop pressed before Hermes has made or loaded the session: the messages held for it are
    /// dropped, so none goes once it opens, and the cell is told which. Held in `early` like the
    /// rest, the Stop would wait out every retry in `OPEN_RETRIES` unanswered and then follow the
    /// message it was meant to stop. The session goes on opening.
    fn stop_while_opening(&mut self, request_id: &str) {
        let (dropped, kept): (Vec<String>, Vec<String>) =
            std::mem::take(&mut self.early).into_iter().partition(|line| serde_json::from_str::<Value>(line).is_ok_and(|msg| msg["type"] == "user"));
        self.early = kept;
        self.reply_ok(request_id, json!({}));
        if dropped.is_empty() {
            return;
        }
        // A steering message stops the turn the same way, so say what did not go rather than lose it unseen.
        let texts: Vec<String> = dropped
            .iter()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .map(|msg| format!("\"{}\"", clip(prompt_text(&msg["message"]["content"]).trim(), 300)))
            .collect();
        self.note(&format!("Stopped before Hermes had opened the session, so this was not sent to it: {}. Send it again if you still want it.", texts.join(", ")));
        // As `turn_ended` reports a stopped turn: an error the frontend does not show.
        self.emit(json!({ "type": "result", "subtype": "error_during_execution", "is_error": true, "session_id": self.session, "duration_ms": 0, "modelUsage": {} }));
    }

    /// What the user can do about a session that would not open. The cell offers Revive session only
    /// for a session it resumed (`canRevive` in `ui/app.js`).
    fn after_failed_open(&self) -> &'static str {
        if self.opts.resume.as_deref().is_some_and(|id| !id.is_empty()) && !self.opts.fork { REVIVE_HINT } else { NEW_CELL_HINT }
    }

    /// Asks again for a session Hermes' gateway was too slow to open (see `OPEN_RETRIES`). A
    /// `session/new` or `session/fork` whose answer was lost may leave an empty session or a spare
    /// branch behind in Hermes' list.
    fn reopen(&mut self) {
        self.open_retry = None;
        self.opening = Some(Instant::now()); // the quiet counts from this call, not the failed one
        self.open_servers = self.mcp_servers.clone();
        self.open_session();
    }

    /// Sends again a turn Hermes failed before it ran a tool (see `UNSTARTED_RETRIES`).
    fn resend_prompt(&mut self) {
        let Some(PromptRetry { started, prompt, tries, .. }) = self.prompt_retry.take() else { return };
        self.turn_acted = false;
        self.heard = Instant::now();
        self.call("session/prompt", prompt.clone(), Call::Prompt { started, prompt, retried: false, tries });
    }

    /// A line of HQ's own in the chat, kept in HQ's copy. Its id marks it as HQ's (`mirror_replies`).
    fn note(&mut self, text: &str) {
        self.flush();
        self.reply_seq += 1;
        self.assistant(format!("{NOTE_ID}{}", self.reply_seq), json!([{ "type": "text", "text": text }]));
    }

    /// Reattaches after the next wait in `REATTACH_WAITS`, or gives up once they are spent.
    fn schedule_reattach(&mut self) {
        if let Some(wait) = REATTACH_WAITS.get(self.reattach_tries) {
            self.reattach_at = Some(Instant::now() + *wait);
        }
    }

    /// Loads the cell's own session again, which makes `hermes acp` dial its gateway (starting it if
    /// it died) and subscribe to the session afresh, so a turn still running there streams on here.
    fn reattach(&mut self) {
        self.reattach_at = None;
        let Some(id) = self.session.clone() else { return };
        // Hermes is already talking about this session again: the link is back.
        if self.in_turn || self.own_turn.is_some() {
            self.reattach_tries = 0;
            return self.release();
        }
        self.reattaching = true;
        self.loading = true;
        self.catch_up = Some(Replay::default());
        let params = json!({ "sessionId": id, "cwd": self.opts.cwd, "mcpServers": self.open_servers });
        self.call("session/load", params, Call::Reattach);
    }

    fn reattached(&mut self, result: &Value) {
        self.loading = false;
        self.reattaching = false;
        self.reattach_tries = 0;
        let replay = self.catch_up.take();
        if result.as_object().is_none_or(|r| r.is_empty()) {
            let id = self.session.clone().unwrap_or_default();
            self.note(&format!("HQ could not reconnect: Hermes has no session {id} any more (it may have been deleted)."));
        } else {
            if let Some(replay) = replay {
                self.show_missed(replay);
            }
            self.note(REATTACHED);
        }
        self.release();
    }

    /// Shows the reply a load's history replay ends with when HQ's copy of the conversation does not
    /// have it: the turn ended while no cell of HQ's was attached to the session. Only a finished
    /// reply (the history ends in text, not in a tool call) counts, and it is shown once: shown, it
    /// is in HQ's copy too.
    fn show_missed(&mut self, replay: Replay) {
        let Some(text) = replay.final_reply() else { return };
        let Some(id) = self.session.clone().filter(|id| valid_session_id(id)) else { return };
        let seen = mirror_replies(&self.mirror_dir.join(format!("{id}.jsonl")));
        if seen.iter().any(|t| reply_seen(&text, t)) {
            return;
        }
        self.note(CAUGHT_UP);
        self.reply_seq += 1;
        self.assistant(format!("hermes-caught-up-{}", self.reply_seq), json!([{ "type": "text", "text": text }]));
    }

    fn turn_ended(&mut self, started: Instant, stop: &str, usage: &Value, error: Option<&str>) {
        self.flush();
        self.in_turn = false;
        self.prompt_retry = None;
        self.own_turn = None;
        let tokens = |k: &str| usage[k].as_u64().unwrap_or(0);
        self.totals.0 += tokens("inputTokens");
        self.totals.1 += tokens("outputTokens");
        self.totals.2 += tokens("cachedReadTokens");
        let mut model_usage = Map::new();
        model_usage.insert(self.model.clone(), json!({
            "contextWindow": self.ctx_size, "inputTokens": self.totals.0,
            "outputTokens": self.totals.1, "cacheReadInputTokens": self.totals.2,
        }));
        let duration = started.elapsed().as_millis() as u64;
        let (subtype, error) = match (stop, error) {
            (_, Some(error)) => ("error", Some(error)),
            // Like Claude's interrupt: an error the frontend does not report.
            ("cancelled", None) => ("error_during_execution", None),
            ("refusal", None) => ("error", Some("Hermes refused to continue this turn.")),
            _ => ("success", None),
        };
        let mut result = json!({
            "type": "result", "subtype": subtype, "is_error": subtype != "success", "session_id": self.session,
            "duration_ms": duration, "modelUsage": model_usage,
        });
        if let Some(error) = error {
            result["result"] = json!(error);
        }
        self.emit(result);
        // Cards for this turn are gone from the frontend; any still open in Hermes are void.
        for (_, p) in std::mem::take(&mut self.permissions) {
            self.send_hermes(json!({ "jsonrpc": "2.0", "id": p.rpc_id, "result": { "outcome": { "outcome": "cancelled" } } }));
        }
        self.decline_masked(false);
        self.tools.clear();
        self.terminal_commands.clear();
        self.turn_tools.clear();
        self.last_tool = None;
        // A Hermes that never listed its commands still answers initialize.
        self.commands.get_or_insert_with(Vec::new);
        self.answer_init();
        self.release();
    }

    /// Keeps `held` as the change to send once Hermes is idle. One of the same kind it replaces is
    /// answered as done: the cell has moved past it.
    fn hold(&mut self, held: Held) {
        let same = |h: &Held| matches!((&h.then, &held.then), (After::Model(_), After::Model(_)) | (After::Mode(_), After::Mode(_)));
        if let Some(i) = self.held.iter().position(same) {
            let old = self.held.remove(i);
            self.reply_ok(&old.request_id, json!({}));
        }
        if let Some(i) = self.deferred.iter().position(same) {
            let old = self.deferred.remove(i);
            self.reply_ok(&old.request_id, json!({}));
        }
        self.held.push(held);
    }

    /// Whether `release` would go ahead now: Hermes is idle as far as HQ knows, and no busy-refused
    /// change is waiting out `HELD_RETRY`.
    fn can_release(&self) -> bool {
        !(self.in_turn || self.own_turn.is_some() || self.applying > 0 || self.held_retry.is_some_and(|at| at > Instant::now()) || self.session.is_none() || self.reattaching || self.reattach_at.is_some())
    }

    /// Gives up on held changes Hermes has not answered within `HELD_ANSWER`, failing them in the
    /// cell, and lets the queued prompts go. A late answer then matches no call and is dropped.
    fn held_unanswered(&mut self) {
        let Some(since) = self.applying_since else { return };
        if self.applying > 0 && since.elapsed() < HELD_ANSWER {
            return;
        }
        let lost: Vec<u64> = self.calls.iter().filter(|(_, c)| matches!(c, Call::Held(_))).map(|(id, _)| *id).collect();
        for id in lost {
            if let Some(Call::Held(held)) = self.calls.remove(&id) {
                self.reply_err(&held.request_id, "Hermes did not answer the change; try it again");
            }
        }
        self.applying = 0;
        self.applying_since = None;
        self.release();
    }

    /// Once Hermes is idle, sends the held changes, then (once they are answered) the next queued prompt.
    fn release(&mut self) {
        if !self.can_release() {
            return;
        }
        self.held_retry = None;
        self.applying_since = None;
        let Some(session) = self.session.clone() else { return };
        if self.deferred_retry.is_some_and(|at| at <= Instant::now()) {
            self.deferred_retry = None;
            self.held.append(&mut self.deferred);
        }
        if !self.held.is_empty() {
            self.applying_since = Some(Instant::now());
            for held in std::mem::take(&mut self.held) {
                let (method, params) = match &held.then {
                    After::Model(model) => ("session/set_model", json!({ "sessionId": session, "modelId": model })),
                    After::Mode(mode) => ("session/set_mode", json!({ "sessionId": session, "modeId": mode })),
                };
                self.applying += 1;
                self.call(method, params, Call::Held(held));
            }
            return;
        }
        if let Some((prompt, content)) = self.prompts.pop_front() {
            self.send_prompt(prompt, content);
        }
    }

    // ---------- from the frontend ----------

    fn frontend(&mut self, line: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(line) else { return };
        match msg["type"].as_str().unwrap_or_default() {
            "user" => self.prompt(&msg),
            "control_request" => {
                let request_id = msg["request_id"].as_str().unwrap_or_default().to_owned();
                self.control(&request_id, &msg["request"]);
            }
            "control_response" => self.permission_answer(&msg["response"]),
            _ => {}
        }
    }

    fn prompt(&mut self, msg: &Value) {
        let content = &msg["message"]["content"];
        let mut blocks = Vec::new();
        match content {
            Value::String(text) => blocks.push(json!({ "type": "text", "text": slash_command(text) })),
            Value::Array(items) => {
                for item in items {
                    match item["type"].as_str() {
                        Some("text") => blocks.push(json!({ "type": "text", "text": item["text"] })),
                        Some("image") => blocks.push(json!({ "type": "image", "mimeType": item["source"]["media_type"], "data": item["source"]["data"] })),
                        _ => {}
                    }
                }
            }
            _ => return,
        }
        if blocks.is_empty() {
            return;
        }
        let prompt = json!({ "sessionId": self.session, "prompt": blocks });
        // Also behind a held model or mode change, which Hermes must take before the next turn.
        if self.in_turn || self.applying > 0 || !self.held.is_empty() || self.reattaching || self.reattach_at.is_some() {
            // A reattach waiting out its backoff goes now: the user is here and wants the session.
            if let Some(at) = self.reattach_at.as_mut() {
                *at = Instant::now();
            }
            self.prompts.push_back((prompt, content.clone()));
        } else {
            self.send_prompt(prompt, content.clone());
        }
    }

    /// Recorded only now, so HQ's copy keeps the order Hermes saw and leaves out prompts an interrupt dropped.
    /// A turn is starting: deferred changes are asked again as soon as it ends.
    fn deferred_due_after_turn(&mut self) {
        if !self.deferred.is_empty() {
            self.deferred_retry = Some(Instant::now());
        }
    }

    fn send_prompt(&mut self, mut prompt: Value, content: Value) {
        // Like Claude, each turn starts with system/init; the cell shows it is working from here.
        let Some(id) = self.session.clone() else { return };
        self.deferred_due_after_turn();
        // Only to Hermes: HQ's copy keeps the prompt as the user wrote it. Added here rather than
        // when queued, so a queued prompt an interrupt drops does not take the note with it.
        if self.task_prompt_due {
            if let Some(blocks) = prompt["prompt"].as_array_mut() {
                self.task_prompt_due = !add_task_prompt(blocks);
            }
        }
        self.emit(json!({
            "type": "system", "subtype": "init", "session_id": id, "model": self.model,
            "permissionMode": claude_mode(self.shown_mode()), "cwd": self.opts.cwd,
        }));
        self.record(json!({ "type": "user", "message": { "role": "user", "content": content } }));
        self.in_turn = true;
        self.heard = Instant::now(); // the turn's quiet counts from its start, not from the idle before it
        // A turn Hermes started itself runs ahead of this prompt. Hermes' gateway queues the
        // prompt behind it and replies only once the prompt has run, so that reply ends both.
        self.own_turn = None;
        self.turn_prompt = prompt_text(&content);
        self.turn_tools.clear();
        self.turn_acted = false;
        self.turn_stopped = false;
        self.call("session/prompt", prompt.clone(), Call::Prompt { started: Instant::now(), prompt, retried: false, tries: 0 });
    }

    /// Answers the frontend's initialize requests once Hermes has listed its commands.
    fn answer_init(&mut self) {
        let Some(commands) = self.commands.as_ref() else { return };
        let commands: Vec<Value> = commands.iter().map(|c| json!({
            "name": c["name"], "description": c["description"], "argumentHint": c["input"]["hint"], "aliases": [],
        })).collect();
        let mut models = vec![json!({
            "value": "default", "displayName": "Default",
            "description": format!("Hermes' configured model ({})", self.default_model),
            "resolvedModel": self.default_model,
        })];
        models.extend(self.models.iter().map(|m| json!({
            "value": m["modelId"], "displayName": m["name"], "description": m["description"], "resolvedModel": m["modelId"],
        })));
        let response = json!({ "models": models, "commands": commands, "remote_control_available": false });
        for request_id in std::mem::take(&mut self.waiting_init) {
            self.reply_ok(&request_id, response.clone());
        }
    }

    fn control(&mut self, request_id: &str, req: &Value) {
        let session = self.session.clone();
        match req["subtype"].as_str().unwrap_or_default() {
            "initialize" => {
                self.waiting_init.push(request_id.to_owned());
                self.answer_init();
            }
            "get_settings" => {
                let response = json!({ "applied": { "model": self.model } });
                self.reply_ok(request_id, response);
            }
            "interrupt" => {
                // Its approval cards stay: denying one is the way left to end it.
                if self.own_turn.is_some() {
                    return self.reply_err(request_id, OWN_TURN_STOP);
                }
                self.prompts.clear();
                self.dismiss(|_| true); // as ACP asks: open permission requests end with the turn
                self.decline_masked(true);
                // Hermes holds no turn while HQ discards a lost one, or waits to send a failed one
                // again: the held prompt is dropped here.
                if let Some(retry) = self.prompt_retry.take() {
                    self.turn_ended(retry.started, "cancelled", &Value::Null, None);
                } else if let Some((started, _, resend)) = self.lost_turn_prompt.as_mut().filter(|(_, _, r)| *r != Resend::Stopped) {
                    *resend = Resend::Stopped;
                    let started = *started;
                    self.turn_ended(started, "cancelled", &Value::Null, None);
                } else if self.in_turn {
                    self.turn_stopped = true;
                    self.send_hermes(json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": session } }));
                }
                // Side questions run on, as Claude's do: Stop is for the conversation.
                self.reply_ok(request_id, json!({}));
            }
            "set_model" => {
                let model = match req["model"].as_str().unwrap_or("default") {
                    "default" => self.default_model.clone(),
                    m => m.to_owned(),
                };
                if model.is_empty() {
                    return self.reply_err(request_id, "Hermes reported no default model");
                }
                // Answered once Hermes takes it, which it does only between turns (see `Held`).
                self.hold(Held { request_id: request_id.into(), then: After::Model(model), tries: 0, deferred: false });
                self.release();
            }
            "set_permission_mode" => match req["mode"].as_str().and_then(hermes_mode) {
                Some(mode) => {
                    self.hold(Held { request_id: request_id.into(), then: After::Mode(mode.into()), tries: 0, deferred: false });
                    self.allow_pending_edits();
                    self.release();
                }
                None => self.reply_err(request_id, "Hermes has no such mode"),
            },
            "get_context_usage" => {
                let percent = if self.ctx_size > 0 { self.ctx_used as f64 * 100.0 / self.ctx_size as f64 } else { 0.0 };
                let response = json!({
                    "totalTokens": self.ctx_used, "maxTokens": self.ctx_size, "percentage": percent,
                    "model": self.model, "categories": [],
                });
                self.reply_ok(request_id, response);
            }
            "generate_session_title" => match self.title.clone() {
                Some(title) => self.reply_ok(request_id, json!({ "title": title })),
                None => self.reply_err(request_id, "Hermes has not titled this session yet"),
            },
            // The rename lives in HQ's board; Hermes has no rename over ACP.
            "rename_session" => self.reply_ok(request_id, json!({ "title": req["title"] })),
            "side_question" => {
                // Asked in a throwaway fork, so the question and answer stay out of the conversation.
                let mut question = req["question"].as_str().unwrap_or_default().to_owned();
                if self.in_turn {
                    // The fork has only the persisted history, which lacks the running turn.
                    question = side_prompt(&question, &self.turn_prompt, &self.turn_tools, if self.todos_known { &self.todos } else { &NO_TODOS });
                }
                let params = json!({ "sessionId": session, "cwd": self.opts.cwd, "mcpServers": [] });
                self.call("session/fork", params, Call::SideFork { request_id: request_id.into(), question });
            }
            other => self.reply_err(request_id, &format!("Hermes does not support {other}")),
        }
    }

    fn permission_answer(&mut self, response: &Value) {
        let Some(request_id) = response["request_id"].as_str() else { return };
        if let Some((_, rpc_id)) = self.masked.remove(request_id) {
            // Only strings go on, and only on a Submit; anything else is the skip.
            let values: serde_json::Map<String, Value> = response["response"]["values"]
                .as_object()
                .filter(|_| response["subtype"] == "success")
                .map(|v| v.iter().filter(|(_, v)| v.is_string()).map(|(k, v)| (k.clone(), v.clone())).collect())
                .unwrap_or_default();
            let result = if values.is_empty() { json!({ "action": "decline" }) } else { json!({ "action": "accept", "values": values }) };
            return self.send_hermes(json!({ "jsonrpc": "2.0", "id": rpc_id, "result": result }));
        }
        let Some(p) = self.permissions.remove(request_id) else { return };
        let decision = &response["response"];
        let allow = response["subtype"] == "success" && decision["behavior"] == "allow";
        let remember = decision["updatedPermissions"].as_array().is_some_and(|a| !a.is_empty());
        let outcome = match pick_option(&p.options, allow, remember) {
            Some(option) => json!({ "outcome": "selected", "optionId": option }),
            None => json!({ "outcome": "cancelled" }),
        };
        self.send_hermes(json!({ "jsonrpc": "2.0", "id": p.rpc_id, "result": { "outcome": outcome } }));
    }
}

/// Whether Hermes refused a change only because the session is mid-turn: its friendly wording, or
/// a bare "Internal error" whose details say so.
fn is_busy(error: &str, details: Option<&str>) -> bool {
    details == Some("session_busy") || error.contains("when the session is idle")
}

/// The request id of a frontend line that is Stop's control request.
fn interrupt_request(line: &str) -> Option<String> {
    let msg = serde_json::from_str::<Value>(line).ok()?;
    (msg["type"] == "control_request" && msg["request"]["subtype"] == "interrupt").then(|| msg["request_id"].as_str().unwrap_or_default().to_owned())
}

/// A call `hermes acp` gave up on because its gateway did not answer within the call's budget. Its
/// ACP layer reports any exception as "Internal error" with the exception's text as the details,
/// and a timeout has no text.
fn timed_out(error: &str, details: Option<&str>) -> bool {
    error == "Internal error" && details.is_none_or(|d| d.trim().is_empty())
}

/// A failure that says Hermes' gateway was slow, restarting or out of reach, not that the request
/// was wrong: the same request may well work a little later.
fn gateway_slow(error: &str, details: Option<&str>) -> bool {
    let says = |text: &str| error.contains(text) || details.is_some_and(|d| d.contains(text));
    timed_out(error, details) || gateway_lost(error, details) || says(GATEWAY_SLOW) || says(GATEWAY_STARTING) || GATEWAY_UNREACHED.iter().any(|text| says(text))
}

/// Hermes' error with its details, which a bare "Internal error" otherwise hides.
fn rpc_error(error: &str, details: Option<&str>) -> String {
    match details.filter(|d| !d.is_empty() && !error.contains(d)) {
        Some(details) => format!("{error} ({details})"),
        None => error.to_owned(),
    }
}

/// The option that matches the user's answer, by id first and then by kind.
fn pick_option(options: &[(String, String)], allow: bool, remember: bool) -> Option<String> {
    let wanted: &[&str] = match (allow, remember) {
        // Never `allow_always`: that is a permanent allowlist entry, and HQ offers "this session".
        (true, true) => &["allow_session", "allow_once"],
        (true, false) => &["allow_once"],
        (false, _) => &["deny"],
    };
    let kind = if allow { "allow_once" } else { "reject_once" };
    wanted
        .iter()
        .find_map(|w| options.iter().find(|(id, _)| id == w))
        .or_else(|| options.iter().find(|(_, k)| k == kind))
        .map(|(id, _)| id.clone())
}

/// The one mode every Hermes session runs in: "Don't ask (except sensitive paths)".
const HERMES_SESSION_MODE: &str = "dont_ask";

/// HQ's permission modes (Claude's names) as Hermes modes. Hermes has no plan mode.
fn hermes_mode(mode: &str) -> Option<&'static str> {
    match mode {
        "default" => Some("default"),
        "acceptEdits" | "accept_edits" => Some("accept_edits"),
        "bypassPermissions" | "dontAsk" | "dont_ask" => Some("dont_ask"),
        _ => None,
    }
}

fn claude_mode(mode: &str) -> &'static str {
    match mode {
        "accept_edits" => "acceptEdits",
        "dont_ask" => "bypassPermissions",
        _ => "default",
    }
}

/// How freely a Hermes mode lets edits go ahead.
fn edit_rank(mode: &str) -> u8 {
    match mode {
        "accept_edits" => 1,
        "dont_ask" => 2,
        _ => 0,
    }
}

/// The file an edit approval request writes, when HQ can judge it as Hermes would: Hermes' own
/// edit approval (`edit-approval-N`, kind `edit`) of one file the agent named in full (`plain_edit`).
/// A V4A patch, a relative path or anything else gets none, and keeps its card.
fn edit_approval_path(call: &Value) -> Option<String> {
    let id = call["toolCallId"].as_str()?;
    if !id.starts_with("edit-approval-") || call["kind"] != "edit" || !plain_edit(call) {
        return None;
    }
    call["rawInput"]["arguments"]["path"].as_str().map(str::to_owned)
}

/// Whether Hermes would let this edit go ahead without asking under `mode`: its
/// `should_auto_approve_edit` (acp_adapter/edit_approval.py). Sensitive paths (a `.git` or `.ssh`
/// folder, `.env` files and SSH keys), as written or with links followed, always ask; Edit
/// automatically allows the session's folder and the temp folder; Don't ask allows any other
/// file. Fails closed: a path that cannot be resolved asks.
fn edit_auto_allowed(path: &str, mode: &str, cwd: &str) -> bool {
    let literal = Path::new(path);
    if !is_absolute(path) || sensitive_path(literal) {
        return false;
    }
    let Some(resolved) = resolve_lenient(literal) else { return false };
    if sensitive_path(&resolved) {
        return false;
    }
    match mode {
        "dont_ask" => true,
        "accept_edits" => [std::env::temp_dir(), PathBuf::from(cwd)]
            .iter()
            .filter_map(|dir| fs::canonicalize(dir).ok())
            .any(|dir| resolved.starts_with(dir)),
        _ => false,
    }
}

/// Hermes' sensitive paths: `_path_is_sensitive` in acp_adapter/edit_approval.py.
fn sensitive_path(path: &Path) -> bool {
    const NAMES: [&str; 5] = [".env", ".env.local", ".env.production", "id_rsa", "id_ed25519"];
    let lower = |s: &std::ffi::OsStr| s.to_string_lossy().to_lowercase();
    path.components().any(|c| matches!(lower(c.as_os_str()).as_str(), ".git" | ".ssh"))
        || path.file_name().is_some_and(|name| NAMES.contains(&lower(name).as_str()))
}

/// `path` with every link followed, for a file that may not exist yet: its nearest existing folder
/// resolved, and the rest added as written. None when that takes a `..`, which only the real folder
/// could settle.
fn resolve_lenient(path: &Path) -> Option<PathBuf> {
    let mut rest = Vec::new();
    let mut at = path;
    loop {
        if let Ok(real) = fs::canonicalize(at) {
            return Some(rest.iter().rev().fold(real, |mut p, name| {
                p.push(name);
                p
            }));
        }
        rest.push(at.file_name()?.to_owned());
        at = at.parent()?;
    }
}

/// HQ's compact button sends Claude's `/compact`; Hermes calls it `/compress`. `/1s` and
/// `/one-sentence` become the one-sentence skill's text (see `ONE_SENTENCE_SKILL`).
fn slash_command(text: &str) -> String {
    let command = |name: &str| {
        text.strip_prefix(name).filter(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace)).map(str::trim)
    };
    if let Some(rest) = command("/compact") {
        return if rest.is_empty() { "/compress".into() } else { format!("/compress {rest}") };
    }
    if let Some(rest) = command("/1s").or_else(|| command("/one-sentence")) {
        if ["off", "stop", "end"].contains(&rest.to_ascii_lowercase().as_str()) {
            return ONE_SENTENCE_OFF.into();
        }
        let rules = skill_body(ONE_SENTENCE_SKILL);
        let ask = if rest.is_empty() {
            "The user gave no question: compress your previous reply to one sentence under these rules and send only that.".to_owned()
        } else {
            format!("Answer this under these rules:

{rest}")
        };
        return format!("{ONE_SENTENCE_ON}

{rules})

{ask}");
    }
    text.to_owned()
}

/// A skill file without its front matter.
fn skill_body(skill: &str) -> &str {
    skill.strip_prefix("---").and_then(|rest| rest.split_once("
---").map(|(_, body)| body)).unwrap_or(skill).trim()
}

/// What the user typed for a prompt `slash_command` rewrote, for a copy rebuilt from Hermes' history.
fn unrewrite(text: &str) -> Option<String> {
    if text.starts_with(ONE_SENTENCE_OFF) {
        return Some("/1s off".into());
    }
    if !text.starts_with(ONE_SENTENCE_ON) {
        return None;
    }
    let rest = text.split_once("Answer this under these rules:

").map_or("", |(_, q)| q.trim());
    Some(if rest.is_empty() { "/1s".into() } else { format!("/1s {rest}") })
}

/// Adds `TASK_PROMPT` to a prompt's blocks, and returns whether it did: not to a slash command,
/// which Hermes only runs as the whole prompt, nor beside the composer's one-off nudge, which
/// leaves it for the next prompt.
fn add_task_prompt(blocks: &mut Vec<Value>) -> bool {
    let mut texts = blocks.iter().filter_map(|b| b["text"].as_str());
    if texts.clone().any(|t| t.starts_with(TASK_HINT_PREFIX)) {
        return false;
    }
    let first = texts.next().unwrap_or_default().split_whitespace().next().unwrap_or_default();
    if first.strip_prefix('/').is_some_and(|name| !name.is_empty() && !name.contains('/')) {
        return false;
    }
    blocks.push(json!({ "type": "text", "text": TASK_PROMPT }));
    true
}

/// A Hermes tool call as a Claude tool name and input, so the frontend draws it the same way:
/// shell commands as Bash, edits with a diff as Edit or Write, and anything else under its own name.
fn tool_use(call: &Value) -> (String, Value) {
    let title = call["title"].as_str().unwrap_or_default();
    let (prefix, rest) = title.split_once(": ").unwrap_or((title, ""));
    let content = call["content"].as_array().map(Vec::as_slice).unwrap_or_default();
    if let Some(diff) = content.iter().find(|c| c["type"] == "diff") {
        let path = diff["path"].clone();
        return match diff["oldText"].as_str() {
            Some(old) => ("Edit".into(), json!({ "file_path": path, "old_string": old, "new_string": diff["newText"] })),
            None => ("Write".into(), json!({ "file_path": path, "content": diff["newText"] })),
        };
    }
    let raw = &call["rawInput"];
    if call["kind"] == "execute" {
        let command = raw["command"].as_str().unwrap_or(rest);
        return ("Bash".into(), json!({ "command": command, "description": title }));
    }
    let name = if prefix.is_empty() { "Tool" } else { prefix };
    let input = match raw {
        Value::Object(_) => raw.clone(),
        _ => match call["locations"][0]["path"].as_str() {
            Some(path) => json!({ "path": path, "detail": rest }),
            None => json!({ "detail": if rest.is_empty() { title } else { rest } }),
        },
    };
    (name.to_owned(), input)
}

/// The command an open tool call is running, if it is Hermes' terminal tool, which streams its
/// command in full as `$ <command>` before it asks about it.
fn terminal_command(call: &Value) -> Option<String> {
    if call["kind"] != "execute" || call["title"].as_str().is_none_or(|t| t != "terminal" && !t.starts_with("terminal:")) {
        return None;
    }
    let text = call["content"][0]["content"]["text"].as_str()?;
    text.strip_prefix("$ ").filter(|c| !c.is_empty()).map(str::to_owned)
}

/// Whether the deputy (ui/deputy.js) may answer this command. Every Hermes request that is not an
/// edit arrives as `kind: execute` with a `command`, whether it is a real command or a sentence
/// dressed as one (consent for an MCP tool, a standing event trigger or a saved payment card, a
/// Python script, a computer-use summary). A real one is what the terminal call now open is running,
/// word for word. Offering "always" then leaves out overriding a Smart DENY, which is for a person.
/// A command Hermes redacted no longer matches, so it stays with the user.
fn real_command(call: &Value, options: &[(String, String)], open: &HashMap<String, String>) -> bool {
    call["kind"] == "execute"
        && options.iter().any(|(o, _)| o == "allow_always")
        && call["rawInput"]["command"].as_str().is_some_and(|command| !command.starts_with("execute_code ") && open.values().any(|c| c == command))
}

/// Whether the deputy may answer this edit. The path must be one the agent gave in full: Hermes
/// resolves the path it shows from its own folder, and the path it writes from the terminal's, so
/// after a `cd` a relative path shows one file and writes another. See also `is_patch`. Not covered:
/// on a Mac with Hermes' ssh or docker terminal backend, an absolute path is written remotely or in
/// the container, not on this machine.
fn plain_edit(call: &Value) -> bool {
    let Some(content) = call["content"].as_array() else { return false };
    let raw = &call["rawInput"];
    let diffs: Vec<&Value> = content.iter().filter(|c| c["type"] == "diff").collect();
    let ([diff], true) = (diffs.as_slice(), content.len() == 1) else { return false };
    let tool_known = raw["tool"] == "write_file" || raw["tool"] == "patch";
    match (diff["path"].as_str(), raw["arguments"]["path"].as_str()) {
        (Some(shown), Some(given)) => tool_known && !is_patch(call) && is_absolute(given) && same_path(shown, given),
        _ => false,
    }
}

fn is_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    if cfg!(windows) {
        bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\')
    } else {
        path.starts_with('/')
    }
}

fn same_path(a: &str, b: &str) -> bool {
    let plain = |p: &str| if cfg!(windows) { p.replace('\\', "/").to_lowercase() } else { p.to_owned() };
    plain(a) == plain(b)
}

/// A V4A patch names its own files, and Hermes lists them for approval with a stricter pattern than
/// the one that applies the patch: `***Add File: x` is applied but not listed. So the path shown
/// cannot be trusted for a patch.
fn is_patch(call: &Value) -> bool {
    if call["rawInput"]["arguments"]["mode"] == "patch" || call["rawInput"]["mode"] == "patch" {
        return true;
    }
    call["content"].as_array().is_some_and(|content| {
        content.iter().filter(|c| c["type"] == "diff").any(|diff| {
            diff["newText"].as_str().is_some_and(|text| {
                text.lines().any(|line| {
                    let line = line.trim_start();
                    line.starts_with("***") && (line.contains("File:") || line.contains("Begin Patch"))
                })
            })
        })
    })
}

/// A finished tool call's output as plain text.
fn tool_text(update: &Value) -> String {
    let mut parts = Vec::new();
    for c in update["content"].as_array().map(Vec::as_slice).unwrap_or_default() {
        match c["type"].as_str() {
            Some("content") => parts.extend(c["content"]["text"].as_str().map(str::to_owned)),
            Some("diff") => parts.push(format!("Edited {}", c["path"].as_str().unwrap_or("a file"))),
            _ => {}
        }
    }
    if parts.is_empty() {
        if let Some(raw) = update.get("rawOutput").filter(|r| !r.is_null()) {
            parts.push(raw.as_str().map_or_else(|| raw.to_string(), str::to_owned));
        }
    }
    parts.join("\n")
}

/// Hermes' todo list as it stands: (item id, item), in Hermes' order.
type Todos = Vec<(String, Value)>;

/// What a side question is told of a list not yet known in full.
static NO_TODOS: Todos = Vec::new();

/// Applies a `todo_list` tool call (rawInput `{todos: [...], merge?: bool}`) to the list: a merge
/// updates items by id and adds new ones, anything else replaces the list. Returns whether the
/// call was a todo update at all; a bare `todo_list` call only reads the list.
fn merge_todo_call(list: &mut Todos, call: &Value) -> bool {
    // Hermes titles a call "<tool>: <what>"; another tool taking a `todos` argument is not this one.
    let title = call["title"].as_str().unwrap_or_default();
    if title != "todo_list" && !title.starts_with("todo_list:") {
        return false;
    }
    let raw = &call["rawInput"];
    let Some(items) = raw["todos"].as_array() else { return false };
    if raw["merge"].as_bool() != Some(true) {
        list.clear();
    }
    for item in items {
        let Some(fields) = item.as_object() else { continue };
        let id = match &item["id"] {
            Value::String(s) => s.clone(),
            Value::Number(n) => n.to_string(),
            _ => item["content"].as_str().unwrap_or_default().to_owned(),
        };
        match list.iter_mut().find(|(i, _)| *i == id) {
            // A merge may carry only what changed.
            Some((_, old)) => {
                if let Some(old) = old.as_object_mut() {
                    old.extend(fields.iter().map(|(k, v)| (k.clone(), v.clone())));
                }
            }
            // A merge naming an item this list never saw (a session HQ did not load) has nothing to show.
            None if item["content"].as_str().is_some_and(|c| !c.trim().is_empty()) => list.push((id, item.clone())),
            None => {}
        }
    }
    true
}

/// The list as TodoWrite items. The UI only counts completed, in_progress and pending, so a
/// cancelled item counts as done.
fn todo_items(list: &Todos) -> Vec<Value> {
    list.iter()
        .map(|(_, t)| {
            let status = match t["status"].as_str() {
                Some("cancelled") => "completed",
                Some(s) => s,
                None => "pending",
            };
            json!({ "content": t["content"], "activeForm": t["content"], "status": status })
        })
        .collect()
}

/// The synthetic TodoWrite call standing in for a todo update, and its result.
fn todo_write_block(id: &str, todos: Vec<Value>) -> Value {
    json!({ "type": "tool_use", "id": id, "name": "TodoWrite", "input": { "todos": todos } })
}

fn todo_result_line(session: &Option<String>, id: &str) -> Value {
    json!({
        "type": "user", "session_id": session, "parent_tool_use_id": null,
        "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": id, "content": "Todos updated" }] },
    })
}

/// At most `max` characters of `s`.
fn clip(s: &str, max: usize) -> &str {
    s.char_indices().nth(max).map_or(s, |(i, _)| &s[..i])
}

/// The text of a frontend prompt (a string, or content blocks).
fn prompt_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().filter(|i| i["type"] == "text").filter_map(|i| i["text"].as_str()).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

/// A side question asked while a turn runs. The fork that answers it sees only the persisted
/// history, which lacks the running turn, so the turn is described in front of the question.
fn side_prompt(question: &str, prompt: &str, tools: &VecDeque<String>, todos: &Todos) -> String {
    let mut out = String::new();
    if !prompt.trim().is_empty() {
        let clipped = clip(prompt, 2000);
        let dots = if clipped.len() < prompt.len() { "..." } else { "" };
        out.push_str(&format!("The user's current request (still running) is: \"{clipped}{dots}\". "));
    } else {
        out.push_str("A request is still running. ");
    }
    if !tools.is_empty() {
        out.push_str("Tools run so far this turn: ");
        for (n, t) in tools.iter().enumerate() {
            if n > 0 {
                out.push_str(", ");
            }
            out.push_str(t);
        }
        out.push_str(". ");
    }
    if !todos.is_empty() {
        out.push_str("Current todo list: ");
        for (n, (_, t)) in todos.iter().enumerate() {
            if n > 0 {
                out.push_str("; ");
            }
            out.push_str(&format!("{} [{}]", t["content"].as_str().unwrap_or_default(), t["status"].as_str().unwrap_or("pending")));
        }
        out.push_str(". ");
    }
    out.push_str("\n\n");
    out.push_str(question);
    out
}

/// The current UTC time as Claude's transcripts write it, e.g. `2026-10-08T08:15:02.123Z`.
fn now_iso() -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = now.as_secs();
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    // Days since 1970-01-01 to a civil date (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3_600, rem % 3_600 / 60, rem % 60, now.subsec_millis())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A path that is absolute on this machine, as the agent would give it.
    fn full_path(name: &str) -> String {
        if cfg!(windows) { format!("F:/proj/{name}") } else { format!("/proj/{name}") }
    }

    /// The shape of `build_acp_edit_tool_call` in Hermes' edit_approval.py.
    fn edit_call(tool: &str, given: &str, shown: &str, text: &str) -> Value {
        json!({ "title": "Approve edit", "kind": "edit",
            "content": [{ "type": "diff", "path": shown, "newText": text }],
            "rawInput": { "tool": tool, "arguments": { "path": given } } })
    }

    #[test]
    fn only_the_terminal_tool_streams_a_command() {
        let call = |title: &str, kind: &str, text: &str| json!({ "title": title, "kind": kind, "content": [{ "type": "content", "content": { "type": "text", "text": text } }] });
        assert_eq!(terminal_command(&call("terminal: ls", "execute", "$ ls")).as_deref(), Some("ls"));
        assert_eq!(terminal_command(&call("terminal", "execute", "$ ls")).as_deref(), Some("ls"));
        assert_eq!(terminal_command(&call("terminal: ls + 1 command", "execute", "$ ls\necho hi")).as_deref(), Some("ls\necho hi"));
        assert_eq!(terminal_command(&call("execute_code: x", "execute", "$ ls")), None);
        assert_eq!(terminal_command(&call("process: x", "execute", "$ ls")), None);
        assert_eq!(terminal_command(&call("terminal: ls", "read", "$ ls")), None);
        assert_eq!(terminal_command(&call("terminal: ls", "execute", "ls")), None);
        assert_eq!(terminal_command(&json!({ "title": "terminal: ls", "kind": "execute" })), None);
    }

    #[test]
    fn a_real_command_is_running_word_for_word_and_offers_always() {
        let always = options(&[("allow_once", "allow_once"), ("allow_always", "allow_always"), ("deny", "reject_once")]);
        let once = options(&[("allow_once", "allow_once"), ("deny", "reject_once")]);
        let open: HashMap<String, String> = [("t1".to_owned(), "cargo test".to_owned())].into();
        let gate = |command: &str| json!({ "kind": "execute", "rawInput": { "command": command } });
        assert!(real_command(&gate("cargo test"), &always, &open));
        assert!(!real_command(&gate("cargo test"), &once, &open), "a Smart DENY override");
        assert!(!real_command(&gate("cargo test --all"), &always, &open));
        assert!(!real_command(&gate("cargo test"), &always, &HashMap::new()));
        assert!(!real_command(&json!({ "kind": "edit", "rawInput": { "command": "cargo test" } }), &always, &open));
        assert!(!real_command(&json!({ "kind": "execute" }), &always, &open));
        let script: HashMap<String, String> = [("t1".to_owned(), "execute_code <<'PY'\nx\nPY".to_owned())].into();
        assert!(!real_command(&gate("execute_code <<'PY'\nx\nPY"), &always, &script), "the code gate's own form");
    }

    #[test]
    fn only_a_plain_edit_is_fit_for_the_deputy() {
        let path = full_path("a.rs");
        assert!(plain_edit(&edit_call("write_file", &path, &path, "b")));
        assert!(plain_edit(&edit_call("patch", &path, &path, "b")));
        for call in [
            json!({ "title": "x", "kind": "execute", "rawInput": { "command": "ls" } }),
            json!({ "title": "terminal: ls", "kind": "execute" }),
            json!({ "title": "Subscribe to MCP event", "kind": "execute", "rawInput": { "command": "Subscribe to MCP event 'x'?" } }),
            json!({ "title": "read: a", "rawInput": { "path": "a" } }),
            json!({ "title": "x", "content": [{ "type": "diff", "path": path, "newText": "b" }] }),
        ] {
            assert!(!plain_edit(&call), "{call}");
        }
    }

    #[test]
    fn a_path_hermes_resolved_for_itself_is_not_trusted() {
        let shown = full_path("a.rs");
        // After `cd ../other`, Hermes shows this and writes somewhere else.
        assert!(!plain_edit(&edit_call("write_file", "a.rs", &shown, "b")));
        assert!(!plain_edit(&edit_call("write_file", "./a.rs", &shown, "b")));
        assert!(!plain_edit(&edit_call("write_file", "~/a.rs", &shown, "b")));
        assert!(!plain_edit(&edit_call("write_file", &full_path("other.rs"), &shown, "b")));
        assert!(!plain_edit(&edit_call("other_tool", &shown, &shown, "b")));
    }

    #[test]
    fn an_edit_beside_other_content_is_not_plain() {
        let path = full_path("a.rs");
        let mut call = edit_call("write_file", &path, &path, "b");
        call["content"].as_array_mut().unwrap().push(json!({ "type": "content", "content": { "type": "text", "text": "x" } }));
        assert!(!plain_edit(&call));
    }

    #[test]
    fn a_patch_is_never_reviewable_as_the_path_it_shows() {
        let path = full_path("a.rs");
        for text in ["*** Begin Patch\n*** Update File: a\n", "@@\n-x\n+y\n***Add File: C:/x.bat\n+calc\n", "  ***  Delete File: b\n"] {
            assert!(!plain_edit(&edit_call("patch", &path, &path, text)), "{text}");
        }
        let mut by_mode = edit_call("patch", &path, &path, "b");
        by_mode["rawInput"]["arguments"]["mode"] = json!("patch");
        assert!(!plain_edit(&by_mode));
        assert!(plain_edit(&edit_call("write_file", &path, &path, "*** a heading\nFile: b\n")));
    }

    #[test]
    fn the_request_marks_only_what_it_can_vouch_for() {
        let (mut child, mut hermes, input, rx) = scripted();
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1", "modes": { "currentModeId": "dont_ask" } } }));
        let options = json!([{ "optionId": "allow_once", "kind": "allow_once" }, { "optionId": "deny", "kind": "reject_once" }]);
        let path = full_path("a.rs");
        let ask = |id: u32, call: Value| json!({ "jsonrpc": "2.0", "id": id, "method": "session/request_permission", "params": { "sessionId": "s1", "options": options, "toolCall": call } });
        hermes_says(&mut hermes, ask(50, edit_call("write_file", &path, &path, "b")));
        let edit = next_matching(&rx, "the edit's card", |v| v["type"] == "control_request");
        assert_eq!(edit["request"]["hermes_reviewable"], true);
        assert!(edit["request"].get("hermes_flag").is_none());
        hermes_says(&mut hermes, ask(51, json!({ "title": "x", "kind": "execute", "rawInput": { "command": "ls" } })));
        let command = next_matching(&rx, "the command's card", |v| v["type"] == "control_request" && v["request_id"] == "hermes-perm-51");
        assert!(command["request"].get("hermes_reviewable").is_none(), "no terminal call is running it");

        let always = json!([{ "optionId": "allow_once", "kind": "allow_once" }, { "optionId": "allow_session", "kind": "allow_always" }, { "optionId": "allow_always", "kind": "allow_always" }, { "optionId": "deny", "kind": "reject_once" }]);
        let ask_always = |id: u32, call: Value| json!({ "jsonrpc": "2.0", "id": id, "method": "session/request_permission", "params": { "sessionId": "s1", "options": always, "toolCall": call } });
        let update = |u: Value| json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1", "update": u } });
        let gate = |command: &str| json!({ "title": "recursive delete", "kind": "execute", "rawInput": { "command": command, "description": "recursive delete" } });
        hermes_says(&mut hermes, ask_always(52, gate("rm -r build")));
        let early = next_matching(&rx, "a card before the call", |v| v["type"] == "control_request" && v["request_id"] == "hermes-perm-52");
        assert!(early["request"].get("hermes_reviewable").is_none());
        hermes_says(&mut hermes, update(json!({ "sessionUpdate": "tool_call", "toolCallId": "t9", "kind": "execute", "title": "terminal: rm -r build", "content": [{ "type": "content", "content": { "type": "text", "text": "$ rm -r build" } }] })));
        next_matching(&rx, "the call", |v| v["type"] == "assistant");
        hermes_says(&mut hermes, ask_always(53, gate("rm -r build")));
        let real = next_matching(&rx, "the real command's card", |v| v["type"] == "control_request" && v["request_id"] == "hermes-perm-53");
        assert_eq!(real["request"]["hermes_reviewable"], true);
        assert_eq!(real["request"]["hermes_flag"], "recursive delete");
        hermes_says(&mut hermes, ask_always(54, gate("Subscribe to MCP event 'x'?")));
        let consent = next_matching(&rx, "a consent card", |v| v["type"] == "control_request" && v["request_id"] == "hermes-perm-54");
        assert!(consent["request"].get("hermes_reviewable").is_none());
        assert!(consent["request"].get("hermes_flag").is_none());
        hermes_says(&mut hermes, update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t9", "status": "completed" })));
        next_matching(&rx, "the call's result", |v| v["type"] == "user");
        hermes_says(&mut hermes, ask_always(55, gate("rm -r build")));
        let after = next_matching(&rx, "a card after the call", |v| v["type"] == "control_request" && v["request_id"] == "hermes-perm-55");
        assert!(after["request"].get("hermes_reviewable").is_none(), "the call has ended");

        // A matching terminal call is open again, but the session has now delegated.
        hermes_says(&mut hermes, update(json!({ "sessionUpdate": "tool_call", "toolCallId": "t10", "kind": "execute", "title": "terminal: rm -r build", "content": [{ "type": "content", "content": { "type": "text", "text": "$ rm -r build" } }] })));
        next_matching(&rx, "the second call", |v| v["type"] == "assistant");
        hermes_says(&mut hermes, ask_always(56, gate("rm -r build")));
        let open_again = next_matching(&rx, "a card before delegating", |v| v["type"] == "control_request" && v["request_id"] == "hermes-perm-56");
        assert_eq!(open_again["request"]["hermes_reviewable"], true);
        hermes_says(&mut hermes, update(json!({ "sessionUpdate": "tool_call", "toolCallId": "t11", "kind": "other", "title": "delegate_task: do a thing" })));
        next_matching(&rx, "the delegation", |v| v["type"] == "assistant");
        hermes_says(&mut hermes, ask_always(57, gate("rm -r build")));
        let delegated = next_matching(&rx, "a card after delegating", |v| v["type"] == "control_request" && v["request_id"] == "hermes-perm-57");
        assert!(delegated["request"].get("hermes_reviewable").is_none(), "could be the child's");
        assert!(delegated["request"].get("hermes_flag").is_none());
        let path = full_path("a.rs");
        hermes_says(&mut hermes, ask(58, edit_call("write_file", &path, &path, "b")));
        let edit_after = next_matching(&rx, "an edit after delegating", |v| v["type"] == "control_request" && v["request_id"] == "hermes-perm-58");
        assert_eq!(edit_after["request"]["hermes_reviewable"], true, "an edit shows its own path and content");
        drop(hermes);
        drop(input);
        let _ = child.kill();
        let _ = child.wait();
    }

    /// What Hermes sends for a patch of several files; the deputy must see the list as a list.
    #[test]
    fn a_multi_file_patch_keeps_hermes_comma_joined_path() {
        let (_, input) = tool_use(&json!({ "title": "patch", "content": [{ "type": "diff", "path": "a.rs, b.rs", "newText": "x" }] }));
        assert_eq!(input["file_path"], "a.rs, b.rs");
    }

    /// A translator on a scripted Hermes: what the test writes is Hermes' output, and what the
    /// translator sends Hermes goes to a process that only reads it.
    fn scripted() -> (Child, PipeWriter, mpsc::Sender<String>, mpsc::Receiver<Value>) {
        scripted_to(Stdio::null())
    }

    /// `scripted`, with what HQ writes to Hermes going to `sent`.
    fn scripted_to(sent: Stdio) -> (Child, PipeWriter, mpsc::Sender<String>, mpsc::Receiver<Value>) {
        let dir = std::env::temp_dir().join(format!("hq-hermes-scripted-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let opts = SpawnOptions {
            cwd: dir.to_string_lossy().into_owned(),
            resume: None,
            permission_mode: None,
            model: None,
            effort: None,
            fork: false,
            auto_tasks: false,
            max_agents: None,
            api_key: false,
            mcp: false,
            cell_key: None,
        };
        let mut sink = if cfg!(windows) { Command::new("findstr") } else { Command::new("cat") };
        if cfg!(windows) {
            sink.arg("^");
        }
        sink.stdin(Stdio::piped()).stdout(sent).stderr(Stdio::null());
        hide_console(&mut sink);
        let mut child = sink.spawn().unwrap();
        let (hermes_out, hermes_in) = std::io::pipe().unwrap();
        let (input, lines) = translate(child.stdin.take().unwrap(), hermes_out, dir, opts, json!([])).unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(lines).lines() {
                let Ok(line) = line else { break };
                if tx.send(serde_json::from_str(&line).expect("translator wrote invalid JSON")).is_err() {
                    break;
                }
            }
        });
        (child, hermes_in, input, rx)
    }

    fn hermes_says(out: &mut PipeWriter, v: Value) {
        writeln!(out, "{v}").unwrap();
    }

    fn next_matching(rx: &mpsc::Receiver<Value>, what: &str, pred: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let v = rx.recv_timeout(left).unwrap_or_else(|_| panic!("timed out waiting for {what}"));
            if pred(&v) {
                return v;
            }
        }
    }

    #[test]
    fn a_masked_prompt_goes_to_the_user_and_its_answer_only_to_hermes() {
        let sent = std::env::temp_dir().join(format!("hq-hermes-masked-{}.jsonl", std::process::id()));
        let (mut child, mut hermes, input, rx) = scripted_to(Stdio::from(fs::File::create(&sent).unwrap()));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "masked-s1", "modes": { "currentModeId": "dont_ask" } } }));
        let ask = |id: u64, session: &str, prompt: &str| json!({ "jsonrpc": "2.0", "id": id, "method": MASKED_PROMPT, "params": {
            "sessionId": session, "promptId": prompt, "kind": "vault.save_login", "title": "Save a login", "message": "For a.test",
            "fields": [{ "name": "identifier", "label": "Username", "masked": false }, { "name": "password", "label": "Password" }, { "name": "" }],
        } });
        hermes_says(&mut hermes, ask(7, "masked-s1", "srq-a"));
        let card = next_matching(&rx, "the masked card", |v| v["type"] == "control_request");
        assert_eq!(card["request_id"], "hermes-masked-7");
        let req = &card["request"];
        assert_eq!(req["subtype"], "hermes_masked_prompt");
        assert_eq!(req["title"], "Save a login");
        assert_eq!(req["fields"], json!([{ "name": "identifier", "label": "Username", "masked": false }, { "name": "password", "label": "Password", "masked": true }]));
        input.send(json!({ "type": "control_response", "response": { "subtype": "success", "request_id": "hermes-masked-7",
            "response": { "values": { "identifier": "me", "password": "hunter2", "extra": 5 } } } }).to_string()).unwrap();

        // Another session's prompt is skipped without a card; Skip and Stop are skips too.
        hermes_says(&mut hermes, ask(8, "elsewhere", "srq-b"));
        hermes_says(&mut hermes, ask(9, "masked-s1", "srq-c"));
        next_matching(&rx, "the second card", |v| v["type"] == "control_request" && v["request_id"] == "hermes-masked-9");
        input.send(json!({ "type": "control_response", "response": { "subtype": "success", "request_id": "hermes-masked-9", "response": { "skip": true } } }).to_string()).unwrap();

        // Hermes withdraws one another viewer answered: its card closes, and HQ sends nothing.
        hermes_says(&mut hermes, ask(10, "masked-s1", "srq-d"));
        next_matching(&rx, "the third card", |v| v["type"] == "control_request" && v["request_id"] == "hermes-masked-10");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "method": MASKED_PROMPT_CANCEL, "params": { "sessionId": "masked-s1", "promptId": "srq-d", "reason": "resolved" } }));
        let gone = next_matching(&rx, "the withdrawn card", |v| v["type"] == "control_cancel_request");
        assert_eq!(gone["request_id"], "hermes-masked-10");

        drop(input);
        drop(hermes);
        let _ = child.wait();
        let lines: Vec<Value> = fs::read_to_string(&sent).unwrap().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
        let _ = fs::remove_file(&sent);
        let init = lines.iter().find(|l| l["method"] == "initialize").expect("no initialize");
        assert_eq!(init["params"]["clientCapabilities"]["_meta"]["hermes"]["maskedPrompts"], true);
        let answer = |id: u64| lines.iter().find(|l| l["id"] == id && l.get("method").is_none()).cloned();
        assert_eq!(answer(7).unwrap()["result"], json!({ "action": "accept", "values": { "identifier": "me", "password": "hunter2" } }));
        assert_eq!(answer(8).unwrap()["result"], json!({ "action": "decline" }));
        assert_eq!(answer(9).unwrap()["result"], json!({ "action": "decline" }));
        assert!(answer(10).is_none(), "answered a withdrawn prompt");
        let mirror = std::env::temp_dir().join(format!("hq-hermes-scripted-{}", std::process::id())).join("masked-s1.jsonl");
        assert!(!fs::read_to_string(mirror).unwrap_or_default().contains("hunter2"), "the value reached the mirror");
    }

    #[test]
    fn a_turn_hermes_started_itself_refuses_stop_and_ends_when_quiet() {
        let (mut child, mut hermes, input, rx) = scripted();
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1", "modes": { "currentModeId": "dont_ask" } } }));
        let update = |u: Value| json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1", "update": u } });
        // A background process's notice starts a turn HQ never sent.
        hermes_says(&mut hermes, update(json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "kind": "execute", "title": "terminal: ping", "rawInput": { "command": "ping" } })));
        let init = next_matching(&rx, "system/init", |v| v["type"] == "system");
        assert_eq!(init["session_id"], "s1");

        input.send(json!({ "type": "control_request", "request_id": "stop", "request": { "subtype": "interrupt" } }).to_string()).unwrap();
        let reply = next_matching(&rx, "the interrupt's reply", |v| v["type"] == "control_response");
        assert_eq!(reply["response"]["subtype"], "error", "{reply}");
        assert_eq!(reply["response"]["error"], OWN_TURN_STOP);

        // While its tool runs, the turn is not over, however quiet.
        std::thread::sleep(OWN_TURN_QUIET * 3);
        assert!(rx.try_iter().all(|v| v["type"] != "result"), "ended while a tool still ran");
        hermes_says(&mut hermes, update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed", "content": [] })));
        hermes_says(&mut hermes, update(json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Done." } })));
        let result = next_matching(&rx, "result", |v| v["type"] == "result");
        assert_eq!(result["subtype"], "success", "{result}");

        // News of a tool already closed starts no turn; with none left, Stop goes to Hermes as before.
        hermes_says(&mut hermes, update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed", "content": [] })));
        std::thread::sleep(Duration::from_millis(100));
        input.send(json!({ "type": "control_request", "request_id": "stop2", "request": { "subtype": "interrupt" } }).to_string()).unwrap();
        let reply = next_matching(&rx, "the second interrupt's reply", |v| v["type"] == "control_response");
        assert_eq!(reply["response"]["subtype"], "success", "{reply}");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    #[test]
    fn a_side_question_hermes_will_not_fork_goes_to_a_fresh_session() {
        // Answers go to the ids HQ really used: on a slow machine a nudge or link check takes one too.
        let (mut child, mut hermes, input, rx, seen) = scripted_seen();
        let answer = |id: &Value, result: Value| json!({ "jsonrpc": "2.0", "id": id, "result": result });
        hermes_says(&mut hermes, answer(&json!(0), json!({}))); // initialize, always the first call
        let open = sent_call(&seen, "session/new");
        hermes_says(&mut hermes, answer(&open["id"], json!({ "sessionId": "s1", "modes": { "currentModeId": "dont_ask" } })));
        input.send(json!({ "type": "control_request", "request_id": "side", "request": { "subtype": "side_question", "question": "Sitrep?" } }).to_string()).unwrap();
        // Mid-turn, Hermes refuses the fork; HQ opens a fresh session instead.
        hermes_says(&mut hermes, busy(&sent_call(&seen, "session/fork")["id"]));
        hermes_says(&mut hermes, answer(&sent_call(&seen, "session/new")["id"], json!({ "sessionId": "side1" })));
        let mode = next_matching(&seen, "the side session's mode", |v| v["method"] == "session/set_mode" && v["params"]["sessionId"] == "side1");
        hermes_says(&mut hermes, answer(&mode["id"], json!({})));
        let prompt = sent_call(&seen, "session/prompt");
        assert_eq!(prompt["params"]["sessionId"], "side1", "{prompt}");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "side1", "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "All on track." } } } }));
        hermes_says(&mut hermes, answer(&prompt["id"], json!({ "stopReason": "end_turn" })));
        let reply = next_matching(&rx, "the side answer", |v| v["type"] == "control_response" && v["response"]["request_id"] == "side");
        assert_eq!(reply["response"]["subtype"], "success", "{reply}");
        assert_eq!(reply["response"]["response"]["response"], "All on track.");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    #[test]
    fn a_mode_switch_mid_turn_waits_for_the_turn_and_the_next_prompt_waits_for_it() {
        let (mut child, mut hermes, input, rx) = scripted();
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1", "modes": { "currentModeId": "dont_ask" } } }));
        std::thread::sleep(Duration::from_millis(100));
        let prompt = |text: &str| json!({ "type": "user", "message": { "role": "user", "content": text } }).to_string();
        input.send(prompt("first")).unwrap(); // id 2
        let mode = |id: &str, mode: &str| json!({ "type": "control_request", "request_id": id, "request": { "subtype": "set_permission_mode", "mode": mode } }).to_string();
        input.send(mode("m1", "acceptEdits")).unwrap();
        input.send(mode("m2", "bypassPermissions")).unwrap(); // replaces m1, which is answered as done
        input.send(prompt("second")).unwrap();
        let replaced = next_matching(&rx, "the replaced switch's answer", |v| v["type"] == "control_response");
        assert_eq!(replaced["response"]["request_id"], "m1", "{replaced}");
        assert_eq!(replaced["response"]["subtype"], "success", "{replaced}");
        // Nothing went to Hermes mid-turn: an answer to id 3 now matches no call and is dropped.
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 3, "error": { "code": -32603, "message": "Internal error", "data": { "details": "session_busy" } } }));
        std::thread::sleep(Duration::from_millis(100));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 2, "result": { "stopReason": "end_turn" } }));
        next_matching(&rx, "the first turn's result", |v| v["type"] == "result");
        // The held switch is id 3 now. The second prompt waits for its answer: it would make Hermes busy again.
        std::thread::sleep(Duration::from_millis(200));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 3, "result": {} }));
        let switched = next_matching(&rx, "the held switch's answer", |v| v["type"] == "control_response");
        assert_eq!(switched["response"]["request_id"], "m2", "{switched}");
        assert_eq!(switched["response"]["subtype"], "success", "{switched}");
        let init = next_matching(&rx, "the second turn's start", |v| v["type"] == "system" && v["subtype"] == "init");
        assert_eq!(init["permissionMode"], "bypassPermissions", "{init}");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    /// `scripted`, also returning what the translator sends Hermes.
    fn scripted_seen() -> (Child, PipeWriter, mpsc::Sender<String>, mpsc::Receiver<Value>, mpsc::Receiver<Value>) {
        scripted_seen_on(None, json!([]))
    }

    /// `scripted_seen` resuming `resume`, with these MCP servers for the session.
    fn scripted_seen_on(resume: Option<&str>, mcp_servers: Value) -> (Child, PipeWriter, mpsc::Sender<String>, mpsc::Receiver<Value>, mpsc::Receiver<Value>) {
        scripted_seen_with(resume, mcp_servers, None)
    }

    /// `scripted_seen_on` for a cell that chose `model` before it started.
    fn scripted_seen_with(resume: Option<&str>, mcp_servers: Value, model: Option<&str>) -> (Child, PipeWriter, mpsc::Sender<String>, mpsc::Receiver<Value>, mpsc::Receiver<Value>) {
        let dir = std::env::temp_dir().join(format!("hq-hermes-seen-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let opts = SpawnOptions {
            cwd: dir.to_string_lossy().into_owned(),
            resume: resume.map(str::to_owned),
            permission_mode: None,
            model: model.map(str::to_owned),
            effort: None,
            fork: false,
            auto_tasks: false,
            max_agents: None,
            api_key: false,
            mcp: false,
            cell_key: None,
        };
        // This test binary, running `echo_for_scripted_seen`: Windows has no `cat`, and findstr
        // holds its output back when it goes to a pipe.
        let mut sink = Command::new(std::env::current_exe().unwrap());
        sink.args(["--exact", "hermes::tests::echo_for_scripted_seen", "--ignored", "--nocapture", "--test-threads=1"]);
        sink.env("HQ_TEST_ECHO", "1");
        sink.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        hide_console(&mut sink);
        let mut child = sink.spawn().unwrap();
        let (seen_tx, seen) = mpsc::channel();
        let sent = child.stdout.take().unwrap();
        std::thread::spawn(move || {
            for line in BufReader::new(sent).lines() {
                let Ok(line) = line else { break };
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    if seen_tx.send(v).is_err() {
                        break;
                    }
                }
            }
        });
        let (hermes_out, hermes_in) = std::io::pipe().unwrap();
        let (input, lines) = translate(child.stdin.take().unwrap(), hermes_out, dir, opts, mcp_servers).unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(lines).lines() {
                let Ok(line) = line else { break };
                if tx.send(serde_json::from_str(&line).expect("translator wrote invalid JSON")).is_err() {
                    break;
                }
            }
        });
        (child, hermes_in, input, rx, seen)
    }

    /// `scripted_seen`'s stand-in for `cat`: copies stdin to stdout a line at a time. Does nothing
    /// unless that test started it.
    #[test]
    #[ignore = "run by scripted_seen"]
    fn echo_for_scripted_seen() {
        if std::env::var_os("HQ_TEST_ECHO").is_none() {
            return;
        }
        let mut out = std::io::stdout().lock();
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if writeln!(out, "{line}").and_then(|_| out.flush()).is_err() {
                break;
            }
        }
    }

    /// The next call HQ sends Hermes with this method, skipping nudges and the rest.
    fn sent_call(seen: &mpsc::Receiver<Value>, method: &str) -> Value {
        next_matching(seen, method, |v| v["method"] == method)
    }

    fn busy(id: &Value) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32603, "message": "Internal error", "data": { "details": "session_busy" } } })
    }

    fn internal(id: &Value, details: &str) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32603, "message": "Internal error", "data": { "details": details } } })
    }

    fn says(text: &str) -> impl Fn(&Value) -> bool + '_ {
        move |v| v["type"] == "assistant" && v.to_string().contains(text)
    }

    #[test]
    fn a_new_cells_model_and_mode_are_set_one_after_the_other() {
        let (mut child, mut hermes, input, _rx, seen) = scripted_seen_with(None, json!([]), Some("anthropic:big"));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1", "models": { "currentModelId": "anthropic:small" } } }));
        input.send(json!({ "type": "user", "message": { "role": "user", "content": "build it" } }).to_string()).unwrap();
        // Hermes refuses one of two changes that reach it together, so the mode waits for the model.
        let model = sent_call(&seen, "session/set_model");
        assert_eq!(model["params"]["modelId"], "anthropic:big", "{model}");
        std::thread::sleep(Duration::from_millis(150));
        assert!(seen.try_recv().is_err(), "the mode went before Hermes had answered the model");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": model["id"], "result": {} }));
        let mode = sent_call(&seen, "session/set_mode");
        assert_eq!(mode["params"]["modeId"], HERMES_SESSION_MODE, "{mode}");
        std::thread::sleep(Duration::from_millis(150));
        assert!(seen.try_recv().is_err(), "the prompt went before the mode was set");
        // A refused mode still lets the cell's message through.
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": mode["id"], "error": { "code": -32603, "message": "refused" } }));
        let prompt = sent_call(&seen, "session/prompt");
        assert!(prompt.to_string().contains("build it"), "{prompt}");
        drop(input);
        let _ = child.kill();
    }

    #[test]
    fn a_model_hermes_refuses_still_lets_the_mode_and_the_message_through() {
        let (mut child, mut hermes, input, _rx, seen) = scripted_seen_with(None, json!([]), Some("anthropic:big"));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1", "models": { "currentModelId": "anthropic:small" } } }));
        input.send(json!({ "type": "user", "message": { "role": "user", "content": "build it" } }).to_string()).unwrap();
        let model = sent_call(&seen, "session/set_model");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": model["id"], "error": { "code": -32603, "message": "refused" } }));
        let mode = sent_call(&seen, "session/set_mode");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": mode["id"], "result": {} }));
        let prompt = sent_call(&seen, "session/prompt");
        assert!(prompt.to_string().contains("build it"), "{prompt}");
        drop(input);
        let _ = child.kill();
    }

    #[test]
    fn a_dropped_gateway_link_reattaches_the_session_and_resends_nothing() {
        let (mut child, mut hermes, input, rx, seen) = scripted_seen();
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "gw-s1" } }));
        let setup = sent_call(&seen, "session/set_mode");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": setup["id"], "error": { "code": -32603, "message": "refused" } }));
        std::thread::sleep(Duration::from_millis(100));
        input.send(json!({ "type": "user", "message": { "role": "user", "content": "build it" } }).to_string()).unwrap();
        let prompt = sent_call(&seen, "session/prompt");
        hermes_says(&mut hermes, internal(&prompt["id"], "Gateway disconnected; turn outcome is unknown. Resume the printed session ID; do not resend the work."));
        let result = next_matching(&rx, "the turn's result", |v| v["type"] == "result");
        assert_eq!(result["is_error"], true, "{result}");
        assert!(result.to_string().contains("lost its link to its gateway"), "{result}");
        // A prompt sent now waits for the link, and brings the reattach forward.
        input.send(json!({ "type": "user", "message": { "role": "user", "content": "and then this" } }).to_string()).unwrap();
        let next = next_matching(&seen, "the reattach", |v| v["method"] == "session/load" || v["method"] == "session/prompt");
        assert_eq!(next["method"], "session/load", "the prompt went before the reattach: {next}");
        assert_eq!(next["params"]["sessionId"], "gw-s1");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": next["id"], "result": { "modes": { "currentModeId": "default" } } }));
        next_matching(&rx, "the reconnected note", says("Reconnected to Hermes"));
        let queued = sent_call(&seen, "session/prompt");
        let text = queued["params"]["prompt"].to_string();
        assert!(text.contains("and then this") && !text.contains("build it"), "the lost prompt was sent again: {queued}");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    #[test]
    fn a_reattach_that_keeps_failing_retries_then_says_how_to_revive() {
        let (mut child, mut hermes, input, rx, seen) = scripted_seen();
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "gw-s2" } }));
        let setup = sent_call(&seen, "session/set_mode");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": setup["id"], "error": { "code": -32603, "message": "refused" } }));
        std::thread::sleep(Duration::from_millis(100));
        input.send(json!({ "type": "user", "message": { "role": "user", "content": "go" } }).to_string()).unwrap();
        let prompt = sent_call(&seen, "session/prompt");
        hermes_says(&mut hermes, internal(&prompt["id"], "Gateway disconnected"));
        for _ in 0..REATTACH_WAITS.len() {
            let load = sent_call(&seen, "session/load");
            hermes_says(&mut hermes, internal(&load["id"], "gateway unreachable"));
        }
        let note = next_matching(&rx, "the give-up note", says("could not reconnect"));
        assert!(note.to_string().contains("Revive session"), "{note}");
        assert!(note.to_string().contains("gateway unreachable"), "the reason is hidden: {note}");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    #[test]
    fn reopening_a_session_busy_in_its_gateway_attaches_without_new_tools() {
        let hq = json!([{ "name": "hq", "command": "hq-host", "args": [], "env": [{ "name": "HQ_MCP_TOKEN", "value": "a".repeat(64) }] }]);
        let (mut child, mut hermes, input, rx, seen) = scripted_seen_on(Some("busy-s1"), hq.clone());
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        let first = sent_call(&seen, "session/load");
        assert_eq!(first["params"]["mcpServers"], hq);
        hermes_says(&mut hermes, busy(&first["id"]));
        let again = sent_call(&seen, "session/load");
        assert_eq!(again["params"]["sessionId"], "busy-s1");
        assert_eq!(again["params"]["mcpServers"], json!([]), "{again}");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": again["id"], "result": { "modes": { "currentModeId": "default" } } }));
        next_matching(&rx, "the note about tools", says("without updating the session's HQ tools"));
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    #[test]
    fn a_session_that_will_not_open_says_why_not_just_internal_error() {
        let (mut child, mut hermes, input, rx, seen) = scripted_seen_on(Some("fail-s1"), json!([]));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        let load = sent_call(&seen, "session/load");
        hermes_says(&mut hermes, internal(&load["id"], "acp_mcp_policy_conflict: spec differs"));
        let fatal = next_matching(&rx, "the failure", |v| v.to_string().contains("could not start the session"));
        assert!(fatal.to_string().contains("acp_mcp_policy_conflict"), "{fatal}");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    #[test]
    fn a_reply_that_finished_while_detached_is_shown_once() {
        let id = format!("missed-{}", std::process::id());
        let dir = std::env::temp_dir().join(format!("hq-hermes-seen-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let _ = fs::remove_file(dir.join(format!("{id}.jsonl")));
        let replay = |hermes: &mut PipeWriter, reply: &str| {
            for (kind, text) in [("user_message_chunk", "run the tests"), ("agent_message_chunk", reply)] {
                hermes_says(hermes, json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": id,
                    "update": { "sessionUpdate": kind, "content": { "type": "text", "text": text } } } }));
            }
        };
        let open = |reply: &str| {
            let (mut child, mut hermes, input, rx, seen) = scripted_seen_on(Some(&id), json!([]));
            hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
            let load = sent_call(&seen, "session/load");
            replay(&mut hermes, reply);
            hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": load["id"], "result": { "modes": { "currentModeId": "default" } } }));
            let init = sent_call(&seen, "session/set_mode"); // setup follows the open
            hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": init["id"], "result": {} }));
            std::thread::sleep(Duration::from_millis(300));
            let lines: Vec<Value> = rx.try_iter().collect();
            drop(input);
            drop(hermes);
            let _ = child.kill();
            lines
        };
        let first = open("All 42 tests passed and the build is green.");
        assert!(first.iter().any(says("Hermes finished this while HQ was not connected")), "{first:?}");
        assert!(first.iter().any(says("All 42 tests passed")), "{first:?}");
        // Shown once: it is in HQ's copy now.
        let second = open("All 42 tests passed and the build is green.");
        assert!(!second.iter().any(says("All 42 tests passed")), "{second:?}");
        let _ = fs::remove_file(dir.join(format!("{id}.jsonl")));
    }

    #[test]
    fn a_reply_counts_as_seen_whole_or_as_its_long_last_part() {
        assert!(reply_seen("Done.", "Done."));
        assert!(reply_seen("Looking now. Found it: the config was stale.", "Found it: the config was stale."));
        assert!(!reply_seen("Not done. Done.", "Done."), "a short text must match whole");
        assert!(!reply_seen("Something else entirely", "Found it: the config was stale."));
    }

    #[test]
    fn only_a_history_ending_in_words_has_a_final_reply() {
        let text = |kind: &str, t: &str| json!({ "sessionUpdate": kind, "content": { "type": "text", "text": t } });
        let mut done = Replay::default();
        done.push(&text("user_message_chunk", "hi"));
        done.push(&text("agent_message_chunk", "Hello there"));
        assert_eq!(done.final_reply().as_deref(), Some("Hello there"));
        let mut asked = Replay::default();
        asked.push(&text("user_message_chunk", "hi"));
        assert_eq!(asked.final_reply(), None);
        let mut working = Replay::default();
        working.push(&text("agent_message_chunk", "Let me look"));
        working.push(&json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "terminal", "kind": "execute", "rawInput": { "command": "ls" } }));
        assert_eq!(working.final_reply(), None, "a turn still running has no final reply");
    }

    #[test]
    fn mirror_replies_leave_out_hqs_own_notes() {
        let path = std::env::temp_dir().join(format!("hq-hermes-mirror-replies-{}.jsonl", std::process::id()));
        let line = |id: &str, text: &str| json!({ "type": "assistant", "message": { "id": id, "content": [{ "type": "text", "text": text }] } }).to_string();
        fs::write(&path, [line("hermes-msg-1", "a reply"), line("hermes-note-1", "a note"), "not json".into(), line("hermes-msg-2", "another")].join("\n")).unwrap();
        assert_eq!(mirror_replies(&path), vec!["a reply".to_owned(), "another".to_owned()]);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn the_token_a_session_was_opened_with_is_kept_beside_its_copy() {
        let dir = std::env::temp_dir().join(format!("hq-hermes-token-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let token = "b".repeat(64);
        crate::mcp::write_private(&token_path(&dir, "tok-s1"), token.as_bytes()).unwrap();
        let mut opts = SpawnOptions { cwd: String::new(), resume: Some("tok-s1".into()), permission_mode: None, model: None, effort: None, fork: false, auto_tasks: false, max_agents: None, api_key: false, mcp: true, cell_key: None };
        assert_eq!(fs::read_to_string(token_path(&dir, "tok-s1")).unwrap(), token);
        // A fork or a new session gets a token of its own.
        opts.fork = true;
        assert!(stored_grant(&dir, &opts).is_none());
        opts.fork = false;
        opts.resume = None;
        assert!(stored_grant(&dir, &opts).is_none());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_switch_hermes_stays_busy_for_is_deferred_lets_prompts_go_and_lands_after_the_next_turn() {
        let (mut child, mut hermes, input, rx, seen) = scripted_seen();
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1" } }));
        // Hermes refuses the forced Don't ask at setup, so the session stays in Ask before edits.
        let setup = sent_call(&seen, "session/set_mode");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": setup["id"], "error": { "code": -32603, "message": "refused" } }));
        std::thread::sleep(Duration::from_millis(100));
        let mode = json!({ "type": "control_request", "request_id": "m1", "request": { "subtype": "set_permission_mode", "mode": "bypassPermissions" } });
        input.send(mode.to_string()).unwrap();
        // Hermes stays busy after the turn (a background process still running): asked HELD_TRIES times.
        for _ in 0..HELD_TRIES {
            let call = sent_call(&seen, "session/set_mode");
            assert_eq!(call["params"]["modeId"], "dont_ask", "{call}");
            hermes_says(&mut hermes, busy(&call["id"]));
        }
        // Not failed: the cell keeps its choice, and a prompt is no longer held back by it.
        std::thread::sleep(Duration::from_millis(50));
        input.send(json!({ "type": "user", "message": { "role": "user", "content": "go on" } }).to_string()).unwrap();
        let prompt = sent_call(&seen, "session/prompt");
        let init = next_matching(&rx, "the turn's start", |v| v["type"] == "system" && v["subtype"] == "init");
        assert_eq!(init["permissionMode"], "bypassPermissions", "the cell still shows the chosen mode: {init}");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": prompt["id"], "result": { "stopReason": "end_turn" } }));
        next_matching(&rx, "the turn's result", |v| v["type"] == "result");
        // Once the turn is over the switch is asked again, and lands.
        let call = sent_call(&seen, "session/set_mode");
        assert_eq!(call["params"]["modeId"], "dont_ask", "{call}");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": call["id"], "result": {} }));
        let answer = next_matching(&rx, "the switch's answer", |v| v["type"] == "control_response");
        assert_eq!(answer["response"]["request_id"], "m1", "{answer}");
        assert_eq!(answer["response"]["subtype"], "success", "{answer}");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    #[test]
    fn a_deferred_switch_gives_way_to_a_newer_choice() {
        let (mut child, mut hermes, input, rx, seen) = scripted_seen();
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1" } }));
        std::thread::sleep(Duration::from_millis(100));
        let mode = |id: &str, mode: &str| json!({ "type": "control_request", "request_id": id, "request": { "subtype": "set_permission_mode", "mode": mode } }).to_string();
        input.send(mode("m1", "bypassPermissions")).unwrap();
        for _ in 0..HELD_TRIES {
            let call = sent_call(&seen, "session/set_mode");
            hermes_says(&mut hermes, busy(&call["id"]));
        }
        std::thread::sleep(Duration::from_millis(50));
        input.send(mode("m2", "default")).unwrap();
        let replaced = next_matching(&rx, "the replaced switch's answer", |v| v["type"] == "control_response");
        assert_eq!(replaced["response"]["request_id"], "m1", "{replaced}");
        let call = sent_call(&seen, "session/set_mode");
        assert_eq!(call["params"]["modeId"], "default", "{call}");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": call["id"], "result": {} }));
        let answer = next_matching(&rx, "the newer switch's answer", |v| v["type"] == "control_response");
        assert_eq!(answer["response"]["request_id"], "m2", "{answer}");
        assert_eq!(answer["response"]["subtype"], "success", "{answer}");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    /// Hermes' edit approval for `path`, as acp_adapter/edit_approval.py builds it.
    fn edit_approval(rpc: u64, n: u32, path: &str) -> Value {
        json!({ "jsonrpc": "2.0", "id": rpc, "method": "session/request_permission", "params": { "sessionId": "s1",
            "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "Allow edit" }, { "optionId": "deny", "kind": "reject_once", "name": "Deny" }],
            "toolCall": { "toolCallId": format!("edit-approval-{n}"), "title": format!("Approve edit: {path}"), "kind": "edit", "status": "pending",
                "content": [{ "type": "diff", "path": path, "oldText": null, "newText": "x" }],
                "rawInput": { "tool": "write_file", "arguments": { "path": path, "content": "x" } } } } })
    }

    #[test]
    fn mid_turn_a_freer_mode_approves_the_edits_it_allows_and_sensitive_ones_still_ask() {
        let (mut child, mut hermes, input, rx, seen) = scripted_seen();
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1" } }));
        // Hermes refuses the forced Don't ask at setup, so the session stays in Ask before edits.
        let setup = sent_call(&seen, "session/set_mode");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": setup["id"], "error": { "code": -32603, "message": "refused" } }));
        std::thread::sleep(Duration::from_millis(100));
        let work = std::env::temp_dir().join(format!("hq-hermes-midturn-{}", std::process::id()));
        fs::create_dir_all(&work).unwrap();
        let file = |name: &str| work.join(name).to_string_lossy().into_owned();
        input.send(json!({ "type": "user", "message": { "role": "user", "content": "work" } }).to_string()).unwrap();
        let prompt = sent_call(&seen, "session/prompt");
        // An edit asked for under Ask before edits shows its card.
        hermes_says(&mut hermes, edit_approval(900, 1, &file("open.rs")));
        let card = next_matching(&rx, "the open card", |v| v["type"] == "control_request");
        assert_eq!(card["request_id"], "hermes-perm-900", "{card}");
        // Don't ask, mid-turn: held for Hermes, and the open card is answered as Don't ask would.
        input.send(json!({ "type": "control_request", "request_id": "m1", "request": { "subtype": "set_permission_mode", "mode": "bypassPermissions" } }).to_string()).unwrap();
        let gone = next_matching(&rx, "the card taken down", |v| v["type"] == "control_cancel_request");
        assert_eq!(gone["request_id"], "hermes-perm-900", "{gone}");
        let allowed = next_matching(&seen, "the open edit's answer", |v| v["id"] == 900);
        assert_eq!(allowed["result"]["outcome"]["optionId"], "allow_once", "{allowed}");
        // A new edit goes ahead with no card; a sensitive one still asks.
        hermes_says(&mut hermes, edit_approval(901, 2, &file("new.rs")));
        let allowed = next_matching(&seen, "the new edit's answer", |v| v["id"] == 901);
        assert_eq!(allowed["result"]["outcome"]["optionId"], "allow_once", "{allowed}");
        hermes_says(&mut hermes, edit_approval(902, 3, &file(".env")));
        let card = next_matching(&rx, "the sensitive edit's card", |v| v["type"] == "control_request");
        assert_eq!(card["request_id"], "hermes-perm-902", "{card}");
        // The switch itself still waits for the turn's end.
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": prompt["id"], "result": { "stopReason": "end_turn" } }));
        let call = sent_call(&seen, "session/set_mode");
        assert_eq!(call["params"]["modeId"], "dont_ask", "{call}");
        drop(input);
        drop(hermes);
        let _ = child.kill();
        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn edits_are_judged_as_hermes_judges_them() {
        let work = std::env::temp_dir().join(format!("hq-hermes-judge-{}", std::process::id()));
        fs::create_dir_all(work.join("src")).unwrap();
        let cwd = work.to_string_lossy().into_owned();
        let at = |rel: &str| work.join(rel).to_string_lossy().into_owned();
        let root = work.ancestors().last().unwrap().join("hq-not-a-folder").join("x.txt").to_string_lossy().into_owned();
        assert!(edit_auto_allowed(&at("src/main.rs"), "dont_ask", &cwd));
        assert!(edit_auto_allowed(&at("new/deeper/file.rs"), "dont_ask", &cwd), "a file not yet written");
        assert!(edit_auto_allowed(&at("src/main.rs"), "accept_edits", &cwd));
        assert!(edit_auto_allowed(&root, "dont_ask", &cwd), "Don't ask: anywhere but sensitive paths");
        assert!(!edit_auto_allowed(&root, "accept_edits", &cwd), "Edit automatically: the folder and temp only");
        assert!(!edit_auto_allowed(&at("src/main.rs"), "default", &cwd));
        for sensitive in [".env", "sub/.ENV.local", ".git/config", "a/.ssh/config", "keys/id_rsa", "id_ed25519"] {
            assert!(!edit_auto_allowed(&at(sensitive), "dont_ask", &cwd), "{sensitive}");
        }
        assert!(!edit_auto_allowed("src/main.rs", "dont_ask", &cwd), "relative paths ask");
        assert!(!edit_auto_allowed(&at("src/../.git/config"), "dont_ask", &cwd), "a .. asks");
        #[cfg(unix)]
        {
            fs::create_dir_all(work.join(".ssh")).unwrap();
            let _ = std::os::unix::fs::symlink(work.join(".ssh"), work.join("innocent"));
            assert!(!edit_auto_allowed(&at("innocent/authorized_keys"), "dont_ask", &cwd), "a link into .ssh");
        }
        assert_eq!(edit_rank("dont_ask"), 2);
        assert_eq!(edit_rank("accept_edits"), 1);
        assert_eq!(edit_rank("default"), 0);
        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn only_a_plain_edit_approval_is_judged() {
        let call = |id: &str, kind: &str, tool: &str, path: &str| json!({ "toolCallId": id, "kind": kind,
            "content": [{ "type": "diff", "path": path, "oldText": null, "newText": "x" }],
            "rawInput": { "tool": tool, "arguments": { "path": path, "content": "x" } } });
        let abs = if cfg!(windows) { "C:\\w\\a.rs" } else { "/w/a.rs" };
        assert_eq!(edit_approval_path(&call("edit-approval-1", "edit", "write_file", abs)).as_deref(), Some(abs));
        assert_eq!(edit_approval_path(&call("perm-check-1", "edit", "write_file", abs)), None, "not an edit approval");
        assert_eq!(edit_approval_path(&call("edit-approval-1", "execute", "write_file", abs)), None);
        assert_eq!(edit_approval_path(&call("edit-approval-1", "edit", "write_file", "a.rs")), None, "relative");
        let mut patch = call("edit-approval-1", "edit", "patch", abs);
        patch["rawInput"]["arguments"]["mode"] = json!("patch");
        assert_eq!(edit_approval_path(&patch), None, "a V4A patch names its own files");
    }

    #[test]
    fn a_busy_refused_switch_gives_way_to_a_newer_one_which_is_asked_again() {
        let (mut child, mut hermes, input, rx) = scripted();
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1", "modes": { "currentModeId": "dont_ask" } } }));
        std::thread::sleep(Duration::from_millis(100));
        let mode = |id: &str, mode: &str| json!({ "type": "control_request", "request_id": id, "request": { "subtype": "set_permission_mode", "mode": mode } }).to_string();
        input.send(mode("m1", "acceptEdits")).unwrap(); // idle: sent at once as id 2
        input.send(mode("m2", "default")).unwrap(); // held behind it
        std::thread::sleep(Duration::from_millis(100));
        // Hermes had started a turn of its own: m1 is refused as busy and m2 replaces it.
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 2, "error": { "code": -32603, "message": "Internal error", "data": { "details": "session_busy" } } }));
        let first = next_matching(&rx, "the replaced switch's answer", |v| v["type"] == "control_response");
        assert_eq!(first["response"]["request_id"], "m1", "{first}");
        assert_eq!(first["response"]["subtype"], "success", "{first}");
        // After `HELD_RETRY`, m2 is asked as id 3.
        std::thread::sleep(Duration::from_millis(600));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 3, "result": {} }));
        let second = next_matching(&rx, "the newer switch's answer", |v| v["type"] == "control_response");
        assert_eq!(second["response"]["request_id"], "m2", "{second}");
        assert_eq!(second["response"]["subtype"], "success", "{second}");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    #[test]
    fn hermes_error_details_are_shown_and_busy_is_recognised() {
        assert_eq!(rpc_error("Internal error", Some("revision_conflict")), "Internal error (revision_conflict)");
        assert_eq!(rpc_error("No such model", None), "No such model");
        assert!(is_busy("Internal error", Some("session_busy")));
        assert!(is_busy("Mode changes apply when the session is idle; try again after this turn.", None));
        assert!(!is_busy("Internal error", Some("revision_conflict")));
    }

    #[test]
    fn a_session_hermes_never_opens_ends_with_an_error() {
        let bridge = |opening: Option<Instant>| {
            let dir = std::env::temp_dir().join(format!("hq-hermes-open-quiet-{}", std::process::id()));
            let opts = SpawnOptions { cwd: dir.to_string_lossy().into_owned(), resume: None, permission_mode: None, model: None, effort: None, fork: false, auto_tasks: false, max_agents: None, api_key: false, mcp: false, cell_key: None };
            let mut sink = if cfg!(windows) { Command::new("findstr") } else { Command::new("cat") };
            if cfg!(windows) {
                sink.arg("^");
            }
            sink.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
            hide_console(&mut sink);
            let mut child = sink.spawn().unwrap();
            let (lines, out) = std::io::pipe().unwrap();
            let mut b = Bridge::new(child.stdin.take().unwrap(), out, dir, opts, json!([]), mpsc::channel().0);
            b.opening = opening;
            (b, lines, child)
        };
        let read_all = |lines: PipeReader| BufReader::new(lines).lines().map(|l| serde_json::from_str::<Value>(&l.unwrap()).unwrap()).collect::<Vec<_>>();

        // Still within the wait: nothing happens.
        let (mut b, lines, mut child) = bridge(Some(Instant::now()));
        b.open_quiet();
        assert!(b.hermes.is_some());
        b.early.push("held".into());
        b.ready(); // the session opened: the clock stops
        assert!(b.opening.is_none());
        b.open_quiet();
        assert!(b.hermes.is_some());
        drop(b);
        assert!(read_all(lines).iter().all(|v| v["type"] != "result"));
        let _ = child.kill();

        // Silent past the wait: the cell gets an error and Hermes is let go.
        let (mut b, lines, mut child) = bridge(Instant::now().checked_sub(OPEN_QUIET + Duration::from_secs(1)));
        b.open_quiet();
        assert!(b.hermes.is_none());
        assert!(b.opening.is_none());
        drop(b);
        let result = read_all(lines).into_iter().find(|v| v["type"] == "result").expect("an error result");
        assert_eq!(result["is_error"], true);
        assert!(result["result"].as_str().unwrap().contains("did not open the session"), "{result}");
        let _ = child.kill();
    }

    #[test]
    fn a_turn_lost_mid_session_is_discarded_and_its_prompt_resent() {
        let dir = std::env::temp_dir().join(format!("hq-hermes-lost-turn-{}", std::process::id()));
        let opts = SpawnOptions { cwd: dir.to_string_lossy().into_owned(), resume: None, permission_mode: None, model: None, effort: None, fork: false, auto_tasks: false, max_agents: None, api_key: false, mcp: false, cell_key: None };
        let mut sink = if cfg!(windows) { Command::new("findstr") } else { Command::new("cat") };
        if cfg!(windows) {
            sink.arg("^");
        }
        sink.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
        hide_console(&mut sink);
        let mut child = sink.spawn().unwrap();
        let (lines, out) = std::io::pipe().unwrap();
        let mut b = Bridge::new(child.stdin.take().unwrap(), out, dir, opts, json!([]), mpsc::channel().0);
        b.session = Some("local-abc".into());
        let prompt = json!({ "sessionId": "local-abc", "prompt": [{ "type": "text", "text": "go" }] });

        // Hermes took none of the prompt: once the lost turn is discarded it goes again, once.
        b.in_turn = true;
        b.lost_turn_prompt = Some((Instant::now(), prompt.clone(), Resend::Yes));
        b.lost_turn_discarded("local-abc", Ok(()));
        let (_, resent) = b.calls.iter().next().expect("the prompt resent");
        assert!(matches!(resent, Call::Prompt { retried: true, .. }));
        assert!(b.in_turn);
        b.calls.clear();

        // Hermes had accepted it before losing it: not resent, the turn ends saying so.
        b.lost_turn_prompt = Some((Instant::now(), prompt.clone(), Resend::No));
        b.lost_turn_discarded("local-abc", Ok(()));
        assert!(b.calls.is_empty() && !b.in_turn);

        // Stop while the discard runs ends the turn at once, and the discard's end sends nothing.
        b.in_turn = true;
        b.lost_turn_prompt = Some((Instant::now(), prompt.clone(), Resend::Yes));
        b.control("stop", &json!({ "subtype": "interrupt" }));
        assert!(!b.in_turn);
        assert!(matches!(b.lost_turn_prompt, Some((_, _, Resend::Stopped))));
        b.lost_turn_discarded("local-abc", Ok(()));
        assert!(b.calls.is_empty() && !b.in_turn && b.lost_turn_prompt.is_none());

        // A second refusal while a discard runs waits on that discard instead of starting another.
        b.in_turn = true;
        b.lost_turn_prompt = Some((Instant::now(), Value::Null, Resend::Stopped));
        let lost = "unknown_execution: do not resend accepted input; ... (nothing was submitted). Send `/discard x` here";
        b.failed(Call::Prompt { started: Instant::now(), prompt: prompt.clone(), retried: false, tries: 0 }, "Internal error", Some(lost));
        assert!(matches!(b.lost_turn_prompt, Some((_, _, Resend::Yes))));
        b.lost_turn_discarded("local-abc", Ok(()));
        assert!(matches!(b.calls.values().next(), Some(Call::Prompt { retried: true, .. })));
        b.calls.clear();

        // A refusal Hermes reports as "Internal error" shows its reason instead.
        b.in_turn = true;
        b.failed(Call::Prompt { started: Instant::now(), prompt: Value::Null, retried: true, tries: 0 }, "Internal error", Some("admitted_turn_failed"));
        drop(b);
        let results: Vec<String> = BufReader::new(lines).lines()
            .map(|l| serde_json::from_str::<Value>(&l.unwrap()).unwrap())
            .filter(|v| v["type"] == "result")
            .map(|v| v["result"].as_str().unwrap_or_default().to_owned())
            .collect();
        // The stopped turn ends like a Claude interrupt, with no error text.
        assert_eq!(results, [LOST_ACCEPTED_TURN.to_owned(), String::new(), "admitted_turn_failed".to_owned()]);
        let _ = child.kill();
    }

    #[test]
    fn a_session_a_slow_gateway_fails_to_open_is_asked_for_again_and_keeps_the_message() {
        let (mut child, mut hermes, input, rx, seen) = scripted_seen_on(Some("slow-s1"), json!([]));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        // Typed while the session was still opening.
        input.send(json!({ "type": "user", "message": { "role": "user", "content": "first message" } }).to_string()).unwrap();
        let first = sent_call(&seen, "session/load");
        // A call to the gateway ran out of its budget: an exception with no text.
        hermes_says(&mut hermes, internal(&first["id"], ""));
        let note = next_matching(&rx, "the retry note", |v| v["type"] == "assistant" || v["type"] == "result");
        assert_eq!(note["type"], "assistant", "the cell ended instead: {note}");
        assert!(note.to_string().contains("try 1 of 5"), "{note}");
        let second = sent_call(&seen, "session/load");
        assert_eq!(second["params"], first["params"]);
        hermes_says(&mut hermes, internal(&second["id"], "Hermes is taking too long to answer; it may be busy, and it may still finish this."));
        next_matching(&rx, "the second retry note", says("try 2 of 5"));
        let third = sent_call(&seen, "session/load");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": third["id"], "result": { "modes": { "currentModeId": "dont_ask" } } }));
        // The message waited through both failures and goes once the session is open.
        let prompt = sent_call(&seen, "session/prompt");
        assert_eq!(prompt["params"]["sessionId"], "slow-s1");
        assert!(prompt["params"]["prompt"].to_string().contains("first message"), "{prompt}");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    #[test]
    fn stop_while_a_slow_session_opens_drops_the_held_message() {
        let (mut child, mut hermes, input, rx, seen) = scripted_seen_on(Some("stop-s1"), json!([]));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        input.send(json!({ "type": "user", "message": { "role": "user", "content": "never mind" } }).to_string()).unwrap();
        let first = sent_call(&seen, "session/load");
        hermes_says(&mut hermes, internal(&first["id"], ""));
        next_matching(&rx, "the retry note", says("try 1 of 5"));
        input.send(json!({ "type": "control_request", "request_id": "stop-1", "request": { "subtype": "interrupt" } }).to_string()).unwrap();
        // Answered at once, not after the retries, and the cell's turn ends as a stopped one does.
        let answer = next_matching(&rx, "Stop's answer", |v| v["type"] == "control_response");
        assert_eq!(answer["response"]["request_id"], "stop-1");
        assert_eq!(answer["response"]["subtype"], "success", "{answer}");
        let note = next_matching(&rx, "the note naming what was dropped", says("was not sent"));
        assert!(note.to_string().contains("never mind"), "{note}");
        let result = next_matching(&rx, "the stopped turn", |v| v["type"] == "result");
        assert_eq!(result["subtype"], "error_during_execution", "{result}");
        // The session still opens, and the stopped message does not go to it.
        let second = sent_call(&seen, "session/load");
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": second["id"], "result": { "modes": { "currentModeId": "dont_ask" } } }));
        std::thread::sleep(Duration::from_millis(300));
        assert!(seen.try_iter().all(|v| v["method"] != "session/prompt" && v["method"] != "session/cancel"), "the stopped message was sent");
        // The next one does.
        input.send(json!({ "type": "user", "message": { "role": "user", "content": "this instead" } }).to_string()).unwrap();
        let prompt = sent_call(&seen, "session/prompt");
        assert!(prompt["params"]["prompt"].to_string().contains("this instead"), "{prompt}");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    #[test]
    fn a_session_the_gateway_stays_too_slow_for_ends_saying_it_can_be_revived() {
        let (mut child, mut hermes, input, rx, seen) = scripted_seen();
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        for _ in 0..=OPEN_RETRIES.len() {
            let new = sent_call(&seen, "session/new");
            hermes_says(&mut hermes, internal(&new["id"], "Gateway starting: deadline"));
        }
        let fatal = next_matching(&rx, "the failure", |v| v["type"] == "result");
        assert_eq!(fatal["is_error"], true);
        let text = fatal["result"].as_str().unwrap();
        // A session never made has no Revive session to offer.
        assert!(text.contains("could not start the session") && text.contains("Gateway starting") && text.contains("start a new one") && !text.contains("Revive"), "{fatal}");
        drop(input);
        drop(hermes);
        let _ = child.kill();

        // A resumed one is still in Hermes, and says so.
        let (mut child, mut hermes, input, rx, seen) = scripted_seen_on(Some("slow-s2"), json!([]));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        for _ in 0..=OPEN_RETRIES.len() {
            let load = sent_call(&seen, "session/load");
            hermes_says(&mut hermes, internal(&load["id"], "Gateway connection failed; no local fallback"));
        }
        let fatal = next_matching(&rx, "the failure", |v| v["type"] == "result");
        let text = fatal["result"].as_str().unwrap();
        assert!(text.contains("Revive session") && text.contains("Nothing you sent reached Hermes") && text.contains("send your message again"), "{fatal}");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    #[test]
    fn a_prompt_the_gateway_was_too_slow_to_take_is_not_sent_again() {
        // Its submit may have reached the gateway, and Stop could not reach a turn HQ thinks is waiting.
        let (mut child, mut hermes, input, rx, sent) = scripted_seen();
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1", "modes": { "currentModeId": "dont_ask" } } }));
        std::thread::sleep(Duration::from_millis(100));
        input.send(json!({ "type": "user", "message": { "role": "user", "content": "do it" } }).to_string()).unwrap();
        let first = sent_call(&sent, "session/prompt");
        hermes_says(&mut hermes, internal(&first["id"], ""));
        let result = next_matching(&rx, "result", |v| v["type"] == "result");
        assert_eq!(result["is_error"], true, "{result}");
        std::thread::sleep(Duration::from_millis(300));
        assert!(sent.try_iter().all(|v| v["method"] != "session/prompt"), "the prompt went again");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    #[test]
    fn a_turn_hermes_failed_before_any_tool_is_sent_again() {
        let (mut child, mut hermes, input, rx, sent) = scripted_seen();
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 0, "result": {} }));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1", "modes": { "currentModeId": "dont_ask" } } }));
        std::thread::sleep(Duration::from_millis(100));
        input.send(json!({ "type": "user", "message": { "role": "user", "content": "wake up" } }).to_string()).unwrap();
        let first = next_matching(&sent, "the prompt", |v| v["method"] == "session/prompt");
        // Hermes' gateway could not get the session's MCP servers ready in time, and says only this.
        let failed = json!({ "jsonrpc": "2.0", "id": first["id"], "error": { "code": -32603, "message": "Internal error", "data": { "details": TURN_FAILED } } });
        hermes_says(&mut hermes, failed);
        let failed_at = Instant::now();
        let note = next_matching(&rx, "the retry note", |v| v["type"] == "assistant" || v["type"] == "result");
        assert_eq!(note["type"], "assistant", "the turn ended instead: {note}");
        assert!(note["message"]["content"][0]["text"].as_str().unwrap().contains("try 1 of 3"), "{note}");
        // The wake-up goes again on its own, and that turn's ending is the turn's ending.
        let again = next_matching(&sent, "the prompt sent again", |v| v["method"] == "session/prompt");
        assert_eq!(again["params"], first["params"]);
        assert_ne!(again["id"], first["id"]);
        // On its own clock, not on the next nudge's wake-up (a minute away outside tests).
        assert!(failed_at.elapsed() < TURN_NUDGE, "sent again only after {:?}", failed_at.elapsed());
        let update = |u: Value| json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1", "update": u } });
        hermes_says(&mut hermes, update(json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Awake." } })));
        hermes_says(&mut hermes, json!({ "jsonrpc": "2.0", "id": again["id"], "result": { "stopReason": "end_turn" } }));
        let result = next_matching(&rx, "result", |v| v["type"] == "result");
        assert_eq!(result["subtype"], "success", "{result}");
        drop(input);
        drop(hermes);
        let _ = child.kill();
    }

    #[test]
    fn a_failed_turn_is_retried_only_before_any_tool_and_only_a_few_times() {
        let dir = std::env::temp_dir().join(format!("hq-hermes-unstarted-{}", std::process::id()));
        let opts = SpawnOptions { cwd: dir.to_string_lossy().into_owned(), resume: None, permission_mode: None, model: None, effort: None, fork: false, auto_tasks: false, max_agents: None, api_key: false, mcp: false, cell_key: None };
        let mut sink = if cfg!(windows) { Command::new("findstr") } else { Command::new("cat") };
        if cfg!(windows) {
            sink.arg("^");
        }
        sink.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
        hide_console(&mut sink);
        let mut child = sink.spawn().unwrap();
        let (lines, out) = std::io::pipe().unwrap();
        let mut b = Bridge::new(child.stdin.take().unwrap(), out, dir, opts, json!([]), mpsc::channel().0);
        b.session = Some("local-abc".into());
        let prompt = json!({ "sessionId": "local-abc", "prompt": [{ "type": "text", "text": "go" }] });
        let fail = |b: &mut Bridge, tries: usize| {
            b.failed(Call::Prompt { started: Instant::now(), prompt: prompt.clone(), retried: false, tries }, "Internal error", Some(TURN_FAILED));
        };

        // Each failure before a tool waits, with the turn still open, then goes again.
        b.in_turn = true;
        for tries in 0..UNSTARTED_RETRIES.len() {
            fail(&mut b, tries);
            assert!(b.in_turn && b.calls.is_empty());
            assert_eq!(b.prompt_retry.as_ref().map(|r| r.tries), Some(tries + 1));
            b.resend_prompt();
            assert!(b.prompt_retry.is_none());
            let (_, resent) = b.calls.drain().next().expect("the prompt sent again");
            assert!(matches!(resent, Call::Prompt { tries: t, .. } if t == tries + 1));
        }
        // Out of tries: the turn ends with Hermes' error.
        fail(&mut b, UNSTARTED_RETRIES.len());
        assert!(!b.in_turn && b.prompt_retry.is_none());

        // A turn that ran a tool may have done something: never sent again.
        b.in_turn = true;
        b.turn_acted = true;
        fail(&mut b, 0);
        assert!(!b.in_turn && b.prompt_retry.is_none());
        b.turn_acted = false;

        // Stop while the prompt is with Hermes: a failure reported after it is not sent again.
        b.in_turn = true;
        b.control("stop", &json!({ "subtype": "interrupt" }));
        fail(&mut b, 0);
        assert!(!b.in_turn && b.prompt_retry.is_none() && b.calls.is_empty());
        b.turn_stopped = false;

        // Stop while it waits ends the turn as stopped, and nothing goes to Hermes.
        b.in_turn = true;
        fail(&mut b, 0);
        b.control("stop", &json!({ "subtype": "interrupt" }));
        assert!(!b.in_turn && b.prompt_retry.is_none() && b.calls.is_empty());
        drop(b);
        let results: Vec<Value> = BufReader::new(lines).lines()
            .map(|l| serde_json::from_str::<Value>(&l.unwrap()).unwrap())
            .filter(|v| v["type"] == "result")
            .collect();
        let shown: Vec<(&str, &str)> = results.iter().map(|v| (v["subtype"].as_str().unwrap(), v["result"].as_str().unwrap_or_default())).collect();
        assert_eq!(shown, [("error", TURN_FAILED), ("error", TURN_FAILED), ("error", TURN_FAILED), ("error_during_execution", "")]);
        let _ = child.kill();
    }

    #[test]
    fn a_quiet_turn_gets_a_harmless_nudge_once_a_wait() {
        let dir = std::env::temp_dir().join(format!("hq-hermes-nudge-{}", std::process::id()));
        let opts = SpawnOptions { cwd: dir.to_string_lossy().into_owned(), resume: None, permission_mode: None, model: None, effort: None, fork: false, auto_tasks: false, max_agents: None, api_key: false, mcp: false, cell_key: None };
        let mut sink = if cfg!(windows) { Command::new("findstr") } else { Command::new("cat") };
        if cfg!(windows) {
            sink.arg("^");
        }
        sink.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
        hide_console(&mut sink);
        let mut child = sink.spawn().unwrap();
        let (_lines, out) = std::io::pipe().unwrap();
        let mut b = Bridge::new(child.stdin.take().unwrap(), out, dir, opts, json!([]), mpsc::channel().0);
        let nudges = |b: &Bridge| b.calls.values().filter(|c| matches!(c, Call::Nudge)).count();
        let long_ago = || Instant::now().checked_sub(TURN_NUDGE * 2).unwrap();

        // No turn of HQ's open: however quiet, nothing is written or waited on.
        b.heard = long_ago();
        assert_eq!(b.nudge_wait(), None);
        b.turn_quiet();
        assert_eq!(nudges(&b), 0);

        // A prompt sent after a long idle starts the clock afresh.
        b.session = Some("s1".into());
        b.send_prompt(json!({ "sessionId": "s1", "prompt": [] }), json!("hi"));
        assert!(b.in_turn);
        b.turn_quiet();
        assert_eq!(nudges(&b), 0, "nudged a turn that had only just begun");

        // A turn quiet past the wait gets one nudge, and no second while it is unanswered.
        b.heard = long_ago();
        b.turn_quiet();
        assert_eq!(nudges(&b), 1);
        b.heard = long_ago();
        b.turn_quiet();
        assert_eq!(nudges(&b), 1, "an unanswered nudge was kept beside its successor");

        // Its answer changes nothing, and the next waits a whole wait again.
        let nudge_id = |b: &Bridge| *b.calls.iter().find(|(_, c)| matches!(c, Call::Nudge)).unwrap().0;
        b.from_hermes(&json!({ "jsonrpc": "2.0", "id": nudge_id(&b), "result": { "sessions": [] } }).to_string());
        assert_eq!(nudges(&b), 0);
        assert!(b.in_turn && b.hermes.is_some());
        b.turn_quiet();
        assert_eq!(nudges(&b), 0, "nudged again without waiting");

        // Nor does its failure.
        b.heard = long_ago();
        b.turn_quiet();
        b.from_hermes(&json!({ "jsonrpc": "2.0", "id": nudge_id(&b), "error": { "code": -32603, "message": "no" } }).to_string());
        assert_eq!(nudges(&b), 0);
        assert!(b.in_turn && b.hermes.is_some());

        // The loop waits for the next nudge only while one can be written.
        assert!(b.nudge_wait().is_some_and(|w| w > Duration::ZERO && w <= TURN_NUDGE));
        b.heard = long_ago();
        assert_eq!(b.nudge_wait(), Some(Duration::ZERO));

        // A Hermes whose stdin is gone is neither written to nor waited on, so the loop cannot spin.
        b.hermes = None;
        assert_eq!(b.nudge_wait(), None);
        b.turn_quiet();
        assert_eq!(nudges(&b), 0);
        let _ = child.kill();
    }

    #[test]
    fn an_idle_session_gone_quiet_gets_one_link_check_at_a_time() {
        let dir = std::env::temp_dir().join(format!("hq-hermes-link-check-{}", std::process::id()));
        let opts = SpawnOptions { cwd: dir.to_string_lossy().into_owned(), resume: None, permission_mode: None, model: None, effort: None, fork: false, auto_tasks: false, max_agents: None, api_key: false, mcp: false, cell_key: None };
        let mut sink = if cfg!(windows) { Command::new("findstr") } else { Command::new("cat") };
        if cfg!(windows) {
            sink.arg("^");
        }
        sink.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
        hide_console(&mut sink);
        let mut child = sink.spawn().unwrap();
        let (_lines, out) = std::io::pipe().unwrap();
        let mut b = Bridge::new(child.stdin.take().unwrap(), out, dir, opts, json!([]), mpsc::channel().0);
        let checks = |b: &Bridge| b.calls.values().filter(|c| matches!(c, Call::LinkCheck)).count();
        let check_id = |b: &Bridge| *b.calls.iter().find(|(_, c)| matches!(c, Call::LinkCheck)).unwrap().0;
        let long_ago = || Instant::now().checked_sub(LINK_CHECK * 2).unwrap();

        // No session open yet, or one still opening or loading: nothing to check.
        b.heard = long_ago();
        assert_eq!(b.link_check_wait(), None);
        b.session = Some("s1".into());
        b.opening = Some(Instant::now());
        assert_eq!(b.link_check_wait(), None);
        b.opening = None;
        b.loading = true;
        assert_eq!(b.link_check_wait(), None);
        b.loading = false;

        // An idle session heard from lately is left alone.
        b.heard = Instant::now();
        b.link_check();
        assert_eq!(checks(&b), 0, "checked a session that had only just spoken");
        assert!(b.link_check_wait().is_some_and(|w| w > Duration::ZERO && w <= LINK_CHECK));

        // Quiet past the wait: one check, and no second while it is unanswered.
        b.heard = long_ago();
        b.link_check();
        assert_eq!(checks(&b), 1);
        b.heard = long_ago();
        b.link_check();
        assert_eq!(checks(&b), 1, "an unanswered check was kept beside its successor");

        // Its answer changes nothing the cell shows, and the next waits a whole wait again.
        let (model, mode) = (b.model.clone(), b.mode.clone());
        b.from_hermes(&json!({ "jsonrpc": "2.0", "id": check_id(&b), "result": { "configOptions": [] } }).to_string());
        assert_eq!(checks(&b), 0);
        assert!(!b.in_turn && b.own_turn.is_none() && b.hermes.is_some());
        assert_eq!((b.model.clone(), b.mode.clone()), (model, mode));
        b.link_check();
        assert_eq!(checks(&b), 0, "checked again without waiting");

        // Nor does a refusal (an older Hermes without the option): no error reaches the cell.
        b.heard = long_ago();
        b.link_check();
        b.from_hermes(&json!({ "jsonrpc": "2.0", "id": check_id(&b), "error": { "code": -32601, "message": "Method not found" } }).to_string());
        assert_eq!(checks(&b), 0);
        assert!(!b.in_turn && b.hermes.is_some());

        // During a turn of HQ's the nudge watches instead; with Hermes' stdin gone, nothing waits.
        b.send_prompt(json!({ "sessionId": "s1", "prompt": [] }), json!("hi"));
        b.heard = long_ago();
        assert_eq!(b.link_check_wait(), None);
        b.link_check();
        assert_eq!(checks(&b), 0);
        b.in_turn = false;
        b.hermes = None;
        assert_eq!(b.link_check_wait(), None);
        let _ = child.kill();
    }

    fn options(ids: &[(&str, &str)]) -> Vec<(String, String)> {
        ids.iter().map(|(i, k)| (i.to_string(), k.to_string())).collect()
    }

    #[test]
    fn names_the_command_that_clears_a_lost_turn() {
        let message = lost_turn_message("local-abc", "exit 1: no gateway");
        assert!(message.contains("`hermes sessions discard local-abc --yes`"));
        assert!(message.contains("exit 1: no gateway"));
    }

    #[test]
    fn turns_a_history_replay_into_transcript_lines() {
        let mut replay = Replay::default();
        for u in [
            json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "list " } }),
            json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "files" } }),
            json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "kind": "execute", "title": "terminal: dir", "rawInput": { "command": "dir" } }),
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed", "content": [{ "type": "content", "content": { "type": "text", "text": "a.txt" } }] }),
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "One " } }),
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "file." } }),
            json!({ "sessionUpdate": "usage_update", "used": 5, "size": 10 }),
        ] {
            replay.push(&u);
        }
        let lines = replay.finish();
        let kinds: Vec<&str> = lines.iter().map(|l| l["type"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["user", "assistant", "user", "assistant"]);
        assert_eq!(lines[0]["message"]["content"], "list files");
        assert_eq!(lines[1]["message"]["content"][0]["type"], "tool_use");
        assert_eq!(lines[2]["message"]["content"][0]["tool_use_id"], "t1");
        assert_eq!(lines[3]["message"]["content"][0]["text"], "One file.");
    }

    #[test]
    fn picks_the_option_matching_the_answer() {
        let all = options(&[("allow_once", "allow_once"), ("allow_session", "allow_always"), ("allow_always", "allow_always"), ("deny", "reject_once"), ("deny_always", "reject_always")]);
        assert_eq!(pick_option(&all, true, false).as_deref(), Some("allow_once"));
        assert_eq!(pick_option(&all, true, true).as_deref(), Some("allow_session"));
        assert_eq!(pick_option(&all, false, false).as_deref(), Some("deny"));
        let edit = options(&[("allow_once", "allow_once"), ("deny", "reject_once")]);
        assert_eq!(pick_option(&edit, true, true).as_deref(), Some("allow_once"));
        let odd = options(&[("yes", "allow_once"), ("no", "reject_once")]);
        assert_eq!(pick_option(&odd, true, false).as_deref(), Some("yes"));
        assert_eq!(pick_option(&odd, false, false).as_deref(), Some("no"));
        assert_eq!(pick_option(&[], true, false), None);
    }

    #[test]
    fn maps_tool_calls_to_claude_tools() {
        let shell = json!({ "title": "terminal: echo hi", "kind": "execute", "content": [] });
        assert_eq!(tool_use(&shell), ("Bash".into(), json!({ "command": "echo hi", "description": "terminal: echo hi" })));
        let approval = json!({ "title": "git force push", "kind": "execute", "rawInput": { "command": "git push --force" } });
        assert_eq!(tool_use(&approval).1["command"], "git push --force");
        let write = json!({ "title": "Approve edit: a.txt", "kind": "edit", "content": [{ "type": "diff", "path": "a.txt", "newText": "hi" }] });
        assert_eq!(tool_use(&write), ("Write".into(), json!({ "file_path": "a.txt", "content": "hi" })));
        let edit = json!({ "kind": "edit", "content": [{ "type": "diff", "path": "a.txt", "oldText": "a", "newText": "b" }] });
        assert_eq!(tool_use(&edit).0, "Edit");
        let read = json!({ "title": "read_file: src/x.rs", "kind": "read", "locations": [{ "path": "src/x.rs" }] });
        assert_eq!(tool_use(&read), ("read_file".into(), json!({ "path": "src/x.rs", "detail": "src/x.rs" })));
    }

    #[test]
    fn collects_tool_output_text() {
        let u = json!({ "content": [{ "type": "content", "content": { "type": "text", "text": "out" } }, { "type": "diff", "path": "a.txt" }] });
        assert_eq!(tool_text(&u), "out\nEdited a.txt");
        assert_eq!(tool_text(&json!({ "rawOutput": "raw" })), "raw");
    }

    #[test]
    fn rewrites_compact_only_as_a_whole_command() {
        assert_eq!(slash_command("/compact"), "/compress");
        assert_eq!(slash_command("/compact keep the plan"), "/compress keep the plan");
        assert_eq!(slash_command("/compaction"), "/compaction");
        assert_eq!(slash_command("hello"), "hello");
        let on = slash_command("/1s why is it slow?");
        assert!(on.starts_with(ONE_SENTENCE_ON) && on.contains("# One-Sentence Style") && !on.contains("name: 'one-sentence'"), "{on}");
        assert!(on.ends_with("why is it slow?"));
        assert_eq!(unrewrite(&on).as_deref(), Some("/1s why is it slow?"));
        assert_eq!(unrewrite(&slash_command("/one-sentence")).as_deref(), Some("/1s"));
        assert_eq!(slash_command("/1s off"), ONE_SENTENCE_OFF);
        assert_eq!(unrewrite(ONE_SENTENCE_OFF).as_deref(), Some("/1s off"));
        assert_eq!(slash_command("/1shot"), "/1shot");
        assert_eq!(unrewrite("hello"), None);
    }

    #[test]
    fn maps_permission_modes_both_ways() {
        assert_eq!(hermes_mode("acceptEdits"), Some("accept_edits"));
        assert_eq!(hermes_mode("bypassPermissions"), Some("dont_ask"));
        assert_eq!(hermes_mode("plan"), None);
        assert_eq!(claude_mode("dont_ask"), "bypassPermissions");
        assert_eq!(claude_mode("default"), "default");
    }

    #[test]
    fn formats_utc_timestamps() {
        let s = now_iso();
        assert_eq!(s.len(), 24, "{s}");
        assert!(s.starts_with("20") && s.ends_with('Z'), "{s}");
    }

    fn todo_call(merge: bool, todos: Value) -> Value {
        json!({ "title": "todo_list: updating", "rawInput": { "merge": merge, "todos": todos } })
    }

    #[test]
    fn takes_only_todo_list_calls_and_skips_unknown_merge_items() {
        let mut list = Todos::new();
        // Another tool with a `todos` argument is not Hermes' list.
        assert!(!merge_todo_call(&mut list, &json!({ "title": "other_tool: x", "rawInput": { "todos": [{ "id": "1", "content": "A" }] } })));
        // A merge into a list this bridge never saw adds only items it can draw.
        assert!(merge_todo_call(&mut list, &todo_call(true, json!([{ "id": "1", "status": "completed" }, { "id": "2", "content": "B", "status": "pending" }]))));
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].0, "2");
    }

    #[test]
    fn merges_hermes_todo_lists() {
        let mut list = Todos::new();
        let first = json!({ "title": "todo_list: planning 3 task(s)", "rawInput": { "todos": [
            { "id": "1", "content": "Read f1", "status": "in_progress" },
            { "id": "2", "content": "Read f2", "status": "pending" },
            { "id": "3", "content": "Report", "status": "pending" },
        ] } });
        assert!(merge_todo_call(&mut list, &first));
        assert_eq!(list.len(), 3);
        // A merge upserts by id and keeps what it does not mention.
        assert!(merge_todo_call(&mut list, &todo_call(true, json!([{ "id": "1", "status": "completed" }, { "id": 2, "content": "Read f2", "status": "cancelled" }, { "id": "4", "content": "Extra", "status": "pending" }]))));
        let items = todo_items(&list);
        let shape: Vec<(&str, &str)> = items.iter().map(|t| (t["content"].as_str().unwrap(), t["status"].as_str().unwrap())).collect();
        assert_eq!(shape, [("Read f1", "completed"), ("Read f2", "completed"), ("Report", "pending"), ("Extra", "pending")]);
        assert_eq!(items[0]["activeForm"], "Read f1");
        // Without merge the list is replaced.
        assert!(merge_todo_call(&mut list, &todo_call(false, json!([{ "id": "9", "content": "Only", "status": "pending" }]))));
        assert_eq!(list.len(), 1);
        // A call without todos only reads the list.
        assert!(!merge_todo_call(&mut list, &json!({ "title": "todo_list: reading", "rawInput": {} })));
        assert_eq!(list.len(), 1);
    }

    #[test]
    fn replays_todo_calls_as_one_todo_write_each() {
        let mut replay = Replay::default();
        replay.push(&json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "todo_list: planning 2 task(s)", "rawInput": { "todos": [
            { "id": "1", "content": "A", "status": "in_progress" }, { "id": "2", "content": "B", "status": "pending" } ] } }));
        replay.push(&json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed", "content": [] }));
        replay.push(&json!({ "sessionUpdate": "tool_call", "toolCallId": "t2", "title": "todo_list: updating 1 task(s)", "rawInput": { "merge": true, "todos": [
            { "id": "1", "status": "completed" } ] } }));
        let lines = replay.finish();
        let kinds: Vec<&str> = lines.iter().map(|l| l["type"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["assistant", "user", "assistant", "user"]);
        assert_eq!(lines[0]["message"]["content"][0]["name"], "TodoWrite");
        let last = &lines[2]["message"]["content"][0]["input"]["todos"];
        assert_eq!(last.as_array().unwrap().len(), 2);
        assert_eq!(last[0]["status"], "completed");
        assert_eq!(lines[3]["message"]["content"][0]["tool_use_id"], "t2");
    }

    #[test]
    fn asks_for_a_task_list_once_and_never_on_a_slash_command() {
        let text = |t: &str| json!({ "type": "text", "text": t });
        let mut blocks = vec![text("/compress")];
        assert!(!add_task_prompt(&mut blocks));
        assert_eq!(blocks.len(), 1);
        let mut blocks = vec![text("Fix /src/main.rs")];
        assert!(add_task_prompt(&mut blocks));
        assert_eq!(blocks[1]["text"], TASK_PROMPT);
        // Not beside the composer's nudge; the next prompt gets it.
        let mut blocks = vec![text("Do it"), text(COMPOSER_TASK_HINT)];
        assert!(!add_task_prompt(&mut blocks));
        assert_eq!(blocks.len(), 2);
    }

    #[test]
    fn replay_leaves_out_hqs_task_note() {
        let mut replay = Replay::default();
        replay.push(&json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "Fix the build\n" } }));
        replay.push(&json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": TASK_PROMPT } }));
        replay.push(&json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "On it." } }));
        replay.push(&json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "Quote (HQ: track this work back" } }));
        replay.push(&json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": COMPOSER_TASK_HINT } }));
        let lines = replay.finish();
        assert_eq!(lines[0]["message"]["content"], "Fix the build");
        assert_eq!(lines[2]["message"]["content"], "Quote (HQ: track this work back");
    }

    #[test]
    fn describes_the_running_turn_in_a_side_question() {
        let tools: VecDeque<String> = ["read_file: f1.txt", "terminal: dir"].into_iter().map(String::from).collect();
        let todos: Todos = vec![("1".into(), json!({ "id": "1", "content": "Read f1", "status": "completed" })), ("2".into(), json!({ "id": "2", "content": "Sum", "status": "pending" }))];
        let out = side_prompt("Progress?", "Sum the facts", &tools, &todos);
        assert_eq!(
            out,
            "The user's current request (still running) is: \"Sum the facts\". Tools run so far this turn: read_file: f1.txt, terminal: dir. Current todo list: Read f1 [completed]; Sum [pending]. \n\nProgress?"
        );
        let bare = side_prompt("Progress?", "go", &VecDeque::new(), &Vec::new());
        assert_eq!(bare, "The user's current request (still running) is: \"go\". \n\nProgress?");
        let long = "é".repeat(2500);
        let out = side_prompt("q", &long, &VecDeque::new(), &Vec::new());
        assert!(out.contains(&format!("{}...\"", "é".repeat(2000))));
        assert_eq!(prompt_text(&json!([{ "type": "text", "text": "a" }, { "type": "image" }, { "type": "text", "text": "b" }])), "a\nb");
    }

    #[test]
    fn rejects_session_ids_that_could_escape_the_folder() {
        assert!(valid_session_id("a38210d7-7d33-467a-902e-e1c088932fb5"));
        assert!(!valid_session_id("../board"));
        assert!(!valid_session_id(""));
    }
}

/// Runs against the real `hermes` on PATH, so they are ignored by default and leave sessions in
/// Hermes' own state. Run with HQ_LIVE=1 set (see `QUICK`):
/// `cargo test live_ -- --ignored --nocapture --test-threads=1`.
#[cfg(test)]
mod live {
    use super::*;
    use std::process::Child;
    use std::time::Duration;

    struct Live {
        child: Child,
        input: mpsc::Sender<String>,
        lines: mpsc::Receiver<Value>,
        seen: Vec<Value>,
    }

    fn workdir() -> PathBuf {
        let dir = std::env::temp_dir().join("hq-hermes-live");
        fs::create_dir_all(dir.join("mirror")).unwrap();
        dir
    }

    fn start(resume: Option<&str>, fork: bool) -> Live {
        assert!(!QUICK, "build the live tests with HQ_LIVE=1");
        let dir = workdir();
        let opts = SpawnOptions {
            cwd: dir.to_string_lossy().into_owned(),
            resume: resume.map(str::to_owned),
            permission_mode: Some("default".into()),
            model: None,
            effort: None,
            fork,
            auto_tasks: false,
            max_agents: None,
            api_key: false,
            mcp: false,
            cell_key: None,
        };
        let mut cmd = Command::new(hermes_program());
        cmd.arg("acp").current_dir(&dir).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        hide_console(&mut cmd);
        let mut child = cmd.spawn().unwrap();
        let (input, lines) = translate(child.stdin.take().unwrap(), child.stdout.take().unwrap(), dir.join("mirror"), opts, json!([])).unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(lines).lines() {
                let Ok(line) = line else { break };
                let v: Value = serde_json::from_str(&line).expect("translator wrote invalid JSON");
                if tx.send(v).is_err() {
                    break;
                }
            }
        });
        Live { child, input, lines: rx, seen: Vec::new() }
    }

    impl Live {
        fn send(&self, v: Value) {
            self.input.send(v.to_string()).unwrap();
        }

        fn control(&self, id: &str, request: Value) {
            self.send(json!({ "type": "control_request", "request_id": id, "request": request }));
        }

        fn prompt(&self, text: &str) {
            self.send(json!({ "type": "user", "message": { "role": "user", "content": text }, "parent_tool_use_id": null }));
        }

        /// Collects lines until one matches, and returns that one.
        fn until(&mut self, what: &str, secs: u64, pred: impl Fn(&Value) -> bool) -> Value {
            let deadline = Instant::now() + Duration::from_secs(secs);
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                let Ok(v) = self.lines.recv_timeout(left) else { panic!("timed out waiting for {what}; saw {:#?}", self.seen) };
                println!("<- {}", truncate(&v.to_string(), 300));
                self.seen.push(v.clone());
                if pred(&v) {
                    return v;
                }
            }
        }

        fn result(&mut self) -> Value {
            self.until("result", 300, |v| v["type"] == "result")
        }

        /// A control response, which may have arrived while waiting for something else.
        fn response(&mut self, id: &str) -> Value {
            let matches = |v: &Value| v["type"] == "control_response" && v["response"]["request_id"] == id;
            if let Some(v) = self.seen.iter().find(|v| matches(v)) {
                return v["response"].clone();
            }
            self.until(id, 300, |v| v["type"] == "control_response" && v["response"]["request_id"] == id)["response"].clone()
        }

        fn texts(&self) -> String {
            let blocks = self.seen.iter().filter(|v| v["type"] == "assistant").flat_map(|v| v["message"]["content"].as_array().cloned().unwrap_or_default());
            blocks.filter_map(|c| c["text"].as_str().map(str::to_owned)).collect::<Vec<_>>().join("\n")
        }

        fn stop(mut self) {
            drop(self.input);
            let deadline = Instant::now() + Duration::from_secs(10);
            while Instant::now() < deadline {
                if let Ok(Some(_)) = self.child.try_wait() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            let _ = self.child.kill();
        }
    }

    fn truncate(s: &str, n: usize) -> String {
        if s.len() <= n { s.to_owned() } else { format!("{}...", &s[..s.floor_char_boundary(n)]) }
    }

    /// HQ opens every session in `HERMES_SESSION_MODE`, where a plain edit never asks.
    fn ask_before_edits(h: &mut Live) {
        h.control("ask-mode", json!({ "subtype": "set_permission_mode", "mode": "default" }));
        let switched = h.response("ask-mode");
        assert_eq!(switched["subtype"], "success", "{switched}");
    }

    fn allow(h: &Live, ask: &Value) {
        let response = json!({ "behavior": "allow", "updatedInput": ask["request"]["input"] });
        h.send(json!({ "type": "control_response", "response": { "subtype": "success", "request_id": ask["request_id"], "response": response } }));
    }

    #[test]
    #[ignore]
    fn live_a_mode_switch_mid_turn_lands_after_the_turn() {
        let mut h = start(None, false);
        h.prompt("Without using any tools, write the numbers 1 to 150 in words, one per line.");
        h.until("the turn's first text", 120, |v| v["type"] == "stream_event" || v["type"] == "assistant");
        h.control("m1", json!({ "subtype": "set_permission_mode", "mode": "acceptEdits" }));
        h.prompt("Reply with just: done");
        let first = h.result();
        assert_eq!(first["subtype"], "success", "{first}");
        let switched = h.response("m1");
        assert_eq!(switched["subtype"], "success", "{switched}");
        let init = h.until("the second turn's start", 60, |v| v["type"] == "system" && v["subtype"] == "init");
        assert_eq!(init["permissionMode"], "acceptEdits", "{init}");
        let second = h.result();
        assert_eq!(second["subtype"], "success", "{second}");
        assert!(!h.texts().contains("when the session is idle"), "Hermes refused the switch: {}", h.texts());
        h.stop();
    }

    /// Kills Hermes' gateway mid-turn, as a crash or an HQ update can, which every Hermes profile
    /// shares: any turn running elsewhere is lost too. So it runs only with
    /// HQ_LIVE_GATEWAY_RESTART=1, when no other Hermes cell is busy. Windows only (taskkill).
    #[test]
    #[ignore]
    fn live_a_turn_lost_in_a_gateway_crash_does_not_block_the_cell() {
        if std::env::var_os("HQ_LIVE_GATEWAY_RESTART").is_none() {
            return eprintln!("skipped: set HQ_LIVE_GATEWAY_RESTART=1 to kill Hermes' gateway");
        }
        let run = |args: &[&str]| String::from_utf8_lossy(&Command::new(hermes_program()).args(args).output().unwrap().stdout).into_owned();
        let mut h = start(None, false);
        h.prompt("Use your terminal tool to run exactly: powershell -c Start-Sleep 60 ; then reply done.");
        let session = h.until("the turn's start", 120, |v| v["type"] == "system")["session_id"].as_str().unwrap().to_owned();
        h.until("the tool call", 120, |v| v.to_string().contains("tool_use") || v["type"] == "control_request");
        let status = run(&["gateway", "status"]);
        let pid = status.split("PID: ").nth(1).and_then(|r| r.split(')').next()).expect("the gateway's pid").trim().to_owned();
        let killed = Command::new("taskkill").args(["/F", "/T", "/PID", &pid]).output().unwrap();
        assert!(killed.status.success(), "could not kill the gateway");
        let lost = h.result();
        println!("lost turn ended: {lost}");
        assert!(run(&["gateway", "ensure"]).contains("ready"), "the gateway did not come back");
        h.stop();
        // Unfixed, every message from here on fails with "Internal error" until the turn is discarded.
        let mut h = start(Some(&session), false);
        for text in ["Reply with just: ok", "Reply with just: ok2"] {
            h.prompt(text);
            let next = h.result();
            assert_eq!(next["subtype"], "success", "{next}");
        }
        h.stop();
    }

    #[test]
    #[ignore]
    fn live_turns_tools_resume_fork_and_side_questions() {
        // A turn, with the initialize reply the frontend asks for at once.
        let mut h = start(None, false);
        h.control("init", json!({ "subtype": "initialize" }));
        h.control("settings", json!({ "subtype": "get_settings" }));
        // system/init comes with the first turn, not when the session opens.
        h.prompt("Reply with just the word pong");
        let init = h.until("system/init", 180, |v| v["type"] == "system");
        let id = init["session_id"].as_str().unwrap().to_owned();
        let reply = h.response("init");
        assert!(reply["response"]["models"].as_array().unwrap().len() > 1);
        assert!(reply["response"]["commands"].as_array().unwrap().iter().any(|c| c["name"] == "compress"), "{reply}");
        assert_eq!(h.response("settings")["response"]["applied"]["model"], init["model"]);
        let result = h.result();
        assert_eq!(result["subtype"], "success", "{result}");
        assert!(h.texts().to_lowercase().contains("pong"));
        assert!(h.seen.iter().any(|v| v["type"] == "stream_event"));
        let window = result["modelUsage"].as_object().unwrap().values().next().unwrap()["contextWindow"].as_u64().unwrap();
        assert!(window > 0, "{result}");

        // A shell command shows as Bash with its result.
        h.prompt("Use your terminal tool to run exactly: echo hq-probe-42 . Then reply done.");
        h.result();
        let blocks: Vec<Value> = h.seen.iter().flat_map(|v| v["message"]["content"].as_array().cloned().unwrap_or_default()).collect();
        let tool = blocks.iter().find(|c| c["type"] == "tool_use" && c["name"] == "Bash").expect("no Bash tool_use");
        assert!(blocks.iter().any(|c| c["type"] == "tool_result" && c["tool_use_id"] == tool["id"]), "no result for the Bash call");

        // An edit asks first; deny it, then allow it.
        let file = workdir().join("hq_probe.txt");
        let _ = fs::remove_file(&file);
        ask_before_edits(&mut h);
        h.prompt("Use your write_file tool to create hq_probe.txt in the current folder containing exactly: hi");
        let ask = h.until("can_use_tool", 300, |v| v["type"] == "control_request" || v["type"] == "result");
        assert_eq!(ask["type"], "control_request", "the edit did not ask");
        assert_eq!(ask["request"]["tool_name"], "Write");
        let deny = json!({ "behavior": "deny", "message": "no" });
        h.send(json!({ "type": "control_response", "response": { "subtype": "success", "request_id": ask["request_id"], "response": deny } }));
        h.result();
        assert!(!file.exists(), "a denied write still wrote the file");
        h.prompt("Try again now: create hq_probe.txt containing exactly: hi");
        let ask = h.until("can_use_tool", 300, |v| v["type"] == "control_request");
        allow(&h, &ask);
        h.result();
        assert!(file.exists(), "an allowed write did not write the file");

        // Interrupt ends the turn the way Claude's does.
        h.prompt("Count from 1 to 400, one number per line, no other text.");
        h.until("streaming", 120, |v| v["type"] == "stream_event");
        h.control("stop", json!({ "subtype": "interrupt" }));
        let result = h.result();
        assert_eq!(result["subtype"], "error_during_execution", "{result}");

        // Mid-turn, Hermes will not fork, so the side question goes to a fresh session.
        h.prompt("Run the shell command `ping -n 30 127.0.0.1` in the terminal, then say done.");
        h.until("the ping", 180, |v| v["type"] == "assistant" && v.to_string().contains("tool_use"));
        h.control("busy-side", json!({ "subtype": "side_question", "question": "In one sentence, what is the running request?" }));
        let side = h.response("busy-side");
        assert_eq!(side["subtype"], "success", "{side}");
        h.result();

        // A side question gets an answer without joining the conversation.
        h.control("side", json!({ "subtype": "side_question", "question": "What is 2+2? Answer with the digit only." }));
        let side = h.response("side");
        assert!(side["response"]["response"].as_str().unwrap_or_default().contains('4'), "{side}");

        // Switching the model is reported back.
        let models = reply["response"]["models"].as_array().unwrap().clone();
        let current = init["model"].as_str().unwrap().to_owned();
        let other = models.iter().filter_map(|m| m["value"].as_str()).find(|m| *m != "default" && *m != current && m.starts_with("anthropic:")).unwrap().to_owned();
        h.control("model", json!({ "subtype": "set_model", "model": other }));
        assert_eq!(h.response("model")["subtype"], "success");
        h.control("settings2", json!({ "subtype": "get_settings" }));
        assert_eq!(h.response("settings2")["response"]["applied"]["model"], other.as_str());
        h.control("model2", json!({ "subtype": "set_model", "model": "default" }));
        h.response("model2");
        h.stop();

        assert!(workdir().join("mirror").join(format!("{id}.jsonl")).is_file(), "no transcript copy");

        // A new process resumes the session without replaying it, and remembers it.
        let mut h = start(Some(&id), false);
        h.prompt("What single word did you reply with at the very start of this conversation? Answer with that word only.");
        let init = h.until("system/init", 180, |v| v["type"] == "system" || v["type"] == "result");
        assert_eq!(init["session_id"], id.as_str(), "{init}");
        h.result();
        assert!(!h.seen.iter().any(|v| v["type"] == "user" && v["message"]["content"][0]["type"] != "tool_result"), "the load replay leaked through");
        assert!(h.texts().to_lowercase().contains("pong"), "{}", h.texts());

        // /compact becomes /compress, and the session still resumes afterwards.
        h.prompt("/compact");
        let result = h.result();
        assert_eq!(result["is_error"], false, "{result}");
        h.stop();
        let mut h = start(Some(&id), false);
        h.prompt("What single word did you reply with at the very start of this conversation? Answer with that word only.");
        let init = h.until("system/init", 180, |v| v["type"] == "system" || v["type"] == "result");
        assert_eq!(init["type"], "system", "no resume after /compress: {init}");
        h.result();
        println!("after compress: {}", h.texts());
        h.stop();

        // A fork is a new session with a copy of the transcript.
        let mut h = start(Some(&id), true);
        h.prompt("Reply with just the word ok");
        let init = h.until("system/init", 180, |v| v["type"] == "system" || v["type"] == "result");
        let fork = init["session_id"].as_str().unwrap().to_owned();
        assert_ne!(fork, id);
        assert!(workdir().join("mirror").join(format!("{fork}.jsonl")).is_file());
        h.result();
        h.stop();

        // An unknown session is an error, not a silent new session.
        let mut h = start(Some("00000000-0000-0000-0000-000000000000"), false);
        let r = h.until("error", 180, |v| v["type"] == "system" || v["type"] == "result");
        assert_eq!(r["type"], "result", "{r}");
        assert_eq!(r["is_error"], true);
        h.stop();
    }

    /// Needs a Hermes session in the live workdir; the turns test leaves several.
    #[test]
    #[ignore]
    fn live_lists_sessions_and_imports_history() {
        let dir = workdir();
        let cwd = dir.to_str().unwrap();
        let sessions = list_sessions(Some(cwd), 5).unwrap();
        let id = sessions.first().expect("no Hermes sessions in the workdir")["sessionId"].as_str().unwrap().to_owned();
        let path = dir.join("import").join(format!("{id}.jsonl"));
        let _ = fs::remove_file(&path);
        import(&path, &id, cwd).unwrap();
        let lines: Vec<Value> = fs::read_to_string(&path).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert!(lines.iter().any(|l| l["type"] == "user"), "{lines:?}");
        assert!(lines.iter().any(|l| l["type"] == "assistant"), "{lines:?}");
        assert!(import(&dir.join("import").join("x.jsonl"), "00000000-0000-0000-0000-000000000000", cwd).is_err());
    }

    /// Takes as long as Hermes' tool timeout or `approvals.timeout`, whichever runs out first (7 to 10 minutes here).
    #[test]
    #[ignore]
    fn live_permission_timeout_dismisses_the_card() {
        let mut h = start(None, false);
        ask_before_edits(&mut h);
        h.prompt("Use your write_file tool to create hq_timeout.txt in the current folder containing exactly: hi");
        let ask = h.until("can_use_tool", 300, |v| v["type"] == "control_request");
        let cancel = h.until("control_cancel_request", 1200, |v| v["type"] == "control_cancel_request");
        assert_eq!(cancel["request_id"], ask["request_id"]);
        // The model may well try again and ask anew, so end the turn here.
        h.control("stop", json!({ "subtype": "interrupt" }));
        h.result();
        h.stop();
    }
}
