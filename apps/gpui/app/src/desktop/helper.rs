//! The Node helper (`apps/desktop/src/helper.ts`) that starts the coordinator, updates global tools and
//! runs project commands. It lives only while one of those needs it.

use std::{
    collections::HashMap,
    env,
    io::{BufRead, BufReader, Write},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use futures::channel::oneshot;
use gpui::{App, Global};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

const GONE: &str = "Versionstead's helper stopped before it answered. Retry.";
/// How long an idle helper is kept for the next request.
const IDLE: Duration = Duration::from_secs(20);

type Answer = oneshot::Sender<Result<Value, String>>;
#[derive(Default)]
struct Shared {
    waiting: HashMap<u64, Answer>,
    active: bool,
}
struct Process {
    child: Child,
    input: ChildStdin,
    shared: Arc<Mutex<Shared>>,
    used: Instant,
}
#[derive(Default)]
struct Helper {
    process: Option<Process>,
    next: u64,
}
impl Global for Helper {}

/// The repository, or the folder an installed build keeps the Node parts in.
pub fn workspace() -> PathBuf {
    env::var_os("VERSIONSTEAD_WORKSPACE").map(PathBuf::from).filter(|path| path.is_absolute()).unwrap_or_else(
        || {
            // ponytail: a checkout only; package the helper and the coordinator beside the program to install it.
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
        },
    )
}
fn runnable(path: &Path) -> bool {
    path.metadata().is_ok_and(|file| file.is_file() && file.permissions().mode() & 0o111 != 0)
}
/// A Node.js to run the helper: the configured one, Node 24 from mise, or the first on PATH. The helper
/// itself then finds the Node.js 24 that the coordinator needs.
fn node() -> Result<PathBuf, String> {
    if let Some(node) = env::var_os("VERSIONSTEAD_NODE_EXECUTABLE").map(PathBuf::from) {
        return if node.is_absolute() && runnable(&node) {
            Ok(node)
        } else {
            Err("VERSIONSTEAD_NODE_EXECUTABLE must be an absolute path to Node.js 24.".into())
        };
    }
    let mise = env::home_dir().unwrap_or_default().join(".local/share/mise/installs/node");
    let installed = std::fs::read_dir(mise).into_iter().flatten().flatten().map(|entry| entry.path());
    let installed = installed
        .filter(|path| path.file_name().is_some_and(|name| name.to_string_lossy().starts_with("24")));
    let on_path =
        env::var_os("PATH").map(|path| env::split_paths(&path).collect::<Vec<_>>()).unwrap_or_default();
    // A mise shim resolves a version per folder and fails outside one, so its installs come first.
    let on_path =
        on_path.into_iter().filter(|folder| folder.is_absolute() && !folder.ends_with("mise/shims"));
    installed
        .map(|folder| folder.join("bin/node"))
        .chain(on_path.map(|folder| folder.join("node")))
        .find(|node| runnable(node))
        .ok_or_else(|| "Node.js 24 with SQLite support is required. Set VERSIONSTEAD_NODE_EXECUTABLE to its absolute executable path.".into())
}

fn spawn() -> Result<Process, String> {
    let script = workspace().join("apps/desktop/dist/helper.js");
    if !script.exists() {
        return Err("Versionstead's helper is missing. Run pnpm build, then retry.".into());
    }
    let mut child = Command::new(node()?)
        .arg(script)
        .env_remove("NODE_OPTIONS")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Versionstead's helper could not start. Check Node.js 24, then retry.".to_owned())?;
    let (input, output) = child.stdin.take().zip(child.stdout.take()).ok_or(GONE)?;
    let shared = Arc::new(Mutex::new(Shared::default()));
    let reader = shared.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(output).lines().map_while(Result::ok) {
            let Ok(mut reply) = serde_json::from_str::<Value>(&line) else { continue };
            let mut shared = reader.lock().unwrap();
            shared.active = reply["active"] == true;
            let Some(answer) = reply["id"].as_u64().and_then(|id| shared.waiting.remove(&id)) else {
                continue;
            };
            let _ = answer.send(match reply["error"].as_str() {
                Some(error) => Err(error.to_owned()),
                None => Ok(reply["value"].take()),
            });
        }
        // Dropping the waiting answers tells their requests that the helper has gone.
        reader.lock().unwrap().waiting.clear();
    });
    Ok(Process { child, input, shared, used: Instant::now() })
}

pub fn running(cx: &App) -> bool {
    cx.global::<Helper>().process.is_some()
}
pub fn init(cx: &mut App) {
    cx.set_global(Helper::default());
    cx.spawn(async move |cx| {
        loop {
            cx.background_executor().timer(Duration::from_secs(5)).await;
            cx.update(|cx| {
                let helper = cx.global_mut::<Helper>();
                let idle = helper.process.as_mut().is_some_and(|process| {
                    let shared = process.shared.lock().unwrap();
                    let busy = shared.active || !shared.waiting.is_empty();
                    !busy && process.used.elapsed() >= IDLE || matches!(process.child.try_wait(), Ok(Some(_)))
                });
                if idle {
                    close(helper.process.take());
                }
            });
        }
    })
    .detach();
}
/// Closing its input makes it stop what it runs and exit; a thread waits so none is left behind.
fn close(process: Option<Process>) -> Option<std::thread::JoinHandle<()>> {
    let Process { mut child, input, .. } = process?;
    drop(input);
    Some(std::thread::spawn(move || {
        let _ = child.wait();
    }))
}
/// Ends the helper before the application does, giving a running installer time to stop.
pub fn shutdown(cx: &mut App) {
    if let Some(done) = close(cx.global_mut::<Helper>().process.take()) {
        let deadline = Instant::now() + Duration::from_secs(8);
        while !done.is_finished() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// Asks the helper, starting it first when it does not run. `done` gets the value or a message to show.
pub fn call<T: DeserializeOwned + 'static>(
    op: &'static str,
    input: Value,
    done: impl FnOnce(Result<T, String>, &mut App) + 'static,
    cx: &mut App,
) {
    let helper = cx.global_mut::<Helper>();
    helper.next += 1;
    let id = helper.next;
    let (sender, receiver) = oneshot::channel();
    let request = format!("{}\n", json!({ "id": id, "op": op, "input": input }));
    let mut sent = Err(GONE.to_owned());
    let mut answer = Some(sender);
    for _ in 0..2 {
        // The second try is for a helper that has exited since its last answer.
        let process = match &mut helper.process {
            Some(process) => process,
            empty => match spawn() {
                Ok(process) => empty.insert(process),
                Err(error) => {
                    sent = Err(error);
                    break;
                }
            },
        };
        process.used = Instant::now();
        if let Some(answer) = answer.take() {
            process.shared.lock().unwrap().waiting.insert(id, answer);
        }
        if process.input.write_all(request.as_bytes()).is_ok() {
            sent = Ok(());
            break;
        }
        answer = process.shared.lock().unwrap().waiting.remove(&id);
        close(helper.process.take());
    }
    cx.spawn(async move |cx| {
        let reply = match sent {
            Ok(()) => receiver.await.unwrap_or_else(|_| Err(GONE.into())),
            Err(error) => Err(error),
        };
        let reply = reply.and_then(|value| {
            serde_json::from_value(value).map_err(|_| "The helper returned an unexpected response.".into())
        });
        cx.update(|cx| done(reply, cx));
    })
    .detach();
}
