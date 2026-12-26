//! The command palette's options (`palette-items.ts`).

use std::{borrow::Cow, collections::HashMap};

use serde::Serialize;

use crate::{
    appearance::{Theme, ThemeDefinition},
    keys::Command,
    model::{Finding, FindingKind, MonitoringSnapshot, Role, literals},
    settings::{SettingsPath, search_settings},
    text::{grouped, plural},
    view::{advisory_name, concerns_dependency, failed_target_count, unique_row_labels, workspace_label},
};

/// At most this many options, so a large workspace stays quick to search and to read.
pub const PALETTE_LIMIT: usize = 50;

literals!(ScanChoice { Pc = "pc", Projects = "projects", All = "all", Failed = "failed" });
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum PaletteAction {
    Go {
        /// "/", "/pc", "/projects", "/service", "/welcome", or a `SettingsPath`.
        to: &'static str,
        /// The settings row to scroll to.
        #[serde(skip_serializing_if = "Option::is_none")]
        hash: Option<String>,
    },
    Project {
        project_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        dependency_id: Option<String>,
    },
    Installation {
        installation_id: String,
    },
    Scan {
        target: ScanChoice,
        #[serde(skip_serializing_if = "Option::is_none")]
        project_id: Option<String>,
    },
    Cancel {
        scan_id: String,
    },
    Pause {
        paused: bool,
    },
    ThemeMode {
        theme: Theme,
    },
    ThemePalette {
        palette_id: String,
        label: String,
    },
    AddProject,
    Export,
}
literals!(
    /// The heading an option is listed under.
    PaletteGroup {
        Pages = "Pages", Actions = "Actions", Projects = "Projects", Packages = "Packages",
        GlobalTools = "Global tools", Advisories = "Advisories", Settings = "Settings",
        Appearance = "Appearance",
    }
);
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PaletteItem {
    pub id: String,
    pub group: PaletteGroup,
    pub label: String,
    pub detail: String,
    pub action: PaletteAction,
    /// The command whose shortcut shows beside the item.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<Command>,
}
fn item(
    group: PaletteGroup,
    id: impl Into<String>,
    label: impl Into<String>,
    detail: impl Into<String>,
    action: PaletteAction,
    command: Option<Command>,
) -> PaletteItem {
    PaletteItem { id: id.into(), group, label: label.into(), detail: detail.into(), action, command }
}

#[derive(Clone, Debug)]
struct IndexedEntry {
    item: PaletteItem,
    label_lower: String,
    text_lower: String,
}
/// A snapshot's projects, tools and direct dependencies, ready to search. Build it when the projects or
/// the inventory change, not on a scan-progress tick or a key press.
#[derive(Clone, Debug, Default)]
pub struct PaletteIndex {
    projects: Vec<IndexedEntry>,
    installations: Vec<IndexedEntry>,
    dependencies: Vec<IndexedEntry>,
}
impl PaletteIndex {
    pub fn new(snapshot: &MonitoringSnapshot) -> Self {
        let entry = |item: PaletteItem| IndexedEntry {
            label_lower: item.label.to_lowercase(),
            text_lower: format!("{} {}", item.label, item.detail).to_lowercase(),
            item,
        };
        // Folders can share a name (two checkouts of one repository); the options number the ones that do.
        let names: HashMap<String, String> = unique_row_labels(
            &snapshot.projects,
            |project| project.name.clone(),
            |project| project.id.clone(),
        );
        let mut index = Self::default();
        for project in &snapshot.projects {
            let name = names.get(&project.id).unwrap_or(&project.name);
            index.projects.push(entry(item(
                PaletteGroup::Projects,
                format!("project:{}", project.id),
                name,
                "Project",
                PaletteAction::Project { project_id: project.id.clone(), dependency_id: None },
                None,
            )));
            for dependency in project.dependencies.iter().filter(|d| d.role != Role::Transitive) {
                let version = dependency.resolved.as_deref().or(dependency.requested.as_deref());
                index.dependencies.push(entry(item(
                    PaletteGroup::Packages,
                    format!("dependency:{}:{}", project.id, dependency.id),
                    &dependency.name,
                    format!(
                        "{} · {name} ({})",
                        version.unwrap_or("Unresolved"),
                        workspace_label(&dependency.importer)
                    ),
                    PaletteAction::Project {
                        project_id: project.id.clone(),
                        dependency_id: Some(dependency.id.clone()),
                    },
                    None,
                )));
            }
        }
        for tool in &snapshot.inventory.installations {
            index.installations.push(entry(item(
                PaletteGroup::GlobalTools,
                format!("installation:{}", tool.id),
                &tool.name,
                format!("{} · This PC · {}", tool.version, tool.source),
                PaletteAction::Installation { installation_id: tool.id.clone() },
                None,
            )));
        }
        index
    }
}

/// The palette's options: pages, settings rows, projects, direct dependencies and global tools (each
/// opens its evidence), advisories by ID (each opens the package it affects), appearance switches, and
/// actions while connected. An empty query lists pages and actions. Labels that start with the query come
/// first and bring their group with them. `desktop` adds settings rows only the desktop app has.
pub fn palette_items(
    workspace: Option<(&MonitoringSnapshot, &PaletteIndex)>,
    query: &str,
    connected: bool,
    desktop: bool,
    themes: &[ThemeDefinition],
) -> Vec<PaletteItem> {
    let text = query.trim().to_lowercase();
    let words: Vec<&str> = text.split_whitespace().collect();
    let matches = |item: &PaletteItem| {
        let text = format!("{} {}", item.label, item.detail).to_lowercase();
        words.iter().all(|word| text.contains(word))
    };
    let mut items: Vec<Cow<'_, PaletteItem>> = Vec::new();
    let mut offer = |item: PaletteItem| {
        if matches(&item) {
            items.push(Cow::Owned(item));
        }
    };
    for (to, label, command) in [
        ("/", "Needs attention", Command::Attention),
        ("/pc", "This PC", Command::Pc),
        ("/projects", "Projects", Command::Projects),
        ("/service", "Background service", Command::Service),
    ] {
        let action = PaletteAction::Go { to, hash: None };
        offer(item(PaletteGroup::Pages, format!("page:{to}"), label, "Page", action, Some(command)));
    }
    if !words.is_empty() {
        // The settings search matched these already, by words their label and detail may not hold.
        items.extend(search_settings(query, desktop).into_iter().map(|setting| {
            let detail = match setting.target {
                None => "Settings".into(),
                Some(_) => format!("Settings › {}", setting.path.section().label),
            };
            let general = setting.path == SettingsPath::General && setting.target.is_none();
            let action = PaletteAction::Go { to: setting.path.as_str(), hash: setting.target };
            let command = general.then_some(Command::Settings);
            let id = format!("setting:{}", setting.id);
            Cow::Owned(item(PaletteGroup::Settings, id, setting.label, detail, action, command))
        }));
        let mut offer = |item: PaletteItem| {
            if matches(&item) {
                items.push(Cow::Owned(item));
            }
        };
        for (theme, label, detail) in [
            (Theme::System, "Theme: System", "Appearance · Follow OS light/dark mode"),
            (Theme::Light, "Theme: Light", "Appearance · Switch to light mode"),
            (Theme::Dark, "Theme: Dark", "Appearance · Switch to dark mode"),
        ] {
            let id = format!("theme-mode:{}", theme.as_str());
            offer(item(
                PaletteGroup::Appearance,
                id,
                label,
                detail,
                PaletteAction::ThemeMode { theme },
                None,
            ));
        }
        let welcome = PaletteAction::Go { to: "/welcome", hash: None };
        let detail = "Page · Quick start setup";
        offer(item(PaletteGroup::Pages, "page:/welcome", "Welcome checklist", detail, welcome, None));
        for theme in themes {
            offer(item(
                PaletteGroup::Appearance,
                format!("theme-palette:{}", theme.id),
                format!("Palette: {}", theme.label),
                "Appearance · Color theme",
                PaletteAction::ThemePalette { palette_id: theme.id.clone(), label: theme.label.clone() },
                None,
            ));
        }
        if let Some((_, index)) = workspace {
            let found = |entry: &&IndexedEntry| words.iter().all(|word| entry.text_lower.contains(word));
            // A package matches by its own name too, so a project's name does not list every package in it.
            let named = |entry: &&IndexedEntry| words.iter().any(|word| entry.label_lower.contains(word));
            let packages = index.installations.iter().chain(&index.dependencies);
            let entries = index
                .projects
                .iter()
                .filter(found)
                .chain(packages.filter(|entry| found(entry) && named(entry)));
            items.extend(entries.map(|entry| Cow::Borrowed(&entry.item)));
        }
    }
    if let Some((snapshot, index)) = workspace.filter(|_| connected) {
        let mut offer = |id: String, label: String, action, command| {
            let item = item(PaletteGroup::Actions, format!("action:{id}"), label, "Action", action, command);
            if matches(&item) {
                items.push(Cow::Owned(item));
            }
        };
        let scan = |target| PaletteAction::Scan { target, project_id: None };
        // The Scan now buttons for the PC and for all sources are off on an older background host.
        if snapshot.inventory.collector.as_deref() == Some("npm-bun-global-v1") {
            offer("scan-pc".into(), "Scan this PC".into(), scan(ScanChoice::Pc), None);
            offer("scan-all".into(), "Scan all sources".into(), scan(ScanChoice::All), Some(Command::Scan));
        }
        let failed = failed_target_count(snapshot);
        if failed > 0 {
            let label = format!("Retry failed checks ({failed})");
            offer("retry".into(), label, scan(ScanChoice::Failed), None);
        }
        let active = snapshot.scan_progress.as_ref().and_then(|progress| progress.active.as_ref());
        if let Some(active) = active.filter(|active| active.writing != Some(true)) {
            let action = PaletteAction::Cancel { scan_id: active.scan_id.clone() };
            // The id names the scan, so a highlight cannot move to another scan's Cancel.
            let id = format!("cancel:{}", active.scan_id);
            offer(id, format!("Cancel scan: {}", active.target_label), action, None);
        }
        let paused = snapshot.settings.paused;
        let label = if paused { "Resume scheduled scans" } else { "Pause scheduled scans" };
        offer("pause".into(), label.into(), PaletteAction::Pause { paused: !paused }, Some(Command::Pause));
        offer("add-project".into(), "Add project".into(), PaletteAction::AddProject, None);
        offer("export".into(), "Export findings".into(), PaletteAction::Export, None);
        // One scan per project only for a query, so the empty palette stays short.
        if !words.is_empty() {
            for (project, entry) in snapshot.projects.iter().zip(&index.projects) {
                let action = PaletteAction::Scan {
                    target: ScanChoice::Projects,
                    project_id: Some(project.id.clone()),
                };
                offer(format!("scan:{}", project.id), format!("Scan {}", entry.item.label), action, None);
            }
        }
    }
    if let Some((snapshot, index)) = workspace {
        // By ID only: a package's name lists the package, not each of its advisories. Nearly every ID holds
        // any one letter, so a word needs three.
        let parts: Vec<_> = words.iter().filter(|word| word.encode_utf16().count() > 2).collect();
        let found = snapshot.findings.iter().filter_map(|finding| {
            let url = finding.advisory_url.as_deref().filter(|url| !url.is_empty())?;
            let id = advisory_name(url);
            let named = parts.iter().any(|word| id.to_lowercase().contains(**word));
            (finding.kind == FindingKind::Advisory && named).then_some((id, finding))
        });
        for (id, finding) in found.take(PALETTE_LIMIT) {
            let copy =
                format!("{} {}", finding.name, finding.installed_version.as_deref().unwrap_or_default());
            let place = snapshot.projects.iter().position(|project| project.id == finding.subject_id);
            let place = place.and_then(|place| index.projects.get(place));
            let place = place.map_or("This PC", |entry| &entry.item.label);
            let item = item(
                PaletteGroup::Advisories,
                format!("advisory:{}", finding.id),
                id,
                format!("{} · {place}", copy.trim()),
                advisory_action(snapshot, finding),
                None,
            );
            if matches(&item) {
                items.push(Cow::Owned(item));
            }
        }
    }
    items.sort_by_key(|item| !item.label.to_lowercase().starts_with(&text));
    items.truncate(PALETTE_LIMIT);
    // A group sits where its best option does, and keeps its options together.
    let groups = grouped(items, |item| item.group);
    groups.into_iter().flat_map(|(_, items)| items).map(Cow::into_owned).collect()
}
/// Opens the package an advisory affects, or the project when its package is no longer listed.
fn advisory_action(snapshot: &MonitoringSnapshot, finding: &Finding) -> PaletteAction {
    if let Some(project) = snapshot.projects.iter().find(|project| project.id == finding.subject_id) {
        let dependency = project.dependencies.iter().find(|item| concerns_dependency(finding, item));
        return PaletteAction::Project {
            project_id: project.id.clone(),
            dependency_id: dependency.map(|item| item.id.clone()),
        };
    }
    let tool = snapshot.inventory.installations.iter().find(|item| {
        Some(item.package_id.as_ref().unwrap_or(&item.name)) == finding.package_name.as_ref()
            && Some(&item.version) == finding.installed_version.as_ref()
    });
    match tool {
        Some(tool) => PaletteAction::Installation { installation_id: tool.id.clone() },
        None => PaletteAction::Go { to: "/pc", hash: None },
    }
}

/// What a key does in the palette input.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PaletteKey {
    Active(usize),
    Choose(usize),
}
/// Keys during IME composition belong to the composition, and Enter waits while `stale` (the list still
/// shows an earlier query), so it never runs an option the owner cannot see. `key` is "ArrowDown",
/// "ArrowUp" or "Enter".
pub fn palette_key(
    key: &str,
    composing: bool,
    active: usize,
    count: usize,
    stale: bool,
) -> Option<PaletteKey> {
    if composing || count == 0 {
        return None;
    }
    match key {
        "ArrowDown" => Some(PaletteKey::Active((active + 1) % count)),
        "ArrowUp" => Some(PaletteKey::Active((active + count - 1) % count)),
        "Enter" if !stale => Some(PaletteKey::Choose(active.min(count - 1))),
        _ => None,
    }
}
/// The row of the option the owner moved to, found by identity so a refreshed list never moves the
/// highlight onto another option.
pub fn active_index(items: &[PaletteItem], id: Option<&str>) -> usize {
    items.iter().position(|item| Some(item.id.as_str()) == id).unwrap_or(0)
}
/// The line under the options, read aloud as the list changes.
pub fn results_notice(count: usize) -> String {
    match count {
        0 => "No matching pages, settings, projects, packages, advisories, or actions".into(),
        _ => plural(count, "result"),
    }
}
