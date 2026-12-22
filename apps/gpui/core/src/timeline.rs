//! Recent and planned scans of this PC and each project on one time axis (`scan-timeline.ts`).

use std::sync::Arc;

use jiff::{Timestamp, tz::TimeZone};
use serde::Serialize;

use crate::{
    model::{EvidenceStatus, MonitoringSnapshot, Project, ScanRecord, literals},
    text::time_ms,
};

// Most in need of a look first, so joining near marks never hides one behind a clean scan.
literals!(TimelineOutcome {
    Failed = "failed", Partial = "partial", Scanning = "scanning", Cancelled = "cancelled",
    Complete = "complete",
});
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct TimelineMark {
    pub at: i64,
    pub outcome: TimelineOutcome,
    pub count: usize,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct TimelineScan {
    pub at: i64,
    pub outcome: TimelineOutcome,
}
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TimelineRow {
    pub id: String,
    pub label: String,
    /// `None` for this PC.
    #[serde(skip)]
    pub project: Option<Arc<Project>>,
    /// The newest recorded attempt, inside the window or not.
    pub latest: Option<TimelineScan>,
    pub marks: Vec<TimelineMark>,
    pub planned: Vec<i64>,
}
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ScanTimeline {
    pub start: i64,
    pub end: i64,
    /// Distance between ticks: the shortest schedule in use.
    pub step: i64,
    pub ticks: Vec<i64>,
    pub rows: Vec<TimelineRow>,
}

const MINUTE: i64 = 60_000;

fn outcome(scan: &ScanRecord) -> TimelineOutcome {
    match scan.status {
        _ if scan.cancelled == Some(true) => TimelineOutcome::Cancelled,
        EvidenceStatus::Complete => TimelineOutcome::Complete,
        EvidenceStatus::Scanning => TimelineOutcome::Scanning,
        EvidenceStatus::Failed => TimelineOutcome::Failed,
        _ => TimelineOutcome::Partial,
    }
}
/// Every multiple of `step` in local time from `start` through `end`.
fn ticks(start: i64, end: i64, step: i64, utc_offset: i64) -> Vec<i64> {
    let first = -(-(start + utc_offset)).div_euclid(step) * step - utc_offset;
    std::iter::successors(Some(first), |at| Some(at + step)).take_while(|at| *at <= end).collect()
}

/// Recent and planned scans for each current target, over about three schedule steps back and two ahead.
/// Planned times are the last attempt plus the target's interval, as the coordinator counts them: an
/// estimate, moved to now when overdue, and absent while schedules are paused or for a project that is
/// not `automatic`.
pub fn scan_timeline(
    snapshot: &MonitoringSnapshot,
    now: i64,
    automatic: impl Fn(&Project) -> bool,
) -> ScanTimeline {
    let settings = &snapshot.settings;
    // At least a minute, so a bad interval can never loop forever, and at most 100 years.
    let interval = |minutes: f64| (minutes.clamp(1., 52_560_000.) * MINUTE as f64).round() as i64;
    let step = interval(if snapshot.projects.is_empty() {
        settings.pc_interval_minutes
    } else {
        settings.pc_interval_minutes.min(settings.project_interval_minutes)
    });
    let start = now - step * 16 / 5;
    let end = now + 2 * step;
    // Ticks sit on round local times, so an hourly schedule reads 9:00 and not 9:17.
    let utc_offset = Timestamp::from_millisecond(now)
        .map_or(0, |time| i64::from(TimeZone::system().to_offset(time).seconds()) * 1000);
    let near = (end - start) as f64 * 0.03;
    let row = |id: &str,
               label: &str,
               project: Option<&Arc<Project>>,
               last_attempt: Option<&str>,
               minutes: f64| {
        let mut scans: Vec<TimelineScan> = snapshot
            .history
            .iter()
            .filter(|scan| scan.target_id == id)
            .filter_map(|scan| Some(TimelineScan { at: time_ms(&scan.started_at)?, outcome: outcome(scan) }))
            .collect();
        scans.sort_by_key(|scan| scan.at);
        let mut marks: Vec<TimelineMark> = Vec::new();
        for scan in scans.iter().filter(|scan| (start..=now).contains(&scan.at)) {
            match marks.last_mut() {
                Some(previous) if ((scan.at - previous.at) as f64) < near => {
                    previous.at = scan.at;
                    previous.count += 1;
                    previous.outcome = previous.outcome.min(scan.outcome);
                }
                _ => marks.push(TimelineMark { at: scan.at, outcome: scan.outcome, count: 1 }),
            }
        }
        let every = interval(minutes);
        let planned = last_attempt
            .and_then(time_ms)
            .filter(|_| !settings.paused && project.is_none_or(|project| automatic(project)))
            .map(|last| {
                let next = now.max(last + every);
                std::iter::successors(Some(next), |at| Some(at + every)).take_while(|at| *at <= end).collect()
            });
        TimelineRow {
            id: id.into(),
            label: label.into(),
            project: project.cloned(),
            latest: scans.last().copied(),
            marks,
            planned: planned.unwrap_or_default(),
        }
    };
    let pc = row(
        &snapshot.device.id,
        "This PC",
        None,
        snapshot.inventory.evidence.last_attempt.as_deref(),
        settings.pc_interval_minutes,
    );
    let projects = snapshot.projects.iter().map(|project| {
        let last_attempt = project.evidence.last_attempt.as_deref();
        row(&project.id, &project.name, Some(project), last_attempt, settings.project_interval_minutes)
    });
    let rows = std::iter::once(pc).chain(projects).collect();
    ScanTimeline { start, end, step, ticks: ticks(start, end, step, utc_offset), rows }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticks_sit_on_round_local_times() {
        const HOUR: i64 = 60 * MINUTE;
        // Kolkata is 5:30 ahead of UTC, so its round hours are UTC half hours.
        let half_past = ticks(10 * HOUR, 12 * HOUR, HOUR, 5 * HOUR + HOUR / 2);
        assert_eq!(half_past, [10 * HOUR + HOUR / 2, 11 * HOUR + HOUR / 2]);
        assert_eq!(ticks(10 * HOUR, 12 * HOUR, HOUR, -5 * HOUR), [10 * HOUR, 11 * HOUR, 12 * HOUR]);
        assert_eq!(ticks(-HOUR / 2, HOUR, HOUR, 0), [0, HOUR]);
    }
}
