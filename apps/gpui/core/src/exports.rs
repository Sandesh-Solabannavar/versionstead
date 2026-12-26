//! Findings as Markdown, CSV or JSON (`exports.ts`), built from the snapshot the window already holds;
//! nothing is sent anywhere.

use std::{collections::HashMap, sync::Arc};

use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::{
    model::{
        EvidenceStatus, Finding, FindingKind, FindingRule, MonitoringSnapshot, Project, ScanEvidence,
        TargetKind, literals,
    },
    sources::safe_external_url,
    text::{iso, time_ms},
    view::{compare_findings, finding_summary, findings_retained, rule_label, unique_row_labels},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExportScope {
    All,
    Pc,
    Project(String),
}
literals!(ExportFormat { Markdown = "markdown", Csv = "csv", Json = "json" });
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ExportFile {
    pub filename: String,
    pub mime: &'static str,
    pub text: String,
}
/// The export dialog's scope menu values: "all", "pc", or "project:<id>".
pub fn scope_choice(scope: &ExportScope) -> String {
    match scope {
        ExportScope::All => "all".into(),
        ExportScope::Pc => "pc".into(),
        ExportScope::Project(id) => format!("project:{id}"),
    }
}
pub fn choice_scope(choice: &str) -> ExportScope {
    match choice.strip_prefix("project:") {
        Some(id) => ExportScope::Project(id.into()),
        None if choice == "pc" => ExportScope::Pc,
        None => ExportScope::All,
    }
}
const BYTE_ORDER_MARK: char = '\u{feff}';
/// What a copy puts on the clipboard: only a saved CSV file needs its byte order mark.
pub fn copyable_text(file: &ExportFile) -> &str {
    file.text.strip_prefix(BYTE_ORDER_MARK).unwrap_or(&file.text)
}

struct Target<'a> {
    kind: TargetKind,
    label: &'a str,
    /// A repository project's provider address; local folder paths and global locations never leave.
    repository: Option<&'a str>,
    package_manager: &'a str,
    evidence: &'a ScanEvidence,
    /// This PC's global tool update checks.
    update_evidence: Option<&'a ScanEvidence>,
    findings: Vec<&'a Finding>,
}
impl Target<'_> {
    /// Whether the findings listed include ones kept from earlier scans: a failed or unsupported scan
    /// keeps them, and so do failed or unsupported update checks on This PC.
    fn findings_previous(&self) -> bool {
        findings_retained(self.evidence.status)
            || self.update_evidence.is_some_and(|evidence| findings_retained(evidence.status))
    }
}
const fn status_label(status: EvidenceStatus) -> &'static str {
    match status {
        EvidenceStatus::NotScanned => "Not scanned",
        EvidenceStatus::Scanning => "Scanning",
        EvidenceStatus::Complete => "Collected",
        EvidenceStatus::Partial => "Partial",
        EvidenceStatus::Failed => "Failed",
        EvidenceStatus::Unsupported => "Unsupported",
    }
}

/// At the top of every export, so an incomplete scan can never read as "all clear".
pub const EXPORT_NOTICE: &str = "Each target lists its last successful scan, latest attempt, coverage, and incomplete checks. A target that is Partial, Failed, Unsupported, Scanning, or Not scanned was not fully checked, so a missing finding there is not evidence of safety. Snoozed and ignored findings are included and marked.";

/// Control and format characters: bidirectional overrides, zero-width marks, joiners, tag characters.
fn invisible(char: char) -> bool {
    char.is_control()
        || matches!(char,
            '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}' | '\u{70f}' | '\u{890}'..='\u{891}'
            | '\u{8e2}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
            | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}'
            | '\u{110bd}' | '\u{110cd}' | '\u{13430}'..='\u{1343f}' | '\u{1bca0}'..='\u{1bca3}'
            | '\u{1d173}'..='\u{1d17a}' | '\u{e0001}' | '\u{e0020}'..='\u{e007f}')
}
/// Untrusted text as one plain line: invisible characters become spaces and whitespace collapses, so
/// exported text can neither hide nor reorder anything, nor break a line.
pub fn plain_text(value: &str) -> String {
    let words = value.split(|c: char| c.is_whitespace() || invisible(c));
    words.filter(|word| !word.is_empty()).collect::<Vec<_>>().join(" ")
}
/// Untrusted text as one line of Markdown with its syntax escaped. It is not fully inert: GitHub still
/// links bare web addresses, `www.` names, email addresses, `@handles`, and `#123` references in it.
pub fn markdown_text(value: &str) -> String {
    let mut text = String::with_capacity(value.len());
    for char in plain_text(value).chars() {
        if "\\`*_[]<>|~&".contains(char) {
            text.push('\\');
        }
        text.push(char);
    }
    text
}
/// One CSV cell: plain text, always quoted, with a leading apostrophe where a spreadsheet would run it as
/// a formula, full-width forms included (OWASP CSV injection).
pub fn csv_cell(value: &str) -> String {
    let text = plain_text(value);
    let apostrophe =
        if text.starts_with(['-', '=', '+', '@', '＝', '＋', '－', '＠']) { "'" } else { "" };
    format!("\"{apostrophe}{}\"", text.replace('"', "\"\""))
}
/// A validated https address as a Markdown autolink, which no escaping reaches. A pipe is the one
/// character such an address can carry that would split a table row, so it is percent-encoded.
fn markdown_link(value: &str) -> Option<String> {
    safe_external_url(value).map(|href| format!("<{}>", href.replace('|', "%7C")))
}
fn shorten(value: &str, limit: usize) -> String {
    let text = plain_text(value);
    if text.chars().count() <= limit {
        return text;
    }
    text.chars().take(limit - 1).chain(['…']).collect()
}

fn export_targets<'a>(snapshot: &'a MonitoringSnapshot, scope: &ExportScope) -> Vec<Target<'a>> {
    let findings = |subject: &str| {
        let mut found: Vec<&Finding> =
            snapshot.findings.iter().filter(|finding| finding.subject_id == subject).collect();
        found.sort_by(|a, b| compare_findings(a, b));
        found
    };
    let mut targets = Vec::new();
    if !matches!(scope, ExportScope::Project(_)) {
        targets.push(Target {
            kind: TargetKind::Pc,
            label: "This PC",
            repository: None,
            package_manager: "Global tools",
            evidence: &snapshot.inventory.evidence,
            update_evidence: snapshot.inventory.update_evidence.as_ref(),
            findings: findings(&snapshot.device.id),
        });
    }
    let chosen = |project: &&Arc<Project>| match scope {
        ExportScope::All => true,
        ExportScope::Pc => false,
        ExportScope::Project(id) => project.id == *id,
    };
    targets.extend(snapshot.projects.iter().filter(chosen).map(|project| Target {
        kind: TargetKind::Project,
        label: &project.name,
        repository: project.repository.as_ref().map(|repository| repository.url.as_str()),
        package_manager: project.package_manager.as_str(),
        evidence: &project.evidence,
        update_evidence: None,
        findings: findings(&project.id),
    }));
    targets
}

type Rules<'a> = HashMap<&'a str, &'a FindingRule>;
fn rule_text(rules: &Rules<'_>, finding: &Finding, generated_at: &str) -> String {
    match finding.rule_id.as_deref() {
        None => String::new(),
        Some(id) => rules.get(id).map_or_else(
            || "Snoozed or ignored".into(),
            |rule| {
                // The year is named unless it is the export's own.
                rule_label(rule, time_ms(generated_at).unwrap_or_default())
            },
        ),
    }
}
/// A paired computer's evidence is not in the snapshot, so "all" never claims to be everything.
fn scope_title(projects: &[Arc<Project>], scope: &ExportScope) -> String {
    match scope {
        ExportScope::All => "This PC and all projects".into(),
        ExportScope::Pc => "This PC".into(),
        ExportScope::Project(id) => {
            unique_row_labels(projects, |project| project.name.clone(), |project| project.id.clone())
                .remove(id)
                .unwrap_or_else(|| "Project".into())
        }
    }
}

fn markdown(title: &str, targets: &[Target<'_>], rules: &Rules<'_>, generated_at: &str) -> String {
    let mut lines = vec![
        format!("# Versionstead findings: {}", markdown_text(title)),
        String::new(),
        format!("Generated {}. {EXPORT_NOTICE}", markdown_text(generated_at)),
    ];
    // Coverage notes are phrases and incomplete checks are sentences, so each joins the way it reads.
    let listed = |items: &[String], separator: &str, empty: &str| {
        if items.is_empty() { empty.into() } else { markdown_text(&items.join(separator)) }
    };
    let time = |value: &Option<String>| markdown_text(value.as_deref().unwrap_or("Never"));
    for target in targets {
        let evidence = target.evidence;
        let status = status_label(evidence.status);
        lines.extend([
            String::new(),
            format!("## {} — {status}", markdown_text(target.label)),
            String::new(),
        ]);
        // Anything that is not an https address stays escaped text, never a link.
        if let Some(url) = target.repository.filter(|url| !url.is_empty()) {
            lines.push(format!("- Repository: {}", markdown_link(url).unwrap_or_else(|| markdown_text(url))));
        }
        lines.extend([
            format!("- Package manager: {}", markdown_text(target.package_manager)),
            format!("- Last successful scan: {}", time(&evidence.last_success)),
            format!("- Latest attempt: {}", time(&evidence.last_attempt)),
            format!("- Coverage: {}", listed(&evidence.coverage, "; ", "None recorded")),
            format!("- Incomplete checks: {}", listed(&evidence.errors, " ", "None reported")),
        ]);
        if let Some(updates) = target.update_evidence {
            lines.push(format!(
                "- Global tool update checks: {}, last successful {}; incomplete checks: {}",
                status_label(updates.status),
                time(&updates.last_success),
                listed(&updates.errors, " ", "None reported")
            ));
        }
        if target.findings_previous() {
            lines.push("- Findings below are from an earlier scan (previous, unverified).".into());
        }
        lines.push(String::new());
        if target.findings.is_empty() {
            lines.push("No findings recorded for this target.".into());
            continue;
        }
        lines.push("| Package | Installed | Candidate or provider boundary | Finding | Source | Details | Last seen | Snoozed or ignored |".into());
        lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |".into());
        for finding in &target.findings {
            let package = finding.package_name.as_deref().filter(|p| !p.is_empty() && *p != finding.name);
            let label = package.map_or_else(|| finding.name.clone(), |p| format!("{} ({p})", finding.name));
            // An incomplete check names no package version, so its Installed cell stays blank.
            let installed = match finding.kind {
                FindingKind::Coverage => "",
                _ => finding.installed_version.as_deref().unwrap_or("Unknown"),
            };
            let link = finding.advisory_url.as_deref().and_then(markdown_link);
            let details = markdown_text(&shorten(&finding.description, 300));
            let cells = [
                markdown_text(&label),
                markdown_text(installed),
                markdown_text(finding.available_version.as_deref().unwrap_or_default()),
                markdown_text(finding_summary(finding)),
                markdown_text(&finding.source),
                link.map_or(details.clone(), |link| format!("{details} {link}")),
                markdown_text(&finding.last_seen_at),
                markdown_text(&rule_text(rules, finding, generated_at)),
            ];
            lines.push(format!("| {} |", cells.join(" | ")));
        }
    }
    lines.join("\n") + "\n"
}

// Each row repeats its target's columns, so a filter never separates a finding from its scan state.
const TARGET_COLUMNS: [&str; 11] = [
    "target",
    "target_kind",
    "package_manager",
    "repository",
    "evidence_status",
    "last_successful_scan",
    "latest_attempt",
    "coverage_notes",
    "incomplete_checks",
    "update_checks_status",
    "update_checks_last_success",
];
const FINDING_COLUMNS: [&str; 13] = [
    "finding",
    "kind",
    "severity",
    "package",
    "name",
    "installed_version",
    "candidate_or_provider_boundary",
    "source",
    "description",
    "advisory_url",
    "first_detected",
    "last_seen",
    "snoozed_or_ignored",
];
fn csv(targets: &[Target<'_>], rules: &Rules<'_>, generated_at: &str) -> String {
    // The byte order mark makes a spreadsheet read the file as UTF-8.
    let mut text = String::from(BYTE_ORDER_MARK);
    let mut row = |target: &[&str], finding: &[&str], last: &str| {
        let cells = target.iter().chain(finding).chain([&last]);
        text.push_str(&cells.map(|cell| csv_cell(cell)).collect::<Vec<_>>().join(","));
        text.push_str("\r\n");
    };
    row(&TARGET_COLUMNS, &FINDING_COLUMNS, "generated_at");
    fn or<'a>(value: &'a Option<String>, missing: &'a str) -> &'a str {
        value.as_deref().unwrap_or(missing)
    }
    for target in targets {
        let base = [
            target.label,
            if target.kind == TargetKind::Pc { "This PC" } else { "Project" },
            target.package_manager,
            target.repository.unwrap_or_default(),
            status_label(target.evidence.status),
            or(&target.evidence.last_success, "Never"),
            or(&target.evidence.last_attempt, "Never"),
            &target.evidence.coverage.join("; "),
            &target.evidence.errors.join(" "),
            target.update_evidence.map_or("", |evidence| status_label(evidence.status)),
            target.update_evidence.map_or("", |evidence| or(&evidence.last_success, "Never")),
        ];
        // A target without findings still gets a row, so its scan times and coverage are never lost.
        if target.findings.is_empty() {
            row(&base, &[""; FINDING_COLUMNS.len()], generated_at);
        }
        for finding in &target.findings {
            let cells: [&str; FINDING_COLUMNS.len()] = [
                finding_summary(finding),
                finding.kind.as_str(),
                finding.severity.as_str(),
                or(&finding.package_name, &finding.name),
                &finding.name,
                or(&finding.installed_version, ""),
                or(&finding.available_version, ""),
                &finding.source,
                &finding.description,
                &finding.advisory_url.as_deref().and_then(safe_external_url).unwrap_or_default(),
                &finding.detected_at,
                &finding.last_seen_at,
                &rule_text(rules, finding, generated_at),
            ];
            row(&base, &cells, generated_at);
        }
    }
    text
}

// The Finding fields JSON carries. A field added to the contract stays out of the export until it is
// listed here. id, subjectId, subjectLabel, and ruleId are left out on purpose: they name this PC or
// join findings internally.
const FINDING_FIELDS: [&str; 17] = [
    "kind",
    "name",
    "packageName",
    "installedVersion",
    "availableVersion",
    "severity",
    "source",
    "description",
    "advisoryUrl",
    "detectedAt",
    "lastSeenAt",
    "effectiveDate",
    "installScript",
    "candidateDeprecated",
    "publishedAt",
    "license",
    "provenance",
];
fn json(
    title: &str,
    scope: &ExportScope,
    targets: &[Target<'_>],
    rules: &Rules<'_>,
    generated_at: &str,
) -> String {
    let evidence = |value: &ScanEvidence| {
        json!({
            "status": value.status,
            "lastSuccess": value.last_success,
            "lastAttempt": value.last_attempt,
            "coverage": value.coverage,
            "incompleteChecks": value.errors,
        })
    };
    let finding = |finding: &&Finding| {
        let recorded = serde_json::to_value(finding).unwrap_or_default();
        let mut fields = Map::new();
        for key in FINDING_FIELDS {
            if let Some(value) = recorded.get(key) {
                fields.insert(key.into(), value.clone());
            }
        }
        // Only an https address leaves, as in the other formats.
        fields
            .insert("advisoryUrl".into(), json!(finding.advisory_url.as_deref().and_then(safe_external_url)));
        fields.insert("summary".into(), json!(finding_summary(finding)));
        let rule = rule_text(rules, finding, generated_at);
        fields.insert("snoozedOrIgnored".into(), json!((!rule.is_empty()).then_some(rule)));
        Value::Object(fields)
    };
    let targets: Vec<Value> = targets
        .iter()
        .map(|target| {
            let mut scan = evidence(target.evidence);
            scan["findingsPrevious"] = json!(target.findings_previous());
            let mut fields = json!({
                "kind": target.kind,
                "label": target.label,
                "repository": target.repository,
                "packageManager": target.package_manager,
                "evidence": scan,
            });
            if let Some(updates) = target.update_evidence {
                fields["updateChecks"] = evidence(updates);
            }
            fields["findings"] = target.findings.iter().map(finding).collect();
            fields
        })
        .collect();
    let scope = match scope {
        ExportScope::Project(_) => json!({ "kind": "project", "project": title }),
        _ => json!({ "kind": scope_choice(scope) }),
    };
    let document = json!({
        "format": "versionstead-findings",
        "version": 1,
        "generatedAt": generated_at,
        "notice": EXPORT_NOTICE,
        "scope": scope,
        "targets": targets,
    });
    // As Unicode escapes, C1 controls, bidirectional overrides, zero-width marks, tag characters and line
    // separators parse back to the same text but cannot hide or reorder anything in a viewer. The raw
    // newlines are the indentation: every other C0 control is escaped already.
    let mut text = String::new();
    for char in serde_json::to_string_pretty(&document).unwrap_or_default().chars() {
        if char != '\n' && (invisible(char) || matches!(char, '\u{2028}' | '\u{2029}')) {
            for unit in char.encode_utf16(&mut [0; 2]) {
                text.push_str(&format!("\\u{unit:04x}"));
            }
        } else {
            text.push(char);
        }
    }
    text + "\n"
}

/// `versionstead-<scope>-<day>.<extension>`, with the scope reduced to letters, digits, and dashes.
pub fn export_filename(
    projects: &[Arc<Project>],
    scope: &ExportScope,
    format: ExportFormat,
    now: i64,
) -> String {
    let slug = match scope {
        ExportScope::All => "this-pc-and-projects".into(),
        ExportScope::Pc => "this-pc".into(),
        ExportScope::Project(_) => {
            let mut slug = String::new();
            for char in scope_title(projects, scope).to_lowercase().chars() {
                match char {
                    'a'..='z' | '0'..='9' => slug.push(char),
                    _ if slug.ends_with('-') => {}
                    _ => slug.push('-'),
                }
            }
            slug.truncate(40);
            match slug.trim_matches('-') {
                "" => "project".into(),
                slug => slug.to_owned(),
            }
        }
    };
    let extension = if format == ExportFormat::Markdown { "md" } else { format.as_str() };
    format!("versionstead-{slug}-{}.{extension}", iso(now).get(..10).unwrap_or_default())
}
/// Findings for This PC, a project, or everything, with each target's scan times and coverage notes.
pub fn export_findings(
    snapshot: &MonitoringSnapshot,
    scope: &ExportScope,
    format: ExportFormat,
    now: i64,
) -> ExportFile {
    let targets = export_targets(snapshot, scope);
    let rules = snapshot.finding_rules.iter().flatten().map(|rule| (rule.id.as_str(), rule)).collect();
    let title = scope_title(&snapshot.projects, scope);
    let generated_at = iso(now);
    let (mime, text) = match format {
        ExportFormat::Markdown => {
            ("text/markdown;charset=utf-8", markdown(&title, &targets, &rules, &generated_at))
        }
        ExportFormat::Csv => ("text/csv;charset=utf-8", csv(&targets, &rules, &generated_at)),
        ExportFormat::Json => {
            ("application/json;charset=utf-8", json(&title, scope, &targets, &rules, &generated_at))
        }
    };
    ExportFile { filename: export_filename(&snapshot.projects, scope, format, now), mime, text }
}
