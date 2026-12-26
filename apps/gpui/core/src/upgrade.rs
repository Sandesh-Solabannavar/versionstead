//! Commands for the owner to copy and run, and what Update all would run. Every value that reaches a
//! command is validated here, because it came from a lockfile.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::{
    model::{
        BatchStatus, CheckStatus, Dependency, DependencyOrigin, Finding, GlobalToolUpdateBatch,
        InstallOrigin, Installation, Manager, MonitoringSnapshot, PackageManager, Project, Role, RunStatus,
        UpdateStatus, literals,
    },
    release::{
        ReleaseAgeKind, UpdateWarning, UpdateWarningKind, release_age, update_warnings, young_dependencies,
    },
    text::{compare, grouped},
    versions::{UpdateKind, parse_semver, update_kind, version_at_least},
    view::{held_dependencies, installation_update, rule_label},
};

/// Mirrors the coordinator's package-name check (apps/server/src/adapters/projects.ts).
fn valid_name(name: &str) -> bool {
    let part = |part: &str| {
        part.starts_with(|c: char| c.is_ascii_alphanumeric())
            && part.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    name.len() <= 214
        && match name.strip_prefix('@') {
            Some(scoped) => scoped.split_once('/').is_some_and(|(scope, name)| part(scope) && part(name)),
            None => part(name),
        }
}
pub fn npm_package_url(name: &str) -> Option<String> {
    valid_name(name).then(|| format!("https://www.npmjs.com/package/{name}"))
}

/// A workspace path as one shell word: bare when plain, double-quoted when it needs it. Quoting is no
/// defence for characters such as `&`, which cmd.exe and PowerShell re-parse, so those yield no command.
// ponytail: std's alphabetic also admits combining vowel signs, which \p{L} rejects; they are inert in
// every shell. Add Unicode general categories if such a path must match the web app's refusal.
fn shell_path(importer: &str, prefix: &str) -> Option<String> {
    // Not a workspace: an option, or a path with a blank segment (an absolute path has one) or a segment
    // ending in a dot (that covers ".."; pnpm also reads a trailing "..." as "and its dependencies").
    if importer.starts_with('-')
        || importer.split('/').any(|segment| segment.trim().is_empty() || segment.ends_with('.'))
    {
        return None;
    }
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '-');
    let quotable = |c: char| plain(c) || c.is_alphanumeric() || matches!(c, ' ' | '@' | '+' | '~');
    if importer.chars().all(plain) {
        Some(format!("{prefix}{importer}"))
    } else if importer.chars().all(quotable) {
        Some(format!("\"{prefix}{importer}\""))
    } else {
        None
    }
}

/// `name@version` for a registry dependency at an exact version, or `None` when no command is safe:
/// aliases, workspace/git/local/unknown sources, transitive dependencies, an invalid name or version.
fn upgrade_spec(dependency: &Dependency, version: Option<&str>) -> Option<String> {
    let safe = dependency.origin == DependencyOrigin::Registry
        && dependency.role != Role::Transitive
        && dependency.name == dependency.package_name
        && !dependency.requested.as_deref().is_some_and(|requested| requested.starts_with("npm:"))
        && valid_name(&dependency.package_name)
        && parse_semver(version).is_some();
    version.filter(|_| safe).map(|version| format!("{}@{version}", dependency.package_name))
}

/// One command adding exact specs to one workspace with one dependency role.
fn add_command(project: &Project, importer: &str, role: Role, specs: &[String]) -> Option<String> {
    let manager = project.package_manager;
    let flag = match (manager, role) {
        (PackageManager::Unknown, _) | (_, Role::Transitive) => return None,
        (_, Role::Production) => "",
        (PackageManager::Npm, Role::Development) => "--save-dev",
        (PackageManager::Npm, Role::Optional) => "--save-optional",
        (PackageManager::Pnpm, Role::Development) => "-D",
        (PackageManager::Pnpm, Role::Optional) => "-O",
        (PackageManager::Bun, Role::Development) => "--dev",
        (PackageManager::Bun, Role::Optional) => "--optional",
    };
    if specs.is_empty() {
        return None;
    }
    let specs = specs.join(" ");
    let root = importer == ".";
    let prefix = if manager == PackageManager::Pnpm { "./" } else { "" };
    let path = if root { String::new() } else { shell_path(importer, prefix)? };
    let words = match manager {
        PackageManager::Pnpm if root => {
            // pnpm refuses to add to a workspace root without -w. Evidence from a coordinator before
            // pnpmWorkspace knows a workspace only from its packages' dependency records.
            let workspace = project.pnpm_workspace == Some(true)
                || project
                    .dependencies
                    .iter()
                    .any(|item| item.role != Role::Transitive && item.importer != ".");
            ["pnpm add", &specs, flag, if workspace { "-w" } else { "" }].map(str::to_owned)
        }
        PackageManager::Pnpm => [format!("pnpm --filter {path} add"), specs, flag.into(), String::new()],
        PackageManager::Npm => [
            "npm install".into(),
            specs,
            flag.into(),
            if root { path } else { format!("--workspace {path}") },
        ],
        _ => ["bun add".into(), specs, flag.into(), if root { path } else { format!("--cwd {path}") }],
    };
    let words: Vec<_> = words.into_iter().filter(|word| !word.is_empty()).collect();
    Some(words.join(" "))
}

/// The command that adds a registry dependency at an exact version, or `None` when none is safe.
pub fn dependency_upgrade_command(
    project: &Project,
    dependency: &Dependency,
    version: Option<&str>,
) -> Option<String> {
    let spec = upgrade_spec(dependency, version)?;
    add_command(project, &dependency.importer, dependency.role, &[spec])
}

/// The command that shows which packages bring a dependency in. Read-only: it prints the installed tree.
/// `bun why` needs Bun 1.2.19 or newer.
pub fn dependency_why_command(project: &Project, package_name: Option<&str>) -> Option<String> {
    let name = package_name.filter(|name| valid_name(name))?;
    match project.package_manager {
        PackageManager::Npm => Some(format!("npm explain {name}")),
        PackageManager::Pnpm => Some(format!("pnpm why -r {name}")),
        PackageManager::Bun => Some(format!("bun why {name}")),
        PackageManager::Unknown => None,
    }
}

literals!(UpgradeScope { Compatible = "compatible", Major = "major" });

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ProjectUpgradeCommand {
    #[serde(rename = "where")]
    pub place: String,
    pub role: Role,
    pub command: String,
    pub packages: usize,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUpgradePlan {
    pub commands: Vec<ProjectUpgradeCommand>,
    /// Packages with a candidate but no safe command: aliases, other sources, unquotable workspaces.
    pub unsupported: usize,
    /// Packages a snooze or ignore rule hides.
    pub held: usize,
    /// Packages whose release is younger than the release cooldown.
    pub too_new: usize,
    /// Direct registry packages whose version lookup did not finish, which is not "up to date".
    pub unchecked: usize,
}

/// One command per workspace and dependency type for every direct registry dependency with a checked
/// candidate: compatible updates only, or the latest release when majors are included. What a command
/// leaves out is counted instead. `young` maps a dependency id to the release whose age is known.
pub fn project_upgrade_commands(
    project: &Project,
    scope: UpgradeScope,
    held: &HashSet<String>,
    young: &HashMap<String, String>,
) -> ProjectUpgradePlan {
    let mut plan = ProjectUpgradePlan::default();
    let mut specs = Vec::new();
    for dependency in &project.dependencies {
        if dependency.role == Role::Transitive {
            continue;
        }
        if dependency.version_status != Some(CheckStatus::Checked) {
            plan.unchecked += usize::from(dependency.origin == DependencyOrigin::Registry);
            continue;
        }
        let (available, latest) =
            (dependency.available_version.as_deref(), dependency.latest_version.as_deref());
        let version = match scope {
            // The greater of the two, or whichever exists.
            UpgradeScope::Major if latest.is_some() && available.is_some() => {
                if version_at_least(latest, available) { latest } else { available }
            }
            UpgradeScope::Major => latest.or(available),
            UpgradeScope::Compatible => available.filter(|_| {
                update_kind(dependency.resolved.as_deref(), available) != Some(UpdateKind::Major)
            }),
        };
        let Some(version) = version else { continue };
        if held.contains(&dependency.id) {
            plan.held += 1;
        } else if young.get(&dependency.id).is_some_and(|young| young == version) {
            plan.too_new += 1;
        } else if let Some(spec) = upgrade_spec(dependency, Some(version)) {
            specs.push((dependency.importer.as_str(), dependency.role, spec));
        } else {
            plan.unsupported += 1;
        }
    }
    let mut groups = grouped(specs, |(importer, role, _)| (*importer, *role));
    groups.sort_by(|((a, a_role), _), ((b, b_role), _)| {
        // The root first; roles in the order they are declared.
        (*a != ".").cmp(&(*b != ".")).then_with(|| compare(a, b)).then_with(|| a_role.cmp(b_role))
    });
    for ((importer, role), group) in groups {
        let mut specs: Vec<_> = group.into_iter().map(|(.., spec)| spec).collect();
        specs.sort();
        specs.dedup();
        let Some(command) = add_command(project, importer, role, &specs) else {
            plan.unsupported += specs.len();
            continue;
        };
        let kind = match role {
            Role::Development => "devDependencies",
            Role::Optional => "optionalDependencies",
            _ => "dependencies",
        };
        plan.commands.push(ProjectUpgradeCommand {
            place: format!("{} · {kind}", crate::view::workspace_label(importer)),
            role,
            command,
            packages: specs.len(),
        });
    }
    plan
}

/// What the Upgrade commands dialog offers, without what the owner snoozed or ignored and without
/// releases inside the cooldown.
pub fn project_upgrade_plan(
    project: &Project,
    findings: &[Finding],
    major: bool,
    cooldown_days: u32,
    now: i64,
) -> ProjectUpgradePlan {
    project_upgrade_commands(
        project,
        if major { UpgradeScope::Major } else { UpgradeScope::Compatible },
        &held_dependencies(project, findings),
        &young_dependencies(project, findings, cooldown_days, now),
    )
}
/// What Copy all puts on the clipboard: one command per line, in the order shown.
pub fn copy_all_text(plan: &ProjectUpgradePlan) -> String {
    plan.commands.iter().map(|item| item.command.as_str()).collect::<Vec<_>>().join("\n")
}
/// What the Upgrade commands dialog says when it has no command. It never reads as "no updates" while a
/// package could not be checked.
pub fn upgrade_empty_text(unchecked: usize, major: bool) -> &'static str {
    match (unchecked > 0, major) {
        (true, _) => "No checked package has a command to copy.",
        (_, true) => "No update to copy.",
        _ => "No compatible update to copy.",
    }
}

/// The command that installs a global registry package at an exact version, or a vendor CLI's own or the
/// system's update command.
pub fn global_upgrade_command(installation: &Installation, version: Option<&str>) -> Option<String> {
    let available = installation.update_status == UpdateStatus::Available;
    // A proven vendor install updates itself; its command takes no version, so none is validated.
    if let Some(vendor) = installation.vendor {
        return (available && installation.origin.is_none()).then(|| vendor.command().into());
    }
    if let Some(system) = &installation.system {
        return available.then(|| system.updater.command().into());
    }
    let name = &installation.name;
    // A package identity that differs from the installed name is an alias.
    let alias = installation.package_id.as_ref().is_some_and(|id| id != name);
    if installation.origin != Some(InstallOrigin::Registry) || alias || !valid_name(name) {
        return None;
    }
    let version = version.filter(|version| parse_semver(Some(version)).is_some())?;
    Some(match installation.manager? {
        Manager::Npm => format!("npm install --global {name}@{version}"),
        Manager::Bun => format!("bun add --global {name}@{version}"),
    })
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAllEntry {
    pub item: Installation,
    /// How far the update moves; Major is called out in the confirmation.
    pub kind: Option<UpdateKind>,
    /// Update now's reasons to ask first.
    pub warnings: Vec<UpdateWarning>,
    /// Younger than the release cooldown: left out unless the owner ticks it.
    pub too_new: bool,
    /// No known release time while the cooldown is on: listed on its own and still included.
    pub age_unknown: bool,
    /// How the owner's snooze or ignore rule reads: left out unless the owner ticks it.
    pub held: Option<String>,
}

/// The global tools Update all can run: the runner's own test, so the confirmation never lists a package
/// the runner would refuse.
pub fn updatable_installations(installations: &[Installation]) -> Vec<Installation> {
    let some = |value: &Option<String>| value.as_ref().is_some_and(|value| !value.is_empty());
    installations
        .iter()
        .filter(|item| {
            item.update_status == UpdateStatus::Available
                && item.origin == Some(InstallOrigin::Registry)
                && item.manager.is_some()
                && some(&item.root_id)
                && some(&item.package_id)
                && some(&item.available_version)
        })
        .cloned()
        .collect()
}

/// Every global tool Update all can run, by name, with what to ask the owner about each.
pub fn update_all_entries(snapshot: &MonitoringSnapshot, now: i64) -> Vec<UpdateAllEntry> {
    let cooldown_days = snapshot.settings.release_cooldown_days.unwrap_or(3);
    let mut entries: Vec<_> = updatable_installations(&snapshot.inventory.installations)
        .into_iter()
        .map(|item| {
            let update = installation_update(&snapshot.findings, &snapshot.device.id, &item);
            let warnings = update_warnings(update, cooldown_days, now);
            let published = update.and_then(|update| update.published_at.as_deref());
            let held = update.and_then(|update| update.rule_id.as_ref()).map(|id| {
                let rule = snapshot.finding_rules.iter().flatten().find(|rule| rule.id == *id);
                rule.map_or_else(|| "Snoozed or ignored".into(), |rule| rule_label(rule, now))
            });
            UpdateAllEntry {
                kind: update_kind(Some(&item.version), item.available_version.as_deref()),
                too_new: warnings.iter().any(|warning| warning.kind == UpdateWarningKind::TooNew),
                age_unknown: release_age(published, cooldown_days, now)
                    .is_some_and(|age| age.kind == ReleaseAgeKind::Unknown),
                warnings,
                held,
                item,
            }
        })
        .collect();
    entries.sort_by(|a, b| {
        let manager = |entry: &UpdateAllEntry| entry.item.manager.map_or("", Manager::as_str);
        compare(&a.item.name, &b.item.name).then_with(|| manager(a).cmp(manager(b)))
    });
    entries
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct UpdateAllGroup {
    pub title: &'static str,
    pub hint: Option<&'static str>,
    pub items: Vec<UpdateAllEntry>,
}
const GROUP_HEADINGS: [(&str, Option<&str>); 4] = [
    ("Updates", None),
    (
        "Release age unknown",
        Some(
            "No release time is known for these versions. They are included; untick any you want to wait for.",
        ),
    ),
    ("Released within the cooldown", Some("Left out unless you tick them.")),
    (
        "Snoozed or ignored",
        Some("You snoozed or ignored these updates. They are left out unless you tick them."),
    ),
];
/// The confirmation's headings with the packages under each. A package appears once, under the first
/// reason that applies: held by the owner, then younger than the cooldown, then of unknown age.
pub fn update_all_groups(entries: &[UpdateAllEntry]) -> Vec<UpdateAllGroup> {
    let heading = |entry: &UpdateAllEntry| match entry {
        UpdateAllEntry { held: Some(_), .. } => 3,
        UpdateAllEntry { too_new: true, .. } => 2,
        UpdateAllEntry { age_unknown: true, .. } => 1,
        _ => 0,
    };
    GROUP_HEADINGS
        .into_iter()
        .enumerate()
        .map(|(index, (title, hint))| UpdateAllGroup {
            title,
            hint,
            items: entries.iter().filter(|entry| heading(entry) == index).cloned().collect(),
        })
        .filter(|group| !group.items.is_empty())
        .collect()
}
/// The packages ticked when the confirmation opens: all but young releases and updates the owner holds.
pub fn initial_selection(entries: &[UpdateAllEntry]) -> HashSet<String> {
    entries
        .iter()
        .filter(|entry| !entry.too_new && entry.held.is_none())
        .map(|entry| entry.item.id.clone())
        .collect()
}

/// One line for the progress panel: how far Update all is, or how it ended. Counts come from the items,
/// never from `stopped`.
pub fn batch_summary(batch: &GlobalToolUpdateBatch) -> String {
    let count = |status| batch.items.iter().filter(|item| item.status == status).count();
    let [succeeded, failed, skipped] =
        [RunStatus::Succeeded, RunStatus::Failed, RunStatus::Skipped].map(count);
    let doing = match batch.status {
        BatchStatus::Finished => {
            let end = if batch.stopped { "stopped" } else { "finished" };
            return format!("Update all {end}: {succeeded} updated, {failed} failed, {skipped} not started.");
        }
        BatchStatus::Stopping => "Stopping after the current package",
        BatchStatus::Running => "Updating",
    };
    format!("{doing}: {} of {} done", succeeded + failed + skipped, batch.items.len())
}
