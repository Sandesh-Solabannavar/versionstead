//! What the application does with this computer: its folders, and finding the coordinator.

pub mod actions;
pub mod background;
pub mod helper;
pub mod instance;
pub mod login;
pub mod tools;

use std::{
    env, fs, io,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    time::Duration,
};

use gpui::App;
use serde::Deserialize;
use serde_json::json;
use versionstead_core::{
    model::{RuntimeHost, RuntimeMode},
    web::atob,
};

use crate::{client::Client, store::store_entity};

fn home() -> PathBuf {
    env::home_dir().unwrap_or_else(|| "/".into())
}
fn xdg(variable: &str, fallback: &str) -> PathBuf {
    env::var_os(variable)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| home().join(fallback))
}
/// The coordinator's data folder, as `resolveDataDir` finds it.
pub fn data_dir() -> PathBuf {
    if let Some(folder) = env::var_os("VERSIONSTEAD_DATA_DIR").map(PathBuf::from).filter(|p| p.is_absolute())
    {
        return folder;
    }
    let current = xdg("XDG_DATA_HOME", ".local/share").join("Versionstead");
    let legacy = home().join(".local/share/Versionstead");
    let holds_data = |folder: &Path| folder.join("monitoring.sqlite").exists();
    if !holds_data(&current) && holds_data(&legacy) { legacy } else { current }
}
/// This application's own folder, apart from the Electron application's.
pub fn user_dir() -> PathBuf {
    env::var_os("VERSIONSTEAD_USER_DATA")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| xdg("XDG_CONFIG_HOME", ".config").join("versionstead-gpui"))
}

/// Replaces a file in one step, readable by its owner only.
pub fn write_private(path: &Path, content: &[u8]) -> io::Result<()> {
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    let part = path.with_extension(format!("{}.tmp", std::process::id()));
    let mut file = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&part)?;
    let written =
        file.write_all(content).and_then(|()| file.sync_all()).and_then(|()| fs::rename(&part, path));
    if written.is_err() {
        let _ = fs::remove_file(&part);
    }
    written
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Descriptor {
    origin: String,
    pid: u32,
    mode: RuntimeMode,
    host: RuntimeHost,
    protection: String,
    protected_token: String,
}
/// The coordinator that last published itself in the data folder; it may have stopped since.
#[derive(Clone)]
pub struct Runtime {
    pub client: Client,
    pub pid: u32,
    pub mode: RuntimeMode,
    pub host: RuntimeHost,
}
pub fn read_runtime() -> Option<Runtime> {
    let file = data_dir().join("runtime.json");
    if fs::metadata(&file).ok()?.len() > 64 * 1024 {
        return None;
    }
    let found: Descriptor = serde_json::from_slice(&fs::read(file).ok()?).ok()?;
    let port: u16 = found.origin.strip_prefix("http://127.0.0.1:")?.trim_end_matches('/').parse().ok()?;
    let token = String::from_utf8(atob(&found.protected_token)?).ok()?;
    let valid =
        token.len() == 43 && token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    (found.protection == "private-file" && found.pid > 0 && valid).then(|| Runtime {
        client: Client { address: ([127, 0, 0, 1], port).into(), token },
        pid: found.pid,
        mode: found.mode,
        host: found.host,
    })
}
/// The published coordinator, when it answers. Call it off the main thread.
pub fn ready_runtime() -> Option<Runtime> {
    let runtime = read_runtime()?;
    runtime.client.send("GET", "/api/status", None, None, Duration::from_secs(10)).ok()?;
    Some(runtime)
}

fn find(done: impl FnOnce(Option<Runtime>, &mut App) + 'static, cx: &mut App) {
    let work = crate::client::blocking(ready_runtime);
    cx.spawn(async move |cx| {
        let found = work.await.flatten();
        cx.update(|cx| done(found, cx));
    })
    .detach();
}
/// Finds the coordinator when the application starts, starting it when none runs.
pub fn open(cx: &mut App) {
    find(
        |found, cx| match found {
            Some(runtime) => {
                attach(Ok(runtime.client), cx);
                // A background host keeps its own list of the owner's global folders, which this refreshes.
                if runtime.host == RuntimeHost::BootTask {
                    helper::call("ensure", json!(null), |_: Result<bool, String>, _| {}, cx);
                }
            }
            None => start("ensure", |_, _| {}, cx),
        },
        cx,
    );
}
/// Finds the coordinator again after it was lost. It starts none: the owner may have stopped it.
pub fn reconnect(cx: &mut App) {
    find(
        |found, cx| match found {
            Some(runtime) => attach(Ok(runtime.client), cx),
            None => store_entity(cx).update(cx, |store, cx| store.lost(cx)),
        },
        cx,
    );
}
fn attach(found: Result<Client, String>, cx: &mut App) {
    store_entity(cx).update(cx, |store, cx| match found {
        Ok(client) => store.connect(Some(client), None, cx),
        Err(error) => store.connect(None, Some(error), cx),
    });
}
/// Starts, restarts or recovers the coordinator through the helper, then reads from it. `done` gets
/// whether one runs, or why not.
pub fn start(op: &'static str, done: impl FnOnce(Result<bool, String>, &mut App) + 'static, cx: &mut App) {
    background::wanted(cx);
    helper::call(
        op,
        json!(null),
        move |result: Result<bool, String>, cx| {
            let work = crate::client::blocking(ready_runtime);
            cx.spawn(async move |cx| {
                let found = work.await.flatten();
                cx.update(|cx| {
                    match (&found, &result) {
                        (Some(runtime), _) => attach(Ok(runtime.client.clone()), cx),
                        (None, Err(error)) => attach(Err(error.clone()), cx),
                        (None, Ok(_)) => attach(Err("The coordinator could not be reached.".into()), cx),
                    }
                    done(result, cx);
                });
            })
            .detach();
        },
        cx,
    );
}

/// The window buttons the desktop asks applications to draw, left to right: GNOME's `button-layout`,
/// which Electron follows too. Without that setting, all three.
pub fn window_buttons() -> &'static [&'static str] {
    static BUTTONS: std::sync::OnceLock<Vec<&str>> = std::sync::OnceLock::new();
    BUTTONS.get_or_init(|| {
        const ALL: [&str; 3] = ["minimize", "maximize", "close"];
        let output = std::process::Command::new("gsettings")
            .args(["get", "org.gnome.desktop.wm.preferences", "button-layout"])
            .output();
        match output {
            Ok(output) if output.status.success() => {
                let layout = String::from_utf8_lossy(&output.stdout).into_owned();
                ALL.into_iter().filter(|name| layout.contains(name)).collect()
            }
            _ => ALL.to_vec(),
        }
    })
}
