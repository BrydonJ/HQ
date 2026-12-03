//! The phone app's one need of the backend: walking this computer's folders for its Browse
//! screen. Everything else about the phone app lives in the frontend (ui/phone.js): the relay
//! connection, pairing, the end-to-end encryption and the actions, which run through the same code
//! paths as clicks here. Only reached through that bridge, which runs it for a paired phone.

use std::path::PathBuf;

use serde::Serialize;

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
