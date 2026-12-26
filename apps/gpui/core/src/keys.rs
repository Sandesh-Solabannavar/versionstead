//! Keyboard shortcuts (`keybindings.ts`): stored chords, what a key press means, and how a chord reads.

use std::collections::HashSet;

use serde::{Serialize, Serializer, ser::SerializeMap};
use serde_json::Value;

use crate::model::literals;

// read_bindings gives a clashing chord to the earlier command, so a command added later never takes a
// chord an owner already saved for another one: add new ones at the end, so their defaults yield.
literals!(Command {
    Settings = "settings", Attention = "attention", Pc = "pc", Projects = "projects",
    Service = "service", Scan = "scan", Refresh = "refresh", Pause = "pause", Search = "search",
    Palette = "palette", Undo = "undo", Back = "back", Forward = "forward",
});
impl Command {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Settings => "Open settings",
            Self::Attention => "Needs attention",
            Self::Pc => "This PC",
            Self::Projects => "Projects",
            Self::Service => "Background service",
            Self::Scan => "Scan selected sources",
            Self::Refresh => "Refresh evidence",
            Self::Pause => "Pause or resume scheduled scans",
            Self::Search => "Focus page search",
            Self::Palette => "Open command palette",
            Self::Undo => "Undo the last snooze or ignore",
            Self::Back => "Back",
            Self::Forward => "Forward",
        }
    }
    pub const fn default_binding(self) -> &'static str {
        match self {
            Self::Settings => "mod+,",
            Self::Attention => "mod+1",
            Self::Pc => "mod+2",
            Self::Projects => "mod+3",
            Self::Service => "mod+4",
            Self::Scan => "mod+shift+s",
            Self::Refresh => "mod+shift+r",
            Self::Pause => "mod+shift+p",
            Self::Search => "/",
            Self::Palette => "mod+k",
            Self::Undo => "mod+z",
            Self::Back => "alt+arrowleft",
            Self::Forward => "alt+arrowright",
        }
    }
}
/// The chord of each command; an empty one is disabled.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bindings([String; Command::ALL.len()]);
impl Default for Bindings {
    fn default() -> Self {
        Self(std::array::from_fn(|index| Command::ALL[index].default_binding().into()))
    }
}
impl Bindings {
    pub fn get(&self, command: Command) -> &str {
        &self.0[command as usize]
    }
    pub fn set(&mut self, command: Command, chord: impl Into<String>) {
        self.0[command as usize] = chord.into();
    }
    pub fn command(&self, chord: &str) -> Option<Command> {
        Command::ALL.iter().copied().find(|command| !chord.is_empty() && self.get(*command) == chord)
    }
}
impl Serialize for Bindings {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(Some(self.0.len()))?;
        for command in Command::ALL {
            map.serialize_entry(command, self.get(*command))?;
        }
        map.end()
    }
}

/// This build's platform as Node names it: "darwin", "win32", or "linux".
pub const fn platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(windows) {
        "win32"
    } else {
        "linux"
    }
}
/// Whether shortcuts use Command rather than Ctrl.
pub fn is_mac(platform: &str) -> bool {
    let platform = platform.to_ascii_lowercase();
    ["mac", "darwin", "iphone", "ipad"].iter().any(|name| platform.contains(name))
}

/// A key press, with the names a browser's KeyboardEvent gives `key` ("ArrowUp", "ß") and `code` ("KeyS").
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct KeyPress<'a> {
    pub key: &'a str,
    /// The key's position, where the platform reports one; empty otherwise.
    pub code: &'a str,
    pub ctrl_key: bool,
    pub meta_key: bool,
    pub alt_key: bool,
    pub shift_key: bool,
}
/// The letter or digit printed at a position on a QWERTY keyboard: "KeyS", "Digit1".
fn physical_key(code: &str) -> Option<char> {
    let mut rest = code.strip_prefix("Key").or(code.strip_prefix("Digit"))?.chars();
    let char = rest.next().filter(|_| rest.next().is_none())?;
    let expected = if code.starts_with("Key") { char.is_ascii_uppercase() } else { char.is_ascii_digit() };
    expected.then(|| char.to_ascii_lowercase())
}
/// The chord a key press is, or `None` for a modifier or dead key on its own. With a command modifier
/// held, a key that types no ASCII letter or digit is named by its position, so Option+S ("ß"), AltGr+S,
/// a Cyrillic Ctrl+Ф and AZERTY's 1 ("&") still reach S, S, A and 1. Any other key is what it types:
/// Colemak's R sits where QWERTY has S and must stay R.
pub fn key_chord(event: KeyPress, mac: bool) -> Option<String> {
    let command = event.ctrl_key || event.meta_key || event.alt_key;
    let one_ascii = event.key.len() == 1 && event.key.bytes().all(|b| b.is_ascii_alphanumeric());
    let physical = if command && !one_ascii { physical_key(event.code) } else { None };
    let typed = event.key.to_lowercase();
    if physical.is_none()
        && ["control", "meta", "alt", "shift", "dead", "unidentified"].contains(&typed.as_str())
    {
        return None;
    }
    let key = physical.map_or(typed, String::from);
    // Shift only types a bare digit or symbol on some layouts ("/" is Shift+7 on a German one).
    let named =
        key.encode_utf16().count() > 1 || key.bytes().all(|b| b.is_ascii_lowercase()) && !key.is_empty();
    let (main, other) = if mac { (event.meta_key, event.ctrl_key) } else { (event.ctrl_key, event.meta_key) };
    let parts = [
        main.then_some("mod"),
        other.then_some(if mac { "ctrl" } else { "meta" }),
        event.alt_key.then_some("alt"),
        (event.shift_key && (command || named)).then_some("shift"),
        (!key.is_empty()).then_some(key.as_str()),
    ];
    Some(parts.into_iter().flatten().collect::<Vec<_>>().join("+"))
}
/// The held names and the key of a chord.
fn split_chord(chord: &str) -> (Vec<&str>, &str) {
    let mut parts: Vec<&str> = chord.split('+').collect();
    let key = parts.pop().unwrap_or_default();
    (parts, key)
}
/// Shift does not count on a bare digit or symbol (see `key_chord`), so a chord saved before that, such
/// as shift+/ on a German keyboard or shift+1 on AZERTY, is read as the key it types.
pub fn canonical_chord(chord: &str) -> String {
    let (mut held, key) = split_chord(chord);
    let bare = !held.iter().any(|part| ["mod", "ctrl", "meta", "alt"].contains(part));
    let symbol = key.encode_utf16().count() == 1 && !key.starts_with(|c: char| c.is_ascii_lowercase());
    if !(held.contains(&"shift") && bare && symbol) {
        return chord.into();
    }
    held.retain(|part| *part != "shift");
    held.push(key);
    held.join("+")
}

/// A chord as people read it: ⇧⌘S on a Mac, Ctrl+Shift+S elsewhere. A disabled (empty) chord is empty.
pub fn format_shortcut(chord: &str, mac: bool) -> String {
    if chord.is_empty() {
        return String::new();
    }
    let (held, key) = split_chord(chord);
    // "mod" is Command on a Mac and Ctrl elsewhere.
    let main = if mac { "meta" } else { "ctrl" };
    let holds = |name: &str| held.contains(&name) || name == main && held.contains(&"mod");
    let label = match key {
        "escape" => "Esc".into(),
        "enter" => "Enter".into(),
        "arrowup" => "↑".into(),
        "arrowdown" => "↓".into(),
        "arrowleft" => "←".into(),
        "arrowright" => "→".into(),
        key => key.to_uppercase(),
    };
    // Apple's order is Control, Option, Shift, Command. Elsewhere Meta (the Windows key) sits before Shift.
    let names = if mac {
        [("ctrl", "⌃"), ("alt", "⌥"), ("shift", "⇧"), ("meta", "⌘")]
    } else {
        [("ctrl", "Ctrl"), ("alt", "Alt"), ("meta", "Meta"), ("shift", "Shift")]
    };
    let mut parts: Vec<&str> = names.iter().filter(|(id, _)| holds(id)).map(|(_, name)| *name).collect();
    parts.push(&label);
    parts.join(if mac { "" } else { "+" })
}
/// Whether a chord holds Ctrl, Alt, or Command, so it cannot be mistaken for typing or navigating.
pub fn has_command_modifier(chord: &str) -> bool {
    split_chord(chord).0.iter().any(|part| ["mod", "ctrl", "alt"].contains(part))
}
/// The modifiers an action shortcut can use, as this platform names its keys.
pub const fn command_modifiers(mac: bool) -> &'static str {
    if mac { "Control, Option, or Command" } else { "Ctrl or Alt" }
}
/// Splits a chord made only of known modifiers from its key; the key is not checked.
pub(crate) fn known_modifiers(chord: &str) -> Option<(usize, &str)> {
    let (held, key) = split_chord(chord);
    let known = held.iter().all(|part| ["mod", "ctrl", "meta", "alt", "shift"].contains(part));
    known.then_some((held.len(), key))
}
/// A letter, digit, `, / . -` or F1 to F12.
pub(crate) fn plain_key(key: &str) -> bool {
    let single = |b: &u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b",/.-".contains(b);
    match key.as_bytes() {
        [byte] => single(byte),
        [b'f', b'1'..=b'9'] | [b'f', b'1', b'0'..=b'2'] => true,
        _ => false,
    }
}
const ARROWS: [&str; 4] = ["arrowup", "arrowdown", "arrowleft", "arrowright"];
/// Whether an owner can record this chord for a command. Its modifiers are optional, except that a bare
/// arrow key moves around the page.
pub fn recordable(chord: &str) -> bool {
    known_modifiers(chord).is_some_and(|(_, key)| {
        plain_key(key)
            || ARROWS.contains(&key)
                && split_chord(chord).0.iter().any(|part| ["mod", "ctrl", "meta", "alt"].contains(part))
    })
}
/// Saved bindings; a missing or malformed chord is the default, and a repeated one is disabled.
pub fn read_bindings(value: &Value) -> Bindings {
    let mut result = Bindings::default();
    let mut used = HashSet::new();
    for command in Command::ALL {
        if let Some(chord) = value.get(command.as_str()).and_then(Value::as_str)
            && (chord.is_empty()
                || known_modifiers(chord).is_some_and(|(_, key)| {
                    plain_key(key) || ["escape", "enter"].contains(&key) || ARROWS.contains(&key)
                }))
        {
            result.set(*command, canonical_chord(chord));
        }
        let chord = result.get(*command).to_owned();
        if !chord.is_empty() && !used.insert(chord) {
            result.set(*command, "");
        }
    }
    result
}
/// The label of another command that already has this chord.
pub fn binding_conflict(bindings: &Bindings, id: Command, chord: &str) -> Option<&'static str> {
    let same = |command: &&Command| **command != id && bindings.get(**command) == chord;
    Command::ALL.iter().find(|command| !chord.is_empty() && same(command)).map(|command| command.label())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_arrow_key_needs_a_modifier_to_be_recorded() {
        for chord in ["alt+arrowleft", "mod+shift+arrowup", "mod+k", "/", "shift+f5"] {
            assert!(recordable(chord), "{chord}");
        }
        for chord in ["arrowleft", "shift+arrowup", "enter", "mod+home", "hyper+a"] {
            assert!(!recordable(chord), "{chord}");
        }
    }
}
