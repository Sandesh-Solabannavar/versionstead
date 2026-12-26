//! What the interface says about monitoring evidence: counts, labels, filters and coverage.

use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
    hash::Hash,
    sync::Arc,
};

use serde::Serialize;

use crate::{
    model::{
        ActiveScan, AppUpdate, AppUpdateState, AppUpdateStatus, CheckStatus, Dependency, DependencyOrigin,
        EvidenceStatus, Finding, FindingKind, FindingRule, GlobalToolSource, InstallOrigin, Installation,
        Inventory, Manager, MonitoringSnapshot, PROJECT_ICON_COLORS, Project, ProjectMode, Registry,
        RuleMode, RuntimeHost, RuntimeMode, ScanEvidence, ScanStage, Severity, SnapshotRuntime, SourceStatus,
        TargetKind, UpdateStatus, literals, vendor_updatable,
    },
    release::{ReleaseAgeKind, release_age},
    text::{Tone, compare, local_format, month_day, noun, plural, time_ms},
    upgrade::{dependency_upgrade_command, global_upgrade_command},
    versions::{parse_semver, update_badge, version_at_least},
};

literals!(InventoryFilter {
    All = "all", Updates = "updates", Current = "current", Unverified = "unverified",
});
impl InventoryFilter {
    pub const fn label(self) -> &'static str {
        match self {
            Self::All => "All tools",
            Self::Updates => "Updates available",
            Self::Current => "Up to date",
            Self::Unverified => "Unverified",
        }
    }
}
literals!(AttentionFilter {
    All = "all", New = "new", Updates = "updates", Advisories = "advisories", Lifecycle = "lifecycle",
    Coverage = "coverage", Suppressed = "suppressed", Resolved = "resolved",
});

const MINUTE: i64 = 60_000;
const DAY: i64 = 24 * 60 * MINUTE;

/// A coloured label; `title` explains it on hover.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Badge {
    pub label: String,
    pub tone: Tone,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<&'static str>,
}
impl Badge {
    pub fn new(label: impl Into<String>, tone: Tone) -> Self {
        Self { label: label.into(), tone, title: None }
    }
}

/// "5 minutes ago" or "in 2 hours": whole units rounded down, "just now" under 45 seconds.
pub fn relative_time(value: &str, now: i64) -> String {
    time_ms(value).map_or_else(|| "Unknown time".into(), |time| relative_ms(time, now))
}
/// `relative_time` for a time that is already read.
pub fn relative_ms(time: i64, now: i64) -> String {
    let elapsed = now - time;
    let age = elapsed.abs();
    if age < 45_000 {
        return if elapsed < 0 { "in under a minute" } else { "just now" }.into();
    }
    let units = [(30 * DAY, "month"), (DAY, "day"), (60 * MINUTE, "hour"), (MINUTE, "minute")];
    let (size, unit) = units.into_iter().find(|(size, _)| age >= *size).unwrap_or(units[3]);
    let span = plural((age / size).max(1) as usize, unit);
    if elapsed < 0 { format!("in {span}") } else { format!("{span} ago") }
}

/// Whether evidence is older than twice its scan interval. A pause does not make it fresher, and a
/// target that never succeeded has no age to call stale.
pub fn evidence_stale(last_success: Option<&str>, interval_minutes: f64, now: i64) -> bool {
    last_success
        .and_then(time_ms)
        .is_some_and(|time| (now - time) as f64 > 2.0 * interval_minutes * MINUTE as f64)
}

/// Unassessed risk ranks above low, so an unknown severity is never buried under it.
pub const SEVERITIES: [Severity; 6] = [
    Severity::Critical,
    Severity::High,
    Severity::Moderate,
    Severity::Unknown,
    Severity::Low,
    Severity::Info,
];
fn severity_rank(severity: Severity) -> usize {
    SEVERITIES.iter().position(|item| *item == severity).unwrap_or(SEVERITIES.len())
}
pub const fn severity_label(severity: Severity) -> &'static str {
    match severity {
        Severity::Critical => "Critical advisory",
        Severity::High => "High advisory",
        Severity::Moderate => "Moderate advisory",
        Severity::Unknown => "Unknown severity",
        Severity::Low => "Low advisory",
        Severity::Info => "Info advisory",
    }
}
pub const fn severity_tone(severity: Severity) -> Tone {
    match severity {
        Severity::Critical | Severity::High => Tone::Error,
        Severity::Moderate => Tone::Warning,
        Severity::Unknown | Severity::Low | Severity::Info => Tone::Neutral,
    }
}
/// A severity on its own, where the surroundings already say it is an advisory.
pub fn severity_name(severity: Severity) -> &'static str {
    severity_label(severity).trim_end_matches(" advisory")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct SeveritySegment {
    pub severity: Severity,
    pub count: usize,
}
/// The initials and the colour name a project (or a tool without a mark) gets from its name.
// ponytail: no Unicode compatibility folding, so a name like "ﬁx" can get other initials than the web
// interface; add a normalizer if real names need it.
pub fn project_identity(name: &str) -> (String, &'static str) {
    let name = name.trim();
    let words: Vec<&str> =
        name.split(|c: char| !c.is_alphanumeric()).filter(|word| !word.is_empty()).collect();
    let first: Vec<char> = words.first().unwrap_or(&"PR").chars().collect();
    let second = first[1..]
        .iter()
        .copied()
        .find(|c| c.is_numeric())
        .or_else(
            || if words.len() > 1 { words[words.len() - 1].chars().next() } else { first.last().copied() },
        )
        .unwrap_or(first[0]);
    let initials = [first[0], second].iter().flat_map(|c| c.to_uppercase()).take(2).collect();
    let lower = name.to_lowercase();
    let seed = if lower.is_empty() { "project" } else { &lower };
    let index = seed.chars().fold(0, |index, c| (index * 31 + c as usize) % PROJECT_ICON_COLORS.len());
    (initials, PROJECT_ICON_COLORS[index])
}
/// How many advisories there are at each severity in use, most severe first.
pub fn severity_segments<'a>(advisories: impl IntoIterator<Item = &'a Finding>) -> Vec<SeveritySegment> {
    let mut segments = SEVERITIES.map(|severity| SeveritySegment { severity, count: 0 });
    for finding in advisories {
        segments[severity_rank(finding.severity)].count += 1;
    }
    segments.into_iter().filter(|segment| segment.count > 0).collect()
}

/// Most severe first, whatever the name.
pub fn compare_severity(a: &Finding, b: &Finding) -> Ordering {
    severity_rank(a.severity).cmp(&severity_rank(b.severity))
}
/// Most severe first, then by name.
pub fn compare_findings(a: &Finding, b: &Finding) -> Ordering {
    compare_severity(a, b).then_with(|| compare(&a.name, &b.name))
}

/// Whether a lifecycle finding's date is a real YYYY-MM-DD day. A paired PC's value is not trusted, so
/// anything else reads as undated: neither shown nor compared.
pub fn is_effective_day(value: Option<&str>) -> bool {
    value.is_some_and(|value| {
        value.len() == 10
            && value.bytes().enumerate().all(|(index, b)| match index {
                4 | 7 => b == b'-',
                _ => b.is_ascii_digit(),
            })
            && time_ms(value).is_some()
    })
}

/// A lifecycle finding's support state: a deprecated package, or where a runtime line stands.
pub fn support_state_label(finding: &Finding) -> &'static str {
    if finding.package_name.is_some() {
        return "Deprecated";
    }
    match finding.severity {
        Severity::High => "End of life",
        Severity::Moderate => "End of life soon",
        // Low is out of active support, or leaving it later than the scan that saw it. A date that
        // cannot be read does not say which, so it reads as already out.
        _ => {
            let effective = finding.effective_date.as_deref();
            let leaves = effective.filter(|_| is_effective_day(effective)).and_then(time_ms);
            match (leaves, time_ms(&finding.last_seen_at)) {
                (Some(leaves), Some(seen)) if leaves > seen => "Leaving active support",
                _ => "Out of active support",
            }
        }
    }
}

/// What a finding says in a few words.
pub fn finding_summary(finding: &Finding) -> &'static str {
    match finding.kind {
        FindingKind::Advisory => severity_label(finding.severity),
        FindingKind::Coverage => "Incomplete check",
        FindingKind::Lifecycle => support_state_label(finding),
        FindingKind::Other => "Other finding",
        FindingKind::Update => "Update available",
    }
}

/// How far an update moves, as badges: its kind, and that its target is a prerelease.
pub fn update_kind_badges(installed: Option<&str>, candidate: Option<&str>) -> Vec<Badge> {
    let Some(badge) = update_badge(installed, candidate) else { return Vec::new() };
    let mut badges = vec![Badge { label: badge.label.into(), tone: badge.tone, title: badge.title }];
    if badge.prerelease {
        badges.push(Badge::new("Prerelease", Tone::Neutral));
    }
    badges
}
/// "Released 6 hours ago — wait until Oct 11", or "Release age unknown", while the cooldown is on.
pub fn release_age_badge(published_at: Option<&str>, cooldown_days: u32, now: i64) -> Option<Badge> {
    let age = release_age(published_at, cooldown_days, now)?;
    let tone = if age.kind == ReleaseAgeKind::TooNew { Tone::Warning } else { Tone::Neutral };
    Some(Badge::new(age.label, tone))
}
/// The badges a finding carries wherever it is listed.
pub fn finding_badges(finding: &Finding, cooldown_days: u32, now: i64) -> Vec<Badge> {
    match finding.kind {
        FindingKind::Coverage => vec![Badge::new(finding_summary(finding), Tone::Warning)],
        FindingKind::Update => {
            let mut badges = vec![Badge::new(finding_summary(finding), Tone::Info)];
            badges.extend(update_kind_badges(
                finding.installed_version.as_deref(),
                finding.available_version.as_deref(),
            ));
            badges.extend(update_signals(finding, cooldown_days, now));
            badges
        }
        _ => vec![Badge::new(finding_summary(finding), severity_tone(finding.severity))],
    }
}
fn update_signals(update: &Finding, cooldown_days: u32, now: i64) -> impl Iterator<Item = Badge> {
    let script = update.install_script == Some(true);
    script.then(|| Badge::new("Adds an install script", Tone::Warning)).into_iter().chain(release_age_badge(
        update.published_at.as_deref(),
        cooldown_days,
        now,
    ))
}
/// What a package's findings add beside its versions: a deprecation, an install script, a young release.
pub fn package_signals(findings: &[Finding], cooldown_days: u32, now: i64) -> Vec<Badge> {
    let deprecations =
        || findings.iter().filter(|item| item.kind == FindingKind::Lifecycle && item.package_name.is_some());
    let update = findings.iter().find(|item| item.kind == FindingKind::Update);
    let deprecated = deprecations().next().map(|_| Badge::new("Deprecated", advisory_tone(deprecations())));
    deprecated
        .into_iter()
        .chain(update.into_iter().flat_map(|update| update_signals(update, cooldown_days, now)))
        .collect()
}

/// A name for each item that is unique within the list, for a control that repeats on every row: the
/// base name, numbered ("(2 of 3)") only where it repeats. Keyed by the item's id.
pub fn unique_row_labels<T, K: Eq + Hash>(
    items: &[T],
    label: impl Fn(&T) -> String,
    id: impl Fn(&T) -> K,
) -> HashMap<K, String> {
    let mut totals = HashMap::<String, usize>::new();
    for item in items {
        *totals.entry(label(item)).or_default() += 1;
    }
    let mut seen = HashMap::<String, usize>::new();
    items
        .iter()
        .map(|item| {
            let base = label(item);
            let total = totals.get(&base).copied().unwrap_or(1);
            let position = seen.entry(base.clone()).or_default();
            *position += 1;
            (id(item), if total > 1 { format!("{base} ({position} of {total})") } else { base })
        })
        .collect()
}

/// The tone of a group of advisories: its most severe member decides.
pub fn advisory_tone<'a>(findings: impl IntoIterator<Item = &'a Finding>) -> Tone {
    findings.into_iter().map(|finding| severity_tone(finding.severity)).fold(Tone::Neutral, |worst, tone| {
        match (worst, tone) {
            (Tone::Error, _) | (_, Tone::Error) => Tone::Error,
            (Tone::Warning, _) | (_, Tone::Warning) => Tone::Warning,
            _ => Tone::Neutral,
        }
    })
}

pub fn workspace_label(importer: &str) -> &str {
    if importer == "." { "root" } else { importer }
}
pub fn platform_label(platform: &str) -> &str {
    match platform {
        "win32" => "Windows",
        "darwin" => "macOS",
        "linux" => "Linux",
        other => other,
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LifecycleRow {
    pub title: &'static str,
    pub text: String,
    pub badge: Option<Badge>,
}

const SIGN_OUT_UNAVAILABLE: &str =
    "Background monitoring after sign-out is not available yet on this platform.";
const fn service_command(packaged: bool) -> &'static str {
    if packaged { "versionstead service" } else { "node scripts/versionstead.mjs service" }
}

/// How to move to a newer release by hand: its package for an installed app, a pull and rebuild for a checkout.
pub fn update_instructions(packaged: bool, version: &str, platform: &str) -> String {
    match (packaged, platform) {
        (true, "linux") => format!(
            "Download the AppImage or Versionstead-{version}-amd64.deb under Assets, whichever you installed. Replace the AppImage file, or install the package with apt, then run versionstead service restart if you use the background service. Your settings and data are kept."
        ),
        (true, _) => format!(
            "Download Versionstead-Setup-{version}.exe under Assets and run it. It installs over this version and keeps your settings and data."
        ),
        _ => "This checkout runs from source: pull the latest commits and rebuild to update it.".into(),
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct UpdateHeadline {
    pub title: String,
    pub detail: String,
    pub verified: bool,
}
/// The update drawer's headline. What the in-app updater is doing outranks the last release check.
pub fn update_headline(
    update: Option<&AppUpdate>,
    app: Option<&AppUpdateState>,
    packaged: bool,
) -> UpdateHeadline {
    let version = update.map(|update| update.current_version.as_str()).filter(|version| !version.is_empty());
    let detail = match version {
        None => "Installed version unknown".into(),
        Some(version) if packaged => format!("You have {version}"),
        Some(version) => format!("Source build {version}"),
    };
    let title = match app {
        Some(AppUpdateState::Downloading { version, .. }) => format!("Version {version} is available"),
        Some(AppUpdateState::Downloaded { version }) => format!("Version {version} is ready"),
        Some(AppUpdateState::Installing { version }) => format!("Installing version {version}"),
        _ => match update.map(|update| update.status) {
            Some(AppUpdateStatus::Checking) => "Checking for updates".into(),
            Some(AppUpdateStatus::Available) => {
                let latest = update.and_then(|update| update.latest_version.as_deref());
                format!("Version {} is available", latest.unwrap_or("null"))
            }
            Some(AppUpdateStatus::Current) => {
                return if packaged {
                    UpdateHeadline {
                        title: "Versionstead is up to date".into(),
                        detail: format!("Version {}", version.unwrap_or_default()),
                        verified: true,
                    }
                } else {
                    UpdateHeadline {
                        title: "This build matches the latest release".into(),
                        detail,
                        verified: true,
                    }
                };
            }
            Some(AppUpdateStatus::Unpublished) => "No stable release yet".into(),
            Some(AppUpdateStatus::Failed) => "Could not check for updates".into(),
            Some(AppUpdateStatus::Idle) | None => "Not checked yet".into(),
        },
    };
    UpdateHeadline { title, detail, verified: false }
}

/// How much of the update has arrived: megabytes, or a percentage while the size is unknown.
pub fn app_update_progress(percent: u8, transferred: u64, total: u64) -> String {
    let mb = |bytes: u64| bytes.saturating_add(500_000) / 1_000_000;
    if total == 0 { format!("{percent}%") } else { format!("{} of {} MB", mb(transferred), mb(total)) }
}
pub fn app_update_ready_note(version: &str) -> String {
    format!(
        "Versionstead closes, installs {version} and opens again. Your settings, data and background service are kept."
    )
}
/// Whether the sidebar shows the in-app updater: it must be supported, and either the coordinator
/// reports a release or the updater has moved past idle.
pub fn shows_app_updater(updater: Option<&AppUpdateState>, available: bool) -> bool {
    match updater {
        None | Some(AppUpdateState::Unsupported) => false,
        Some(AppUpdateState::Idle) => available,
        Some(_) => true,
    }
}

/// What a connected background host is called. One place, so nothing calls a host that starts at login
/// a boot host.
pub fn boot_host_badge(platform: &str) -> &'static str {
    match platform {
        "win32" => "Sign-in task",
        "darwin" => "LaunchAgent",
        "linux" => "User service",
        _ => "Background host",
    }
}
/// The firewall the owner opens the sharing port in, named for the coordinator's platform.
pub fn firewall_name(platform: &str) -> &'static str {
    if platform == "win32" { "Windows Firewall" } else { "your firewall" }
}

/// The startup and sign-out rows of Background service, for the coordinator host's platform. The tray
/// belongs to the desktop app; on macOS it is in the menu bar.
pub fn lifecycle_rows(platform: &str, host: RuntimeHost, desktop: bool, packaged: bool) -> Vec<LifecycleRow> {
    let mac = platform == "darwin";
    let boot = host == RuntimeHost::BootTask;
    let row = |title: &'static str, text: &str, label: &str, tone: Tone| LifecycleRow {
        title,
        text: text.into(),
        badge: Some(Badge::new(label, tone)),
    };
    let startup = |title: &'static str, connected: &str, missing: &str| {
        if boot {
            row(title, connected, boot_host_badge(platform), Tone::Info)
        } else {
            row(title, missing, "Setup required", Tone::Warning)
        }
    };
    let tray = desktop.then(|| {
        if mac {
            row(
                "When the window closes",
                "Electron remains in the menu bar. Reopen the app or pause schedules from its menu bar icon.",
                "Menu bar",
                Tone::Neutral,
            )
        } else {
            row(
                "When the window closes",
                "Electron remains in the system tray. Reopen the app or pause schedules from its tray menu.",
                "Tray",
                Tone::Neutral,
            )
        }
    });
    let (first, after, last) = match platform {
        "darwin" => (
            Some(startup(
                "macOS login",
                "Connected to the LaunchAgent host. It starts when you log in and keeps running when the app quits.",
                "No LaunchAgent host is connected. This coordinator belongs to the app session.",
            )),
            if boot {
                row(
                    "After logout",
                    "macOS stops LaunchAgents when you log out, so monitoring pauses until you log in again.",
                    "Login session only",
                    Tone::Neutral,
                )
            } else {
                row(
                    "After logout",
                    "Monitoring ends at logout. Install the LaunchAgent host to start it again at your next login.",
                    "Not configured",
                    Tone::Warning,
                )
            },
            None,
        ),
        "linux" => (
            Some(startup(
                "Linux startup",
                "Connected to the systemd user service. It starts at login, or at boot when lingering is enabled.",
                "No systemd user service is connected. This coordinator belongs to the app session.",
            )),
            if boot {
                row(
                    "After logout",
                    &format!(
                        "With lingering enabled the service keeps scanning after logout; run {} status to see whether lingering is on. Provider and paired-PC credentials stay locked in your keyring until you log in.",
                        service_command(packaged)
                    ),
                    "Verify lingering",
                    Tone::Info,
                )
            } else {
                row(
                    "After logout",
                    "Monitoring ends at logout. Install the systemd user service with lingering to keep scanning.",
                    "Not configured",
                    Tone::Warning,
                )
            },
            None,
        ),
        "win32" => (
            Some(startup(
                "Windows sign-in",
                "Connected to the Windows sign-in task. It starts when you sign in, runs without a window and restarts within a minute.",
                "No Windows sign-in task is connected. This coordinator belongs to the app session.",
            )),
            if boot {
                row(
                    "After Windows sign-out",
                    "Monitoring pauses when you sign out and resumes when you sign in. Lock the screen instead of signing out to keep monitoring.",
                    "Signed-in only",
                    Tone::Neutral,
                )
            } else {
                row(
                    "After Windows sign-out",
                    &format!(
                        "{} Install the Windows sign-in task to start monitoring when you sign in.",
                        if desktop {
                            "A tray process cannot survive sign-out."
                        } else {
                            "Monitoring ends at sign-out."
                        }
                    ),
                    "Not configured",
                    Tone::Warning,
                )
            },
            Some(LifecycleRow {
                title: "Account and folder coverage",
                text: "The sign-in task runs as you, so it sees your own global tools: npm, Bun and AI coding CLIs. Inaccessible folders and unverified package origins produce explicit coverage errors.".into(),
                badge: None,
            }),
        ),
        _ => (None, row("After sign-out", SIGN_OUT_UNAVAILABLE, "Not available", Tone::Neutral), None),
    };
    first.into_iter().chain(tray).chain([after]).chain(last).collect()
}

fn supported(platform: &str) -> bool {
    matches!(platform, "win32" | "darwin" | "linux")
}

/// How to restart monitoring when the interface is newer than its coordinator. A boot host has its own script.
pub fn restart_advice(host: RuntimeHost, desktop: bool, platform: &str) -> String {
    match (host == RuntimeHost::BootTask, desktop) {
        (true, _) if supported(platform) => "Run versionstead service restart.".into(),
        (true, _) => "Restart the background host that runs this coordinator.".into(),
        (_, true) => format!(
            "Quit Versionstead UI from the {} and launch the rebuilt desktop app. It replaces an older session coordinator automatically.",
            if platform == "darwin" { "menu bar icon" } else { "tray" }
        ),
        _ => "Restart the coordinator, or launch the rebuilt desktop app, which replaces an older session coordinator automatically.".into(),
    }
}

/// The closing note of Background service.
pub fn lifecycle_note(platform: &str, packaged: bool) -> String {
    let pausing =
        "Pausing schedules keeps the coordinator running. A sleeping or powered-off PC cannot scan.";
    if supported(platform) {
        format!(
            "Startup registration uses {} install; Stop monitoring keeps it installed. {pausing}",
            service_command(packaged)
        )
    } else {
        pausing.into()
    }
}

/// What Connections says about background monitoring on the coordinator's platform.
pub fn background_summary(runtime: &SnapshotRuntime) -> String {
    let platform = runtime.platform.as_str();
    if runtime.host == RuntimeHost::BootTask {
        return match platform {
            "win32" => "Windows sign-in task is configured. It runs while you are signed in.",
            "darwin" => "LaunchAgent host is configured. It runs while you are logged in.",
            "linux" => "systemd user service is configured. Verify lingering for monitoring after logout.",
            _ => "Background host is configured. Verify connectivity and scan history.",
        }
        .into();
    }
    if runtime.mode == RuntimeMode::Background {
        return "Background host. The app window can stay closed.".into();
    }
    let advice = match platform {
        "win32" => "Install the Windows sign-in task to start monitoring when you sign in.",
        "darwin" => "Install the LaunchAgent host to start monitoring at login.",
        "linux" => "Install the systemd user service to monitor outside the app session.",
        _ => SIGN_OUT_UNAVAILABLE,
    };
    format!("Monitoring keeps running when the app window closes. {advice}")
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct BackgroundSetup {
    pub summary: &'static str,
    pub intro: &'static str,
    pub command: String,
    pub label: &'static str,
    pub note: &'static str,
}
/// The copyable startup command on Background service, or `None` where none exists.
pub fn background_setup(platform: &str, packaged: bool) -> Option<BackgroundSetup> {
    let (summary, source, label, note) = match platform {
        "win32" => (
            "Windows sign-in task setup",
            "From the Versionstead project folder, after pnpm build, run this with Node.js 24:",
            "Copy Windows sign-in task setup command",
            "The task runs while you are signed in, without a window. Lock the screen instead of signing out to keep monitoring.",
        ),
        "darwin" => (
            "macOS LaunchAgent setup",
            "From the Versionstead project folder, after pnpm build, run this in Terminal with Node.js 24:",
            "Copy macOS LaunchAgent setup command",
            "The LaunchAgent runs from login to logout. Protected credentials use your login keychain.",
        ),
        "linux" => (
            "Linux user service setup",
            "From the Versionstead project folder, after pnpm build, run this with Node.js 24:",
            "Copy Linux user service setup command",
            "--linger keeps the service running before login and after logout; keyring credentials stay locked until you log in. Leave it out to monitor only while logged in.",
        ),
        _ => return None,
    };
    let linger = if platform == "linux" { " --linger" } else { "" };
    Some(BackgroundSetup {
        summary,
        intro: if packaged { "In a terminal, run:" } else { source },
        command: format!("{} install{linger}", service_command(packaged)),
        label,
        note,
    })
}

/// The host line on Settings › General.
pub fn host_label(host: RuntimeHost, platform: &str) -> &'static str {
    match (host == RuntimeHost::BootTask, platform) {
        (false, _) => "Signed-in session",
        (true, "win32") => "Windows sign-in task",
        (true, "darwin") => "macOS LaunchAgent",
        (true, "linux") => "systemd user service",
        _ => "Background host",
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct FindingCounts {
    pub packages: usize,
    pub updates: usize,
    pub advisories: usize,
    pub lifecycle: usize,
    pub other: usize,
    pub incomplete: usize,
}

pub fn finding_counts<'a>(findings: impl IntoIterator<Item = &'a Finding>, device_id: &str) -> FindingCounts {
    let mut packages = HashSet::new();
    let mut incomplete = HashSet::new();
    let mut unique = HashSet::new();
    for finding in findings {
        if finding.kind == FindingKind::Coverage {
            incomplete.insert(finding.id.as_str());
            continue;
        }
        let pc = finding.subject_id == device_id;
        let (name, package) = (finding.name.as_str(), finding.package_name.as_deref());
        let installed = finding.installed_version.as_deref();
        // Repeated importers of one project count once. A global tool's findings share its manager, name,
        // package and installed version, so they are one package; their ids still keep each finding apart.
        // ponytail: the same tool in two roots of one manager counts as one package; needs a root on the finding.
        let key = if pc {
            (finding.source.as_str(), Some(name), package, installed)
        } else {
            (finding.subject_id.as_str(), None, Some(package.unwrap_or(name)), installed)
        };
        // A runtime line's notice, or a newer kind without a package, is not about a package.
        if !matches!(finding.kind, FindingKind::Lifecycle | FindingKind::Other) || package.is_some() {
            packages.insert((pc, key));
        }
        let detail = match finding.kind {
            _ if pc => finding.id.as_str(),
            FindingKind::Advisory => finding.advisory_url.as_deref().unwrap_or(&finding.id),
            _ => "",
        };
        let place = (!pc).then_some((key, finding.source.as_str(), finding.available_version.as_deref()));
        unique.insert((finding.kind, detail, place));
    }
    let count = |kind| unique.iter().filter(|(item, ..)| *item == kind).count();
    FindingCounts {
        packages: packages.len(),
        updates: count(FindingKind::Update),
        advisories: count(FindingKind::Advisory),
        lifecycle: count(FindingKind::Lifecycle),
        other: count(FindingKind::Other),
        incomplete: incomplete.len(),
    }
}
/// A tab's badge for the findings it lists: unique package findings plus incomplete checks.
pub fn finding_total<'a>(findings: impl IntoIterator<Item = &'a Finding>, device_id: &str) -> usize {
    let counts = finding_counts(findings, device_id);
    counts.updates + counts.advisories + counts.lifecycle + counts.other + counts.incomplete
}

/// Whether the owner has not seen a finding yet: detected after the time they last marked everything as
/// seen. Until they first do, new means found after the target's previous successful scan. `Some(None)`
/// means the latest success was the first, so everything is new; `None` (older evidence) is unknown, so
/// nothing is.
pub fn is_new_finding(
    finding: &Finding,
    previous_success: Option<Option<&str>>,
    reviewed_at: Option<&str>,
) -> bool {
    let after = |time| {
        time_ms(&finding.detected_at).zip(time_ms(time)).is_some_and(|(detected, time)| detected > time)
    };
    match (reviewed_at, previous_success) {
        (Some(reviewed), _) => after(reviewed),
        (None, None) => false,
        (None, Some(None)) => true,
        (None, Some(Some(previous))) => after(previous),
    }
}
/// The latest detection among findings on screen: what "Mark all as seen" records, so one that arrives
/// while the owner is reading stays new. `None` when no time can be read.
pub fn newest_detection(findings: &[Finding]) -> Option<&str> {
    let times = findings.iter().rev().filter_map(|finding| Some((time_ms(&finding.detected_at)?, finding)));
    times.max_by_key(|(time, _)| *time).map(|(_, finding)| finding.detected_at.as_str())
}

/// The last part of an advisory's address, which names it.
pub fn advisory_name(url: &str) -> &str {
    url.split('/').rfind(|part| !part.is_empty()).unwrap_or("Advisory")
}

pub(crate) fn concerns_dependency(finding: &Finding, dependency: &Dependency) -> bool {
    dependency.origin == DependencyOrigin::Registry
        && finding.kind != FindingKind::Coverage
        && finding.package_name.as_ref() == Some(&dependency.package_name)
        && finding.name == dependency.name
        && finding.installed_version == dependency.resolved
        && (matches!(finding.kind, FindingKind::Advisory | FindingKind::Lifecycle)
            || finding.available_version.as_ref()
                == dependency.available_version.as_ref().or(dependency.latest_version.as_ref()))
}
pub fn dependency_findings(dependency: &Dependency, findings: &[Finding]) -> Vec<Finding> {
    findings.iter().filter(|finding| concerns_dependency(finding, dependency)).cloned().collect()
}

/// Dependencies whose update a snooze or ignore rule hides, so bulk commands leave them out.
pub fn held_dependencies(project: &Project, findings: &[Finding]) -> HashSet<String> {
    // Few findings are hidden by a rule, so only those are matched against each dependency.
    let hidden: Vec<_> = findings
        .iter()
        .filter(|finding| finding.kind == FindingKind::Update && finding.rule_id.is_some())
        .collect();
    project
        .dependencies
        .iter()
        .filter(|dependency| hidden.iter().any(|finding| concerns_dependency(finding, dependency)))
        .map(|dependency| dependency.id.clone())
        .collect()
}

fn concerns_installation(finding: &Finding, device_id: &str, installation: &Installation) -> bool {
    finding.subject_id == device_id
        && (finding.kind == FindingKind::Lifecycle
            || (finding.kind == FindingKind::Update
                && installation.available_version.is_some()
                && finding.available_version == installation.available_version))
        && finding.name == installation.name
        && finding.package_name == installation.package_id
        && finding.installed_version.as_ref() == Some(&installation.version)
        && finding.source == installation.source
}
/// A global tool's own findings on this PC: its deprecation notice and its update to the candidate it has
/// now. A finding for another candidate is stale, so a row never marks it.
pub fn installation_findings(
    findings: &[Finding],
    device_id: &str,
    installation: &Installation,
) -> Vec<Finding> {
    findings
        .iter()
        .filter(|finding| concerns_installation(finding, device_id, installation))
        .cloned()
        .collect()
}
/// The update finding for the release this global tool would be updated to, if there is one.
pub fn installation_update<'a>(
    findings: &'a [Finding],
    device_id: &str,
    installation: &Installation,
) -> Option<&'a Finding> {
    findings.iter().find(|finding| {
        finding.kind == FindingKind::Update && concerns_installation(finding, device_id, installation)
    })
}
/// A PC's own findings that no row of its tool list shows, such as a runtime near end of life. An update
/// always belongs to a row: one that matches none is for a candidate since replaced.
pub fn unlisted_pc_findings(snapshot: &MonitoringSnapshot) -> Vec<Finding> {
    let device = &snapshot.device.id;
    let mut findings: Vec<_> = snapshot
        .findings
        .iter()
        .filter(|finding| {
            finding.subject_id == *device
                && finding.kind != FindingKind::Update
                && finding.rule_id.is_none()
                && !snapshot
                    .inventory
                    .installations
                    .iter()
                    .any(|item| concerns_installation(finding, device, item))
        })
        .cloned()
        .collect();
    findings.sort_by(compare_findings);
    findings
}

/// A project's runtime notices, most severe first: lifecycle findings that name no package and so have no
/// dependency row to appear on.
pub fn runtime_notices(findings: &[Finding]) -> Vec<Finding> {
    let mut notices: Vec<_> = findings
        .iter()
        .filter(|finding| finding.kind == FindingKind::Lifecycle && finding.package_name.is_none())
        .cloned()
        .collect();
    notices.sort_by(compare_findings);
    notices
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct UpgradeOption {
    #[serde(rename = "where")]
    pub place: String,
    pub command: String,
    pub version: String,
}
/// One option per command, in the order each command first appeared.
pub(crate) fn unique_options(options: impl IntoIterator<Item = UpgradeOption>) -> Vec<UpgradeOption> {
    let mut unique: Vec<UpgradeOption> = Vec::new();
    for option in options {
        match unique.iter_mut().find(|item| item.command == option.command) {
            Some(item) => *item = option,
            None => unique.push(option),
        }
    }
    unique
}

/// The command for a dependency's checked candidate: the compatible release, else the latest.
pub fn dependency_upgrade_option(project: &Project, dependency: &Dependency) -> Option<UpgradeOption> {
    if dependency.version_status != Some(CheckStatus::Checked) {
        return None;
    }
    let version = dependency.available_version.as_deref().or(dependency.latest_version.as_deref())?;
    Some(UpgradeOption {
        place: workspace_label(&dependency.importer).into(),
        command: dependency_upgrade_command(project, dependency, Some(version))?,
        version: version.into(),
    })
}

fn scanning(snapshot: &MonitoringSnapshot, id: &str) -> bool {
    snapshot
        .scan_progress
        .as_ref()
        .and_then(|progress| progress.active.as_ref())
        .is_some_and(|active| active.target_id == id)
}
fn queued(snapshot: &MonitoringSnapshot, id: &str) -> bool {
    snapshot
        .scan_progress
        .as_ref()
        .is_some_and(|progress| progress.queued.iter().any(|target| target.target_id == id))
}

/// Whether the PC's update results are unverified or in flux (a failed or running scan or check), so that
/// nothing built from them should be offered.
pub fn pc_updates_unverified(snapshot: &MonitoringSnapshot) -> bool {
    let Inventory { evidence, update_evidence, .. } = &snapshot.inventory;
    matches!(evidence.status, EvidenceStatus::Scanning | EvidenceStatus::Failed)
        || update_evidence.as_ref().is_some_and(|evidence| evidence.status == EvidenceStatus::Failed)
        || snapshot.scan_progress.as_ref().is_some_and(|progress| {
            progress.active.as_ref().is_some_and(|active| active.kind == TargetKind::Pc)
                || progress.queued.iter().any(|target| target.kind == TargetKind::Pc)
        })
}
/// Why Update now and the commands built from the PC's update results are held back, as the start of a
/// sentence; `None` when they are not.
pub fn pc_update_hold(connected: bool, snapshot: Option<&MonitoringSnapshot>) -> Option<&'static str> {
    if !connected {
        return Some("Reconnect to the coordinator");
    }
    snapshot.is_some_and(pc_updates_unverified).then_some("Finish a successful PC scan")
}

/// Upgrade commands for a finding, one per distinct place it applies: a finding names neither its
/// workspace nor its manager. An advisory offers its dependency's update only when that reaches the
/// provider-listed fixed version. PC commands wait while its update results are unverified.
pub fn finding_upgrade_commands(
    finding: &Finding,
    project: Option<&Project>,
    pc: &MonitoringSnapshot,
) -> Vec<UpgradeOption> {
    if let Some(project) = project {
        let fixed = finding.available_version.as_deref();
        return unique_options(
            project
                .dependencies
                .iter()
                .filter(|dependency| concerns_dependency(finding, dependency))
                .filter_map(|dependency| dependency_upgrade_option(project, dependency))
                .filter(|option| {
                    finding.kind == FindingKind::Update
                        || (fixed.is_some() && version_at_least(Some(&option.version), fixed))
                }),
        );
    }
    if finding.kind != FindingKind::Update || pc_updates_unverified(pc) {
        return Vec::new();
    }
    let concerns = |tool: &&Installation| {
        tool.update_status == UpdateStatus::Available
            && tool.name == finding.name
            && tool.package_id.as_ref().unwrap_or(&tool.name)
                == finding.package_name.as_ref().unwrap_or(&finding.name)
            && Some(&tool.version) == finding.installed_version.as_ref()
            && tool.available_version == finding.available_version
    };
    unique_options(pc.inventory.installations.iter().filter(concerns).filter_map(|tool| {
        let version = tool.available_version.as_deref().filter(|version| !version.is_empty())?;
        let place = match (tool.vendor, &tool.system, tool.manager) {
            (Some(vendor), ..) => vendor.source(),
            (_, Some(_), _) => &tool.source,
            (.., Some(Manager::Bun)) => "Bun",
            _ => "npm",
        };
        let command = global_upgrade_command(tool, Some(version))?;
        Some(UpgradeOption { place: place.into(), command, version: version.into() })
    }))
}

fn incomplete_evidence(evidence: &ScanEvidence) -> bool {
    !matches!(evidence.status, EvidenceStatus::Complete | EvidenceStatus::Scanning)
}
/// Whether a target's findings were kept from earlier scans rather than confirmed by its last one.
pub fn findings_retained(status: EvidenceStatus) -> bool {
    matches!(status, EvidenceStatus::Failed | EvidenceStatus::Unsupported)
}
/// What a dialog built from earlier evidence adds when the latest scan did not confirm it.
pub fn latest_scan_notice(status: EvidenceStatus) -> Option<&'static str> {
    match status {
        EvidenceStatus::Failed => Some("The latest scan failed."),
        EvidenceStatus::Unsupported => Some("The latest scan is unsupported."),
        _ => None,
    }
}
fn retryable(evidence: &ScanEvidence) -> bool {
    matches!(evidence.status, EvidenceStatus::Failed | EvidenceStatus::Partial)
}
/// Targets whose last attempt failed or left gaps: what Retry failed checks rescans.
pub fn failed_target_count(snapshot: &MonitoringSnapshot) -> usize {
    let Inventory { evidence, update_evidence, .. } = &snapshot.inventory;
    let pc = retryable(evidence) || update_evidence.as_ref().is_some_and(retryable);
    usize::from(pc) + snapshot.projects.iter().filter(|project| retryable(&project.evidence)).count()
}

/// Targets other than `except` whose checks failed or left gaps. The idle scan line names only the last
/// scan, so without this a success would cover up a failure just before it.
pub fn unfinished_target_count(
    snapshot: &MonitoringSnapshot,
    matches: impl Fn(TargetKind, &str) -> bool,
    except: &str,
) -> usize {
    let Inventory { evidence, update_evidence, .. } = &snapshot.inventory;
    let pc = retryable(evidence) || update_evidence.as_ref().is_some_and(retryable);
    let projects = snapshot.projects.iter();
    let projects =
        projects.map(|project| (TargetKind::Project, project.id.as_str(), retryable(&project.evidence)));
    std::iter::once((TargetKind::Pc, snapshot.device.id.as_str(), pc))
        .chain(projects)
        .filter(|(kind, id, failed)| *failed && *id != except && matches(*kind, id))
        .count()
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AttentionGroup {
    pub id: String,
    pub label: String,
    pub kind: TargetKind,
    pub project: Option<Arc<Project>>,
    pub evidence: ScanEvidence,
    pub findings: Vec<Finding>,
    pub counts: FindingCounts,
    pub active: bool,
    pub queued: bool,
    /// Its evidence is out of date and no scan of it is running or waiting.
    pub stale: bool,
}
impl AttentionGroup {
    /// How a list names the group: the PC the window is on reads "This PC".
    pub fn title(&self) -> &str {
        if self.kind == TargetKind::Pc { "This PC" } else { &self.label }
    }
    /// Whether it is listed only because its evidence is out of date: its last checks did finish.
    pub fn only_stale(&self) -> bool {
        self.stale && self.counts.incomplete == 0
    }
}

/// Pass `now` to also list, under all, targets with nothing to show but evidence that is out of date.
pub fn attention_groups(
    snapshot: &MonitoringSnapshot,
    filter: AttentionFilter,
    query: &str,
    now: Option<i64>,
) -> Vec<Arc<AttentionGroup>> {
    let search = query.trim().to_lowercase();
    let kind = match filter {
        AttentionFilter::Updates => Some(FindingKind::Update),
        AttentionFilter::Advisories => Some(FindingKind::Advisory),
        AttentionFilter::Lifecycle => Some(FindingKind::Lifecycle),
        AttentionFilter::Coverage => Some(FindingKind::Coverage),
        // These show every kind.
        _ => None,
    };
    let source: Vec<&Finding> = if filter == AttentionFilter::Resolved {
        snapshot.resolved_findings.iter().flatten().map(|resolved| &resolved.finding).collect()
    } else {
        snapshot.findings.iter().collect()
    };
    let settings = &snapshot.settings;
    let reviewed_at = settings.reviewed_at.as_deref();
    // Snoozed and ignored findings appear only in their own view.
    let hidden_view = filter == AttentionFilter::Suppressed;
    // A snoozed incomplete check takes its target out of the incomplete count; its evidence keeps its status.
    let snoozed_gap = |id: &str| {
        snapshot.findings.iter().any(|finding| {
            finding.kind == FindingKind::Coverage && finding.rule_id.is_some() && finding.subject_id == id
        })
    };
    let group = |id: &str,
                 label: &str,
                 project: Option<&Arc<Project>>,
                 evidence: &ScanEvidence,
                 gaps: bool,
                 previous_success: &Option<Option<String>>| {
        let incomplete = gaps && !snoozed_gap(id);
        let path = project.map_or("", |project| &project.path);
        let matches_target = format!("{label} {path}").to_lowercase().contains(&search);
        let since = previous_success.as_ref().map(Option::as_deref);
        let mut findings: Vec<Finding> = source
            .iter()
            .filter(|finding| {
                finding.subject_id == id
                    && finding.rule_id.is_some() == hidden_view
                    && kind.is_none_or(|kind| finding.kind == kind)
                    && (filter != AttentionFilter::New || is_new_finding(finding, since, reviewed_at))
                    && (matches_target
                        || format!(
                            "{} {} {} {}",
                            finding.name,
                            finding.package_name.as_deref().unwrap_or_default(),
                            finding.source,
                            finding.description
                        )
                        .to_lowercase()
                        .contains(&search))
            })
            .map(|finding| (*finding).clone())
            .collect();
        findings.sort_by(compare_findings);
        let active = scanning(snapshot, id) || evidence.status == EvidenceStatus::Scanning;
        let queued = queued(snapshot, id);
        let interval =
            if project.is_some() { settings.project_interval_minutes } else { settings.pc_interval_minutes };
        let stale = !active
            && !queued
            && now.is_some_and(|now| evidence_stale(evidence.last_success.as_deref(), interval, now));
        let listed = match filter {
            AttentionFilter::All => incomplete || active || queued || stale,
            AttentionFilter::Coverage => incomplete,
            _ => false,
        };
        let diagnostic = || {
            matches_target
                || evidence
                    .errors
                    .iter()
                    .chain(&evidence.coverage)
                    .any(|text| text.to_lowercase().contains(&search))
        };
        if findings.is_empty() && !(listed && diagnostic()) {
            return None;
        }
        let mut counts = finding_counts(&findings, &snapshot.device.id);
        counts.incomplete = counts.incomplete.max(incomplete.into());
        Some(Arc::new(AttentionGroup {
            id: id.into(),
            label: label.into(),
            kind: if project.is_some() { TargetKind::Project } else { TargetKind::Pc },
            project: project.cloned(),
            evidence: evidence.clone(),
            findings,
            counts,
            active,
            queued,
            stale,
        }))
    };
    let Inventory { evidence, update_evidence, .. } = &snapshot.inventory;
    let update_gaps = update_evidence.as_ref().is_some_and(incomplete_evidence);
    let shown = update_evidence
        .as_ref()
        .filter(|_| filter == AttentionFilter::Updates || (!incomplete_evidence(evidence) && update_gaps));
    let pc = group(
        &snapshot.device.id,
        &snapshot.device.label,
        None,
        shown.unwrap_or(evidence),
        incomplete_evidence(evidence) || update_gaps,
        &evidence.previous_success,
    );
    let projects = snapshot.projects.iter().filter_map(|project| {
        let failed = |dependency: &Dependency| {
            dependency.version_status == Some(CheckStatus::Failed)
                || dependency.advisory_status == CheckStatus::Failed
        };
        group(
            &project.id,
            &project.name,
            Some(project),
            &project.evidence,
            incomplete_evidence(&project.evidence) || project.dependencies.iter().any(failed),
            &project.evidence.previous_success,
        )
    });
    pc.into_iter().chain(projects).collect()
}

/// Views only this PC can fill: a connected PC's evidence carries neither its rules nor its resolved history.
pub fn local_only_filter(filter: AttentionFilter) -> bool {
    matches!(filter, AttentionFilter::Suppressed | AttentionFilter::Resolved)
}

/// What a rule says about its finding: until when it is snoozed, or why it is ignored.
pub fn rule_label(rule: &FindingRule, now: i64) -> String {
    if rule.mode == RuleMode::Ignore {
        return match rule.reason.as_deref() {
            Some(reason) if !reason.is_empty() => format!("Ignored: {reason}"),
            _ => "Ignored".into(),
        };
    }
    if let Some(version) = &rule.until_version {
        return format!("Snoozed until a version newer than {version}");
    }
    match rule.until.as_deref().and_then(time_ms) {
        Some(until) if local_format(until, "%Y") == local_format(now, "%Y") => {
            format!("Snoozed until {}", month_day(until))
        }
        Some(until) => format!("Snoozed until {}", local_format(until, "%b %-d, %Y")),
        None => "Snoozed".into(),
    }
}

/// How many findings a snooze or ignore rule hides now.
pub fn suppressed_count(snapshot: &MonitoringSnapshot) -> usize {
    snapshot.findings.iter().filter(|finding| finding.rule_id.is_some()).count()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DeliveryStatus {
    pub text: String,
    /// Whether a summary is ready or being gathered.
    pub pending: bool,
}
/// What Background service says about notifications waiting to be delivered.
pub fn delivery_status(snapshot: &MonitoringSnapshot) -> DeliveryStatus {
    if let Some(summary) = &snapshot.notification_summary {
        let quiet = if summary.quiet == Some(true) {
            " The desktop notification waits until quiet hours end."
        } else {
            ""
        };
        return DeliveryStatus {
            text: format!(
                "{} and {} are ready to review.{quiet}",
                plural(summary.update_count as usize, "update"),
                plural(summary.advisory_count as usize, "advisory finding"),
            ),
            pending: true,
        };
    }
    // The coordinator counts the events that can still become a summary; an older one reports them all.
    let undelivered = |delivered: &Option<String>| delivered.as_ref().is_none_or(String::is_empty);
    let waiting = snapshot.notifications_waiting.map_or_else(
        || snapshot.notifications.iter().any(|item| undelivered(&item.delivered_at)),
        |waiting| waiting > 0.0,
    );
    let text = match snapshot.settings.digest_at.as_deref() {
        _ if !waiting => "No new findings are waiting.".into(),
        Some(time) if !time.is_empty() => {
            format!("New findings are waiting for the daily digest at {time}.")
        }
        _ => "New findings are being combined into the next summary.".into(),
    };
    DeliveryStatus { text, pending: waiting }
}

/// The part of a rule request that says how long to snooze.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnoozeBody {
    pub mode: RuleMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub days: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub until_newer_version: Option<bool>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SnoozeChoice {
    pub label: String,
    pub body: SnoozeBody,
}
pub const SNOOZE_DAYS: [u32; 3] = [7, 30, 90];
/// The snoozes a finding offers: 7, 30, or 90 days, and for an update with a SemVer candidate, until a newer version.
pub fn snooze_choices(finding: &Finding) -> Vec<SnoozeChoice> {
    let mut choices: Vec<_> = SNOOZE_DAYS
        .into_iter()
        .map(|days| SnoozeChoice {
            label: format!("Snooze {days} days"),
            body: SnoozeBody { mode: RuleMode::Snooze, days: Some(days), until_newer_version: None },
        })
        .collect();
    let candidate = finding.available_version.as_deref().filter(|_| finding.kind == FindingKind::Update);
    if let Some(version) = candidate.filter(|version| parse_semver(Some(version)).is_some()) {
        choices.push(SnoozeChoice {
            label: format!("Snooze until a version newer than {version}"),
            body: SnoozeBody { mode: RuleMode::Snooze, days: None, until_newer_version: Some(true) },
        });
    }
    choices
}
/// Incomplete checks can be snoozed but never ignored, so a gap always comes back.
pub fn can_ignore(finding: &Finding) -> bool {
    finding.kind != FindingKind::Coverage
}

/// `source` is "all", "vendor", or a manager's word.
pub fn filter_installations(
    installations: &[Installation],
    filter: InventoryFilter,
    source: &str,
    query: &str,
) -> Vec<Installation> {
    let search = query.trim().to_lowercase();
    let status = match filter {
        InventoryFilter::All => None,
        InventoryFilter::Updates => Some(UpdateStatus::Available),
        InventoryFilter::Current => Some(UpdateStatus::Current),
        InventoryFilter::Unverified => Some(UpdateStatus::Unknown),
    };
    installations
        .iter()
        .filter(|item| {
            let manager = item.manager.map(Manager::as_str);
            status.is_none_or(|status| item.update_status == status)
                && match source {
                    "all" => true,
                    "vendor" => item.vendor.is_some(),
                    source => manager == Some(source),
                }
                && format!("{} {} {}", item.name, manager.unwrap_or(&item.source), item.version)
                    .to_lowercase()
                    .contains(&search)
        })
        .cloned()
        .collect()
}

literals!(ToolSource { Vendor = "vendor", Npm = "npm", Bun = "bun", Other = "other" });
impl ToolSource {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Vendor => "AI tools",
            Self::Npm => "npm",
            Self::Bun => "Bun",
            Self::Other => "Other tools",
        }
    }
}
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct InstallationGroup {
    pub source: ToolSource,
    pub items: Vec<Installation>,
}
/// The list by where each tool came from, always in this order; within a group, updates come first.
pub fn group_installations(installations: &[Installation]) -> Vec<InstallationGroup> {
    let source = |item: &Installation| match (item.vendor, item.manager) {
        (Some(_), _) => ToolSource::Vendor,
        (_, Some(Manager::Npm)) => ToolSource::Npm,
        (_, Some(Manager::Bun)) => ToolSource::Bun,
        _ => ToolSource::Other,
    };
    ToolSource::ALL
        .iter()
        .map(|group| {
            let mut items: Vec<_> =
                installations.iter().filter(|item| source(item) == *group).cloned().collect();
            items.sort_by(|a, b| {
                let rank = |item: &Installation| item.update_status != UpdateStatus::Available;
                rank(a).cmp(&rank(b)).then_with(|| compare(&a.name, &b.name))
            });
            InstallationGroup { source: *group, items }
        })
        .collect()
}
#[derive(Clone, Debug, PartialEq)]
pub struct ToolGroup {
    pub source: ToolSource,
    pub items: Vec<Installation>,
    /// The package manager's own evidence, for its heading.
    pub manager: Option<GlobalToolSource>,
}
/// The groups the tool list draws under its filters. An unreadable manager always shows, whatever the
/// filter: its tools are missing, not absent.
pub fn tool_groups(
    inventory: &Inventory,
    filter: InventoryFilter,
    source: &str,
    query: &str,
) -> Vec<ToolGroup> {
    group_installations(&filter_installations(&inventory.installations, filter, source, query))
        .into_iter()
        .filter_map(|InstallationGroup { source: from, items }| {
            let manager =
                inventory.managers.iter().flatten().find(|item| item.manager.as_str() == from.as_str());
            let empty = manager.is_some_and(|manager| {
                (source == "all" || source == from.as_str())
                    && (manager.status == SourceStatus::Unavailable
                        || (filter == InventoryFilter::All && query.trim().is_empty()))
            });
            (!items.is_empty() || empty).then(|| ToolGroup { source: from, items, manager: manager.cloned() })
        })
        .collect()
}
/// The line under a tool's name: only what its group heading does not already say.
pub fn tool_detail(item: &Installation) -> String {
    let origin = if item.manager.is_some() && item.system.is_none() {
        match item.origin {
            Some(InstallOrigin::Registry) => "Public registry",
            Some(InstallOrigin::Local) => "Local or linked",
            _ => "Unknown origin",
        }
    } else {
        &item.source
    };
    if item.channel.eq_ignore_ascii_case("stable") {
        origin.into()
    } else {
        format!("{origin} · {}", item.channel)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PcHeadline {
    pub tone: Tone,
    pub text: String,
}
/// A PC's one-line result. "Up to date" only when every tool was checked and is current, and never for
/// results `retained` from a paired PC that cannot be read now.
pub fn pc_headline(inventory: &Inventory, retained: bool) -> PcHeadline {
    let say = |tone, text: &str| PcHeadline { tone, text: text.into() };
    let Inventory { installations, evidence, update_evidence, .. } = inventory;
    let updates = installations.iter().filter(|item| item.update_status == UpdateStatus::Available).count();
    let recorded = || PcHeadline {
        tone: Tone::Warning,
        text: plural(updates, "previously recorded global tool update"),
    };
    let checked = update_evidence.as_ref().map(|evidence| evidence.status);
    match checked {
        Some(EvidenceStatus::Failed) => return recorded(),
        Some(EvidenceStatus::Complete | EvidenceStatus::Partial) => {}
        _ if evidence.status == EvidenceStatus::Scanning => {
            return say(Tone::Neutral, "Checking global tool updates");
        }
        Some(EvidenceStatus::NotScanned) => return say(Tone::Neutral, "Ready to check for updates"),
        _ => return say(Tone::Neutral, "Update checks unavailable"),
    }
    if retained {
        return recorded();
    }
    if updates > 0 {
        return say(Tone::Info, &format!("{} available", plural(updates, "update")));
    }
    let complete = evidence.status == EvidenceStatus::Complete && checked == Some(EvidenceStatus::Complete);
    match installations.len() {
        count
            if count > 0
                && complete
                && installations.iter().all(|item| item.update_status == UpdateStatus::Current) =>
        {
            let text = if count == 1 {
                "Your tool is up to date"
            } else {
                &format!("All {count} tools are up to date")
            };
            say(Tone::Success, text)
        }
        _ => say(Tone::Neutral, "No confirmed updates"),
    }
}

/// Whether Update now (or its command) applies to a global tool. A registry package updates on this PC or
/// a paired one; a vendor CLI only from the desktop app on this PC; a system package only offers its command.
pub fn can_update_installation(item: &Installation, remote: bool) -> bool {
    let available = item.update_status == UpdateStatus::Available;
    if item.vendor.is_some() {
        !remote && vendor_updatable(item)
    } else if item.system.is_some() {
        available
    } else {
        item.available_version.is_some() && available && item.origin == Some(InstallOrigin::Registry)
    }
}
pub fn installation_candidate(installation: &Installation, failed: bool) -> String {
    match installation.available_version.as_deref() {
        Some(version)
            if !version.is_empty() && (failed || installation.update_status == UpdateStatus::Unknown) =>
        {
            format!("{version} · previous, unverified")
        }
        version => version.unwrap_or_default().into(),
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct StateText {
    pub title: &'static str,
    pub description: String,
}
/// What the tool list says while it has no confirmed update to show.
pub fn pc_update_state(inventory: &Inventory) -> StateText {
    let say = |title, description: &str| StateText { title, description: description.into() };
    let status = inventory.evidence.status;
    let checked = inventory.update_evidence.as_ref().map(|evidence| evidence.status);
    if status == EvidenceStatus::Scanning || checked == Some(EvidenceStatus::Scanning) {
        return say(
            "Checking global tools for updates",
            "Previous evidence remains readable while this scan collects new results.",
        );
    }
    if status == EvidenceStatus::Failed || checked == Some(EvidenceStatus::Failed) {
        return say(
            "Update checking could not finish",
            "Review the failed checks below and scan again. Previous results remain unverified.",
        );
    }
    let managers = inventory.managers.as_deref().unwrap_or_default();
    let count = inventory.installations.len();
    if count == 0
        && !managers.is_empty()
        && managers.iter().all(|item| item.status == SourceStatus::NotInstalled)
    {
        return say(
            "No npm or Bun installation detected",
            "There are no detected package managers to inspect. Scan again after npm or Bun is available on this PC.",
        );
    }
    if count == 0
        && managers.iter().any(|item| item.status == SourceStatus::Detected)
        && managers.iter().all(|item| item.status != SourceStatus::Unavailable)
        && status == EvidenceStatus::Complete
    {
        return say(
            "No global tools found",
            "The detected package managers have no global packages in their checked installation locations.",
        );
    }
    let result = match checked {
        None | Some(EvidenceStatus::Unsupported) => {
            return say(
                "Global tool update checking unavailable",
                "Global tools have been collected, but this source has no verified update result. Choose All tools to inspect them and review coverage below.",
            );
        }
        Some(EvidenceStatus::NotScanned) => {
            return say(
                "Scan this PC to check for updates",
                "No update check has completed yet. Choose All tools to inspect retained inventory.",
            );
        }
        Some(EvidenceStatus::Complete) => {
            "No updates were found at the checked sources. Private, linked and unsupported packages, and other copies, remain unverified; review source coverage below."
        }
        _ => {
            "Some checks could not complete. No update candidates are confirmed in the collected results; review coverage below."
        }
    };
    // The page shows this under Updates available, which leaves out every tool without an update.
    let hidden = if count > 0 {
        format!(
            "{} without a confirmed update {} hidden. Choose All tools to see {}. ",
            plural(count, "installed tool"),
            noun(count, "is", "are"),
            noun(count, "it", "them")
        )
    } else {
        String::new()
    };
    StateText { title: "No confirmed updates found", description: hidden + result }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SourceState {
    pub label: String,
    pub tone: Tone,
    pub description: String,
}
pub fn global_tool_source_state(source: &GlobalToolSource) -> SourceState {
    match source.status {
        SourceStatus::NotInstalled => SourceState {
            label: "Not installed".into(),
            tone: Tone::Neutral,
            description: "No installation was detected for this owner.".into(),
        },
        SourceStatus::Unavailable => SourceState {
            label: "Unavailable".into(),
            tone: Tone::Warning,
            description: source.error.clone().unwrap_or_else(|| {
                "Detection or access could not finish. Previous evidence remains visible.".into()
            }),
        },
        SourceStatus::Detected => {
            let public = source.registry == Registry::Public;
            SourceState {
                label: match source.version.as_deref() {
                    Some(version) if !version.is_empty() => format!("Detected · {version}"),
                    _ => "Detected".into(),
                },
                tone: if public && source.blocked_scopes.is_empty() { Tone::Neutral } else { Tone::Warning },
                description: if public {
                    "Public npm registry checks are available. Linked packages and excluded scopes remain unverified."
                } else {
                    "Registry configuration could not be verified as public. Installed versions remain readable; upgrade checks are unverified."
                }
                .into(),
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct StageProgress {
    pub label: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    pub count: String,
}
/// A running scan's stage and how far it is, when both numbers make sense.
pub fn scan_stage(scan: &ActiveScan) -> StageProgress {
    let (label, unit) = match scan.stage {
        ScanStage::Inventory => ("Reading global tools", ""),
        ScanStage::PcUpdates => ("Checking global tool updates", ""),
        ScanStage::ProjectInputs => ("Reading project inputs", ""),
        ScanStage::Advisories => ("Checking advisories", " packages"),
        ScanStage::AdvisoryDetails => ("Reading advisory details", " advisories"),
        ScanStage::NativeVersions => ("Checking updates with the package manager", " packages"),
        ScanStage::Versions => ("Checking available versions", " packages"),
        ScanStage::ReleaseFacts => ("Checking release age, license, and provenance", " packages"),
        ScanStage::Saving => ("Saving scan evidence", ""),
    };
    let known = scan
        .completed
        .zip(scan.total)
        .filter(|(done, total)| total.is_finite() && *total > 0.0 && (0.0..=*total).contains(done));
    StageProgress {
        label,
        value: known.map(|(done, _)| done),
        max: known.map(|(_, total)| total),
        count: known.map(|(done, total)| format!("{done}/{total}{unit}")).unwrap_or_default(),
    }
}

pub fn scan_duration(started_at: &str, ended_at: &str) -> String {
    let duration = time_ms(ended_at).zip(time_ms(started_at)).map(|(end, start)| end - start);
    match duration.filter(|duration| *duration >= 0).map(|duration| duration / 1_000) {
        None => "Elapsed time unavailable".into(),
        Some(seconds) if seconds >= 60 => format!("{}m {}s elapsed", seconds / 60, seconds % 60),
        Some(seconds) => format!("{seconds}s elapsed"),
    }
}

impl ProjectMode {
    /// The owner's maintenance intent, as its picker names it.
    pub const fn label(self) -> &'static str {
        match self {
            Self::Maintained => "Maintained by me",
            Self::Watch => "Watch only",
        }
    }
}
impl CheckStatus {
    /// How a version or advisory lookup ended.
    pub const fn label(self) -> &'static str {
        match self {
            Self::Checked => "Checked",
            Self::NotChecked => "Not checked",
            Self::Failed => "Lookup failed",
            Self::Unsupported => "Not covered",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct IntervalOption {
    pub value: f64,
    pub label: String,
}
/// The scan intervals a picker offers, shortest first, without repeats.
pub fn interval_options(minutes: &[f64]) -> Vec<IntervalOption> {
    let mut minutes = minutes.to_vec();
    minutes.sort_by(f64::total_cmp);
    minutes.dedup();
    minutes
        .into_iter()
        .map(|value| IntervalOption {
            value,
            label: if value == 60.0 {
                "Every hour".into()
            } else if value > 60.0 {
                format!("Every {} hours", value / 60.0)
            } else {
                format!("Every {value} min")
            },
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::project_identity;

    #[test]
    fn initials_and_colours_match_the_web_interface() {
        // From `projectIdentity` in apps/web/src/project-icons.tsx.
        for (name, initials, color) in [
            ("lodash", "LH", "lime"),
            ("legacy-admin", "LA", "red"),
            ("k8s-tools", "K8", "teal"),
            ("x", "XX", "indigo"),
            ("  ", "PR", "fuchsia"),
            ("Ünï code", "ÜC", "indigo"),
            ("a.b.c", "AC", "teal"),
        ] {
            assert_eq!(project_identity(name), (initials.into(), color), "{name}");
        }
    }
}
