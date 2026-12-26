//! Needs attention as a queue: what the owner can fix now, what needs another route, what can wait, and
//! what was not checked.

use std::{cmp::Ordering, collections::HashSet, hash::Hash, sync::Arc};

use serde::Serialize;

use crate::{
    model::{
        CheckStatus, Dependency, EvidenceStatus, Finding, FindingKind, Project, Role, ScanEvidence, Severity,
    },
    text::{compare, grouped, plural, plural_of},
    upgrade::dependency_upgrade_command,
    versions::{UpdateKind, compare_semver, parse_semver, update_kind, version_at_least},
    view::{
        AttentionFilter, AttentionGroup, UpgradeOption, compare_findings, compare_severity,
        concerns_dependency, dependency_upgrade_option, finding_counts, findings_retained, unique_options,
        workspace_label,
    },
};

/// One installed version of a package and the version its advisories list as fixed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FixStep {
    pub from: String,
    pub to: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PackageFix {
    pub steps: Vec<FixStep>,
    /// One exact-version command per workspace. Copy only.
    pub commands: Vec<UpgradeOption>,
    /// Advisories whose listed fixed version these commands reach.
    pub covered: usize,
    /// A newer checked release than the fix, when one is known.
    pub newer: Option<String>,
}
/// A package with known advisories in one target: one entry, however many advisories it has.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageItem {
    pub key: String,
    pub subject_id: String,
    pub subject_label: String,
    pub project: Option<Arc<Project>>,
    pub name: String,
    pub package_name: Option<String>,
    /// One per advisory and installed version, most severe first. Never empty.
    pub advisories: Vec<Finding>,
    /// One per advisory: a snooze or ignore rule covers every installed version of it.
    pub rule_targets: Vec<Finding>,
    /// Direct records with an advisory; empty when only other packages bring it in.
    pub direct: Vec<Dependency>,
    pub fix: Option<PackageFix>,
    /// The last scan did not confirm these findings.
    pub retained: bool,
}
impl PackageItem {
    /// The most severe of its advisories.
    pub fn severity(&self) -> Severity {
        self.advisories.first().map_or(Severity::Unknown, |finding| finding.severity)
    }
}

/// The first finding under each key, the last to appear first, as the web app orders equals.
fn unique<'a, K: Clone + Eq + Hash>(
    findings: impl DoubleEndedIterator<Item = &'a Finding>,
    key: impl Fn(&'a Finding) -> K,
) -> Vec<Finding> {
    let groups = grouped(findings.rev(), |finding| key(finding));
    let mut findings: Vec<_> = groups.into_iter().filter_map(|(_, mut same)| same.pop()).cloned().collect();
    findings.sort_by(compare_findings);
    findings
}
fn advisory_id(finding: &Finding) -> &str {
    finding.advisory_url.as_deref().unwrap_or(&finding.id)
}

/// The highest of the listed fixed versions, or `None` when none can be compared.
pub fn highest_version<'a>(versions: impl IntoIterator<Item = Option<&'a str>>) -> Option<&'a str> {
    versions.into_iter().fold(None, |highest, version| {
        let higher =
            parse_semver(version).is_some() && (highest.is_none() || version_at_least(version, highest));
        if higher { version } else { highest }
    })
}

/// Commands that move each direct copy to the highest fixed version its advisories list. That is the
/// provider's boundary, so a reached boundary is reported as "listed fix", never as safe.
fn package_fix(project: &Project, direct: &[Dependency], advisories: &[Finding]) -> Option<PackageFix> {
    let mut steps: Vec<FixStep> = Vec::new();
    let mut commands = Vec::new();
    let mut newer = Vec::new();
    for dependency in direct {
        let listed = advisories.iter().filter(|finding| concerns_dependency(finding, dependency));
        let fixed = highest_version(listed.map(|finding| finding.available_version.as_deref()));
        let from = dependency.resolved.as_ref().filter(|version| !version.is_empty());
        let (Some(to), Some(from)) = (fixed, from) else { continue };
        let Some(command) = dependency_upgrade_command(project, dependency, fixed) else { continue };
        match steps.iter_mut().find(|step| step.from == *from) {
            Some(step) => step.to = to.into(),
            None => steps.push(FixStep { from: from.clone(), to: to.into() }),
        }
        commands.push(UpgradeOption {
            place: workspace_label(&dependency.importer).into(),
            command,
            version: to.into(),
        });
        newer.extend(
            dependency_upgrade_option(project, dependency)
                .map(|option| option.version)
                .filter(|version| version != to && version_at_least(Some(version), fixed)),
        );
    }
    let reached = |finding: &&Finding| {
        let step = steps.iter().find(|step| Some(&step.from) == finding.installed_version.as_ref());
        version_at_least(step.map(|step| step.to.as_str()), finding.available_version.as_deref())
    };
    let covered = advisories.iter().filter(reached).count();
    (!commands.is_empty()).then(|| PackageFix {
        covered,
        steps,
        commands: unique_options(commands),
        newer: highest_version(newer.iter().map(|version| Some(version.as_str()))).map(str::to_owned),
    })
}

/// One target's packages with advisories, in the order they first appear.
pub fn package_items(
    id: &str,
    label: &str,
    project: Option<&Arc<Project>>,
    retained: bool,
    findings: &[Finding],
) -> Vec<PackageItem> {
    let advisories = findings.iter().filter(|finding| finding.kind == FindingKind::Advisory);
    let by_name = grouped(advisories, |finding| finding.name.as_str());
    let names: HashSet<_> = by_name.iter().map(|(name, _)| *name).collect();
    let candidates: Vec<_> = project
        .iter()
        .flat_map(|project| &project.dependencies)
        .filter(|item| item.role != Role::Transitive && names.contains(item.name.as_str()))
        .collect();
    by_name
        .into_iter()
        .filter_map(|(name, all)| {
            let advisories = unique(all.into_iter(), |finding| {
                (advisory_id(finding), finding.installed_version.as_deref())
            });
            let direct: Vec<_> = candidates
                .iter()
                .filter(|item| advisories.iter().any(|finding| concerns_dependency(finding, item)))
                .map(|item| (*item).clone())
                .collect();
            Some(PackageItem {
                key: format!("package:{id}:{name}"),
                subject_id: id.into(),
                subject_label: label.into(),
                project: project.cloned(),
                name: name.into(),
                package_name: advisories.first()?.package_name.clone(),
                rule_targets: unique(advisories.iter(), advisory_id),
                fix: project.and_then(|project| package_fix(project, &direct, &advisories)),
                advisories,
                direct,
                retained,
            })
        })
        .collect()
}

/// Most severe first; among equals, the one with most advisories.
pub fn compare_packages(a: &PackageItem, b: &PackageItem) -> Ordering {
    a.advisories
        .first()
        .zip(b.advisories.first())
        .map_or(Ordering::Equal, |(a, b)| compare_severity(a, b))
        .then_with(|| b.advisories.len().cmp(&a.advisories.len()))
        .then_with(|| compare(&a.name, &b.name))
        .then_with(|| compare(&a.subject_label, &b.subject_label))
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct FindingSection {
    pub group: Arc<AttentionGroup>,
    pub findings: Vec<Finding>,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct AttentionQueue {
    /// Direct dependencies with a command that reaches a listed fix.
    pub fixable: Vec<PackageItem>,
    /// Direct dependencies with no listed fix, or none a command can safely reach.
    pub unresolved: Vec<PackageItem>,
    /// Packages only other packages bring in.
    pub indirect: Vec<PackageItem>,
    pub updates: Vec<FindingSection>,
    pub lifecycle: Vec<FindingSection>,
    pub other: Vec<FindingSection>,
    /// Targets whose checks have gaps. Never empty because a filter hid them.
    pub incomplete: Vec<Arc<AttentionGroup>>,
}

/// `gaps` adds targets that are incomplete or out of date without a finding; New and a search leave those
/// out, because they list only what matched.
pub fn attention_queue(groups: &[Arc<AttentionGroup>], gaps: bool) -> AttentionQueue {
    let mut packages: Vec<_> = groups
        .iter()
        .flat_map(|group| {
            let retained = findings_retained(group.evidence.status);
            package_items(&group.id, &group.label, group.project.as_ref(), retained, &group.findings)
        })
        .collect();
    packages.sort_by(compare_packages);
    let sections = |kind| {
        let section = |group: &Arc<AttentionGroup>| {
            let findings: Vec<_> = group.findings.iter().filter(|item| item.kind == kind).cloned().collect();
            (!findings.is_empty()).then(|| FindingSection { group: group.clone(), findings })
        };
        groups.iter().filter_map(section).collect()
    };
    let (fixable, rest): (Vec<_>, Vec<_>) = packages.into_iter().partition(|item| item.fix.is_some());
    let (unresolved, indirect) = rest.into_iter().partition(|item| !item.direct.is_empty());
    let mut incomplete: Vec<_> = groups
        .iter()
        .filter(|group| {
            group.findings.iter().any(|finding| finding.kind == FindingKind::Coverage)
                || (gaps && (group.counts.incomplete > 0 || group.stale))
        })
        .cloned()
        .collect();
    // Checks that failed come before targets that are only out of date.
    incomplete.sort_by_key(|group| group.only_stale());
    AttentionQueue {
        fixable,
        unresolved,
        indirect,
        updates: sections(FindingKind::Update),
        lifecycle: sections(FindingKind::Lifecycle),
        other: sections(FindingKind::Other),
        incomplete,
    }
}
impl AttentionQueue {
    /// Every package row, in the order the list shows them.
    pub fn packages(&self) -> impl Iterator<Item = &PackageItem> {
        self.fixable.iter().chain(&self.unresolved).chain(&self.indirect)
    }
    /// The key of every row, in the order the list shows them.
    pub fn row_keys(&self) -> Vec<String> {
        let sections = [("updates", &self.updates), ("lifecycle", &self.lifecycle), ("other", &self.other)];
        self.packages()
            .map(|item| item.key.clone())
            .chain(sections.into_iter().filter(|(_, items)| !items.is_empty()).map(|(key, _)| key.into()))
            .chain(self.incomplete.iter().map(|group| gap_key(group)))
            .collect()
    }
}
pub fn gap_key(group: &AttentionGroup) -> String {
    format!("gap:{}", group.id)
}
/// The filters that are links into the open queue rather than views of their own.
pub fn queue_kind(filter: AttentionFilter) -> Option<AttentionFilter> {
    use AttentionFilter::{Advisories, Coverage, Lifecycle, Updates};
    matches!(filter, Updates | Advisories | Lifecycle | Coverage).then_some(filter)
}
/// The row that is open: the first of a linked `kind`, else the selected key, else the row now in its
/// place. A link to a kind with nothing in it opens nothing, instead of showing something else.
pub fn current_row(
    rows: &[String],
    kind: Option<AttentionFilter>,
    key: &str,
    index: usize,
) -> Option<String> {
    let first = |matches: &dyn Fn(&str) -> bool| rows.iter().find(|row| matches(row)).cloned();
    match kind {
        Some(AttentionFilter::Advisories) => first(&|row| row.starts_with("package:")),
        Some(AttentionFilter::Coverage) => first(&|row| row.starts_with("gap:")),
        Some(kind) => first(&|row| row == kind.as_str()),
        None => first(&|row| row == key).or_else(|| rows.get(index.min(rows.len().checked_sub(1)?)).cloned()),
    }
}

/// Updates in a section that cross a major version, counted once per package and version.
pub fn major_updates(sections: &[FindingSection]) -> usize {
    sections
        .iter()
        .flat_map(|section| &section.findings)
        .filter(|finding| {
            update_kind(finding.installed_version.as_deref(), finding.available_version.as_deref())
                == Some(UpdateKind::Major)
        })
        .map(|finding| {
            (
                &finding.subject_id,
                finding.package_name.as_ref().unwrap_or(&finding.name),
                &finding.source,
                &finding.installed_version,
                &finding.available_version,
            )
        })
        .collect::<HashSet<_>>()
        .len()
}
/// "Node.js, Electron and 3 more"
pub fn finding_names(sections: &[FindingSection]) -> String {
    name_list(sections.iter().flat_map(|section| &section.findings).map(|finding| finding.name.as_str()))
}
/// The distinct names: up to three, or the first two and how many more.
pub(crate) fn name_list<'a>(names: impl Iterator<Item = &'a str>) -> String {
    let names: Vec<_> = grouped(names, |name| *name).into_iter().map(|(name, _)| name).collect();
    if names.len() > 3 {
        format!("{} and {} more", names[..2].join(", "), names.len() - 2)
    } else {
        names.join(", ")
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct InstalledCopy {
    pub version: Option<String>,
    pub advisories: usize,
    pub fix: Option<String>,
    pub unlisted: usize,
}
/// Each installed version of a package with its advisory count and highest listed fix, oldest first.
/// Versions that are not SemVer come before the others.
pub fn installed_copies(advisories: &[Finding]) -> Vec<InstalledCopy> {
    let mut copies = grouped(advisories, |finding| finding.installed_version.as_deref());
    copies.sort_by(|(a, _), (b, _)| match (parse_semver(*a), parse_semver(*b)) {
        (Some(a), Some(b)) => compare_semver(&a, &b),
        (a, b) => a.is_some().cmp(&b.is_some()),
    });
    copies
        .into_iter()
        .map(|(version, findings)| InstalledCopy {
            version: version.map(str::to_owned),
            advisories: findings.len(),
            fix: highest_version(findings.iter().map(|finding| finding.available_version.as_deref()))
                .map(str::to_owned),
            unlisted: findings.iter().filter(|finding| finding.available_version.is_none()).count(),
        })
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct MissedLookups {
    pub missed: usize,
    pub total: usize,
}
/// Direct packages whose version or advisory lookup failed, out of all direct packages.
pub fn missed_lookups(project: &Project) -> MissedLookups {
    let names = |failed: bool| {
        let direct = project.dependencies.iter().filter(|item| {
            item.role != Role::Transitive
                && (!failed
                    || item.version_status == Some(CheckStatus::Failed)
                    || item.advisory_status == CheckStatus::Failed)
        });
        direct.map(|item| &item.package_name).collect::<HashSet<_>>().len()
    };
    MissedLookups { missed: names(true), total: names(false) }
}
/// One line on what a target's checks missed.
pub fn gap_summary(evidence: &ScanEvidence, project: Option<&Project>) -> String {
    match evidence.status {
        EvidenceStatus::Failed => return "The last check failed".into(),
        EvidenceStatus::NotScanned => return "Not scanned yet".into(),
        EvidenceStatus::Unsupported => return "No supported inputs found".into(),
        _ => {}
    }
    match project.map(missed_lookups) {
        Some(MissedLookups { missed, total }) if missed > 0 => {
            format!("{missed} of {total} packages not looked up")
        }
        _ => "Some checks did not finish".into(),
    }
}

/// "Dev dependency in 2 workspaces", or that another package brings it in.
pub fn package_role(item: &PackageItem) -> String {
    let role = match item.direct.first().map(|dependency| dependency.role) {
        Some(Role::Production) => "Dependency",
        Some(Role::Development) => "Dev dependency",
        Some(Role::Optional) => "Optional dependency",
        Some(Role::Transitive) | None => "Indirect dependency",
    };
    match item.direct.iter().map(|dependency| &dependency.importer).collect::<HashSet<_>>().len() {
        workspaces if workspaces > 1 => format!("{role} in {workspaces} workspaces"),
        _ => role.into(),
    }
}
/// The advisory's title without the package name it repeats and its Markdown code marks.
pub fn advisory_title(finding: &Finding) -> String {
    let title = finding.description.replace('`', "");
    let mut rest = title.chars();
    let repeated =
        finding.name.chars().chain([':']).all(|expected| {
            rest.next().is_some_and(|found| found.to_lowercase().eq(expected.to_lowercase()))
        });
    if repeated { rest.as_str().trim().into() } else { title }
}
/// "41 advisories · 106 updates", from the findings no rule hides; without any, what that rests on.
pub fn project_summary(evidence: &ScanEvidence, open: &[Finding], device_id: &str) -> String {
    let counts = finding_counts(open, device_id);
    let parts = [
        (counts.advisories, plural_of(counts.advisories, "advisory", "advisories")),
        (counts.updates, plural(counts.updates, "update")),
        (counts.lifecycle, plural(counts.lifecycle, "lifecycle notice")),
    ];
    let parts: Vec<_> = parts.into_iter().filter(|(count, _)| *count > 0).map(|(_, text)| text).collect();
    if !parts.is_empty() {
        return parts.join(" · ");
    }
    match evidence.last_success {
        None => "No successful scan yet",
        Some(_) if findings_retained(evidence.status) => "No findings in earlier evidence",
        Some(_) => "No recorded findings",
    }
    .into()
}
