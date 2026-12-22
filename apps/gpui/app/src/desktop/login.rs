//! "Open Versionstead at login": an XDG autostart entry that starts this program hidden.

use std::{env, fs, path::PathBuf};

/// Apart from the Electron application's entry, so neither switch turns the other on.
const FILE: &str = "dev.versionstead.gpui.desktop";

fn entry() -> Result<(PathBuf, String), &'static str> {
    let program = env::current_exe().map_err(|_| "Could not save the login entry.")?;
    let path = program
        .to_str()
        .filter(|path| !path.contains(['"', '`', '$', '\\', '%']) && !path.contains(char::is_control));
    // Desktop Entry quoting would need escapes for these, so a path holding one is refused.
    let path = path.ok_or(
        "Opening at login needs absolute paths without quotes, backticks, $, backslashes, % or control characters.",
    )?;
    let file = super::xdg("XDG_CONFIG_HOME", ".config").join("autostart").join(FILE);
    let content = format!(
        "[Desktop Entry]\nType=Application\nName=Versionstead\nComment=Open Versionstead at login\nExec=\"{path}\" --hidden\nTerminal=false\nX-GNOME-Autostart-enabled=true\n"
    );
    Ok((file, content))
}
/// Read back from the system: off for an entry that starts another copy.
pub fn enabled() -> bool {
    entry().is_ok_and(|(file, content)| fs::read_to_string(file).is_ok_and(|saved| saved == content))
}
/// Returns the state it leaves.
pub fn set(open: bool) -> Result<bool, &'static str> {
    if open {
        let (file, content) = entry()?;
        let folder = file.parent().ok_or("Could not save the login entry.")?;
        fs::create_dir_all(folder)
            .and_then(|()| fs::write(&file, content))
            .map_err(|_| "Could not save the login entry.")?;
    } else {
        let file = super::xdg("XDG_CONFIG_HOME", ".config").join("autostart").join(FILE);
        if file.exists() {
            fs::remove_file(file).map_err(|_| "Could not remove the login entry.")?;
        }
    }
    Ok(enabled())
}
