//! Holds the version, upgrade, monitoring, release, attention, project and drift rules to what the
//! TypeScript returns. `fixtures/golden-view.mjs` writes the expected results.

use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use versionstead_core::{
    attention::*, diagnostics::*, drift::*, model::*, projects::*, release::*, text::time_ms, upgrade::*,
    versions::*, view::*,
};

static GOLDEN: LazyLock<Value> = LazyLock::new(|| {
    // Dates read in the owner's time zone, and the expected ones were written in UTC.
    // SAFETY: every test here waits for this before it does anything that reads the environment.
    unsafe { std::env::set_var("TZ", "UTC") };
    serde_json::from_str(include_str!("golden_view.json")).expect("golden JSON")
});

/// One recorded argument list. `{"$ref": …}` points into the fixture.
struct Input<'a>(&'a Value);
impl Input<'_> {
    fn value(&self, index: usize) -> &Value {
        let value = &self.0[index];
        match value.get("$ref").and_then(Value::as_str) {
            Some(path) => GOLDEN["fixture"].pointer(path).unwrap_or_else(|| panic!("no fixture {path}")),
            None => value,
        }
    }
    fn get<T: DeserializeOwned>(&self, index: usize) -> T {
        let value = self.value(index);
        T::deserialize(value).unwrap_or_else(|error| panic!("argument {index} {value}: {error}"))
    }
    fn text(&self, index: usize) -> Option<&str> {
        self.value(index).as_str()
    }
    fn string(&self, index: usize) -> &str {
        self.text(index).unwrap_or_else(|| panic!("argument {index} is not a string"))
    }
    fn flag(&self, index: usize) -> bool {
        self.get(index)
    }
}

/// What differs only in form: 1 and 1.0, a null and an absent check time, and a group or its project, which the golden file names by id.
fn normal(value: Value) -> Value {
    match value {
        Value::Number(number) => json!(number.as_f64()),
        Value::Array(items) => items.into_iter().map(normal).collect(),
        Value::Object(entries) => entries
            .into_iter()
            .filter(|(key, value)| key != "updateCheckedAt" || !value.is_null())
            .map(|(key, value)| match value.get("id").filter(|_| key == "project" || key == "group") {
                Some(id) => (key, id.clone()),
                None => (key, normal(value)),
            })
            .collect(),
        other => other,
    }
}
fn json(value: impl Serialize) -> Value {
    serde_json::to_value(value).expect("serializable result")
}
fn sorted(set: HashSet<String>) -> Vec<String> {
    let mut items: Vec<_> = set.into_iter().collect();
    items.sort();
    items
}

type Run = fn(&Input) -> Value;

/// Every name in the golden file must have a runner here, and the other way around.
const RUNS: &[(&str, Run)] = &[
    // versions
    ("parseSemver", |i| json(parse_semver(i.text(0)))),
    ("versionAtLeast", |i| json(version_at_least(i.text(0), i.text(1)))),
    ("updateKind", |i| json(update_kind(i.text(0), i.text(1)))),
    ("updateBadge", |i| json(update_badge(i.text(0), i.text(1)))),
    ("versionCandidate", |i| json(version_candidate(&i.get(0), i.get(1)))),
    // upgrade
    ("npmPackageUrl", |i| json(npm_package_url(i.string(0)))),
    ("dependencyUpgradeCommand", |i| json(dependency_upgrade_command(&i.get(0), &i.get(1), i.text(2)))),
    ("dependencyWhyCommand", |i| json(dependency_why_command(&i.get(0), i.text(1)))),
    ("projectUpgradeCommands", |i| {
        let young: HashMap<_, _> = i.get::<Vec<(String, String)>>(3).into_iter().collect();
        json(project_upgrade_commands(&i.get(0), i.get(1), &i.get(2), &young))
    }),
    ("upgradeEmptyText", |i| json(upgrade_empty_text(i.get(0), i.flag(1)))),
    ("globalUpgradeCommand", |i| json(global_upgrade_command(&i.get(0), i.text(1)))),
    ("projectUpgradePlan", |i| {
        json(project_upgrade_plan(&i.get(0), &i.get::<Vec<_>>(1), i.flag(2), i.get(3), i.get(4)))
    }),
    ("copyAllText", |i| {
        let plan = project_upgrade_plan(&i.get(0), &i.get::<Vec<_>>(1), i.flag(2), i.get(3), i.get(4));
        json(copy_all_text(&plan))
    }),
    ("updatableInstallations", |i| json(updatable_installations(&i.get::<Vec<_>>(0)))),
    ("updateAllEntries", |i| json(update_all_entries(&i.get(0), i.get(1)))),
    ("updateAllGroups", |i| json(update_all_groups(&update_all_entries(&i.get(0), i.get(1))))),
    ("initialSelection", |i| json(sorted(initial_selection(&update_all_entries(&i.get(0), i.get(1)))))),
    ("batchSummary", |i| json(batch_summary(&i.get(0)))),
    // release
    ("installScriptText", |i| json(install_script_text(i.get(0)))),
    ("candidateDeprecationText", |i| {
        let value: Vec<Option<String>> = i.get(0);
        json(candidate_deprecation_text(value.first().map(Option::as_deref)))
    }),
    ("licenseText", |i| json(license_text(i.text(0)))),
    ("provenanceText", |i| json(provenance_text(i.get(0)))),
    ("releaseAge", |i| json(release_age(i.text(0), i.get(1), i.get(2)))),
    ("updateWarnings", |i| json(update_warnings(i.get::<Option<_>>(0).as_ref(), i.get(1), i.get(2)))),
    ("youngDependencies", |i| json(young_dependencies(&i.get(0), &i.get::<Vec<_>>(1), i.get(2), i.get(3)))),
    ("noteText", |i| json(note_text(i.string(0)))),
    ("releaseNoteBlocks", |i| json(release_note_blocks(i.string(0)))),
    ("releaseSummary", |i| json(release_summary(i.string(0)))),
    // view
    ("relativeTime", |i| json(relative_time(i.string(0), i.get(1)))),
    ("evidenceStale", |i| json(evidence_stale(i.text(0), i.get(1), i.get(2)))),
    (
        "severityPresentation",
        |i| json!({ "label": severity_label(i.get(0)), "tone": severity_tone(i.get(0)) }),
    ),
    ("severityName", |i| json(severity_name(i.get(0)))),
    ("severitySegments", |i| json(severity_segments(&i.get::<Vec<_>>(0)))),
    ("compareFindings", |i| json(compare_findings(&i.get(0), &i.get(1)) as i8)),
    ("isEffectiveDay", |i| json(is_effective_day(i.text(0)))),
    ("supportStateLabel", |i| json(support_state_label(&i.get(0)))),
    ("findingSummary", |i| json(finding_summary(&i.get(0)))),
    ("uniqueRowLabels", |i| {
        let rows: Vec<(String, String)> =
            i.get::<Vec<_>>(0).into_iter().zip(i.get::<Vec<String>>(1)).collect();
        json(unique_row_labels(&rows, |row| row.0.clone(), |row| row.1.clone()))
    }),
    ("advisoryTone", |i| json(advisory_tone(&i.get::<Vec<_>>(0)))),
    ("workspaceLabel", |i| json(workspace_label(i.string(0)))),
    ("platformLabel", |i| json(platform_label(i.string(0)))),
    ("updateInstructions", |i| json(update_instructions(i.flag(0), i.string(1), i.string(2)))),
    ("updateHeadline", |i| {
        json(update_headline(i.get::<Option<_>>(0).as_ref(), i.get::<Option<_>>(1).as_ref(), i.flag(2)))
    }),
    ("appUpdateProgress", |i| match i.get(0) {
        AppUpdateState::Downloading { percent, transferred, total, .. } => {
            json(app_update_progress(percent, transferred, total))
        }
        state => panic!("{state:?} has no progress"),
    }),
    ("appUpdateReadyNote", |i| json(app_update_ready_note(i.string(0)))),
    ("showsAppUpdater", |i| json(shows_app_updater(i.get::<Option<_>>(0).as_ref(), i.flag(1)))),
    ("bootHostBadge", |i| json(boot_host_badge(i.string(0)))),
    ("firewallName", |i| json(firewall_name(i.string(0)))),
    ("lifecycleRows", |i| json(lifecycle_rows(i.string(0), i.get(1), i.flag(2), i.flag(3)))),
    ("restartAdvice", |i| json(restart_advice(i.get(0), i.flag(1), i.string(2)))),
    ("lifecycleNote", |i| json(lifecycle_note(i.string(0), i.flag(1)))),
    ("backgroundSummary", |i| json(background_summary(&i.get(0)))),
    ("backgroundSetup", |i| json(background_setup(i.string(0), i.flag(1)))),
    ("hostLabel", |i| json(host_label(i.get(0), i.string(1)))),
    ("findingCounts", |i| json(finding_counts(&i.get::<Vec<_>>(0), i.string(1)))),
    ("findingTotal", |i| json(finding_total(&i.get::<Vec<_>>(0), i.string(1)))),
    ("isNewFinding", |i| {
        let previous: Vec<Option<String>> = i.get(1);
        json(is_new_finding(&i.get(0), previous.first().map(Option::as_deref), i.text(2)))
    }),
    ("newestDetection", |i| json(newest_detection(&i.get::<Vec<_>>(0)))),
    ("dependencyFindings", |i| json(dependency_findings(&i.get(0), &i.get::<Vec<_>>(1)))),
    ("heldDependencies", |i| json(sorted(held_dependencies(&i.get(0), &i.get::<Vec<_>>(1))))),
    ("installationFindings", |i| json(installation_findings(&i.get::<Vec<_>>(0), i.string(1), &i.get(2)))),
    ("installationUpdate", |i| json(installation_update(&i.get::<Vec<_>>(0), i.string(1), &i.get(2)))),
    ("unlistedPcFindings", |i| json(unlisted_pc_findings(&i.get(0)))),
    ("runtimeNotices", |i| json(runtime_notices(&i.get::<Vec<_>>(0)))),
    ("dependencyUpgradeOption", |i| json(dependency_upgrade_option(&i.get(0), &i.get(1)))),
    ("pcUpdatesUnverified", |i| json(pc_updates_unverified(&i.get(0)))),
    ("pcUpdateHold", |i| json(pc_update_hold(i.flag(0), i.get::<Option<_>>(1).as_ref()))),
    ("findingUpgradeCommands", |i| {
        json(finding_upgrade_commands(&i.get(0), i.get::<Option<_>>(1).as_ref(), &i.get(2)))
    }),
    ("findingsRetained", |i| json(findings_retained(i.get(0)))),
    ("latestScanNotice", |i| json(latest_scan_notice(i.get(0)))),
    ("failedTargetCount", |i| json(failed_target_count(&i.get(0)))),
    ("unfinishedTargetCount", |i| {
        let wanted = i.string(1);
        let matches = |kind: TargetKind, id: &str| wanted == "all" || kind.as_str() == wanted || id == wanted;
        json(unfinished_target_count(&i.get(0), matches, i.string(2)))
    }),
    ("attentionGroups", |i| json(attention_groups(&i.get(0), i.get(1), i.string(2), i.get(3)))),
    ("localOnlyFilter", |i| json(local_only_filter(i.get(0)))),
    ("ruleLabel", |i| json(rule_label(&i.get(0), i.get(1)))),
    ("suppressedCount", |i| json(suppressed_count(&i.get(0)))),
    ("deliveryStatus", |i| json(delivery_status(&i.get(0)))),
    ("snoozeChoices", |i| json(snooze_choices(&i.get(0)))),
    ("canIgnore", |i| json(can_ignore(&i.get(0)))),
    ("filterInstallations", |i| {
        json(filter_installations(&i.get::<Vec<_>>(0), i.get(1), i.string(2), i.string(3)))
    }),
    ("groupInstallations", |i| json(group_installations(&i.get::<Vec<_>>(0)))),
    ("pcHeadline", |i| json(pc_headline(&i.get(0), i.flag(1)))),
    ("canUpdateInstallation", |i| json(can_update_installation(&i.get(0), i.flag(1)))),
    ("installationCandidate", |i| json(installation_candidate(&i.get(0), i.flag(1)))),
    ("pcUpdateState", |i| json(pc_update_state(&i.get(0)))),
    ("globalToolSourceState", |i| json(global_tool_source_state(&i.get(0)))),
    ("scanStage", |i| json(scan_stage(&i.get(0)))),
    ("scanDuration", |i| json(scan_duration(i.string(0), i.string(1)))),
    ("toolDetail", |i| json(tool_detail(&i.get(0)))),
    ("intervalOptions", |i| {
        let options = interval_options(&i.get::<Vec<_>>(0));
        // The web app's select holds strings.
        options.iter().map(|item| json!({ "value": item.value.to_string(), "label": item.label })).collect()
    }),
    // attention
    ("highestVersion", |i| {
        let versions: Vec<Option<String>> = i.get(0);
        json(highest_version(versions.iter().map(Option::as_deref)))
    }),
    ("attentionQueue", |i| {
        let queue = attention_queue(&attention_groups(&i.get(0), i.get(1), i.string(2), i.get(4)), i.flag(3));
        json!({
            "major": major_updates(&queue.updates),
            "names": finding_names(&queue.updates),
            "roles": queue.packages().map(package_role).collect::<Vec<_>>(),
            "queue": queue,
        })
    }),
    ("packageItems", |i| {
        let project: std::sync::Arc<Project> = i.get(0);
        json(package_items(&project.id, &project.name, Some(&project), true, &i.get::<Vec<_>>(1)))
    }),
    ("installedCopies", |i| json(installed_copies(&i.get::<Vec<_>>(0)))),
    ("missedLookups", |i| json(missed_lookups(&i.get(0)))),
    ("gapSummary", |i| json(gap_summary(&i.get(0), i.get::<Option<_>>(1).as_ref()))),
    ("advisoryTitle", |i| json(advisory_title(&i.get(0)))),
    ("advisoryName", |i| json(advisory_name(i.string(0)))),
    ("projectSummary", |i| json(project_summary(&i.get(0), &i.get::<Vec<_>>(1), i.string(2)))),
    // projects
    ("dependencyRows", |i| json(dependency_rows(&i.get(0), &i.get::<Vec<_>>(1)))),
    ("compareProjects", |i| {
        let open = |index| OpenProject {
            project: serde_json::from_value(i.0[index]["project"].clone()).expect("project"),
            open: serde_json::from_value(i.0[index]["open"].clone()).expect("findings"),
        };
        json(compare_projects(&open(0), &open(1)) as i8)
    }),
    ("usedIn", |i| json(used_in(&i.get::<Vec<_>>(0)))),
    ("matchesProject", |i| json(matches_project(&i.get(0), i.string(1)))),
    ("matchesDependency", |i| json(matches_dependency(&i.get(0), i.string(1)))),
    ("securityRows", |i| {
        let project = i.get(0);
        let rows = dependency_rows(&project, &i.get::<Vec<_>>(1));
        let table = dependency_table(&project, &rows, "", Some(DependencyView::Security));
        // Without a security row the table opens on another view.
        let rows = table.rows.into_iter().filter(|_| table.view == DependencyView::Security);
        rows.map(|row| row.key).collect()
    }),
    // drift
    ("versionDrift", |i| json(version_drift(&i.get(0)))),
    ("driftCoverage", |i| json(drift_coverage(&i.get(0)))),
    ("behindFirst", |i| version_drift(&i.get(0)).iter().map(|row| json(behind_first(&row.usages))).collect()),
    ("usageAction", |i| {
        let usage = DriftUsage {
            subject_id: String::new(),
            subject_label: String::new(),
            place: String::new(),
            name: String::new(),
            version: String::new(),
            behind: i.flag(1),
            command: i.get(2),
        };
        json(usage_action(
            if i.string(0) == "global" { DriftScope::Global } else { DriftScope::Projects },
            &usage,
            i.text(3),
        ))
    }),
    // diagnostics
    ("fileSize", |i| json(file_size(i.get(0)))),
    ("databaseText", |i| json(database_text(&i.get(0)))),
    ("diagnosticsReport", |i| json(diagnostics_report(&i.get(0), &i.get(1), i.string(2), i.flag(3)))),
];

#[test]
fn matches_the_web_interface() {
    let cases = GOLDEN["cases"].as_object().expect("cases");
    let runs: HashMap<_, _> = RUNS.iter().copied().collect();
    let mut names: Vec<_> = runs.keys().copied().filter(|name| !cases.contains_key(*name)).collect();
    names.extend(cases.keys().map(String::as_str).filter(|name| !runs.contains_key(name)));
    assert!(names.is_empty(), "without a runner or without cases: {names:?}");
    let mut failures = Vec::new();
    for (name, cases) in cases {
        let failed = cases.as_array().expect("case list").iter().enumerate().find_map(|(index, case)| {
            let expected = normal(case["output"].clone());
            let actual = normal(runs[name.as_str()](&Input(&case["input"])));
            (actual != expected).then(|| {
                format!("{name} #{index}\n   input {}\n     web {expected}\n    rust {actual}", case["input"])
            })
        });
        failures.extend(failed);
    }
    assert!(failures.is_empty(), "{} functions differ:\n{}", failures.len(), failures.join("\n"));
}

/// Rules the pages hold inside their components, so there is no TypeScript function to record.
#[test]
fn pages_open_on_what_matters() {
    let snapshot: MonitoringSnapshot =
        serde_json::from_value(GOLDEN["fixture"]["monitoring"].clone()).unwrap();
    let now = time_ms("2026-12-22T12:00:00Z").unwrap();
    let labels =
        |badges: Vec<Badge>| badges.into_iter().map(|badge| badge.label).collect::<Vec<_>>().join(", ");
    let finding = |id: &str| snapshot.findings.iter().find(|finding| finding.id == id).unwrap();

    let queue = attention_queue(&attention_groups(&snapshot, AttentionFilter::All, "", None), true);
    let rows = queue.row_keys();
    let open = |kind, key: &str, index| current_row(&rows, kind, key, index);
    assert_eq!(rows.first().unwrap(), "package:storefront:vite");
    assert_eq!(rows[rows.len() - 4..], ["updates", "lifecycle", "gap:api-gateway", "gap:legacy-admin"]);
    assert_eq!(open(None, "", 0).as_deref(), Some("package:storefront:vite"));
    assert_eq!(open(None, "lifecycle", 0).as_deref(), Some("lifecycle"));
    assert_eq!(
        open(None, "package:gone", 99).as_deref(),
        Some("gap:legacy-admin"),
        "the row now in its place"
    );
    assert_eq!(open(queue_kind(AttentionFilter::Coverage), "updates", 0).as_deref(), Some("gap:api-gateway"));
    assert_eq!(current_row(&[], None, "updates", 0), None);
    assert_eq!(current_row(&["updates".into()], Some(AttentionFilter::Lifecycle), "updates", 0), None);
    assert_eq!(queue_kind(AttentionFilter::Resolved), None);

    assert_eq!(
        labels(finding_badges(finding("u-zod-major"), 3, now)),
        "Update available, Major, Released 9 hours ago — wait until Dec 25"
    );
    assert_eq!(
        labels(finding_badges(finding("u-lodash"), 3, now)),
        "Update available, Patch, Release age unknown"
    );
    assert_eq!(labels(finding_badges(finding("GHSA-vite-0001"), 3, now)), "Critical advisory");
    assert_eq!(labels(update_kind_badges(Some("1.0.0"), Some("2.0.0-rc.1"))), "Major, Prerelease");
    let signals = [finding("l-request").clone(), finding("u-vite").clone()];
    assert_eq!(labels(package_signals(&signals, 3, now)), "Deprecated, Adds an install script");

    let storefront = snapshot.projects.iter().find(|project| project.id == "storefront").unwrap();
    let rows = dependency_rows(storefront, &snapshot.findings);
    let table = dependency_table(storefront, &rows, "", None);
    let names: Vec<_> = table.rows.iter().map(|row| row.items[0].name.as_str()).collect();
    assert_eq!((table.view, names), (DependencyView::Security, vec!["vite", "lodash", "ws", "esbuild"]));
    let searched = dependency_table(storefront, &rows, "apps/web", Some(DependencyView::Security));
    assert_eq!((searched.view, searched.rows.len()), (DependencyView::Compatible, 1), "nothing left in it");
    assert_eq!(dependency_row_name(&searched.rows[0]), "zod 4.1.0 in apps/web");
    assert_eq!(row_upgrades(storefront, &searched.rows[0]).len(), 1);

    let vite = storefront.dependencies.iter().find(|item| item.name == "vite").unwrap();
    let twice = [snapshot.findings.clone(), snapshot.findings.clone()].concat();
    let evidence = dependency_evidence(storefront, vite, &twice);
    let kinds: Vec<_> = evidence.findings.iter().map(|finding| finding.id.as_str()).collect();
    assert_eq!(kinds, ["GHSA-vite-0001", "GHSA-vite-0002", "u-vite"], "each finding once, most severe first");
    assert_eq!(evidence.uses.len(), 1);

    let step = |id: &str| {
        let project = snapshot.projects.iter().find(|project| project.id == id).unwrap();
        let findings: Vec<_> =
            snapshot.findings.iter().filter(|item| item.subject_id == id).cloned().collect();
        security_step(project, &findings)
    };
    let fixes = step("storefront");
    assert_eq!(
        (fixes.title.as_str(), fixes.text.as_str()),
        ("2 security fixes", "Listed fixes for 3 advisories.")
    );
    assert_eq!((fixes.commands.len(), fixes.review), (2, false));
    assert_eq!(copy_label(2), "Copy 2 commands");
    assert_eq!(step("api-gateway").text, "express 4.20.0 is the listed fix for 1 advisory.");
    assert_eq!(step("docs-site").title, "No advisories recorded");

    let projects = open_projects(&snapshot);
    let names: Vec<_> = projects.iter().map(|item| item.project.name.as_str()).collect();
    assert_eq!(names, ["storefront", "api-gateway", "mobile-app", "legacy-admin", "docs-site"]);

    let mut inventory = snapshot.inventory.clone();
    let groups = |inventory: &Inventory, filter, source: &str, query: &str| {
        let groups = tool_groups(inventory, filter, source, query);
        groups.into_iter().map(|group| group.source.as_str()).collect::<Vec<_>>().join(" ")
    };
    assert_eq!(groups(&inventory, InventoryFilter::All, "all", ""), "vendor npm bun");
    assert_eq!(groups(&inventory, InventoryFilter::All, "all", "claude"), "vendor");
    inventory.managers.as_mut().unwrap()[1].status = SourceStatus::Unavailable;
    assert_eq!(
        groups(&inventory, InventoryFilter::All, "all", "claude"),
        "vendor bun",
        "missing, not absent"
    );
    assert_eq!(groups(&inventory, InventoryFilter::Updates, "npm", ""), "npm");
}
