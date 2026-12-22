//! What a poll reads and keeps (`monitoring-poll.ts`), which summaries were already shown
//! (`notification-history.ts`), and the keys of running actions (`monitoring-actions.ts`).

use std::collections::VecDeque;

use serde_json::Value;

use crate::model::{MonitoringProgress, MonitoringSnapshot, ScanProgress};

/// The bare snapshot revision from an ETag header such as `"<revision>"`.
pub fn etag_revision(header: Option<&str>) -> Option<String> {
    let header = header?;
    let revision = header.strip_prefix("W/").unwrap_or(header).strip_prefix('"')?.strip_suffix('"')?;
    (!revision.contains('"')).then(|| revision.into())
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SnapshotRead {
    /// The snapshot already matches the progress revision.
    Skip,
    Full,
    /// Read with this `If-None-Match` header.
    IfChanged(String),
}
/// The snapshot read a poll needs. Explicit refreshes revalidate with the ETag; without a snapshot, its
/// revision (`etag`), or progress (an older coordinator) the read is unconditional.
pub fn snapshot_request(
    etag: Option<&str>,
    progress: Option<&MonitoringProgress>,
    forced: bool,
) -> SnapshotRead {
    match (etag.filter(|etag| !etag.is_empty()), progress) {
        (Some(etag), Some(progress)) if !forced && progress.revision == etag => SnapshotRead::Skip,
        (Some(etag), Some(_)) => SnapshotRead::IfChanged(format!("\"{etag}\"")),
        _ => SnapshotRead::Full,
    }
}
/// Whether two progress reads name the same active and queued targets. Stage, count and time ticks of one
/// scan keep this true, so summary views stay quiet while a target that starts, ends or queues shows at once.
pub fn same_scan_targets(a: Option<&ScanProgress>, b: Option<&ScanProgress>) -> bool {
    let active = |progress: Option<&ScanProgress>| {
        progress.and_then(|p| p.active.as_ref()).map(|scan| (scan.kind, scan.target_id.clone()))
    };
    let queued = |progress: Option<&ScanProgress>| -> Vec<_> {
        let targets = progress.map(|p| p.queued.as_slice()).unwrap_or_default();
        targets.iter().map(|target| (target.kind, target.target_id.clone())).collect()
    };
    active(a) == active(b) && queued(a) == queued(b)
}
/// The revision excludes these live fields, so progress supplies them for the displayed snapshot.
pub fn apply_progress(snapshot: &mut MonitoringSnapshot, progress: &MonitoringProgress) {
    snapshot.scan_progress = Some(progress.scan_progress.clone());
    snapshot.notification_summary.clone_from(&progress.notification_summary);
    snapshot.notification_next_at.clone_from(&progress.notification_next_at);
}

/// The last 200 summaries shown in the app, each one settled scan batch, independent of OS delivery.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NotificationHistory(VecDeque<String>);
impl NotificationHistory {
    const LIMIT: usize = 200;
    pub fn new(saved: &Value) -> Self {
        let mut ids: Vec<&str> = saved
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|id| (1..=200).contains(&id.encode_utf16().count()))
            .collect();
        ids.drain(..ids.len().saturating_sub(Self::LIMIT));
        let mut history = Self::default();
        for id in ids {
            history.remember(id);
        }
        history
    }
    /// Whether this summary is new; it is remembered either way.
    pub fn remember(&mut self, id: &str) -> bool {
        if self.0.iter().any(|known| known == id) {
            return false;
        }
        self.0.push_back(id.into());
        if self.0.len() > Self::LIMIT {
            self.0.pop_front();
        }
        true
    }
    /// What `new` reads back.
    pub fn read(&self) -> Value {
        self.0.iter().map(String::as_str).collect()
    }
}

/// Keys for the actions that controls disable themselves for, shared by every place that starts one.
pub mod action_keys {
    pub const SESSION: &str = "session";
    pub const ADD_PROJECT: &str = "project:add";
    pub const CANCEL_SCAN: &str = "scan:cancel";
    pub const SHARING: &str = "sharing";
    pub const INVITATION: &str = "invitation";
    pub const UPDATE: &str = "update";
    pub fn scan(target: &str, project_id: Option<&str>) -> String {
        match project_id {
            Some(id) if !id.is_empty() => format!("scan:{target}:{id}"),
            _ => format!("scan:{target}"),
        }
    }
    macro_rules! keys {
        ($($name:ident = $prefix:literal),+ $(,)?) => {
            $(pub fn $name(id: &str) -> String { format!(concat!($prefix, ":{}"), id) })+
        };
    }
    keys!(
        remove_project = "project:remove",
        project_mode = "project:mode",
        finding_rule = "finding-rule",
        setting = "setting",
        preference = "preference",
        provider = "provider",
        client = "client",
        environment = "environment",
    );
}
/// Drops one pending key when an action with it finishes; an overlapping one keeps it pending.
pub fn settle(keys: &mut Vec<String>, key: &str) {
    if let Some(index) = keys.iter().position(|pending| pending == key) {
        keys.remove(index);
    }
}
