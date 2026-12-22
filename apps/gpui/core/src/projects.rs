//! A project's dependencies as table rows, and its next steps.

use std::{cmp::Ordering, collections::HashMap, sync::Arc};

use serde::Serialize;

use crate::{
    attention::{PackageItem, compare_packages, name_list, package_items},
    model::{
        CheckStatus, Dependency, DependencyOrigin, Finding, FindingKind, MonitoringSnapshot, Project, Role,
        literals,
    },
    text::{compare, grouped, plural, plural_of},
    versions::{UpdateKind, update_kind},
    view::{
        UpgradeOption, compare_findings, compare_severity, concerns_dependency, dependency_findings,
        dependency_upgrade_option, findings_retained, unique_options, workspace_label,
    },
};

literals!(DependencyView {
    Security = "security", Compatible = "compatible", Major = "major", Deprecated = "deprecated",
    Unchecked = "unchecked", All = "all",
});
impl DependencyView {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Security => "Security",
            Self::Compatible => "Compatible",
            Self::Major => "Major",
            Self::Deprecated => "Deprecated",
            Self::Unchecked => "Not checked",
            Self::All => "All",
        }
    }
}

/// Dependency records that read alike, one row however many workspaces use them.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct DependencyRow {
    pub key: String,
    /// Never empty.
    pub items: Vec<Dependency>,
    pub findings: Vec<Finding>,
    pub views: Vec<DependencyView>,
}

/// A lookup that failed or never ran for a dependency it applies to: its result is unknown, not clean.
fn unchecked(dependency: &Dependency) -> bool {
    let (version, advisory) = (dependency.version_status, dependency.advisory_status);
    version == Some(CheckStatus::Failed)
        || advisory == CheckStatus::Failed
        || (dependency.origin == DependencyOrigin::Registry
            && (advisory == CheckStatus::NotChecked
                || (dependency.role != Role::Transitive && version == Some(CheckStatus::NotChecked))))
}

/// A project's dependencies as table rows. Workspaces that resolve one package to the same version,
/// candidate, and check results share a row; anything that differs keeps its own.
pub fn dependency_rows(project: &Project, findings: &[Finding]) -> Vec<DependencyRow> {
    let by_name: HashMap<_, _> = grouped(findings, |finding| finding.name.as_str()).into_iter().collect();
    let rows = grouped(&project.dependencies, |item| {
        (
            &item.name,
            &item.package_name,
            &item.resolved,
            item.available_version.as_ref().or(item.latest_version.as_ref()),
            item.origin,
            item.role == Role::Transitive,
            item.version_status,
            item.advisory_status,
            &item.advisory_ids,
            // Without a resolved version the requested range is all there is to tell copies apart.
            item.requested.as_ref().filter(|_| item.resolved.is_none()),
        )
    });
    rows.into_iter()
        .filter_map(|(key, items)| {
            let lead = *items.first()?;
            let related = by_name.get(lead.name.as_str()).into_iter().flatten();
            let findings: Vec<Finding> = related
                .filter(|finding| concerns_dependency(finding, lead))
                .map(|item| (*item).clone())
                .collect();
            let has = |kind| findings.iter().any(|finding| finding.kind == kind);
            let candidate = lead.available_version.as_deref().or(lead.latest_version.as_deref());
            let mut views = vec![DependencyView::All];
            if !lead.advisory_ids.is_empty() || has(FindingKind::Advisory) {
                views.push(DependencyView::Security);
            }
            if candidate.is_some_and(|candidate| !candidate.is_empty()) {
                let major = update_kind(lead.resolved.as_deref(), candidate) == Some(UpdateKind::Major);
                views.push(if major { DependencyView::Major } else { DependencyView::Compatible });
            }
            if has(FindingKind::Lifecycle) {
                views.push(DependencyView::Deprecated);
            }
            if items.iter().any(|item| unchecked(item)) {
                views.push(DependencyView::Unchecked);
            }
            Some(DependencyRow {
                key: serde_json::to_string(&key).ok()?,
                items: items.into_iter().cloned().collect(),
                findings,
                views,
            })
        })
        .collect()
}

fn worst(findings: &[Finding]) -> Option<&Finding> {
    findings
        .iter()
        .filter(|finding| finding.kind == FindingKind::Advisory)
        .min_by(|a, b| compare_findings(a, b))
}
/// By `order` when both have an advisory; else the one that has any comes first.
fn worst_first(a: &[Finding], b: &[Finding], order: impl Fn(&Finding, &Finding) -> Ordering) -> Ordering {
    match (worst(a), worst(b)) {
        (Some(a), Some(b)) => order(a, b),
        (a, b) => b.is_some().cmp(&a.is_some()),
    }
}

/// A project with its findings that no rule hides.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct OpenProject {
    pub project: Arc<Project>,
    pub open: Vec<Finding>,
}
/// The project with the worst open advisory first; among equals, the one with most findings.
pub fn compare_projects(a: &OpenProject, b: &OpenProject) -> Ordering {
    worst_first(&a.open, &b.open, compare_severity)
        .then_with(|| b.open.len().cmp(&a.open.len()))
        .then_with(|| compare(&a.project.name, &b.project.name))
}
/// The projects list, in its order.
pub fn open_projects(snapshot: &MonitoringSnapshot) -> Vec<OpenProject> {
    let open = snapshot.findings.iter().filter(|finding| finding.rule_id.is_none());
    let mut open: HashMap<_, _> = grouped(open, |finding| finding.subject_id.as_str()).into_iter().collect();
    let mut projects: Vec<_> = snapshot
        .projects
        .iter()
        .map(|project| OpenProject {
            project: project.clone(),
            open: open.remove(project.id.as_str()).into_iter().flatten().cloned().collect(),
        })
        .collect();
    projects.sort_by(compare_projects);
    projects
}

/// `search` is trimmed and in lower case, for both.
pub fn matches_project(project: &Project, search: &str) -> bool {
    format!("{} {} {}", project.name, project.path, project.package_manager.as_str())
        .to_lowercase()
        .contains(search)
}
pub fn matches_dependency(item: &Dependency, search: &str) -> bool {
    format!("{} {} {} {}", item.name, item.package_name, item.importer, item.origin.as_str())
        .to_lowercase()
        .contains(search)
}

/// "root, apps/web and 3 more"; a package only others bring in has no workspace to name.
pub fn used_in(items: &[Dependency]) -> String {
    if items.iter().all(|item| item.role == Role::Transitive) {
        return "Indirect".into();
    }
    name_list(items.iter().map(|item| workspace_label(&item.importer)))
}
/// What a row's menu is named by: the same package can appear at several versions.
pub fn dependency_row_name(row: &DependencyRow) -> String {
    let Some(lead) = row.items.first() else { return String::new() };
    let resolved = lead.resolved.as_deref().filter(|version| !version.is_empty());
    let version = resolved.map(|version| format!(" {version}")).unwrap_or_default();
    format!("{}{version} in {}", lead.name, used_in(&row.items))
}
/// The distinct commands a row's menu copies.
pub fn row_upgrades(project: &Project, row: &DependencyRow) -> Vec<UpgradeOption> {
    unique_options(row.items.iter().filter_map(|item| dependency_upgrade_option(project, item)))
}

pub fn compare_rows_by_name(a: &DependencyRow, b: &DependencyRow) -> Ordering {
    fn name(row: &DependencyRow) -> &str {
        row.items.first().map_or("", |item| &item.name)
    }
    compare(name(a), name(b))
}
/// Worst advisory first, then by name.
pub fn compare_rows_by_severity(a: &DependencyRow, b: &DependencyRow) -> Ordering {
    match (worst(&a.findings), worst(&b.findings)) {
        (None, None) => compare_rows_by_name(a, b),
        _ => worst_first(&a.findings, &b.findings, compare_findings),
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct DependencyTable {
    /// How many rows that match the search each view has, in `DependencyView::ALL` order.
    pub counts: Vec<(DependencyView, usize)>,
    pub view: DependencyView,
    pub rows: Vec<DependencyRow>,
}
/// The rows of the chosen view. Without a choice, or when nothing is left in it, the table opens on the
/// first view with rows. `rows` come from `dependency_rows`; `search` is trimmed and in lower case.
pub fn dependency_table(
    project: &Project,
    rows: &[DependencyRow],
    search: &str,
    chosen: Option<DependencyView>,
) -> DependencyTable {
    let whole = matches_project(project, search);
    let matching: Vec<_> = rows
        .iter()
        .filter(|row| whole || row.items.iter().any(|item| matches_dependency(item, search)))
        .collect();
    let count = |view: DependencyView| matching.iter().filter(|row| row.views.contains(&view)).count();
    let views = DependencyView::ALL.iter().copied();
    let view =
        chosen.into_iter().chain(views.clone()).find(|view| count(*view) > 0).unwrap_or(DependencyView::All);
    let counts = views.map(|view| (view, count(view))).collect();
    let mut rows: Vec<_> = matching.into_iter().filter(|row| row.views.contains(&view)).cloned().collect();
    rows.sort_by(compare_rows_by_name);
    if view == DependencyView::Security {
        rows.sort_by(compare_rows_by_severity);
    }
    DependencyTable { counts, view, rows }
}

/// A dependency's evidence sheet: every workspace record its row stands for, and its distinct findings.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct DependencyEvidence {
    pub uses: Vec<Dependency>,
    pub findings: Vec<Finding>,
}
/// `recorded` holds the project's own findings.
pub fn dependency_evidence(
    project: &Project,
    dependency: &Dependency,
    recorded: &[Finding],
) -> DependencyEvidence {
    let related = dependency_findings(dependency, recorded);
    let mut findings: Vec<_> = grouped(related, |finding| {
        (
            finding.kind,
            finding.installed_version.clone(),
            finding.available_version.clone(),
            finding.source.clone(),
            finding.advisory_url.clone(),
            finding.severity,
            finding.description.clone(),
            finding.last_seen_at.clone(),
        )
    })
    .into_iter()
    .filter_map(|(_, mut same)| same.pop())
    .collect();
    findings.sort_by(compare_findings);
    let uses = dependency_rows(project, &[])
        .into_iter()
        .find(|row| row.items.iter().any(|item| item.id == dependency.id))
        .map_or_else(|| vec![dependency.clone()], |row| row.items);
    DependencyEvidence { uses, findings }
}

/// The security part of a project's next steps.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SecurityStep {
    pub title: String,
    pub text: String,
    pub commands: Vec<String>,
    /// There are advisories but no command, so the step links to them.
    pub review: bool,
}
pub fn security_step(project: &Arc<Project>, findings: &[Finding]) -> SecurityStep {
    let open: Vec<_> = findings.iter().filter(|finding| finding.rule_id.is_none()).cloned().collect();
    let retained = findings_retained(project.evidence.status);
    let mut vulnerable: Vec<PackageItem> =
        package_items(&project.id, &project.name, Some(project), retained, &open);
    vulnerable.sort_by(compare_packages);
    let fixes: Vec<_> = vulnerable.iter().filter_map(|item| Some((&item.name, item.fix.as_ref()?))).collect();
    let advisories = plural_of(fixes.iter().map(|(_, fix)| fix.covered).sum(), "advisory", "advisories");
    let (title, text) = match fixes.as_slice() {
        [] if vulnerable.is_empty() => {
            ("No advisories recorded".into(), "Packages that were not checked may have some.".into())
        }
        [] => (
            "No direct security fix".into(),
            format!(
                "{} advisories, with no command to offer.",
                plural_of(vulnerable.len(), "package has", "packages have")
            ),
        ),
        [(name, fix)] => {
            let targets = grouped(&fix.steps, |step| step.to.as_str());
            let targets: Vec<_> = targets.into_iter().map(|(to, _)| to).collect();
            (
                plural_of(1, "security fix", "security fixes"),
                format!("{name} {} is the listed fix for {advisories}.", targets.join(", ")),
            )
        }
        fixes => (
            plural_of(fixes.len(), "security fix", "security fixes"),
            format!("Listed fixes for {advisories}."),
        ),
    };
    let commands: Vec<_> =
        fixes.iter().flat_map(|(_, fix)| &fix.commands).map(|option| option.command.clone()).collect();
    SecurityStep { title, text, review: commands.is_empty() && !vulnerable.is_empty(), commands }
}

/// How many workspaces a project's direct dependencies are in.
pub fn workspace_count(project: &Project) -> usize {
    let direct = project.dependencies.iter().filter(|item| item.role != Role::Transitive);
    grouped(direct, |item| item.importer.as_str()).len()
}
/// The label of a button that copies `count` commands.
pub fn copy_label(count: usize) -> String {
    if count == 1 { "Copy command".into() } else { format!("Copy {}", plural(count, "command")) }
}
