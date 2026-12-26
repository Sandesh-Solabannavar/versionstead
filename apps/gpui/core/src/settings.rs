//! The settings catalogue and its search (`settings-navigation.ts`), and what a project's own settings
//! may hold (`project-settings.logic.ts` and the checks of `contracts/project-settings.ts`).

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use serde::{Deserialize, Serialize};

use crate::{
    keys::{
        Bindings, Command, canonical_chord, command_modifiers, has_command_modifier, known_modifiers,
        plain_key,
    },
    model::{
        PROJECT_ICON_COLORS, PROJECT_ICON_NAMES, Project, ProjectAction, ProjectIcon, ProjectMode, literals,
    },
    web::{HttpsUrl, atob},
};

literals!(SettingsPath {
    Scanning = "/settings/scanning", Notifications = "/settings/notifications",
    Project = "/settings/project", SourceControl = "/settings/source-control",
    Connections = "/settings/connections", General = "/settings/general",
    Appearance = "/settings/appearance", Keybindings = "/settings/keybindings",
});
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct SettingsSection {
    pub path: SettingsPath,
    pub label: &'static str,
    pub group: &'static str,
    pub description: &'static str,
}
const fn section(
    path: SettingsPath,
    label: &'static str,
    group: &'static str,
    description: &'static str,
) -> SettingsSection {
    SettingsSection { path, label, group, description }
}
/// In `SettingsPath` order.
pub const SETTINGS_SECTIONS: [SettingsSection; 8] = [
    section(
        SettingsPath::Scanning,
        "Scanning",
        "Monitoring",
        "When Versionstead checks this PC, your projects and selected repositories.",
    ),
    section(
        SettingsPath::Notifications,
        "Notifications",
        "Monitoring",
        "What interrupts you, and when. Every finding stays in Needs attention either way.",
    ),
    section(SettingsPath::Project, "Projects", "Monitoring", "Name, icon and actions for each project."),
    section(
        SettingsPath::SourceControl,
        "Source control",
        "Monitoring",
        "Accounts Versionstead reads repositories from. It never pushes changes.",
    ),
    section(SettingsPath::Connections, "Connections", "Monitoring", "Share findings between your own PCs."),
    section(
        SettingsPath::General,
        "General",
        "This device",
        "How the app starts and updates on this device.",
    ),
    section(SettingsPath::Appearance, "Appearance", "This device", "Saved on this device only."),
    section(
        SettingsPath::Keybindings,
        "Keybindings",
        "This device",
        "Select a shortcut to change it. Saved on this device only.",
    ),
];
impl SettingsPath {
    pub fn section(self) -> &'static SettingsSection {
        &SETTINGS_SECTIONS[self as usize]
    }
    const fn keywords(self) -> &'static str {
        match self {
            Self::Scanning => "monitoring schedules pause",
            Self::Notifications => "alerts quiet snooze",
            Self::General => "restore device defaults release update",
            Self::Appearance => "themes palettes system light dark",
            Self::Project => "remove custom commands checkout",
            Self::Keybindings => "keyboard shortcuts hotkeys",
            Self::SourceControl => "git github gitlab providers repositories",
            Self::Connections => "pc device pairing ssh tailscale network",
        }
    }
}
const ROWS: [(SettingsPath, &[&str]); 6] = [
    (
        SettingsPath::Scanning,
        &[
            "Scheduled scans",
            "PC scan interval",
            "Project scan interval",
            "Scan selected repositories automatically",
            "Release cooldown",
            "Use deps.dev for release age, license and provenance",
        ],
    ),
    (
        SettingsPath::Notifications,
        &[
            "Notify about new findings",
            "Notify about",
            "Notify about watch-only projects",
            "Quiet hours",
            "Notification delivery",
        ],
    ),
    (
        SettingsPath::General,
        &["Version", "Check for Versionstead releases", "Open source notices", "Database and log"],
    ),
    (
        SettingsPath::Appearance,
        &[
            "Contrast",
            "Glass opacity",
            "Content width",
            "Compact rows",
            "Panel animations",
            "Reduce motion",
            "Interface font",
            "Monospace font",
            "Word wrap",
        ],
    ),
    (SettingsPath::Project, &["Name", "Project icon", "Actions"]),
    (SettingsPath::Connections, &["Network access", "Tailscale network", "Background monitoring"]),
];
// Rows only the desktop app renders; a search must not land on a row that is not there.
const DESKTOP_ROWS: (SettingsPath, &[&str]) =
    (SettingsPath::General, &["Open Versionstead at login", "Logs folder"]);
/// Words a control answers to beyond its label, so the search lands on the control, not its page.
fn row_keywords(label: &str) -> &'static str {
    match label {
        "Notification delivery" => "digest daily",
        "Open Versionstead at login" => "startup autostart",
        "Database and log" => "diagnostics doctor health report troubleshoot",
        "Logs folder" => "diagnostics troubleshoot",
        _ => "",
    }
}
/// A settings page, or one row of it when `target` is set.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SettingItem {
    pub id: String,
    pub path: SettingsPath,
    pub label: &'static str,
    pub target: Option<String>,
}
/// The scroll target of a settings row: "setting-glass-opacity".
pub fn setting_target_id(label: &str) -> String {
    format!("setting-{}", slug(label))
}
/// Lowercase ASCII letters and digits, with one dash for each run of anything else between them.
fn slug(text: &str) -> String {
    let text = text.to_lowercase();
    let words = text.split(|c: char| !c.is_ascii_lowercase() && !c.is_ascii_digit());
    words.filter(|word| !word.is_empty()).collect::<Vec<_>>().join("-")
}
/// Settings that hold every word of the query, those that start with it first. `desktop` includes the
/// rows only the desktop app renders.
pub fn search_settings(query: &str, desktop: bool) -> Vec<SettingItem> {
    let query = query.to_lowercase();
    let words: Vec<&str> = query.split_whitespace().collect();
    if words.is_empty() {
        return Vec::new();
    }
    let pages = SETTINGS_SECTIONS.iter().map(|section| (section.path, section.label, None));
    let rows = ROWS.iter().chain(desktop.then_some(&DESKTOP_ROWS)).flat_map(|(path, labels)| {
        labels.iter().map(|label| (*path, *label, Some(setting_target_id(label))))
    });
    let mut items: Vec<SettingItem> = pages
        .chain(rows)
        .filter(|(path, label, target)| {
            let keywords = if target.is_none() { path.keywords() } else { row_keywords(label) };
            let text = format!("{label} {} {keywords}", path.section().label).to_lowercase();
            words.iter().all(|word| text.contains(word))
        })
        .map(|(path, label, target)| SettingItem {
            id: if target.is_some() { format!("{}:{label}", path.as_str()) } else { path.as_str().into() },
            path,
            label,
            target,
        })
        .collect();
    items.sort_by_key(|item| !item.label.to_lowercase().starts_with(query.trim()));
    items
}
/// The workspace page a Back link may return to; anything else, such as another site, is `None`.
pub fn workspace_href(href: &str) -> Option<String> {
    let url =
        href.starts_with('/').then(|| HttpsUrl::parse(&format!("https://versionstead.invalid{href}")))??;
    let computer = url.path.strip_prefix("/computers/").is_some_and(|id| {
        (1..=100).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    });
    let known = ["/", "/pc", "/projects", "/service", "/welcome"].contains(&url.path.as_str());
    let part = |mark: char, part: Option<String>| {
        part.filter(|part| !part.is_empty()).map(|part| format!("{mark}{part}")).unwrap_or_default()
    };
    (known || computer).then(|| format!("{}{}{}", url.path, part('?', url.query), part('#', url.fragment)))
}

/// One entry of a project: this PC's, or a paired PC's.
#[derive(Clone, Debug)]
pub struct ProjectSettingsMember {
    pub environment: String,
    pub label: String,
    pub project: Arc<Project>,
}
#[derive(Clone, Debug)]
pub struct ProjectSettingsGroup {
    pub key: String,
    pub name: String,
    pub members: Vec<ProjectSettingsMember>,
}
/// Entries of the same provider repository form one group; a local folder stays on its own.
pub fn group_settings_projects(members: Vec<ProjectSettingsMember>) -> Vec<ProjectSettingsGroup> {
    let mut groups: Vec<ProjectSettingsGroup> = Vec::new();
    let mut positions = HashMap::new();
    for member in members {
        let key = match &member.project.repository {
            Some(repository) => format!("{}:{}", repository.provider.as_str(), repository.repository_id),
            None => format!("{}:{}", member.environment, member.project.id),
        };
        let position = *positions.entry(key.clone()).or_insert_with(|| {
            groups.push(ProjectSettingsGroup { key, name: member.project.name.clone(), members: Vec::new() });
            groups.len() - 1
        });
        groups[position].members.push(member);
    }
    groups
}

pub fn action_shortcut_conflict(
    actions: &[ProjectAction],
    id: &str,
    chord: &str,
    bindings: &Bindings,
) -> Option<&'static str> {
    if chord.is_empty() {
        return None;
    }
    // Saved shortcuts are read as key_chord now writes them (see canonical_chord).
    let wanted = canonical_chord(chord);
    let taken = |action: &ProjectAction| {
        action.id != id
            && action.shortcut.as_deref().is_some_and(|s| !s.is_empty() && canonical_chord(s) == wanted)
    };
    if Command::ALL.iter().any(|command| bindings.get(*command) == wanted) {
        Some("This shortcut is already used by an application command.")
    } else if actions.iter().any(taken) {
        Some("Another action in this project uses this shortcut.")
    } else {
        None
    }
}
/// Why a pressed chord cannot become an action's shortcut. Actions run commands, so a bare key never qualifies.
pub fn action_shortcut_problem(
    actions: &[ProjectAction],
    id: &str,
    chord: &str,
    bindings: &Bindings,
    mac: bool,
) -> Option<String> {
    if has_command_modifier(chord) {
        action_shortcut_conflict(actions, id, chord, bindings).map(Into::into)
    } else {
        Some(format!("Press {} together with a key.", command_modifiers(mac)))
    }
}
/// The action a pressed chord runs: one whose saved shortcut it is, unless an application command or
/// another action has the same chord.
pub fn action_for_chord<'a>(
    actions: &'a [ProjectAction],
    chord: &str,
    bindings: &Bindings,
) -> Option<&'a ProjectAction> {
    actions.iter().find(|action| {
        !chord.is_empty()
            && action.shortcut.as_deref().is_some_and(|shortcut| canonical_chord(shortcut) == chord)
            && action_shortcut_conflict(actions, &action.id, chord, bindings).is_none()
    })
}
/// The dialog's sentence naming what runs a command, for a platform as `keys::platform_name` names it.
pub fn command_runner_note(platform: &str, shell: Option<&str>) -> String {
    match shell {
        _ if platform == "win32" => " PowerShell runs as your signed-in Windows user.".into(),
        Some(shell) if !shell.is_empty() => format!(" {shell} runs it as a login shell as your user."),
        _ => " Your login shell runs it as your user.".into(),
    }
}
/// The command editor's syntax hint for the platform that will run the command.
pub fn command_syntax_note(platform: &str) -> &'static str {
    if platform == "win32" {
        "Windows PowerShell syntax. Saving does not run this command."
    } else {
        "Syntax for your login shell, such as sh, bash or zsh. Saving does not run this command."
    }
}

/// A change to a project's settings; an absent field stays as it is, and a null icon removes it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ProjectChanges {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<ProjectMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "crate::model::present", skip_serializing_if = "Option::is_none")]
    pub icon: Option<Option<ProjectIcon>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actions: Option<Vec<ProjectAction>>,
}
/// Checks a text's length as the contract does; `at` is the field, as `["name"]`.
fn length(text: &str, max: usize, at: &str) -> Result<(), String> {
    let length = text.encode_utf16().count();
    if length == 0 {
        Err(format!("Expected a value with a length of at least 1\n  at {at}"))
    } else if length > max {
        Err(format!("Expected a value with a length of at most {max}\n  at {at}"))
    } else {
        Ok(())
    }
}
/// Whether text has something to show and no control characters.
fn clean(text: &str) -> bool {
    !text.trim().is_empty() && !text.contains(|c: char| c < ' ' || c == '\x7f')
}
fn check_icon_fields(icon: &ProjectIcon) -> Result<(), String> {
    let color = match icon {
        ProjectIcon::Lucide { name, color } => {
            if !PROJECT_ICON_NAMES.contains(&name.as_str()) {
                return Err(expected(&PROJECT_ICON_NAMES, "name"));
            }
            color
        }
        ProjectIcon::Monogram { text, color } => {
            length(text, 8, r#"["icon"]["text"]"#)?;
            color
        }
        ProjectIcon::Emoji { emoji } => return length(emoji, 32, r#"["icon"]["emoji"]"#),
        ProjectIcon::Image { data } => {
            length(data, 20_000, r#"["icon"]["data"]"#)?;
            let digits = data.strip_prefix(PNG_DATA).unwrap_or_default().trim_end_matches('=');
            let base64 = |b: u8| b.is_ascii_alphanumeric() || b == b'+' || b == b'/';
            return if !digits.is_empty() && digits.bytes().all(base64) {
                Ok(())
            } else {
                Err("Expected a string matching the RegExp ^data:image\\/png;base64,[A-Za-z0-9+/]+=*$\n  at [\"icon\"][\"data\"]".into())
            };
        }
    };
    if PROJECT_ICON_COLORS.contains(&color.as_str()) {
        Ok(())
    } else {
        Err(expected(&PROJECT_ICON_COLORS, "color"))
    }
}
fn expected(values: &[&str], field: &str) -> String {
    let values: Vec<String> = values.iter().map(|value| format!("{value:?}")).collect();
    format!("Expected {}\n  at [\"icon\"][{field:?}]", values.join(" | "))
}
const PNG_DATA: &str = "data:image/png;base64,";
/// Whether a data address holds a PNG of at most 128 by 128 pixels.
fn small_png(data: &str) -> bool {
    let Some(bytes) = data.strip_prefix(PNG_DATA).and_then(atob) else { return false };
    let dimension = |offset: usize| {
        let bytes = bytes.get(offset..offset + 4).and_then(|bytes| bytes.try_into().ok());
        bytes.is_some_and(|bytes| (1..=128).contains(&u32::from_be_bytes(bytes)))
    };
    bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        && bytes.get(12..16) == Some(b"IHDR")
        && dimension(16)
        && dimension(20)
}
/// Unicode's Extended_Pictographic code points.
const PICTOGRAPHIC: &str = "\
    a9 ae 203c 2049 2122 2139 2194-2199 21a9-21aa 231a-231b 2328 23cf 23e9-23f3 23f8-23fa 24c2 25aa-25ab \
    25b6 25c0 25fb-25fe 2600-2604 260e 2611 2614-2615 2618 261d 2620 2622-2623 2626 262a 262e-262f 2638-263a \
    2640 2642 2648-2653 265f-2660 2663 2665-2666 2668 267b 267e-267f 2692-2697 2699 269b-269c 26a0-26a1 26a7 \
    26aa-26ab 26b0-26b1 26bd-26be 26c4-26c5 26c8 26ce-26cf 26d1 26d3-26d4 26e9-26ea 26f0-26f5 26f7-26fa 26fd \
    2702 2705 2708-270d 270f 2712 2714 2716 271d 2721 2728 2733-2734 2744 2747 274c 274e 2753-2755 2757 \
    2763-2764 2795-2797 27a1 27b0 27bf 2934-2935 2b05-2b07 2b1b-2b1c 2b50 2b55 3030 303d 3297 3299 1f004 \
    1f02c-1f02f 1f094-1f09f 1f0af-1f0b0 1f0c0 1f0cf-1f0d0 1f0f6-1f0ff 1f170-1f171 1f17e-1f17f 1f18e \
    1f191-1f19a 1f1ae-1f1e5 1f201-1f20f 1f21a 1f22f 1f232-1f23a 1f23c-1f23f 1f249-1f25f 1f266-1f321 \
    1f324-1f393 1f396-1f397 1f399-1f39b 1f39e-1f3f0 1f3f3-1f3f5 1f3f7-1f3fa 1f400-1f4fd 1f4ff-1f53d \
    1f549-1f54e 1f550-1f567 1f56f-1f570 1f573-1f57a 1f587 1f58a-1f58d 1f590 1f595-1f596 1f5a4-1f5a5 1f5a8 \
    1f5b1-1f5b2 1f5bc 1f5c2-1f5c4 1f5d1-1f5d3 1f5dc-1f5de 1f5e1 1f5e3 1f5e8 1f5ef 1f5f3 1f5fa-1f64f \
    1f680-1f6c5 1f6cb-1f6d2 1f6d5-1f6e5 1f6e9 1f6eb-1f6f0 1f6f3-1f6ff 1f7da-1f7ff 1f80c-1f80f 1f848-1f84f \
    1f85a-1f85f 1f888-1f88f 1f8ae-1f8af 1f8bc-1f8bf 1f8c2-1f8cf 1f8d9-1f8ff 1f90c-1f93a 1f93c-1f945 \
    1f947-1f9ff 1fa58-1fa5f 1fa6e-1faff 1fc00-1fffd";
fn pictographic(char: char) -> bool {
    let code = |text| u32::from_str_radix(text, 16).unwrap_or(u32::MAX);
    PICTOGRAPHIC.split_whitespace().any(|range| {
        let (first, last) = range.split_once('-').unwrap_or((range, range));
        (code(first)..=code(last)).contains(&u32::from(char))
    })
}
fn valid_action_id(id: &str) -> bool {
    id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}
/// One or more modifiers and a letter, digit, `, / . -` or F1 to F12.
pub fn valid_action_shortcut(chord: &str) -> bool {
    known_modifiers(chord).is_some_and(|(held, key)| held > 0 && plain_key(key))
}
/// Checks a change before it is sent; the message is what the settings page shows. No action runs here.
pub fn validate_project_changes(value: &ProjectChanges) -> Result<(), String> {
    if let Some(name) = &value.name {
        length(name, 160, r#"["name"]"#)?;
    }
    if let Some(Some(icon)) = &value.icon {
        check_icon_fields(icon)?;
    }
    let actions = value.actions.as_deref().unwrap_or_default();
    for (index, action) in actions.iter().enumerate() {
        let at = |field: &str| format!("[\"actions\"][{index}][{field:?}]");
        length(&action.id, 100, &at("id"))?;
        if !valid_action_id(&action.id) {
            return Err(format!("Expected a string matching the RegExp ^[a-zA-Z0-9-]+$\n  at {}", at("id")));
        }
        length(&action.name, 80, &at("name"))?;
        length(&action.command, 4096, &at("command"))?;
        if let Some(shortcut) = &action.shortcut {
            length(shortcut, 80, &at("shortcut"))?;
        }
    }
    if actions.len() > 20 {
        return Err("Expected a value with a length of at most 20\n  at [\"actions\"]".into());
    }
    if *value == ProjectChanges::default() {
        return Err("Choose a project setting to change.".into());
    }
    if value.name.as_deref().is_some_and(|name| !clean(name)) {
        return Err("Enter a non-empty project name without control characters.".into());
    }
    match value.icon.iter().flatten().next() {
        Some(ProjectIcon::Monogram { text, .. }) if !clean(text) || text.chars().count() > 3 => {
            return Err("A monogram needs one to three characters.".into());
        }
        Some(ProjectIcon::Emoji { emoji }) if !clean(emoji) || !emoji.contains(pictographic) => {
            return Err("Choose a valid emoji.".into());
        }
        Some(ProjectIcon::Image { data }) if !small_png(data) => {
            return Err("Choose a small, valid PNG icon.".into());
        }
        _ => {}
    }
    let (mut ids, mut names, mut shortcuts) = (HashSet::new(), HashSet::new(), HashSet::new());
    for action in actions {
        let name = action.name.trim().to_lowercase();
        if !clean(&action.name)
            || action.command.trim().is_empty()
            || action.command.contains('\0')
            || !ids.insert(action.id.as_str())
            || !names.insert(name)
        {
            return Err("Actions need unique names/IDs and a non-empty command.".into());
        }
        if let Some(shortcut) = &action.shortcut
            && (!valid_action_shortcut(shortcut) || !shortcuts.insert(shortcut.as_str()))
        {
            return Err("Choose a valid, unique action shortcut.".into());
        }
    }
    Ok(())
}
/// Whether an action from the coordinator may be run or sent back: `model.rs` accepts any text, while
/// the contract bounds each field.
pub fn valid_action(action: &ProjectAction) -> bool {
    let fits = |text: &str, max: usize| length(text, max, "").is_ok();
    fits(&action.id, 100)
        && valid_action_id(&action.id)
        && fits(&action.name, 80)
        && fits(&action.command, 4096)
        && !action.command.contains('\0')
        && action.shortcut.as_deref().is_none_or(|shortcut| fits(shortcut, 80))
}
