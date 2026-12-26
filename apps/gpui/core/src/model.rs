//! The coordinator's wire contracts (`packages/contracts`). An unknown enum value or a wrong type
//! fails decoding, as the Effect schemas do; a missing nullable field reads as null.

use std::sync::Arc;

use serde::{Deserialize, Deserializer, Serialize};

/// Keeps "absent" (`None`) apart from "null" (`Some(None)`) where the interface tells them apart.
pub(crate) fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    d: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(d).map(Some)
}

/// A value this release can read, or none.
fn known<'de, T: serde::de::DeserializeOwned, D: Deserializer<'de>>(d: D) -> Result<Option<T>, D::Error> {
    serde_json::Value::deserialize(d).map(|value| serde_json::from_value(value).ok())
}

macro_rules! literals {
    ($(#[$meta:meta])* $name:ident { $($variant:ident = $text:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, ::serde::Serialize, ::serde::Deserialize)]
        pub enum $name { $(#[serde(rename = $text)] $variant),+ }
        impl $name {
            pub const ALL: &'static [$name] = &[$($name::$variant),+];
            pub const fn as_str(self) -> &'static str { match self { $($name::$variant => $text),+ } }
            pub fn parse(value: &str) -> Option<Self> { match value { $($text => Some($name::$variant),)+ _ => None } }
        }
    };
}
pub(crate) use literals;

literals!(EvidenceStatus {
    NotScanned = "not-scanned", Scanning = "scanning", Complete = "complete",
    Partial = "partial", Failed = "failed", Unsupported = "unsupported",
});
literals!(Manager { Npm = "npm", Bun = "bun" });
literals!(SourceStatus { Detected = "detected", NotInstalled = "not-installed", Unavailable = "unavailable" });
literals!(Registry { Public = "public", Unsupported = "unsupported", Unknown = "unknown" });
literals!(VendorTool { Claude = "claude", Codex = "codex", Antigravity = "antigravity" });
literals!(SystemUpdater { Pacman = "pacman", Omarchy = "omarchy" });
literals!(Scope { Machine = "machine", User = "user", Unknown = "unknown" });
literals!(InstallOrigin { Registry = "registry", Local = "local", Unknown = "unknown" });
literals!(UpdateStatus { Unknown = "unknown", Current = "current", Available = "available" });
literals!(DependencyOrigin {
    Registry = "registry", Workspace = "workspace", Git = "git", Local = "local", Unknown = "unknown",
});
literals!(Role {
    Production = "production", Development = "development", Optional = "optional", Transitive = "transitive",
});
literals!(CheckStatus {
    NotChecked = "not-checked", Checked = "checked", Failed = "failed", Unsupported = "unsupported",
});
literals!(ProjectMode { Maintained = "maintained", Watch = "watch" });
literals!(PackageManager { Npm = "npm", Pnpm = "pnpm", Bun = "bun", Unknown = "unknown" });
literals!(ProviderKind { Github = "github", Gitlab = "gitlab" });
literals!(Severity {
    Info = "info", Low = "low", Moderate = "moderate", High = "high", Critical = "critical", Unknown = "unknown",
});
literals!(RuleMode { Snooze = "snooze", Ignore = "ignore" });
literals!(TargetKind { Pc = "pc", Project = "project" });
literals!(ScanStage {
    Inventory = "inventory", PcUpdates = "pc-updates", ProjectInputs = "project-inputs",
    Advisories = "advisories", AdvisoryDetails = "advisory-details", NativeVersions = "native-versions",
    Versions = "versions", ReleaseFacts = "release-facts", Saving = "saving",
});
literals!(SummaryFilter { Updates = "updates", Advisories = "advisories", All = "all" });
literals!(NotificationScope { All = "all", Advisories = "advisories", HighAdvisories = "high-advisories" });
literals!(RuntimeMode { Interactive = "interactive", Background = "background" });
literals!(RuntimeHost { Session = "session", BootTask = "boot-task", Unconfigured = "unconfigured" });
literals!(ActionIcon {
    Play = "play", Terminal = "terminal", Test = "test", Build = "build", Server = "server", Package = "package",
});
literals!(AppUpdateStatus {
    Idle = "idle", Checking = "checking", Current = "current", Available = "available",
    Unpublished = "unpublished", Failed = "failed",
});

impl VendorTool {
    pub const fn name(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::Antigravity => "Antigravity",
        }
    }
    pub const fn source(self) -> &'static str {
        match self {
            Self::Claude => "Claude installer",
            Self::Codex => "Codex installer",
            Self::Antigravity => "Antigravity installer",
        }
    }
    pub const fn command(self) -> &'static str {
        match self {
            Self::Claude => "claude update",
            Self::Codex => "codex update",
            Self::Antigravity => "agy update",
        }
    }
}
impl SystemUpdater {
    /// The owner's command that updates the whole system: Arch does not support updating one package alone.
    pub const fn command(self) -> &'static str {
        match self {
            Self::Pacman => "sudo pacman -Syu",
            Self::Omarchy => "omarchy update",
        }
    }
}

/// A finding's kind. A kind a newer Versionstead adds decodes as `Other` and renders generically.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FindingKind {
    Update,
    Advisory,
    Coverage,
    Lifecycle,
    Other,
}
impl FindingKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Update => "update",
            Self::Advisory => "advisory",
            Self::Coverage => "coverage",
            Self::Lifecycle => "lifecycle",
            Self::Other => "other",
        }
    }
}
impl<'de> Deserialize<'de> for FindingKind {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let kind = String::deserialize(d)?;
        if kind.encode_utf16().count() > 50 {
            return Err(serde::de::Error::custom("finding kind is too long"));
        }
        Ok(match kind.as_str() {
            "update" => Self::Update,
            "advisory" => Self::Advisory,
            "coverage" => Self::Coverage,
            "lifecycle" => Self::Lifecycle,
            _ => Self::Other,
        })
    }
}

macro_rules! record {
    ($(#[$meta:meta])* $name:ident { $($(#[$fm:meta])* $field:ident : $ty:ty),* $(,)? }) => {
        $(#[$meta])*
        #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub struct $name { $($(#[$fm])* pub $field: $ty),* }
    };
}

record!(ScanEvidence {
    status: EvidenceStatus,
    last_attempt: Option<String>,
    last_success: Option<String>,
    /// The success before `last_success`; null when that was the first; absent in older evidence.
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    previous_success: Option<Option<String>>,
    coverage: Vec<String>,
    errors: Vec<String>,
});
record!(GlobalToolSource {
    manager: Manager,
    status: SourceStatus,
    version: Option<String>,
    root: Option<String>,
    registry: Registry,
    blocked_scopes: Vec<String>,
    checked_at: Option<String>,
    error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    node_version: Option<String>,
});
record!(SystemPackage { package: String, updater: SystemUpdater });
record!(Installation {
    id: String,
    name: String,
    version: String,
    source: String,
    scope: Scope,
    channel: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    package_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    manager: Option<Manager>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    vendor: Option<VendorTool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    system: Option<SystemPackage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    root_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    origin: Option<InstallOrigin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    update_checked_at: Option<String>,
    available_version: Option<String>,
    update_status: UpdateStatus,
});
/// Whether a vendor's own install has an update its updater may run; another copy never does.
pub fn vendor_updatable(item: &Installation) -> bool {
    item.vendor.is_some()
        && item.root_id.as_deref().is_some_and(|v| !v.is_empty())
        && item.available_version.as_deref().is_some_and(|v| !v.is_empty())
        && item.update_status == UpdateStatus::Available
        && item.origin.is_none()
}
record!(Dependency {
    id: String,
    name: String,
    package_name: String,
    requested: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    requested_range: Option<String>,
    resolved: Option<String>,
    origin: DependencyOrigin,
    role: Role,
    importer: String,
    available_version: Option<String>,
    latest_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    version_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    version_status: Option<CheckStatus>,
    advisory_status: CheckStatus,
    advisory_ids: Vec<String>,
});

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ProjectIcon {
    Lucide { name: String, color: String },
    Monogram { text: String, color: String },
    Emoji { emoji: String },
    Image { data: String },
}
pub const PROJECT_ICON_NAMES: [&str; 24] = [
    "folder",
    "code",
    "terminal",
    "package",
    "box",
    "database",
    "globe",
    "server",
    "app-window",
    "rocket",
    "cpu",
    "layers",
    "book",
    "bot",
    "git-branch",
    "heart",
    "shield",
    "zap",
    "flask-conical",
    "wrench",
    "coffee",
    "cloud",
    "smartphone",
    "gamepad-2",
];
pub const PROJECT_ICON_COLORS: [&str; 18] = [
    "slate", "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal", "cyan", "sky", "blue",
    "indigo", "violet", "purple", "fuchsia", "pink", "rose",
];
record!(ProjectAction {
    id: String,
    name: String,
    command: String,
    icon: ActionIcon,
    shortcut: Option<String>,
});
record!(ProjectRepository {
    provider: ProviderKind,
    repository_id: String,
    name: String,
    #[serde(rename = "ref")]
    reference: String,
    commit: Option<String>,
    url: String,
});
record!(ProjectGit { branch: Option<String>, commit: Option<String>, dirty: bool });
record!(Project {
    id: String,
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<ProjectIcon>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    actions: Option<Vec<ProjectAction>>,
    path: String,
    mode: ProjectMode,
    package_manager: PackageManager,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pnpm_workspace: Option<bool>,
    manifest_path: Option<String>,
    lockfile_path: Option<String>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    input_fingerprint: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    repository: Option<ProjectRepository>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    git: Option<ProjectGit>,
    evidence: ScanEvidence,
    dependencies: Vec<Dependency>,
    created_at: String,
});
record!(Finding {
    id: String,
    kind: FindingKind,
    subject_id: String,
    subject_label: String,
    name: String,
    package_name: Option<String>,
    installed_version: Option<String>,
    available_version: Option<String>,
    severity: Severity,
    source: String,
    description: String,
    advisory_url: Option<String>,
    detected_at: String,
    last_seen_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    effective_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    install_script: Option<bool>,
    /// The publisher's message when the candidate is deprecated; null when it is not; absent when never checked.
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    candidate_deprecated: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    published_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    provenance: Option<bool>,
    /// Set in snapshots while a snooze or ignore rule hides this finding.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rule_id: Option<String>,
});
record!(RuleScope {
    subject_id: String,
    kind: FindingKind,
    package_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    severity: Option<Severity>,
});
record!(FindingRule {
    id: String,
    scope: RuleScope,
    mode: RuleMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    until: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    until_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    created_at: String,
});
record!(ResolvedFinding {
    #[serde(flatten)]
    finding: Finding,
    resolved_at: String,
});
record!(ScanRecord {
    id: String,
    target_id: String,
    target_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    input_fingerprint: Option<String>,
    kind: TargetKind,
    started_at: String,
    finished_at: Option<String>,
    status: EvidenceStatus,
    coverage: Vec<String>,
    errors: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cancelled: Option<bool>,
});
record!(PendingNotification {
    id: String,
    finding_id: String,
    title: String,
    body: String,
    created_at: String,
    delivered_at: Option<String>,
});
record!(ScanTarget { target_id: String, target_label: String, kind: TargetKind });
record!(ActiveScan {
    target_id: String,
    target_label: String,
    kind: TargetKind,
    scan_id: String,
    stage: ScanStage,
    completed: Option<f64>,
    total: Option<f64>,
    started_at: String,
    updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    writing: Option<bool>,
});
record!(ScanProgress { active: Option<ActiveScan>, queued: Vec<ScanTarget> });
record!(NotificationSummary {
    id: String,
    update_count: f64,
    new_update_count: f64,
    project_count: f64,
    pc_count: f64,
    advisory_count: f64,
    new_advisory_count: f64,
    title: String,
    body: String,
    filter: SummaryFilter,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quiet: Option<bool>,
});
record!(QuietHours { start: String, end: String });
record!(MonitoringSettings {
    paused: bool,
    pc_interval_minutes: f64,
    project_interval_minutes: f64,
    notify_new_findings: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    release_cooldown_days: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    use_deps_dev: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    notification_scope: Option<NotificationScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    notify_watch_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quiet_hours: Option<QuietHours>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    digest_at: Option<String>,
    /// Findings detected up to this time are ones the owner marked as seen; absent until first used.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reviewed_at: Option<String>,
});
/// Whether `value` is a local `HH:MM` time, as the settings schema reads it.
pub fn is_hour_minute(value: &str) -> bool {
    let b = value.as_bytes();
    b.len() == 5
        && b[2] == b':'
        && [b[0], b[1], b[3], b[4]].iter().all(u8::is_ascii_digit)
        && (b[0] - b'0') * 10 + (b[1] - b'0') < 24
        && b[3] < b'6'
}
record!(SnapshotRuntime {
    started_at: String,
    mode: RuntimeMode,
    host: RuntimeHost,
    platform: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    packaged: Option<bool>,
    next_scan_at: Option<String>,
});
record!(Device { id: String, label: String, platform: String });
record!(Inventory {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    collector: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    managers: Option<Vec<GlobalToolSource>>,
    evidence: ScanEvidence,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    update_evidence: Option<ScanEvidence>,
    installations: Vec<Installation>,
});
record!(MonitoringSnapshot {
    protocol_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    features: Option<String>,
    runtime: SnapshotRuntime,
    device: Device,
    settings: MonitoringSettings,
    inventory: Inventory,
    /// Shared, because every view model that names a project keeps it beside its findings.
    projects: Vec<Arc<Project>>,
    findings: Vec<Finding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    finding_rules: Option<Vec<FindingRule>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resolved_findings: Option<Vec<ResolvedFinding>>,
    history: Vec<ScanRecord>,
    notifications: Vec<PendingNotification>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    notifications_waiting: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    notification_summary: Option<NotificationSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    notification_next_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scan_progress: Option<ScanProgress>,
});
record!(
    /// What needs attention: packages to fix now, and targets not fully checked.
    #[derive(Copy, Eq)]
    AttentionCounts { fixable: u32, incomplete: u32 }
);
record!(MonitoringProgress {
    revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    settings: Option<MonitoringSettings>,
    /// Absent from a coordinator that does not count what needs attention.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    attention: Option<AttentionCounts>,
    scan_progress: ScanProgress,
    notification_summary: Option<NotificationSummary>,
    notification_next_at: Option<String>,
});

/// How many projects one coordinator monitors.
pub const MAX_PROJECTS: usize = 50;
record!(FoundProject { path: String, name: String, package_manager: PackageManager });
record!(
    /// The projects directly inside a folder; finding them selects none.
    FoundProjects {
        path: String,
        projects: Vec<FoundProject>,
        /// Folders with a package.json but not exactly one supported lockfile, or with links for either.
        unsupported: Vec<String>,
        unreadable: Vec<String>,
        /// The folder holds more folders than were looked at.
        truncated: bool,
    }
);
literals!(DatabaseStatus {
    Ok = "ok", Damaged = "damaged", Unreadable = "unreadable", Missing = "missing",
});
record!(DatabaseCheck {
    status: DatabaseStatus,
    schema_version: f64,
    size_bytes: f64,
    reclaimable_bytes: f64,
});
record!(
    /// What Settings › Diagnostics reads on request. It holds no path, name or evidence, so it can be shared.
    Diagnostics {
        checked_at: String,
        database: DatabaseCheck,
        /// The current log file, without its rotated copies; null when there is none.
        log_bytes: Option<f64>,
    }
);

// Application state: preferences, providers, sharing, paired PCs, and release checks.
record!(ApplicationPreferences {
    git_enabled: bool,
    automatic_repository_scans: bool,
    automatic_app_update_checks: bool,
});
record!(ToolStatus {
    available: bool,
    version: Option<String>,
    /// Whether the tool's own sign-in was found; absent when it was not asked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    signed_in: Option<bool>,
    /// The account of that sign-in. It is not a connected provider: Versionstead holds no token for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account: Option<String>,
});
record!(TailscaleStatus {
    running: bool,
    ip: Option<String>,
    dns_name: Option<String>,
    error: Option<String>,
});
record!(Repository { id: String, name: String, url: String, default_branch: String, private: bool });
record!(ProviderConnection {
    kind: ProviderKind,
    enabled: bool,
    account: Option<String>,
    checked_at: Option<String>,
    error: Option<String>,
});
record!(SshTarget {
    host: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    port: Option<u32>,
});
record!(SshHostList { available: bool, hosts: Vec<SshTarget>, error: Option<String> });
record!(
    /// What to try about a connection error, and when it is tried again (`None`: not by itself).
    ConnectionFailure { steps: Vec<String>, retry_at: Option<String> }
);
record!(ConnectedComputer {
    id: String,
    label: String,
    origin: String,
    fingerprint: String,
    device_id: String,
    checked_at: Option<String>,
    error: Option<String>,
    snapshot_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ssh: Option<SshTarget>,
    /// Absent when `error` already says it all, and from older coordinators.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    failure: Option<ConnectionFailure>,
});
record!(ComputerSnapshot {
    snapshot_digest: Option<String>,
    checked_at: Option<String>,
    error: Option<String>,
    snapshot: Option<MonitoringSnapshot>,
});
record!(PairedClient {
    id: String,
    label: String,
    device_id: String,
    created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    can_update: Option<bool>,
});
record!(Sharing {
    enabled: bool,
    address: String,
    port: u32,
    fingerprint: Option<String>,
    error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    notice: Option<String>,
    clients: Vec<PairedClient>,
});
record!(AppUpdate {
    status: AppUpdateStatus,
    current_version: String,
    latest_version: Option<String>,
    release_url: Option<String>,
    notes: Option<String>,
    checked_at: Option<String>,
    error: Option<String>,
});
record!(ApplicationTools {
    git: ToolStatus,
    github: ToolStatus,
    gitlab: ToolStatus,
    tailscale: ToolStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ssh: Option<ToolStatus>,
});
record!(ApplicationSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    local_origin: Option<String>,
    preferences: ApplicationPreferences,
    providers: Vec<ProviderConnection>,
    tools: ApplicationTools,
    network_addresses: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tailscale: Option<TailscaleStatus>,
    credential_storage_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    credential_storage_issue: Option<String>,
    sharing: Sharing,
    computers: Vec<ConnectedComputer>,
    update: AppUpdate,
});
record!(Invitation { invitation: String, expires_at: String });

/// Where the in-app update of this application stands.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum AppUpdateState {
    Unsupported,
    Idle,
    Checking,
    Current,
    Downloading { version: String, percent: u8, transferred: u64, total: u64 },
    Downloaded { version: String },
    Installing { version: String },
    Error { message: String },
}

// Global tool updates, run by the desktop.
literals!(RunManager { Npm = "npm", Bun = "bun", Vendor = "vendor" });
literals!(RunStatus {
    Waiting = "waiting", Preparing = "preparing", Updating = "updating", Verifying = "verifying",
    Succeeded = "succeeded", Failed = "failed", Skipped = "skipped",
});
literals!(BatchStatus { Running = "running", Stopping = "stopping", Finished = "finished" });
record!(GlobalToolUpdateRequest {
    installation_id: String,
    expected_version: String,
    target_version: String,
});
record!(GlobalToolUpdateRun {
    installation_id: String,
    root_id: String,
    manager: RunManager,
    name: String,
    package_id: String,
    previous_version: String,
    target_version: String,
    status: RunStatus,
    command: Option<String>,
    message: String,
});
impl RunStatus {
    pub fn active(self) -> bool {
        matches!(self, Self::Preparing | Self::Updating | Self::Verifying)
    }
}
record!(GlobalToolUpdateBatchItem {
    installation_id: String,
    root_id: String,
    manager: Manager,
    name: String,
    package_id: String,
    previous_version: String,
    target_version: String,
    status: RunStatus,
    message: String,
});
record!(GlobalToolUpdateBatch {
    id: String,
    status: BatchStatus,
    stopped: bool,
    started_at: String,
    finished_at: Option<String>,
    note: Option<String>,
    items: Vec<GlobalToolUpdateBatchItem>,
});
pub fn batch_active(batch: Option<&GlobalToolUpdateBatch>) -> bool {
    batch.is_some_and(|batch| batch.status != BatchStatus::Finished)
}
record!(RemoteUpdateStart { request_id: String, client_label: String, items: Vec<GlobalToolUpdateRequest> });
record!(RemoteAppStart { request_id: String, client_label: String });
record!(RemoteUpdateDelivery {
    start: Option<RemoteUpdateStart>,
    stop: bool,
    /// A request to update Versionstead itself.
    #[serde(default)]
    app: Option<RemoteAppStart>,
});
record!(RemoteAppUpdate { state: AppUpdateState, refusal: Option<String> });
record!(RemoteApp {
    version: String,
    /// What the PC's desktop app last reported. A later release may report a state this one does not know:
    /// that must not cost the rest of the status.
    #[serde(default, deserialize_with = "known")]
    update: Option<RemoteAppUpdate>,
});
record!(RemoteUpdateStatus {
    allowed: bool,
    app_running: bool,
    batch: Option<GlobalToolUpdateBatch>,
    /// Absent from builds up to 0.4.14.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    app: Option<RemoteApp>,
});

literals!(ActionRunStatus { Running = "running", Completed = "completed", Failed = "failed", Stopped = "stopped" });
record!(ActionRun {
    id: String,
    project_id: String,
    action_id: String,
    command: String,
    status: ActionRunStatus,
    output: String,
    exit_code: Option<i32>,
    error: Option<String>,
});
