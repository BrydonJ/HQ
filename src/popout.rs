//! Pop-out windows: a session dragged out of HQ's window floats in a window of its own (ui/popout.js).
//!
//! The page opens one with `window.open("about:blank#hq-popout=<id>&x=…&y=…&w=…&h=…")`. The main
//! window's new-window handler (`open`) builds it as a webview that shares the page's browser
//! process (`window_features`), so the page can move the session's elements into it and keep
//! running it from where it is: nothing restarts. Any other `window.open` is refused, as it was
//! before the handler existed.
//!
//! Closing a pop-out asks the page first (`popout-close`), which puts the session back on the
//! board and then destroys the window (`close_popout`). The pop-outs go when the main window goes.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::webview::{NewWindowFeatures, NewWindowResponse};
use tauri::{AppHandle, Emitter, Manager, Runtime, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const LABEL_PREFIX: &str = "popout-";
const FRAGMENT_PREFIX: &str = "hq-popout=";
const MIN_W: f64 = 360.0;
const MIN_H: f64 = 260.0;
/// How much of a window's top edge must be on a screen for it to open where it was asked to:
/// enough of the title bar to grab it by.
const GRAB_W: f64 = 120.0;
const GRAB_H: f64 = 24.0;
/// A close the page has not answered in this long goes through on the next press.
const UNANSWERED: Duration = Duration::from_secs(2);

/// A window rectangle in logical pixels: the window's top-left corner and its page's size.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, PartialEq)]
pub struct Request {
    pub id: String,
    pub rect: Option<Rect>,
}

/// A session's HQ id, as the page makes them (mcp.js, newHqId).
pub fn valid_id(id: &str) -> bool {
    let b = id.as_bytes();
    b.len() == 5 && b[0] == b's' && b[1..].iter().all(|c| c.is_ascii_digit() || c.is_ascii_lowercase())
}

pub fn label(id: &str) -> Option<String> {
    valid_id(id).then(|| format!("{LABEL_PREFIX}{id}"))
}

/// The session id a window label names, for a pop-out's label.
pub fn id_of(label: &str) -> Option<&str> {
    label.strip_prefix(LABEL_PREFIX).filter(|id| valid_id(id))
}

/// Reads a pop-out request, `about:blank#hq-popout=<id>&x=…&y=…&w=…&h=…`; anything else is None.
/// A missing or unreadable place leaves the rectangle out: the window opens where the OS puts it.
pub fn parse(url: &str) -> Option<Request> {
    let fragment = url.strip_prefix("about:blank#")?;
    let mut parts = fragment.split('&');
    let id = parts.next()?.strip_prefix(FRAGMENT_PREFIX)?;
    if !valid_id(id) {
        return None;
    }
    let mut v: HashMap<&str, f64> = HashMap::new();
    for part in parts {
        let (k, n) = part.split_once('=')?;
        if !matches!(k, "x" | "y" | "w" | "h") || v.contains_key(k) {
            return None;
        }
        let n: f64 = n.parse().ok().filter(|n: &f64| n.is_finite() && n.abs() <= 100_000.0)?;
        v.insert(k, n);
    }
    let rect = match (v.get("x"), v.get("y"), v.get("w"), v.get("h")) {
        (Some(&x), Some(&y), Some(&w), Some(&h)) if w >= 100.0 && h >= 100.0 => Some(Rect { x, y, w: w.max(MIN_W), h: h.max(MIN_H) }),
        _ => None,
    };
    Some(Request { id: id.to_string(), rect })
}

/// Where a window asked for at `r` opens, given the screens' areas (logical pixels): there, shrunk
/// to fit the screen its top edge is on, when enough of that edge is on a screen to grab it by;
/// else None, and the OS places it (a screen it was on was unplugged, say).
pub fn fit(r: Rect, screens: &[Rect]) -> Option<Rect> {
    let screen = screens.iter().find(|s| {
        let left = r.x.max(s.x);
        let right = (r.x + r.w).min(s.x + s.w);
        right - left >= GRAB_W.min(r.w) && r.y >= s.y && r.y + GRAB_H <= s.y + s.h
    })?;
    Some(Rect { x: r.x, y: r.y, w: r.w.min(screen.w).max(MIN_W), h: r.h.min(screen.h).max(MIN_H) })
}

fn screens<R: Runtime>(app: &AppHandle<R>) -> Vec<Rect> {
    let Ok(monitors) = app.available_monitors() else { return Vec::new() };
    monitors
        .iter()
        .map(|m| {
            let area = m.work_area();
            let scale = m.scale_factor();
            Rect {
                x: area.position.x as f64 / scale,
                y: area.position.y as f64 / scale,
                w: area.size.width as f64 / scale,
                h: area.size.height as f64 / scale,
            }
        })
        .collect()
}

/// The main window's new-window handler: builds a pop-out the page asked for, refuses the rest.
pub fn open<R: Runtime>(app: &AppHandle<R>, url: &Url, features: NewWindowFeatures) -> NewWindowResponse<R> {
    let Some(req) = parse(url.as_str()) else { return NewWindowResponse::Deny };
    let Some(label) = label(&req.id) else { return NewWindowResponse::Deny };
    if let Some(open) = app.get_webview_window(&label) {
        // Already open (the page lost track of it): it comes to the front, and no second one opens.
        let _ = open.set_focus();
        return NewWindowResponse::Deny;
    }
    let title = app.get_webview_window("main").and_then(|w| w.title().ok()).unwrap_or_else(|| "HQ".into());
    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External("about:blank".parse().expect("about:blank")))
        .window_features(features)
        .title(title)
        .min_inner_size(MIN_W, MIN_H)
        .background_color(tauri::window::Color(0x18, 0x18, 0x18, 0xff))
        // As the main window (dragDropEnabled false): a file dropped on the page reaches the page.
        .disable_drag_drop_handler()
        // The page names the window after its session.
        .on_document_title_changed(|window, title| {
            let _ = window.set_title(&title);
        });
    if let Some(r) = req.rect {
        builder = match fit(r, &screens(app)) {
            Some(at) => builder.position(at.x, at.y).inner_size(at.w, at.h),
            None => builder.inner_size(r.w, r.h).center(),
        };
    }
    match builder.build() {
        Ok(window) => NewWindowResponse::Create { window },
        Err(err) => {
            eprintln!("pop-out window failed: {err}");
            NewWindowResponse::Deny
        }
    }
}

/// Pop-outs whose close was asked of the page and not yet answered.
#[derive(Default)]
pub struct Closing(Mutex<HashMap<String, Instant>>);

/// A pop-out's close button: the page puts the session back on the board and then closes the
/// window. A second press, once the page has left the first unanswered for a while, closes it
/// anyway (the page notices the window has gone and brings the session back then).
pub fn close_requested<R: Runtime>(window: &tauri::Window<R>, api: &tauri::CloseRequestApi) {
    let Some(id) = id_of(window.label()) else { return };
    let app = window.app_handle();
    if app.get_webview_window("main").is_none() {
        return;
    }
    let closing = app.state::<Closing>();
    let mut asked = closing.0.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    match asked.get(id) {
        Some(at) if now.duration_since(*at) >= UNANSWERED => {
            asked.remove(id);
        }
        Some(_) => api.prevent_close(),
        None => {
            asked.insert(id.to_string(), now);
            api.prevent_close();
            let _ = app.emit_to("main", "popout-close", id);
        }
    }
}

/// Closes a session's pop-out without asking (the page has the session back already).
#[tauri::command]
pub fn close_popout(app: AppHandle, id: String) {
    let Some(label) = label(&id) else { return };
    app.state::<Closing>().0.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.destroy();
    }
}

/// Brings a session's pop-out to the front (the sessions list, Ctrl+1…9).
#[tauri::command]
pub fn focus_popout(app: AppHandle, id: String) {
    let Some(window) = label(&id).and_then(|label| app.get_webview_window(&label)) else { return };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// The main window is gone: its pop-outs go with it, so HQ exits as it did with one window.
pub fn close_all<R: Runtime>(app: &AppHandle<R>) {
    let windows: Vec<WebviewWindow<R>> = app.webview_windows().into_iter().filter(|(l, _)| id_of(l).is_some()).map(|(_, w)| w).collect();
    for window in windows {
        let _ = window.destroy();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_pop_out_request() {
        let r = parse("about:blank#hq-popout=s0a9z&x=-1200&y=40&w=720&h=640").unwrap();
        assert_eq!(r.id, "s0a9z");
        assert_eq!(r.rect, Some(Rect { x: -1200.0, y: 40.0, w: 720.0, h: 640.0 }));
        // No place: the OS puts it.
        assert_eq!(parse("about:blank#hq-popout=s0a9z").unwrap().rect, None);
        // Small sizes grow to the least a pop-out is.
        assert_eq!(parse("about:blank#hq-popout=s0a9z&x=0&y=0&w=120&h=100").unwrap().rect, Some(Rect { x: 0.0, y: 0.0, w: MIN_W, h: MIN_H }));
    }

    #[test]
    fn refuses_anything_else() {
        for url in [
            "https://example.com/",
            "about:blank",
            "about:blank#other=s0a9z",
            "about:blank#hq-popout=S0A9Z",
            "about:blank#hq-popout=s0a9",
            "about:blank#hq-popout=s0a9zz",
            "about:blank#hq-popout=s0a9z&x=1&evil=2",
            "about:blank#hq-popout=s0a9z&x=1&x=2",
            "about:blank#hq-popout=s0a9z&x=NaN&y=0&w=500&h=500",
            "about:blank#hq-popout=s0a9z&x=1e9&y=0&w=500&h=500",
            "about:blank#hq-popout=../main",
            "http://tauri.localhost/#hq-popout=s0a9z",
        ] {
            assert_eq!(parse(url), None, "{url}");
        }
    }

    #[test]
    fn labels_only_session_ids() {
        assert_eq!(label("s12ab").as_deref(), Some("popout-s12ab"));
        assert_eq!(label("main"), None);
        assert_eq!(id_of("popout-s12ab"), Some("s12ab"));
        assert_eq!(id_of("main"), None);
        assert_eq!(id_of("popout-main"), None);
    }

    #[test]
    fn opens_on_a_screen_or_leaves_it_to_the_os() {
        let left = Rect { x: -1920.0, y: 0.0, w: 1920.0, h: 1040.0 };
        let main = Rect { x: 0.0, y: 0.0, w: 2560.0, h: 1400.0 };
        let screens = [main, left];
        let r = Rect { x: -900.0, y: 100.0, w: 700.0, h: 600.0 };
        assert_eq!(fit(r, &screens), Some(r), "on the left screen, as asked");
        // Too big for its screen: shrunk to it.
        let big = Rect { x: -1900.0, y: 10.0, w: 3000.0, h: 2000.0 };
        assert_eq!(fit(big, &screens), Some(Rect { x: -1900.0, y: 10.0, w: 2560.0, h: 1400.0 }));
        // Its title bar above every screen, or off to the side of them all (the left screen was unplugged).
        assert_eq!(fit(Rect { x: 100.0, y: -300.0, w: 700.0, h: 600.0 }, &screens), None);
        assert_eq!(fit(Rect { x: -900.0, y: 100.0, w: 700.0, h: 600.0 }, &[main]), None);
        // Only a sliver of the title bar on screen is not enough to grab.
        assert_eq!(fit(Rect { x: 2500.0, y: 100.0, w: 700.0, h: 600.0 }, &[main]), None);
        assert_eq!(fit(r, &[]), None);
    }
}
