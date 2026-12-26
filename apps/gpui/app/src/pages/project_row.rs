use gpui::{App, ClickEvent, ParentElement, SharedString, Styled, Window};
use versionstead_core::{
    attention::project_summary,
    model::{EvidenceStatus, FindingKind, MonitoringSnapshot},
    projects::OpenProject,
    text::Tone,
};

use crate::ui::{
    Look, SplitRow, SplitState, badge, column, evidence_badge, project_badge, severity_bar, stale_badge,
};

/// One project in a split's list, for Projects and for a connected PC's page. `item` comes from
/// `open_projects(snapshot)`; `current` marks the project whose detail `split` shows.
pub fn project_row(
    look: &Look,
    item: &OpenProject,
    snapshot: &MonitoringSnapshot,
    current: bool,
    split: &SplitState,
    select: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> SplitRow {
    let OpenProject { project, open } = item;
    let evidence = &project.evidence;
    let queued = snapshot
        .scan_progress
        .as_ref()
        .is_some_and(|progress| progress.queued.iter().any(|target| target.target_id == project.id));
    let trailing = column()
        .items_end()
        .children(
            (evidence.status != EvidenceStatus::Complete).then(|| evidence_badge(look, evidence.status)),
        )
        .children(stale_badge(
            look,
            evidence.last_success.as_deref(),
            snapshot.settings.project_interval_minutes,
        ))
        .children(queued.then(|| badge(look, Tone::Info, "Queued")));
    let advisories = open.iter().filter(|finding| finding.kind == FindingKind::Advisory);
    SplitRow::new(SharedString::from(project.id.clone()), project.name.clone(), select)
        .current(current, split)
        .icon(project_badge(look, &project.name, project.icon.as_ref(), 36.))
        .detail(
            column()
                .child(project_summary(evidence, open, &snapshot.device.id))
                .children(severity_bar(look, advisories)),
        )
        .trailing(trailing)
}
