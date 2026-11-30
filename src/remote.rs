//! Phone access: HQ's sessions from a phone, over Tailscale.
//!
//! Off until turned on in Settings. Then a small HTTP server serves a phone page (`phone/`) and a
//! JSON API, on this computer's Tailscale address only: never 0.0.0.0, never the LAN. Tailscale's
//! WireGuard encrypts the traffic, so the server speaks plain HTTP. If Tailscale is not up, nothing
//! listens; HQ looks again every `CHECK_EVERY`, and moves with the address if it changes.
//!
//! A phone pairs once: Settings shows an 8-digit code for `PAIR_TTL`, the phone types it, and gets a
//! long random token in an HttpOnly cookie. Only a hash of each token is kept on disk
//! (`~/.hq/phones.json`, readable only by this user). Removing a phone in Settings ends its access
//! at once, open streams included.
//!
//! Like mcp.rs, this side stays dumb. The frontend (ui/remote.js), which owns the cells, publishes a
//! snapshot of the board (`remote_publish`), which goes to every phone as a server-sent event, and
//! each action a phone takes arrives there as a `remote-call` event, answered with `remote_reply`.
//!
//! Browser defences, as the page is reached from a phone's browser: the Host must be this address or
//! a Tailscale name (a page that rebinds its own name to this address is refused), a POST must come
//! from this origin as JSON (no cross-site form or fetch gets through), and the cookie is SameSite.

use std::collections::HashMap;
use std::io::Write;
use std::net::{IpAddr, Shutdown, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};

use crate::mcp::{new_token, read_request, write_private, Request};

pub const DEFAULT_PORT: u16 = 8765;
/// How long a pairing code works.
const PAIR_TTL: Duration = Duration::from_secs(10 * 60);
/// Wrong codes before a code stops working.
const PAIR_TRIES: u32 = 5;
/// A wrong code is answered this late, so codes cannot be tried quickly.
const WRONG_CODE_DELAY: Duration = Duration::from_secs(1);
const MAX_DEVICES: usize = 10;
/// Open connections at once; past this, new ones are closed unanswered.
const MAX_CONNS: usize = 32;
/// Phones following the board at once.
const MAX_STREAMS: usize = 8;
/// How long an action waits for the frontend.
const CALL_TIMEOUT: Duration = Duration::from_secs(30);
/// A comment goes down each stream this often, so phones and proxies keep it open.
const KEEPALIVE: Duration = Duration::from_secs(20);
/// How often HQ checks the Tailscale address while phone access is on.
const CHECK_EVERY: Duration = Duration::from_secs(30);
/// The largest board snapshot passed on.
const MAX_SNAPSHOT: usize = 4 << 20;
const COOKIE: &str = "hq_phone";
/// A year: the phone stays paired until it is removed in Settings.
const COOKIE_AGE: u64 = 365 * 24 * 60 * 60;
/// What a phone may ask of the frontend.
const ACTIONS: [&str; 8] = ["send", "stop", "answer", "new", "folders", "browse", "sessions", "resume"];

const PAGE: &str = include_str!("../phone/index.html");
const SCRIPT: &str = include_str!("../phone/app.js");
const STYLE: &str = include_str!("../phone/style.css");
const MANIFEST: &str = include_str!("../phone/manifest.webmanifest");
const ICON: &str = include_str!("../phone/icon.svg");

static APP: OnceLock<AppHandle> = OnceLock::new();
static PROFILE: OnceLock<Option<String>> = OnceLock::new();
static STATE: Mutex<Option<Inner>> = Mutex::new(None);
/// One `ensure` at a time: the Settings switch and the periodic check may race.
static ENSURE: Mutex<()> = Mutex::new(());
static CONNS: AtomicUsize = AtomicUsize::new(0);
static NEXT_CALL: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
struct Inner {
    enabled: bool,
    port: u16,
    /// Where the server listens, while it does.
    bound: Option<SocketAddr>,
    /// Why it does not, while on.
    error: Option<String>,
    /// Bumped whenever the server stops: a listener of an older generation ends.
    generation: u64,
    pairing: Option<Pairing>,
    devices: Vec<Device>,
    snapshot: Arc<String>,
    streams: Vec<Stream>,
    calls: HashMap<u64, mpsc::Sender<Value>>,
}

struct Pairing {
    code: String,
    expires: Instant,
    expires_ms: u64,
    tries: u32,
}

#[derive(Serialize, Deserialize, Clone)]
struct Device {
    id: String,
    name: String,
    /// SHA-256 of the phone's token, in hex. The token itself is only ever on the phone.
    hash: String,
    created: u64,
    seen: u64,
}

struct Stream {
    device: String,
    tx: mpsc::Sender<Arc<String>>,
    alive: Arc<AtomicBool>,
}

#[derive(Serialize, Deserialize, Default)]
struct DeviceFile {
    devices: Vec<Device>,
}

#[derive(Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    id: String,
    name: String,
    created_ms: u64,
    seen_ms: u64,
}

#[derive(Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PairInfo {
    code: String,
    expires_ms: u64,
}

/// What Settings shows.
#[derive(Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    enabled: bool,
    port: u16,
    /// The address to open on the phone, while listening.
    url: Option<String>,
    error: Option<String>,
    devices: Vec<DeviceInfo>,
    pairing: Option<PairInfo>,
    /// Phones following the board right now.
    connected: usize,
}

fn with<R>(f: impl FnOnce(&mut Inner) -> R) -> R {
    let mut guard = STATE.lock().unwrap();
    let inner = guard.get_or_insert_with(|| Inner { port: DEFAULT_PORT, ..Default::default() });
    f(inner)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hash_token(token: &str) -> String {
    hex(&Sha256::digest(token.as_bytes()))
}

/// Compares without stopping at the first difference.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

// ---------- start, settings, status ----------

/// Called once as HQ starts. Nothing listens until the frontend turns phone access on.
pub fn init(app: &AppHandle, profile: Option<&str>) {
    let _ = APP.set(app.clone());
    let _ = PROFILE.set(profile.map(str::to_owned));
    let devices = load_devices();
    with(|r| r.devices = devices);
    std::thread::spawn(|| loop {
        std::thread::sleep(CHECK_EVERY);
        if with(|r| r.enabled) {
            ensure();
        }
    });
}

fn devices_file() -> Option<PathBuf> {
    let name = match PROFILE.get().cloned().flatten() {
        Some(p) => format!("phones-{p}.json"),
        None => "phones.json".into(),
    };
    Some(crate::host::hq_dir()?.join(name))
}

fn load_devices() -> Vec<Device> {
    let Some(file) = devices_file() else { return Vec::new() };
    let Ok(text) = std::fs::read_to_string(file) else { return Vec::new() };
    let parsed: DeviceFile = serde_json::from_str(&text).unwrap_or_default();
    parsed.devices.into_iter().filter(|d| d.hash.len() == 64 && !d.id.is_empty()).take(MAX_DEVICES).collect()
}

fn save_devices(devices: &[Device]) {
    let Some(file) = devices_file() else { return };
    let body = serde_json::to_vec_pretty(&DeviceFile { devices: devices.to_vec() }).unwrap_or_default();
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Err(e) = write_private(&file, &body) {
        eprintln!("HQ could not save the paired phones: {e}");
    }
}

fn status_of(r: &Inner) -> Status {
    let pairing = r.pairing.as_ref().filter(|p| p.expires > Instant::now()).map(|p| PairInfo { code: p.code.clone(), expires_ms: p.expires_ms });
    Status {
        enabled: r.enabled,
        port: r.port,
        url: r.bound.map(|a| format!("http://{a}")),
        error: if r.enabled { r.error.clone() } else { None },
        devices: r.devices.iter().map(|d| DeviceInfo { id: d.id.clone(), name: d.name.clone(), created_ms: d.created, seen_ms: d.seen }).collect(),
        pairing,
        connected: r.streams.iter().filter(|s| s.alive.load(Ordering::Relaxed)).count(),
    }
}

pub fn status() -> Status {
    with(|r| status_of(r))
}

/// Tells Settings something changed.
fn emit_status() {
    if let Some(app) = APP.get() {
        let _ = app.emit("remote-status", status());
    }
}

/// Starts, moves or stops the server to match the setting and the Tailscale address.
fn ensure() {
    let _one = ENSURE.lock().unwrap();
    let (enabled, port, bound, error) = with(|r| (r.enabled, r.port, r.bound, r.error.clone()));
    if !enabled {
        if bound.is_some() {
            stop(None);
            emit_status();
        }
        return;
    }
    let Some(ip) = tailscale_ip() else {
        let text = "Tailscale is not connected on this computer. Start Tailscale and sign in; HQ checks again every 30 seconds.".to_owned();
        if bound.is_some() || error.as_deref() != Some(text.as_str()) {
            stop(Some(text));
            emit_status();
        }
        return;
    };
    let want = SocketAddr::new(ip, port);
    if bound == Some(want) {
        return;
    }
    stop(None);
    match TcpListener::bind(want) {
        Ok(listener) => {
            let generation = with(|r| {
                r.bound = Some(want);
                r.error = None;
                r.generation
            });
            std::thread::spawn(move || serve(listener, generation));
        }
        Err(e) => {
            stop(Some(format!("HQ could not listen on {want}: {e}. Another program may use port {port}; pick another port.")));
        }
    }
    emit_status();
}

/// Ends the listener and every stream; `error` says why, if it is not by choice.
fn stop(error: Option<String>) {
    with(|r| {
        r.generation += 1;
        r.bound = None;
        r.error = error;
        r.streams.clear();
        r.pairing = None;
    });
}

/// Settings' switch and port.
#[tauri::command]
pub async fn remote_configure(enabled: bool, port: Option<u16>) -> Status {
    tauri::async_runtime::spawn_blocking(move || {
        with(|r| {
            r.enabled = enabled;
            if let Some(p) = port.filter(|p| *p >= 1024) {
                r.port = p;
            }
        });
        ensure();
        status()
    })
    .await
    .unwrap_or_else(|_| status())
}

#[tauri::command]
pub fn remote_status() -> Status {
    status()
}

/// A new pairing code, in place of any earlier one.
#[tauri::command]
pub fn remote_pair_code() -> Result<Status, String> {
    let status = with(|r| {
        if r.bound.is_none() {
            return Err("Phone access is not running yet.".to_owned());
        }
        if r.devices.len() >= MAX_DEVICES {
            return Err(format!("{MAX_DEVICES} phones are paired already. Remove one first."));
        }
        let n = u64::from_str_radix(&new_token()[..16], 16).unwrap_or(0) % 100_000_000;
        r.pairing = Some(Pairing { code: format!("{n:08}"), expires: Instant::now() + PAIR_TTL, expires_ms: now_ms() + PAIR_TTL.as_millis() as u64, tries: 0 });
        Ok(status_of(r))
    })?;
    Ok(status)
}

/// Removes one phone, or every phone with no id. Their open streams close at once.
#[tauri::command]
pub fn remote_unpair(id: Option<String>) -> Status {
    let devices = with(|r| {
        match &id {
            Some(id) => r.devices.retain(|d| &d.id != id),
            None => r.devices.clear(),
        }
        let kept: Vec<String> = r.devices.iter().map(|d| d.id.clone()).collect();
        r.streams.retain(|s| kept.contains(&s.device));
        r.devices.clone()
    });
    save_devices(&devices);
    status()
}

/// The frontend's latest snapshot of the board, passed to every phone following it.
#[tauri::command]
pub fn remote_publish(json: String) {
    if json.len() > MAX_SNAPSHOT || json.contains('\n') {
        return;
    }
    let snapshot = Arc::new(json);
    let changed = with(|r| {
        r.snapshot = snapshot.clone();
        let before = r.streams.len();
        r.streams.retain(|s| s.alive.load(Ordering::Relaxed) && s.tx.send(snapshot.clone()).is_ok());
        before != r.streams.len()
    });
    if changed {
        emit_status();
    }
}

/// The frontend's answer to a phone's action: `{ ok, result }` or `{ ok: false, error }`.
#[tauri::command]
pub fn remote_reply(id: u64, reply: Value) {
    if let Some(tx) = with(|r| r.calls.remove(&id)) {
        let _ = tx.send(reply);
    }
}

// ---------- the Tailscale address ----------

/// Tailscale's IPv4 range (100.64.0.0/10) or its IPv6 one (fd7a:115c:a1e0::/48).
pub(crate) fn is_tailnet(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 100 && (o[1] & 0xc0) == 64
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
        }
    }
}

/// This computer's Tailscale IPv4 address, or None if Tailscale is not up.
fn tailscale_ip() -> Option<IpAddr> {
    match tailscale_cli_ip() {
        Some(answer) => answer,
        None => routed_ip(),
    }
}

/// Asks Tailscale's own command line: Some(None) when it is installed but not connected, None
/// when it cannot be found (the Mac App Store build, or a PATH without it).
fn tailscale_cli_ip() -> Option<Option<IpAddr>> {
    let mut programs = vec!["tailscale".to_owned()];
    if cfg!(windows) {
        programs.push(r"C:\Program Files\Tailscale\tailscale.exe".to_owned());
    }
    if cfg!(target_os = "macos") {
        programs.push("/Applications/Tailscale.app/Contents/MacOS/Tailscale".to_owned());
        programs.push("/usr/local/bin/tailscale".to_owned());
        programs.push("/opt/homebrew/bin/tailscale".to_owned());
    }
    for program in programs {
        let mut cmd = Command::new(&program);
        cmd.args(["ip", "-4"]).stdin(Stdio::null()).stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flashes up every check
        }
        let Ok(out) = cmd.output() else { continue };
        if !out.status.success() {
            return Some(None);
        }
        let text = String::from_utf8_lossy(&out.stdout);
        return Some(text.lines().filter_map(|l| l.trim().parse::<IpAddr>().ok()).find(|ip| is_tailnet(*ip)));
    }
    None
}

/// The address this computer would send from to Tailscale's own resolver (100.100.100.100), which
/// only Tailscale routes. A UDP connect sends nothing; it only picks the route.
fn routed_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("100.100.100.100:53").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    is_tailnet(ip).then_some(ip)
}

// ---------- the server ----------

struct ConnGuard;

impl Drop for ConnGuard {
    fn drop(&mut self) {
        CONNS.fetch_sub(1, Ordering::Relaxed);
    }
}

fn serve(listener: TcpListener, generation: u64) {
    if listener.set_nonblocking(true).is_err() {
        return;
    }
    loop {
        if with(|r| r.generation) != generation {
            return; // dropping the listener closes the port
        }
        match listener.accept() {
            Ok((stream, _)) => {
                if CONNS.fetch_add(1, Ordering::Relaxed) >= MAX_CONNS {
                    CONNS.fetch_sub(1, Ordering::Relaxed);
                    continue;
                }
                let guard = ConnGuard;
                std::thread::spawn(move || {
                    let _guard = guard;
                    let _ = stream.set_nonblocking(false);
                    handle(stream, generation);
                });
            }
            Err(_) => std::thread::sleep(Duration::from_millis(200)),
        }
    }
}

fn handle(mut stream: TcpStream, generation: u64) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
    let request = match read_request(&mut stream) {
        Ok(r) => r,
        Err(status) => return respond_text(&mut stream, status, ""),
    };
    let Some(bound) = with(|r| r.bound.filter(|_| r.generation == generation)) else {
        return respond_text(&mut stream, 503, "");
    };
    if !host_ok(request.header("host").unwrap_or(""), bound) {
        return respond_text(&mut stream, 403, "This address is not allowed.");
    }
    let path = request.path.split('?').next().unwrap_or("").to_owned();
    let get = request.method == "GET";
    match path.as_str() {
        "/" | "/index.html" if get => respond(&mut stream, 200, "text/html; charset=utf-8", "", PAGE.as_bytes()),
        "/app.js" if get => respond(&mut stream, 200, "text/javascript; charset=utf-8", "", SCRIPT.as_bytes()),
        "/style.css" if get => respond(&mut stream, 200, "text/css; charset=utf-8", "", STYLE.as_bytes()),
        "/manifest.webmanifest" if get => respond(&mut stream, 200, "application/manifest+json", "", MANIFEST.as_bytes()),
        "/icon.svg" if get => respond(&mut stream, 200, "image/svg+xml", "", ICON.as_bytes()),
        "/api/me" if get => {
            let paired = device(&request).is_some();
            respond_json(&mut stream, 200, &json!({ "paired": paired }), "");
        }
        "/api/events" if get => match device(&request) {
            Some(id) => events(stream, id),
            None => respond_text(&mut stream, 401, "Not paired."),
        },
        "/api/pair" | "/api/action" | "/api/unpair" => {
            if request.method != "POST" {
                return respond_text(&mut stream, 405, "");
            }
            if !post_ok(&request) {
                return respond_text(&mut stream, 403, "Cross-site requests are not allowed.");
            }
            let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
            match path.as_str() {
                "/api/pair" => pair(&mut stream, &request, &body),
                _ => {
                    let Some(id) = device(&request) else { return respond_text(&mut stream, 401, "Not paired.") };
                    if path == "/api/unpair" {
                        remote_unpair(Some(id));
                        emit_status();
                        respond_json(&mut stream, 200, &json!({ "ok": true }), &clear_cookie());
                    } else {
                        let reply = action(body);
                        respond_json(&mut stream, 200, &reply, "");
                    }
                }
            }
        }
        _ => respond_text(&mut stream, 404, "Not found."),
    }
}

/// The Host a phone's browser sends: this address, or the computer's Tailscale name (MagicDNS:
/// one label, or a name under ts.net), with this port. A site that points its own name at this
/// address is refused, so its pages cannot talk to HQ.
pub(crate) fn host_ok(host: &str, bound: SocketAddr) -> bool {
    let host = host.trim();
    let (name, port) = if let Some(rest) = host.strip_prefix('[') {
        match rest.split_once("]:") {
            Some((name, port)) => (name, port),
            None => return false,
        }
    } else {
        match host.rsplit_once(':') {
            Some(pair) => pair,
            None => return false,
        }
    };
    if port.parse::<u16>().ok() != Some(bound.port()) {
        return false;
    }
    if name.parse::<IpAddr>().ok() == Some(bound.ip()) {
        return true;
    }
    let name = name.trim_end_matches('.').to_ascii_lowercase();
    let valid = !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.') && !name.starts_with('.');
    valid && (!name.contains('.') || name.ends_with(".ts.net"))
}

/// A POST from this page only: JSON, with this origin.
fn post_ok(r: &Request) -> bool {
    let json = r.header("content-type").is_some_and(|t| t.to_ascii_lowercase().starts_with("application/json"));
    let origin = r.header("origin").unwrap_or("");
    let host = r.header("host").unwrap_or("").trim();
    json && !host.is_empty() && origin == format!("http://{host}")
}

/// The token in the request's cookie.
pub(crate) fn cookie_token(header: Option<&str>) -> Option<String> {
    header?.split(';').filter_map(|part| part.trim().split_once('=')).find(|(k, _)| *k == COOKIE).map(|(_, v)| v.trim().to_owned()).filter(|v| !v.is_empty())
}

/// The paired phone making the request.
fn device(r: &Request) -> Option<String> {
    let hash = hash_token(&cookie_token(r.header("cookie"))?);
    let (id, save) = with(|state| {
        let d = state.devices.iter_mut().find(|d| same(&d.hash, &hash))?;
        let now = now_ms();
        // Last seen is kept to the hour on disk, so a busy phone does not write the file all the time.
        let save = now.saturating_sub(d.seen) > 60 * 60 * 1000;
        d.seen = now;
        let id = d.id.clone();
        Some((id, save.then(|| state.devices.clone())))
    })?;
    if let Some(devices) = save {
        save_devices(&devices);
    }
    Some(id)
}

fn clear_cookie() -> String {
    format!("Set-Cookie: {COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict\r\n")
}

/// A name for the phone in Settings: the one it gave, else what its browser says it is.
fn device_name(given: &str, agent: &str) -> String {
    let given: String = given.chars().filter(|c| !c.is_control()).take(40).collect();
    if !given.trim().is_empty() {
        return given.trim().to_owned();
    }
    let agent = agent.to_ascii_lowercase();
    let kind = if agent.contains("iphone") {
        "iPhone"
    } else if agent.contains("ipad") {
        "iPad"
    } else if agent.contains("android") {
        "Android phone"
    } else {
        "Phone"
    };
    kind.to_owned()
}

/// Checks a pairing code. Outcomes: Ok(token) or the message for the phone.
fn check_code(code: &str, name: String) -> Result<String, String> {
    with(|r| {
        let Some(p) = r.pairing.as_mut() else {
            return Err("No pairing code is waiting. In HQ on your computer, open Settings and press Pair a phone.".to_owned());
        };
        if p.expires <= Instant::now() {
            r.pairing = None;
            return Err("That code has expired. Make a new one in HQ's settings.".to_owned());
        }
        if !same(code, &p.code) {
            p.tries += 1;
            if p.tries >= PAIR_TRIES {
                r.pairing = None;
                return Err("Too many wrong codes, so that code no longer works. Make a new one in HQ's settings.".to_owned());
            }
            return Err("That code is not right. Check it and try again.".to_owned());
        }
        r.pairing = None;
        if r.devices.len() >= MAX_DEVICES {
            return Err(format!("{MAX_DEVICES} phones are paired already. Remove one in HQ's settings first."));
        }
        let token = new_token();
        let now = now_ms();
        let id = format!("p{}", &new_token()[..8]);
        r.devices.push(Device { id, name, hash: hash_token(&token), created: now, seen: now });
        Ok(token)
    })
}

fn pair(stream: &mut TcpStream, request: &Request, body: &Value) {
    let code: String = body["code"].as_str().unwrap_or("").chars().filter(char::is_ascii_digit).collect();
    let name = device_name(body["name"].as_str().unwrap_or(""), request.header("user-agent").unwrap_or(""));
    match check_code(&code, name) {
        Ok(token) => {
            save_devices(&with(|r| r.devices.clone()));
            emit_status();
            let cookie = format!("Set-Cookie: {COOKIE}={token}; Path=/; Max-Age={COOKIE_AGE}; HttpOnly; SameSite=Strict\r\n");
            respond_json(stream, 200, &json!({ "ok": true }), &cookie);
        }
        Err(message) => {
            std::thread::sleep(WRONG_CODE_DELAY);
            emit_status(); // the code may be gone now
            respond_json(stream, 200, &json!({ "ok": false, "error": message }), "");
        }
    }
}

/// Hands a phone's action to the frontend and waits for its answer.
fn action(body: Value) -> Value {
    let name = body["action"].as_str().unwrap_or("").to_owned();
    if !ACTIONS.contains(&name.as_str()) {
        return json!({ "ok": false, "error": "HQ does not know that action." });
    }
    let Some(app) = APP.get() else { return json!({ "ok": false, "error": "HQ is not ready." }) };
    let id = NEXT_CALL.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, rx) = mpsc::channel();
    with(|r| r.calls.insert(id, tx));
    if app.emit("remote-call", json!({ "id": id, "action": name, "args": body })).is_err() {
        with(|r| r.calls.remove(&id));
        return json!({ "ok": false, "error": "HQ's window is not available." });
    }
    match rx.recv_timeout(CALL_TIMEOUT) {
        Ok(reply) => reply,
        Err(_) => {
            with(|r| r.calls.remove(&id));
            json!({ "ok": false, "error": "HQ did not answer in time. Is it still open on your computer?" })
        }
    }
}

/// The board as server-sent events: the latest snapshot now, then each new one.
fn events(mut stream: TcpStream, device: String) {
    let (tx, rx) = mpsc::channel::<Arc<String>>();
    let alive = Arc::new(AtomicBool::new(true));
    let first = with(|r| {
        r.streams.retain(|s| s.alive.load(Ordering::Relaxed));
        if r.streams.len() >= MAX_STREAMS {
            return None;
        }
        r.streams.push(Stream { device, tx, alive: alive.clone() });
        Some(r.snapshot.clone())
    });
    let Some(first) = first else { return respond_text(&mut stream, 503, "Too many phones are connected.") };
    emit_status();
    let head = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nX-Accel-Buffering: no\r\n{}Connection: close\r\n\r\n", security_headers());
    let mut ok = stream.write_all(head.as_bytes()).is_ok();
    if ok && !first.is_empty() {
        ok = write_event(&mut stream, &first);
    }
    while ok {
        ok = match rx.recv_timeout(KEEPALIVE) {
            Ok(snapshot) => write_event(&mut stream, &snapshot),
            Err(mpsc::RecvTimeoutError::Timeout) => stream.write_all(b": keepalive\n\n").and_then(|_| stream.flush()).is_ok(),
            Err(mpsc::RecvTimeoutError::Disconnected) => false, // removed, or the server stopped
        };
    }
    alive.store(false, Ordering::Relaxed);
    let _ = stream.shutdown(Shutdown::Both);
    emit_status();
}

fn write_event(stream: &mut TcpStream, snapshot: &str) -> bool {
    stream.write_all(format!("event: board\ndata: {snapshot}\n\n").as_bytes()).and_then(|_| stream.flush()).is_ok()
}

// ---------- responses ----------

fn security_headers() -> &'static str {
    "X-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nX-Frame-Options: DENY\r\n\
     Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'\r\n"
}

fn status_text(status: u16) -> &'static str {
    match status {
        200 => "OK",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        503 => "Service Unavailable",
        _ => "Bad Request",
    }
}

fn respond(stream: &mut TcpStream, status: u16, content_type: &str, extra: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\n{}{extra}Connection: close\r\n\r\n",
        status_text(status),
        body.len(),
        security_headers(),
    );
    let _ = stream.write_all(head.as_bytes()).and_then(|_| stream.write_all(body)).and_then(|_| stream.flush());
    let _ = stream.shutdown(Shutdown::Both);
}

fn respond_text(stream: &mut TcpStream, status: u16, text: &str) {
    let text = if text.is_empty() { status_text(status) } else { text };
    respond(stream, status, "text/plain; charset=utf-8", "", text.as_bytes());
}

fn respond_json(stream: &mut TcpStream, status: u16, value: &Value, extra: &str) {
    respond(stream, status, "application/json", extra, value.to_string().as_bytes());
}


// ---------- folders for the phone's Browse ----------

/// The most folders one listing returns, so a huge folder stays quick to send and draw.
const FOLDER_LIST_MAX: usize = 500;

#[derive(Serialize)]
pub struct FolderEntry {
    name: String,
    path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderListing {
    /// The folder listed; none for the starting places (home and the drives).
    path: Option<String>,
    /// The folder above it; none at the top of a drive, where Up goes back to the starting places.
    parent: Option<String>,
    folders: Vec<FolderEntry>,
    /// True when there were more than FOLDER_LIST_MAX and the rest were left out.
    more: bool,
}

/// Lists a folder's subfolders, or the starting places when `path` is none, so a phone can pick
/// a folder the way the computer's Browse button does. Only reached through the desktop's
/// phone-access bridge, which runs it for a paired phone.
#[tauri::command]
pub async fn list_folders(path: Option<String>) -> Result<FolderListing, String> {
    tauri::async_runtime::spawn_blocking(move || folders_in(path.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

fn folder_roots() -> Vec<FolderEntry> {
    let mut out = Vec::new();
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
    if let Some(home) = home.filter(|h| h.is_dir()) {
        out.push(FolderEntry { name: "Home".into(), path: home.to_string_lossy().into_owned() });
    }
    #[cfg(windows)]
    for letter in b'A'..=b'Z' {
        let root = format!("{}:\\", letter as char);
        if std::path::Path::new(&root).is_dir() {
            out.push(FolderEntry { name: format!("{}:", letter as char), path: root });
        }
    }
    #[cfg(not(windows))]
    out.push(FolderEntry { name: "/".into(), path: "/".into() });
    out
}

/// Hidden folders (a leading dot, or Windows' hidden and system flags) are left out, as a file
/// dialog does by default.
fn hidden_folder(entry: &std::fs::DirEntry) -> bool {
    if entry.file_name().to_string_lossy().starts_with('.') {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const HIDDEN: u32 = 0x2;
        const SYSTEM: u32 = 0x4;
        if let Ok(meta) = entry.metadata() {
            if meta.file_attributes() & (HIDDEN | SYSTEM) != 0 {
                return true;
            }
        }
    }
    false
}

fn folders_in(path: Option<&str>) -> Result<FolderListing, String> {
    let Some(path) = path.map(str::trim).filter(|p| !p.is_empty()) else {
        return Ok(FolderListing { path: None, parent: None, folders: folder_roots(), more: false });
    };
    let dir = std::path::Path::new(path);
    if !dir.is_absolute() || !dir.is_dir() {
        return Err("That folder is not on your computer any more.".into());
    }
    let read = std::fs::read_dir(dir).map_err(|e| format!("HQ could not open that folder: {e}"))?;
    let mut folders: Vec<FolderEntry> = read
        .filter_map(Result::ok)
        .filter(|e| !hidden_folder(e) && e.path().is_dir())
        .map(|e| FolderEntry { name: e.file_name().to_string_lossy().into_owned(), path: e.path().to_string_lossy().into_owned() })
        .collect();
    folders.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then_with(|| a.name.cmp(&b.name)));
    let more = folders.len() > FOLDER_LIST_MAX;
    folders.truncate(FOLDER_LIST_MAX);
    Ok(FolderListing {
        path: Some(dir.to_string_lossy().into_owned()),
        parent: dir.parent().map(|p| p.to_string_lossy().into_owned()).filter(|p| !p.is_empty()),
        folders,
        more,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    #[test]
    fn only_tailscale_addresses_count() {
        assert!(is_tailnet(IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1))));
        assert!(is_tailnet(IpAddr::V4(Ipv4Addr::new(100, 101, 102, 103))));
        assert!(is_tailnet(IpAddr::V4(Ipv4Addr::new(100, 127, 255, 254))));
        assert!(!is_tailnet(IpAddr::V4(Ipv4Addr::new(100, 128, 0, 1))));
        assert!(!is_tailnet(IpAddr::V4(Ipv4Addr::new(100, 63, 0, 1))));
        assert!(!is_tailnet(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10))));
        assert!(!is_tailnet(IpAddr::V4(Ipv4Addr::UNSPECIFIED)));
        assert!(!is_tailnet(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert!(is_tailnet("fd7a:115c:a1e0::1".parse().unwrap()));
        assert!(!is_tailnet(IpAddr::V6(Ipv6Addr::UNSPECIFIED)));
        assert!(!is_tailnet("fd7a:115c:a1e1::1".parse().unwrap()));
    }

    #[test]
    fn host_must_be_this_address_or_a_tailscale_name() {
        let bound: SocketAddr = "100.101.102.103:8765".parse().unwrap();
        assert!(host_ok("100.101.102.103:8765", bound));
        assert!(host_ok("mypc:8765", bound));
        assert!(host_ok("mypc.tail1234.ts.net:8765", bound));
        assert!(host_ok("MyPC.tail1234.ts.net.:8765", bound));
        assert!(!host_ok("100.101.102.103:80", bound));
        assert!(!host_ok("100.101.102.103", bound));
        assert!(!host_ok("evil.example.com:8765", bound));
        assert!(!host_ok("ts.net.evil.com:8765", bound));
        assert!(!host_ok("100.101.102.104:8765", bound));
        assert!(!host_ok("", bound));
        assert!(!host_ok("my_pc:8765", bound));
        let v6: SocketAddr = "[fd7a:115c:a1e0::1]:8765".parse().unwrap();
        assert!(host_ok("[fd7a:115c:a1e0::1]:8765", v6));
        assert!(!host_ok("[fd7a:115c:a1e0::2]:8765", v6));
    }

    #[test]
    fn reads_the_cookie() {
        assert_eq!(cookie_token(Some("a=1; hq_phone=abc ; b=2")).as_deref(), Some("abc"));
        assert_eq!(cookie_token(Some("hq_phone=")), None);
        assert_eq!(cookie_token(Some("xhq_phone=abc")), None);
        assert_eq!(cookie_token(None), None);
    }

    #[test]
    fn posts_must_be_same_origin_json() {
        let req = |headers: &[(&str, &str)]| Request {
            method: "POST".into(),
            path: "/api/action".into(),
            headers: headers.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
            body: Vec::new(),
        };
        let host = ("host", "100.101.102.103:8765");
        assert!(post_ok(&req(&[host, ("origin", "http://100.101.102.103:8765"), ("content-type", "application/json")])));
        assert!(!post_ok(&req(&[host, ("origin", "http://evil.example.com"), ("content-type", "application/json")])));
        assert!(!post_ok(&req(&[host, ("content-type", "application/json")])));
        assert!(!post_ok(&req(&[host, ("origin", "http://100.101.102.103:8765"), ("content-type", "text/plain")])));
    }

    #[test]
    fn names_phones() {
        assert_eq!(device_name("  Work phone ", ""), "Work phone");
        assert_eq!(device_name("", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"), "iPhone");
        assert_eq!(device_name("", "Mozilla/5.0 (Linux; Android 15; Pixel 9)"), "Android phone");
        assert_eq!(device_name("\u{7}", "curl"), "Phone");
        assert_eq!(device_name(&"x".repeat(100), "").len(), 40);
    }

    #[test]
    fn a_code_works_once_and_wrong_codes_use_it_up() {
        // Uses the shared state, so the whole sequence runs in one test.
        with(|r| {
            r.devices.clear();
            r.pairing = Some(Pairing { code: "12345678".into(), expires: Instant::now() + PAIR_TTL, expires_ms: 0, tries: 0 });
        });
        assert!(check_code("00000000", "a".into()).is_err());
        let token = check_code("12345678", "a".into()).expect("the right code pairs");
        assert_eq!(token.len(), 64);
        assert!(with(|r| r.devices.iter().any(|d| d.hash == hash_token(&token) && d.name == "a")));
        assert!(check_code("12345678", "b".into()).is_err(), "a code works once");

        with(|r| r.pairing = Some(Pairing { code: "87654321".into(), expires: Instant::now() + PAIR_TTL, expires_ms: 0, tries: 0 }));
        for _ in 0..PAIR_TRIES {
            assert!(check_code("11111111", "c".into()).is_err());
        }
        assert!(check_code("87654321", "c".into()).is_err(), "too many wrong codes end the code");

        with(|r| r.pairing = Some(Pairing { code: "22222222".into(), expires: Instant::now(), expires_ms: 0, tries: 0 }));
        assert!(check_code("22222222", "d".into()).is_err(), "an expired code fails");
        with(|r| r.devices.clear());
    }

    #[test]
    fn lists_subfolders_by_name_without_files_or_hidden_ones() {
        let base = std::env::temp_dir().join(format!("hq-folders-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        for d in ["beta", "Alpha", ".git", "gamma"] {
            std::fs::create_dir_all(base.join(d)).unwrap();
        }
        std::fs::write(base.join("notes.txt"), "x").unwrap();
        let listing = folders_in(Some(base.to_str().unwrap())).unwrap();
        let names: Vec<&str> = listing.folders.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["Alpha", "beta", "gamma"]);
        assert_eq!(listing.parent.as_deref(), base.parent().and_then(|p| p.to_str()));
        assert!(!listing.more);
        assert!(folders_in(Some("relative/path")).is_err());
        assert!(folders_in(Some(base.join("notes.txt").to_str().unwrap())).is_err());
        let roots = folders_in(None).unwrap();
        assert!(roots.path.is_none() && !roots.folders.is_empty());
        std::fs::remove_dir_all(&base).unwrap();
    }
}
