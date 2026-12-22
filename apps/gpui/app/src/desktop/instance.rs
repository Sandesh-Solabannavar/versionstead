//! One application per user folder: a second launch asks the first to show its window, or to quit.

use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::net::{UnixListener, UnixStream},
    path::Path,
    time::Duration,
};

use futures::{StreamExt, channel::mpsc};
use gpui::App;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Launch {
    Show,
    Quit,
    /// A start at sign-in: it shows nothing.
    Hidden,
}
fn launch(args: impl Iterator<Item = String>) -> Launch {
    let args: Vec<String> = args.collect();
    match () {
        () if args.iter().any(|arg| arg == "--quit") => Launch::Quit,
        () if args.iter().any(|arg| arg == "--hidden") => Launch::Hidden,
        () => Launch::Show,
    }
}

pub struct Instance {
    /// Held while the application runs; the system lets go of it however that ends.
    _lock: Option<File>,
    listener: Option<UnixListener>,
    pub hidden: bool,
}
/// Claims the folder. `None` when this launch has nothing left to do.
pub fn claim(folder: &Path) -> Option<Instance> {
    let wanted = launch(env::args().skip(1));
    let socket = folder.join("instance.sock");
    let lock = fs::create_dir_all(folder)
        .and_then(|()| {
            OpenOptions::new().create(true).truncate(false).write(true).open(folder.join("instance.lock"))
        })
        .ok();
    if lock.as_ref().is_some_and(|lock| matches!(lock.try_lock(), Err(fs::TryLockError::WouldBlock))) {
        let message: &[u8] = match wanted {
            Launch::Show => b"show",
            Launch::Quit => b"quit",
            Launch::Hidden => return None,
        };
        // The other may have locked the folder a moment ago and not listen yet.
        for _ in 0..20 {
            if UnixStream::connect(&socket).and_then(|mut stream| stream.write_all(message)).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        return None;
    }
    if wanted == Launch::Quit {
        return None;
    }
    // Whoever left this socket no longer holds the lock.
    let _ = fs::remove_file(&socket);
    Some(Instance {
        _lock: lock,
        listener: UnixListener::bind(&socket).ok(),
        hidden: wanted == Launch::Hidden,
    })
}
/// Answers later launches while the application runs.
pub fn listen(listener: Option<UnixListener>, cx: &mut App) {
    let Some(listener) = listener else { return };
    let (sender, mut messages) = mpsc::unbounded();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
            let mut message = String::new();
            if stream.take(16).read_to_string(&mut message).is_ok() {
                let _ = sender.unbounded_send(message);
            }
        }
    });
    cx.spawn(async move |cx| {
        while let Some(message) = messages.next().await {
            cx.update(|cx| match message.as_str() {
                "show" => crate::show_window(cx),
                "quit" => cx.quit(),
                _ => {}
            });
        }
    })
    .detach();
}
impl Instance {
    /// Takes the listener for `listen`; the lock stays with this value.
    pub fn listener(&mut self) -> Option<UnixListener> {
        self.listener.take()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_launch_shows_quits_or_stays_quiet() {
        let of = |args: &[&str]| launch(args.iter().map(|arg| (*arg).to_owned()));
        assert_eq!(of(&[]), Launch::Show);
        assert_eq!(of(&["--hidden"]), Launch::Hidden);
        assert_eq!(of(&["--hidden", "--quit"]), Launch::Quit);
    }
    #[test]
    fn one_instance_holds_a_folder() {
        let folder = env::temp_dir().join(format!("versionstead-instance-{}", std::process::id()));
        let first = claim(&folder).expect("the first claim");
        let listener = first.listener.as_ref().unwrap().try_clone().unwrap();
        let answered = std::thread::spawn(move || {
            let mut message = String::new();
            listener.accept().unwrap().0.read_to_string(&mut message).unwrap();
            message
        });
        assert!(claim(&folder).is_none());
        assert_eq!(answered.join().unwrap(), "show");
        drop(first);
        assert!(claim(&folder).is_some());
        fs::remove_dir_all(folder).unwrap();
    }
}
