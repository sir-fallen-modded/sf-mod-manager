//! The manager's Rust side: plain file, network and process I/O for the
//! TypeScript in src/core (all the logic lives there and is unit-tested).
//!
//! One rule is enforced here as well, whatever the UI asks for: the manager only
//! ever WRITES inside its own folder in %LOCALAPPDATA% (runtime copies, mods,
//! save backups) and the mods' data folder in %APPDATA%. Their names come from
//! the edition (edition.rs): SirFallenModManagerNext / SirFallenModsNext in the next
//! edition, SirFallenModManager / SirFallenMods in the live one. The Steam game
//! folder is read-only to it. The player's real save (%APPDATA%\SirFallen),
//! which modded play uses, is read-only too, except for one command:
//! restore_save puts one of the manager's own backups back, and nothing else.
//! move_old_folders renames the two folders' old names (before 2026-12-16) to
//! the new ones, once; it works out both paths itself.

mod edition;

use serde::Serialize;
use tauri::Manager;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

type Res<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

fn norm(p: &str) -> String {
    let mut s = p.replace('/', "\\").to_lowercase();
    while s.ends_with('\\') {
        s.pop();
    }
    s
}

/// The real save, in %APPDATA% (restore_save is the only write there).
const SAVE_DIR: &str = "SirFallen";

/// The only places the manager may write (the edition's folders).
fn write_roots() -> Vec<String> {
    let mut v = Vec::new();
    if let Ok(l) = std::env::var("LOCALAPPDATA") {
        v.push(norm(&format!("{}\\{}", l, edition::home_dir_name())));
    }
    if let Ok(a) = std::env::var("APPDATA") {
        v.push(norm(&format!("{}\\{}", a, edition::modded_dir_name())));
    }
    v
}

fn check_write(path: &str) -> Res<()> {
    let p = norm(path);
    if p.contains("..") {
        return Err(format!("refusing a path with '..': {}", path));
    }
    for root in write_roots() {
        if p == root || p.starts_with(&(root.clone() + "\\")) {
            return Ok(());
        }
    }
    Err(format!(
        "refusing to write outside the manager's folders: {} (the Steam game and the Steam save are read-only)",
        path
    ))
}

fn atomic_write(path: &Path, data: &[u8]) -> Res<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(err)?;
    }
    let tmp = path.with_extension("sfmm-tmp");
    {
        let mut f = fs::File::create(&tmp).map_err(err)?;
        f.write_all(data).map_err(err)?;
        f.sync_all().map_err(err)?;
    }
    fs::rename(&tmp, path).map_err(err)
}

fn sha256_of(path: &Path) -> Res<String> {
    let mut f = fs::File::open(path).map_err(err)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).map_err(err)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

#[derive(Serialize)]
struct DirEntry {
    name: String,
    #[serde(rename = "isDir")]
    is_dir: bool,
    size: u64,
    /// Last write time, ms since 1970 (0 if unknown).
    modified: u64,
    /// A symbolic link or junction (not followed): dev folders refuse them.
    #[serde(rename = "isLink")]
    is_link: bool,
}

#[derive(Serialize)]
struct HttpResult {
    status: u16,
    text: String,
}

#[derive(Serialize)]
struct DownloadResult {
    status: u16,
    sha256: String,
    size: u64,
}

#[tauri::command]
fn env_var(name: String) -> String {
    std::env::var(name).unwrap_or_default()
}

#[tauri::command]
fn steam_path_registry() -> Option<String> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok(k) = hkcu.open_subkey("Software\\Valve\\Steam") {
            if let Ok(p) = k.get_value::<String, _>("SteamPath") {
                return Some(p.replace('/', "\\"));
            }
        }
    }
    None
}

#[tauri::command]
fn path_exists(path: String) -> bool {
    Path::new(&path).exists()
}

#[tauri::command]
fn list_dir(path: String) -> Vec<DirEntry> {
    let mut out = Vec::new();
    if let Ok(rd) = fs::read_dir(&path) {
        for e in rd.flatten() {
            // DirEntry::metadata doesn't follow links; file_type().is_symlink()
            // is also true for junctions (name-surrogate reparse points) on Windows.
            let md = match e.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            let is_link = e.file_type().map(|t| t.is_symlink()).unwrap_or(false);
            out.push(DirEntry {
                name: e.file_name().to_string_lossy().to_string(),
                is_link,
                is_dir: md.is_dir(),
                size: md.len(),
                modified: md
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0),
            });
        }
    }
    out
}

#[tauri::command]
fn read_text(path: String) -> Res<String> {
    fs::read_to_string(&path).map_err(err)
}

#[tauri::command]
fn write_text(path: String, text: String) -> Res<()> {
    check_write(&path)?;
    atomic_write(Path::new(&path), text.as_bytes())
}

#[tauri::command]
fn write_bytes(path: String, data: Vec<u8>) -> Res<()> {
    check_write(&path)?;
    atomic_write(Path::new(&path), &data)
}

/// The same as write_bytes, with the bytes as the raw request body (no JSON
/// number array) and the path in the `sf-path` header (URI-encoded): for
/// zips made from dev folders, which may be large.
#[tauri::command]
fn write_bytes_raw(request: tauri::ipc::Request<'_>) -> Res<()> {
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("write_bytes_raw needs a raw body".into());
    };
    let enc = request
        .headers()
        .get("sf-path")
        .and_then(|v| v.to_str().ok())
        .ok_or("write_bytes_raw needs an sf-path header")?;
    let path = percent_decode(enc)?;
    check_write(&path)?;
    atomic_write(Path::new(&path), data)
}

fn percent_decode(s: &str) -> Res<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let h = std::str::from_utf8(&b[i + 1..i + 3]).map_err(err)?;
            out.push(u8::from_str_radix(h, 16).map_err(err)?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(err)
}

#[tauri::command]
fn read_bytes(path: String) -> Res<tauri::ipc::Response> {
    let data = fs::read(&path).map_err(err)?;
    Ok(tauri::ipc::Response::new(data))
}

#[tauri::command]
fn copy_file(src: String, dst: String) -> Res<()> {
    check_write(&dst)?;
    if let Some(parent) = Path::new(&dst).parent() {
        fs::create_dir_all(parent).map_err(err)?;
    }
    let tmp = PathBuf::from(format!("{}.sfmm-tmp", dst));
    fs::copy(&src, &tmp).map_err(err)?;
    fs::rename(&tmp, &dst).map_err(err)
}

fn copy_dir_rec(src: &Path, dst: &Path, skip_existing: bool, n: &mut u32) -> Res<()> {
    fs::create_dir_all(dst).map_err(err)?;
    for e in fs::read_dir(src).map_err(err)?.flatten() {
        let s = e.path();
        let d = dst.join(e.file_name());
        if e.file_type().map_err(err)?.is_dir() {
            copy_dir_rec(&s, &d, skip_existing, n)?;
        } else {
            if skip_existing && d.exists() {
                continue;
            }
            fs::copy(&s, &d).map_err(err)?;
            *n += 1;
        }
    }
    Ok(())
}

#[tauri::command]
fn copy_dir(src: String, dst: String, skip_existing: bool) -> Res<u32> {
    check_write(&dst)?;
    let mut n = 0;
    copy_dir_rec(Path::new(&src), Path::new(&dst), skip_existing, &mut n)?;
    Ok(n)
}

#[tauri::command]
fn remove_dir(path: String) -> Res<()> {
    check_write(&path)?;
    if write_roots().contains(&norm(&path)) {
        return Err("refusing to remove a whole manager root folder".into());
    }
    match fs::remove_dir_all(&path) {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(err(e)),
    }
}

#[tauri::command]
fn remove_file(path: String) -> Res<()> {
    check_write(&path)?;
    match fs::remove_file(&path) {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(err(e)),
    }
}

#[tauri::command]
fn sha256_file(path: String) -> Res<String> {
    sha256_of(Path::new(&path))
}

fn client() -> Res<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent("SirFallenModManager/0.1")
        .timeout(std::time::Duration::from_secs(120))
        // Redirects are followed by hand (get_following): reqwest would send
        // the game key on to whatever host a redirect names.
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(err)
}

/// The friends' Pi. The next edition never talks to it, whatever a mod list,
/// a redirect or settings.json names (SPEC 12, AGENT_RULES).
const LIVE_HOSTS: [&str; 4] = ["computa.taildbdf60.ts.net", "computa", "100.106.153.107", "10.0.0.17"];

fn check_url(u: &reqwest::Url) -> Res<()> {
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err(format!("refusing a {} address: {}", u.scheme(), u));
    }
    if !edition::is_live() {
        let host = u.host_str().unwrap_or("").trim_end_matches('.').to_ascii_lowercase();
        if LIVE_HOSTS.contains(&host.as_str()) {
            return Err(format!("the next edition never contacts the friends' server ({})", host));
        }
    }
    Ok(())
}

/// A network error the player can act on: what went wrong, the host (not the
/// whole address: download links can be signed and very long) and every cause
/// underneath, e.g. "couldn't connect to example.com: ... dns error: No such
/// host is known." reqwest's own message stops at "error sending request".
fn net_err(e: reqwest::Error) -> String {
    let host = e.url().and_then(|u| u.host_str()).unwrap_or("the server").to_string();
    let what = if e.is_timeout() {
        "timed out talking to"
    } else if e.is_connect() {
        "couldn't connect to"
    } else {
        "the request failed at"
    };
    let e = e.without_url();
    let mut causes: Vec<String> = Vec::new();
    let mut cur: Option<&dyn std::error::Error> = std::error::Error::source(&e);
    while let Some(c) = cur {
        let m = c.to_string();
        if !m.is_empty() && !causes.iter().any(|x| x.contains(&m)) {
            causes.push(m);
        }
        cur = c.source();
    }
    if causes.is_empty() {
        causes.push(e.to_string());
    }
    format!("{} {}: {}", what, host, causes.join(": "))
}

fn same_origin(a: &reqwest::Url, b: &reqwest::Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str().map(|h| h.to_ascii_lowercase()) == b.host_str().map(|h| h.to_ascii_lowercase())
        && a.port_or_known_default() == b.port_or_known_default()
}

/// GET, following up to 10 redirects. The headers (the game key) go only to
/// the first URL's own origin (scheme, host, port), never to a host a redirect
/// points at (SPEC 9.2: the server may redirect blobs to a static host).
async fn get_following(url: &str, headers: &HashMap<String, String>) -> Res<reqwest::Response> {
    let c = client()?;
    let first = reqwest::Url::parse(url).map_err(err)?;
    let mut cur = first.clone();
    for _ in 0..=10 {
        check_url(&cur)?;
        let mut req = c.get(cur.clone());
        if same_origin(&first, &cur) {
            for (k, v) in headers {
                req = req.header(k.as_str(), v.as_str());
            }
        }
        let r = req.send().await.map_err(net_err)?;
        if r.status().is_redirection() {
            if let Some(loc) = r.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) {
                cur = cur.join(loc).map_err(err)?;
                continue;
            }
        }
        return Ok(r);
    }
    Err(format!("too many redirects from {}", url))
}

/// The most http_get_text reads (the mod list is far smaller).
const MAX_TEXT: usize = 64 << 20;

#[tauri::command]
async fn http_get_text(url: String, headers: HashMap<String, String>) -> Res<HttpResult> {
    let mut r = get_following(&url, &headers).await?;
    let status = r.status().as_u16();
    let mut body: Vec<u8> = Vec::new();
    while let Some(chunk) = r.chunk().await.map_err(net_err)? {
        if body.len() + chunk.len() > MAX_TEXT {
            return Err(format!("the answer from {} is over {} MB", url, MAX_TEXT >> 20));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(HttpResult { status, text: String::from_utf8_lossy(&body).into_owned() })
}

/// Streams the body to a temp file next to dest while hashing it, then renames
/// it into place: a big mod zip is never held in memory. With max_bytes, a
/// longer body is stopped and the temp file deleted.
#[tauri::command]
async fn download(url: String, dest: String, headers: HashMap<String, String>, max_bytes: Option<u64>) -> Res<DownloadResult> {
    check_write(&dest)?;
    let mut r = get_following(&url, &headers).await?;
    let status = r.status().as_u16();
    if status != 200 {
        return Ok(DownloadResult { status, sha256: String::new(), size: 0 });
    }
    if let (Some(max), Some(len)) = (max_bytes, r.content_length()) {
        if len > max {
            return Err(format!("the download is {} bytes; the mod list says {}", len, max));
        }
    }
    let path = Path::new(&dest);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(err)?;
    }
    let tmp = path.with_extension("sfmm-dl");
    let result: Res<(String, u64)> = async {
        let mut f = fs::File::create(&tmp).map_err(err)?;
        let mut h = Sha256::new();
        let mut size: u64 = 0;
        while let Some(chunk) = r.chunk().await.map_err(net_err)? {
            size += chunk.len() as u64;
            if let Some(max) = max_bytes {
                if size > max {
                    return Err(format!("the download is bigger than the {} bytes the mod list says", max));
                }
            }
            h.update(&chunk);
            f.write_all(&chunk).map_err(err)?;
        }
        f.sync_all().map_err(err)?;
        Ok((hex::encode(h.finalize()), size))
    }
    .await;
    match result {
        Ok((sha256, size)) => {
            fs::rename(&tmp, path).map_err(err)?;
            Ok(DownloadResult { status, sha256, size })
        }
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// Is this one of the manager's own save backups: <home>\save_backups\<name>?
fn backup_dir_ok(backup: &str) -> bool {
    let local = match std::env::var("LOCALAPPDATA") {
        Ok(l) => l,
        Err(_) => return false,
    };
    let root = norm(&format!("{}\\{}\\save_backups", local, edition::home_dir_name()));
    let b = norm(backup);
    if b.contains("..") || !b.starts_with(&(root.clone() + "\\")) {
        return false;
    }
    let name = &b[root.len() + 1..];
    !name.is_empty() && !name.contains('\\')
}

/// Which entries of a backup a restore puts back: account folders (digits),
/// custom_player_texture\ and settings.cfg.
fn save_part(name: &str, is_dir: bool) -> bool {
    if is_dir {
        (!name.is_empty() && name.chars().all(|c| c.is_ascii_digit())) || name == "custom_player_texture"
    } else {
        name == "settings.cfg"
    }
}

/// Gives every file under path the current time. Copies keep the backup's old
/// times, and Steam Cloud would then treat its own (newer) copy as the latest
/// and could put it back over the restored save.
fn touch_tree(path: &Path) -> Res<()> {
    let now = std::time::SystemTime::now();
    if path.is_dir() {
        for e in fs::read_dir(path).map_err(err)?.flatten() {
            touch_tree(&e.path())?;
        }
    } else if path.is_file() {
        let f = fs::OpenOptions::new().write(true).open(path).map_err(err)?;
        f.set_modified(now).map_err(err)?;
    }
    Ok(())
}

/// One old folder -> its new name, if the old one is there and the new one
/// isn't. Returns a line for the page: "moved", "both" or "failed".
fn move_old(root: &str, old: &str, new: &str) -> Option<String> {
    let from = PathBuf::from(format!("{}\\{}", root, old));
    let to = PathBuf::from(format!("{}\\{}", root, new));
    if !from.is_dir() || fs::symlink_metadata(&from).map(|m| m.file_type().is_symlink()).unwrap_or(true) {
        return None;
    }
    if to.exists() {
        return Some(format!("both\t{}\t{}", from.display(), to.display()));
    }
    match fs::rename(&from, &to) {
        Ok(()) => Some(format!("moved\t{}\t{}", from.display(), to.display())),
        Err(e) => Some(format!("failed\t{}\t{}\t{}", from.display(), to.display(), e)),
    }
}

/// Renames the edition's two folders from their old names (before
/// 2026-12-16): %LOCALAPPDATA%\<old home> and %APPDATA%\<old mods' folder>.
/// Only these two, with paths worked out here; never while the game runs.
#[tauri::command]
fn move_old_folders() -> Res<Vec<String>> {
    if edition::old_home_dir_name() == edition::home_dir_name() || edition::old_modded_dir_name() == edition::modded_dir_name() {
        return Ok(vec![]);
    }
    if is_process_running("sir_fallen.exe".into()) {
        return Err("Close Sir Fallen first.".into());
    }
    let mut out = Vec::new();
    if let Ok(l) = std::env::var("LOCALAPPDATA") {
        out.extend(move_old(&l, edition::old_home_dir_name(), edition::home_dir_name()));
    }
    if let Ok(a) = std::env::var("APPDATA") {
        out.extend(move_old(&a, edition::old_modded_dir_name(), edition::modded_dir_name()));
    }
    Ok(out)
}

/// Puts one of the manager's save backups back into the real save
/// (%APPDATA%\SirFallen): each account folder in it replaces the save's, then
/// custom_player_texture\ and settings.cfg, all with the current time (so Steam
/// Cloud uploads them). Nothing else is written there, and never while the
/// game runs. The page backs the save up first.
#[tauri::command]
fn restore_save(backup: String) -> Res<u32> {
    if !backup_dir_ok(&backup) {
        return Err(format!("not one of the manager's save backups: {}", backup));
    }
    if is_process_running("sir_fallen.exe".into()) {
        return Err("Close Sir Fallen first.".into());
    }
    let appdata = std::env::var("APPDATA").map_err(err)?;
    let save = PathBuf::from(format!("{}\\{}", appdata, SAVE_DIR));
    fs::create_dir_all(&save).map_err(err)?;
    let mut n = 0;
    for e in fs::read_dir(&backup).map_err(err)?.flatten() {
        let ft = e.file_type().map_err(err)?;
        if ft.is_symlink() {
            continue;
        }
        let name = e.file_name().to_string_lossy().to_string();
        if !save_part(&name, ft.is_dir()) {
            continue;
        }
        let dst = save.join(&name);
        if ft.is_dir() {
            if dst.exists() {
                fs::remove_dir_all(&dst).map_err(err)?;
            }
            copy_dir_rec(&e.path(), &dst, false, &mut n)?;
        } else {
            fs::copy(e.path(), &dst).map_err(err)?;
            n += 1;
        }
        touch_tree(&dst)?;
    }
    Ok(n)
}

#[tauri::command]
fn is_process_running(exe_name: String) -> bool {
    let mut cmd = Command::new("tasklist");
    cmd.args(["/FI", &format!("IMAGENAME eq {}", exe_name), "/NH", "/FO", "CSV"]);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    match cmd.output() {
        Ok(o) => String::from_utf8_lossy(&o.stdout).to_lowercase().contains(&exe_name.to_lowercase()),
        Err(_) => false,
    }
}

#[tauri::command]
fn spawn_game(exe: String, args: Vec<String>, cwd: String) -> Res<u32> {
    // Only ever the runtime copy, never the Steam folder's exe.
    check_write(&exe)?;
    let child = Command::new(&exe).args(&args).current_dir(&cwd).spawn().map_err(err)?;
    Ok(child.id())
}

#[tauri::command]
fn open_path(path: String) -> Res<()> {
    if !Path::new(&path).is_dir() {
        return Err("not a folder".into());
    }
    Command::new("explorer").arg(&path).spawn().map_err(err)?;
    Ok(())
}

/// When this build was made (unix seconds), from SF_BUILD_TIME, which
/// scripts/release.ps1 sets. 0 in a dev build: every published release is newer.
fn build_time() -> i64 {
    option_env!("SF_BUILD_TIME").and_then(|s| s.trim().parse().ok()).unwrap_or(0)
}

/// The build time, for the About box ("Version 1.0.0, built ...").
#[tauri::command]
fn build_info() -> i64 {
    build_time()
}

/// "next" or "live": the page checks it matches its own edition.
#[tauri::command]
fn edition() -> &'static str {
    edition::EDITION
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        // One manager at a time: opening it again (say, double-clicking while it
        // installs an update with its window still hidden) brings up the one
        // that's running instead of starting a second.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init());
    // The manager's own updates (see checkManagerUpdate in src/app/main.ts), in
    // the live edition only: the next edition has no updater at all (no plugin,
    // no endpoints; tauri.conf.json has no updater section).
    // It only installs what carries the signature of the pubkey in
    // tauri.live.conf.json. Newer means a higher version, or the same version
    // built later: while friends test, everything stays 1.0.0 and each release
    // is told apart by its build time (pub_date in latest.json = SF_BUILD_TIME).
    if edition::is_live() {
        builder = builder.plugin(
            tauri_plugin_updater::Builder::new()
                .default_version_comparator(|current, update| {
                    update.version > current
                        || (update.version == current
                            && update.pub_date.map(|d| d.unix_timestamp()).unwrap_or(0) > build_time())
                })
                .build(),
        );
    }
    builder
        .invoke_handler(tauri::generate_handler![
            build_info,
            edition,
            env_var,
            steam_path_registry,
            path_exists,
            list_dir,
            read_text,
            write_text,
            write_bytes,
            write_bytes_raw,
            read_bytes,
            copy_file,
            copy_dir,
            remove_dir,
            restore_save,
            move_old_folders,
            remove_file,
            sha256_file,
            http_get_text,
            download,
            is_process_running,
            spawn_game,
            open_path
        ])
        .setup(|app| {
            // The window starts hidden: the page shows it after the start-up
            // update check (src/app/main.ts startUp). If that never happens,
            // show it anyway after 15 s, so the manager can't stay invisible.
            if let Some(w) = app.get_webview_window("main") {
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(15));
                    if !w.is_visible().unwrap_or(true) {
                        let _ = w.show();
                    }
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the Sir Fallen Mod Manager");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_errors_name_the_host_and_the_cause() {
        // nothing listens on port 1: a real failed connection, no network needed
        let e = tauri::async_runtime::block_on(get_following("http://127.0.0.1:1/blob?sig=very-long-signed-part", &HashMap::new())).unwrap_err();
        assert!(e.starts_with("couldn't connect to 127.0.0.1: "), "{}", e);
        assert!(!e.contains("sig="), "{}", e);
        assert!(e.len() > "couldn't connect to 127.0.0.1: ".len() + 5, "{}", e);
        println!("{}", e);
    }

    #[test]
    fn write_guard() {
        std::env::set_var("LOCALAPPDATA", "C:\\Users\\t\\AppData\\Local");
        std::env::set_var("APPDATA", "C:\\Users\\t\\AppData\\Roaming");
        let home = format!("C:\\Users\\t\\AppData\\Local\\{}", edition::home_dir_name());
        let modded = format!("c:/users/t/appdata/roaming/{}", edition::modded_dir_name());
        assert!(check_write(&format!("{}\\runtime\\1\\override.cfg", home)).is_ok());
        assert!(check_write(&format!("{}/7656/x.dat", modded)).is_ok());
        assert!(check_write("C:\\Users\\t\\AppData\\Roaming\\SirFallen\\7656\\game_save_data.dat").is_err());
        assert!(check_write(&format!("{}X\\a", modded)).is_err());
        assert!(check_write("D:\\SteamLibrary\\steamapps\\common\\SirFallen\\override.cfg").is_err());
        assert!(check_write(&format!("{}\\..\\..\\Roaming\\SirFallen\\x", home)).is_err());
    }

    #[test]
    fn percent_decoding() {
        assert_eq!(
            percent_decode("C%3A%5CUsers%5Ct%5CSir%20Fallen%5C%C3%A9.zip").unwrap(),
            "C:\\Users\\t\\Sir Fallen\\é.zip"
        );
        assert_eq!(percent_decode("plain").unwrap(), "plain");
        assert!(percent_decode("%zz").is_err());
    }

    /// Redirects: the game key stays on the first URL's own origin.
    #[test]
    fn redirect_origin() {
        let u = |s: &str| reqwest::Url::parse(s).unwrap();
        assert!(same_origin(&u("https://pi.example:8443/api/mods/blob/x"), &u("https://PI.example:8443/other")));
        assert!(same_origin(&u("https://pi.example/a"), &u("https://pi.example:443/b")));
        assert!(!same_origin(&u("https://pi.example:8443/a"), &u("https://pi.example/a")));
        assert!(!same_origin(&u("https://pi.example:8443/a"), &u("http://pi.example:8443/a")));
        assert!(!same_origin(&u("https://pi.example:8443/a"), &u("https://static.example/a")));
        assert!(check_url(&u("file:///C:/Windows/win.ini")).is_err());
        assert!(check_url(&u("http://127.0.0.1:8790/api/mods/index-v2")).is_ok());
        assert!(check_url(&u("https://github.com/x/y/releases/download/v1/y.zip")).is_ok());
    }

    /// The next edition never contacts the friends' Pi, whatever names it.
    #[test]
    fn next_edition_keeps_off_the_pi() {
        if edition::is_live() {
            return;
        }
        for s in [
            "https://computa.taildbdf60.ts.net:8443/api/mods/index-v2",
            "https://COMPUTA.taildbdf60.ts.net./api/mods/blob/x",
            "http://100.106.153.107:8443/",
            "http://10.0.0.17/",
            "http://computa:8443/",
        ] {
            assert!(check_url(&reqwest::Url::parse(s).unwrap()).is_err(), "{}", s);
        }
    }

    #[test]
    fn touch_gives_files_the_current_time() {
        let d = std::env::temp_dir().join(format!("sfmm_touch_{}", std::process::id()));
        fs::create_dir_all(d.join("a")).unwrap();
        let f = d.join("a").join("x.dat");
        fs::write(&f, b"x").unwrap();
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(86400 * 5);
        fs::OpenOptions::new().write(true).open(&f).unwrap().set_modified(old).unwrap();
        touch_tree(&d).unwrap();
        let m = fs::metadata(&f).unwrap().modified().unwrap();
        assert!(m > old + std::time::Duration::from_secs(86400 * 4));
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn restore_only_from_own_backups() {
        std::env::set_var("LOCALAPPDATA", "C:\\Users\\t\\AppData\\Local");
        let root = format!("C:\\Users\\t\\AppData\\Local\\{}\\save_backups", edition::home_dir_name());
        assert!(backup_dir_ok(&format!("{}\\20261205_120000", root)));
        assert!(!backup_dir_ok(&root));
        assert!(!backup_dir_ok(&format!("{}\\a\\b", root)));
        assert!(!backup_dir_ok(&format!("{}\\..\\x", root)));
        assert!(!backup_dir_ok("C:\\Users\\t\\AppData\\Roaming\\SirFallen\\7656"));
        assert!(!backup_dir_ok("C:\\Users\\t\\AppData\\Local\\SirFallenModManager\\save_backups\\x") || edition::is_live());
        assert!(save_part("76561190000000000", true));
        assert!(save_part("custom_player_texture", true));
        assert!(save_part("settings.cfg", false));
        assert!(!save_part("backup.json", false));
        assert!(!save_part("logs", true));
        assert!(!save_part("", true));
        // the real save itself stays out of the general write guard
        std::env::set_var("APPDATA", "C:\\Users\\t\\AppData\\Roaming");
        assert!(check_write("C:\\Users\\t\\AppData\\Roaming\\SirFallen\\7656\\game_save_data.dat").is_err());
    }

    /// The next edition (the default) must never write where the live manager
    /// keeps its files, which friends use.
    #[test]
    fn next_edition_keeps_off_the_live_folders() {
        if edition::is_live() {
            return;
        }
        assert_eq!(edition::EDITION, "next");
        assert_eq!(edition::home_dir_name(), "SirFallenModManagerNext");
        assert_eq!(edition::modded_dir_name(), "SirFallenModsNext");
        std::env::set_var("LOCALAPPDATA", "C:\\Users\\t\\AppData\\Local");
        std::env::set_var("APPDATA", "C:\\Users\\t\\AppData\\Roaming");
        assert!(check_write("C:\\Users\\t\\AppData\\Local\\SirFallenModManager\\settings.json").is_err());
        assert!(check_write("C:\\Users\\t\\AppData\\Roaming\\SirFallenMods\\7656\\game_save_data.dat").is_err());
        assert!(check_write("C:\\Users\\t\\AppData\\Local\\SirFallenModManagerNext\\settings.json").is_ok());
        assert!(check_write("C:\\Users\\t\\AppData\\Roaming\\SirFallenModsNext\\7656\\x.dat").is_ok());
    }
}
