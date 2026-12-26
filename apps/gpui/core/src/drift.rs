//! Packages in use at more than one version.

use std::{cmp::Ordering, sync::Arc};

use serde::Serialize;

use crate::{
    model::{
        Dependency, DependencyOrigin, InstallOrigin, Installation, Manager, MonitoringSnapshot, Project,
        Role, ScanEvidence, literals,
    },
    text::{compare, grouped},
    upgrade::{dependency_upgrade_command, global_upgrade_command},
    versions::{compare_semver, parse_semver, version_at_least},
    view::{findings_retained, workspace_label},
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriftUsage {
    pub subject_id: String,
    pub subject_label: String,
    /// Where the copy lives: a workspace ("root", "packages/app"), or the global manager ("npm", "Bun").
    #[serde(rename = "where")]
    pub place: String,
    /// The name it is installed under; an alias differs from its package.
    pub name: String,
    pub version: String,
    /// Older than the row's target. A copy at or newer than the target (a prerelease can be) is not behind.
    pub behind: bool,
    /// Moves this copy to the row's target; `None` unless it is behind and a safe command exists.
    pub command: Option<String>,
}
literals!(
    /// `Global` rows hold only This PC's tool installations, so their commands are built from PC results;
    /// `Projects` rows hold only project dependencies.
    DriftScope { Global = "global", Projects = "projects" }
);
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriftRow {
    pub key: String,
    pub package_name: String,
    pub scope: DriftScope,
    /// The newest stable version in use, or the newest prerelease only when no stable version is. A
    /// prerelease newer than a stable target is left as it is.
    pub target: String,
    /// Distinct versions in use, newest first; a prerelease counts.
    pub versions: Vec<String>,
    pub usages: Vec<DriftUsage>,
}

/// Newest first; versions that differ only in build metadata are told apart by their text, so the order
/// never depends on which copy came first in the snapshot.
// ponytail: such copies still count as separate versions; strip build metadata if that ever shows up in
// real evidence.
fn newest_first(a: &str, b: &str) -> Ordering {
    parse_semver(Some(b))
        .zip(parse_semver(Some(a)))
        .map_or(Ordering::Equal, |(b, a)| compare_semver(&b, &a))
        .then_with(|| compare(a, b))
}
/// Projects can share a display name, so ties fall back to the project id and then the version.
fn by_place(a: &DriftUsage, b: &DriftUsage) -> Ordering {
    compare(&a.subject_label, &b.subject_label)
        .then_with(|| compare(&a.place, &b.place))
        .then_with(|| compare(&a.name, &b.name))
        .then_with(|| compare(&a.subject_id, &b.subject_id))
        .then_with(|| newest_first(&a.version, &b.version))
        .then_with(|| {
            compare(a.command.as_deref().unwrap_or_default(), b.command.as_deref().unwrap_or_default())
        })
}

/// The copies that need a change first, each group in place order.
pub fn behind_first(usages: &[DriftUsage]) -> Vec<DriftUsage> {
    let (behind, rest): (Vec<_>, Vec<_>) = usages.iter().cloned().partition(|usage| usage.behind);
    [behind, rest].concat()
}

literals!(UsageAction { Unchanged = "unchanged", None = "none", Held = "held", Copy = "copy" });
/// What the sheet offers for one copy: nothing when it needs no change, the reason when it has no command,
/// or its command. This PC's commands wait while `hold` says its update results cannot be used.
pub fn usage_action(scope: DriftScope, usage: &DriftUsage, hold: Option<&str>) -> UsageAction {
    match (usage.behind, usage.command.as_deref()) {
        (false, _) => UsageAction::Unchanged,
        (_, None | Some("")) => UsageAction::None,
        _ if scope == DriftScope::Global && hold.is_some() => UsageAction::Held,
        _ => UsageAction::Copy,
    }
}

/// A row for one package, or `None` while every copy is at the same version. `usage` builds a copy's entry
/// from the target it should move to, which is `None` for a copy that is not behind.
fn row<T>(
    scope: DriftScope,
    package_name: &str,
    copies: &[T],
    version: impl Fn(&T) -> &str,
    usage: impl Fn(&T, Option<&str>) -> DriftUsage,
) -> Option<DriftRow> {
    let mut versions: Vec<_> = copies.iter().map(&version).collect();
    versions.sort_by(|a, b| newest_first(a, b).then_with(|| a.cmp(b)));
    versions.dedup();
    if versions.len() < 2 {
        return None;
    }
    // Stable first, so no copy is ever moved onto a prerelease while a stable version is in use.
    let stable = |item: &&&str| parse_semver(Some(item)).is_some_and(|version| version.pre.is_empty());
    let target = *versions.iter().find(stable).or(versions.first())?;
    let mut usages: Vec<_> = copies
        .iter()
        .map(|copy| usage(copy, (!version_at_least(Some(version(copy)), Some(target))).then_some(target)))
        .collect();
    usages.sort_by(by_place);
    Some(DriftRow {
        key: format!("{}:{package_name}", scope.as_str()),
        package_name: package_name.into(),
        scope,
        target: target.into(),
        versions: versions.into_iter().map(str::to_owned).collect(),
        usages,
    })
}

/// Every direct registry dependency that can be compared, by package.
type ProjectCopies<'a> = Vec<(&'a str, Vec<(&'a Arc<Project>, &'a Dependency, &'a str)>)>;
fn project_copies(snapshot: &MonitoringSnapshot) -> ProjectCopies<'_> {
    let uses = snapshot.projects.iter().flat_map(|project| {
        project
            .dependencies
            .iter()
            .filter(|item| item.origin == DependencyOrigin::Registry && item.role != Role::Transitive)
            .filter_map(move |item| {
                let version = item.resolved.as_deref()?;
                parse_semver(Some(version)).map(|_| (project, item, version))
            })
    });
    grouped(uses, |(_, item, _)| item.package_name.as_str())
}
/// Every managed global tool that can be compared, by package.
fn tool_copies(snapshot: &MonitoringSnapshot) -> Vec<(&str, Vec<&Installation>)> {
    let tools = snapshot.inventory.installations.iter().filter(|item| {
        item.origin == Some(InstallOrigin::Registry)
            && item.manager.is_some()
            && parse_semver(Some(&item.version)).is_some()
    });
    grouped(tools, |item| item.package_id.as_deref().unwrap_or(&item.name))
}

/// What a drift result rests on, so "none" is never said of nothing.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct DriftCoverage {
    /// How many packages had more than one copy to compare.
    pub compared: usize,
    /// Targets with no evidence at all.
    pub unchecked: Vec<String>,
    /// Targets with only earlier evidence.
    pub earlier: Vec<String>,
}
pub fn drift_coverage(snapshot: &MonitoringSnapshot) -> DriftCoverage {
    let targets = snapshot.projects.iter().map(|project| (project.name.as_str(), &project.evidence));
    let targets: Vec<_> = targets.chain([("This PC", &snapshot.inventory.evidence)]).collect();
    let named = |matches: fn(&ScanEvidence) -> bool| {
        let targets = targets.iter().filter(|(_, evidence)| matches(evidence));
        targets.map(|(name, _)| (*name).to_owned()).collect()
    };
    DriftCoverage {
        compared: project_copies(snapshot).iter().filter(|(_, copies)| copies.len() > 1).count()
            + tool_copies(snapshot).iter().filter(|(_, copies)| copies.len() > 1).count(),
        unchecked: named(|evidence| evidence.last_success.is_none()),
        earlier: named(|evidence| evidence.last_success.is_some() && findings_retained(evidence.status)),
    }
}

/// Direct registry dependencies across the selected projects and their workspaces, and npm and Bun copies
/// of the same global tool. Only SemVer versions from collected evidence are compared.
pub fn version_drift(snapshot: &MonitoringSnapshot) -> Vec<DriftRow> {
    let projects = project_copies(snapshot);
    let projects = projects.into_iter().filter_map(|(name, copies)| {
        row(
            DriftScope::Projects,
            name,
            &copies,
            |(.., version)| version,
            |(project, item, version), target| DriftUsage {
                subject_id: project.id.clone(),
                subject_label: project.name.clone(),
                place: workspace_label(&item.importer).into(),
                name: item.name.clone(),
                version: (*version).into(),
                behind: target.is_some(),
                command: target.and_then(|_| dependency_upgrade_command(project, item, target)),
            },
        )
    });
    let tools = tool_copies(snapshot);
    let tools = tools.into_iter().filter_map(|(name, copies)| {
        row(
            DriftScope::Global,
            name,
            &copies,
            |item| &item.version,
            |item, target| DriftUsage {
                subject_id: snapshot.device.id.clone(),
                subject_label: "This PC".into(),
                // ponytail: two global locations of one manager read alike here and share one generic command,
                // which installs where that manager installs; name the locations if that misleads.
                place: if item.manager == Some(Manager::Bun) { "Bun" } else { "npm" }.into(),
                name: item.name.clone(),
                version: item.version.clone(),
                behind: target.is_some(),
                command: target.and_then(|_| global_upgrade_command(item, target)),
            },
        )
    });
    let mut rows: Vec<_> = projects.chain(tools).collect();
    // "global" sorts before "projects", as the scopes are declared.
    rows.sort_by(|a, b| compare(&a.package_name, &b.package_name).then_with(|| a.scope.cmp(&b.scope)));
    rows
}
