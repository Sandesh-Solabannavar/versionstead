//! Recent and planned scans of this PC and each project, on one time axis.

use gpui::{
    AnyElement, App, Div, FontWeight, InteractiveElement, IntoElement, ParentElement, Role, SharedString,
    StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder, relative,
};
use versionstead_core::{
    model::MonitoringSnapshot,
    text::{iso, local_format, month_day, now_ms, plural_of},
    timeline::{TimelineMark, TimelineOutcome, TimelineRow, scan_timeline},
};

use crate::{
    store::store,
    ui::{
        Glyph, Look, LookExt, column, look, mix, narrow, panel, project_badge, px, row, subtext, timestamp,
        tooltip,
    },
};

const HOUR: i64 = 3_600_000;
const LABEL: f32 = 200.;

fn outcome(outcome: TimelineOutcome) -> (&'static str, &'static str) {
    match outcome {
        TimelineOutcome::Complete => ("Complete", "check-heavy"),
        TimelineOutcome::Partial => ("Partial", "minus-heavy"),
        TimelineOutcome::Failed => ("Failed", "x-heavy"),
        TimelineOutcome::Cancelled => ("Cancelled", "ban-heavy"),
        TimelineOutcome::Scanning => ("Scanning", "refresh-cw-heavy"),
    }
}
fn exact(at: i64) -> String {
    local_format(at, "%b %-d, %Y, %-I:%M %p")
}
fn times(mark: &TimelineMark) -> String {
    if mark.count > 1 { format!(" ({} scans)", mark.count) } else { String::new() }
}

/// A scan's mark; `None` is a planned one.
fn mark(look: &Look, kind: Option<TimelineOutcome>, size: f32) -> Div {
    let base = row().flex_none().justify_center().size(px(size)).rounded_full();
    let Some(kind) = kind else {
        return base.border_2().border_dashed().border_color(look.muted_foreground).bg(look.card);
    };
    let color = match kind {
        TimelineOutcome::Complete => look.success,
        TimelineOutcome::Partial => look.warning,
        TimelineOutcome::Failed => look.destructive,
        TimelineOutcome::Scanning => look.info,
        TimelineOutcome::Cancelled => look.muted_foreground,
    };
    let share = if kind == TimelineOutcome::Complete { 0.16 } else { 0.18 };
    base.bg(mix(color, share, look.card)).child(Glyph::new(outcome(kind).1).size(size * 0.6).color(color))
}
/// What a row's track shows, in words.
fn describe(row: &TimelineRow) -> String {
    let past: Vec<String> = row
        .marks
        .iter()
        .map(|mark| format!("{}, {}{}", exact(mark.at), outcome(mark.outcome).0.to_lowercase(), times(mark)))
        .collect();
    let planned: Vec<String> = row.planned.iter().map(|at| exact(*at)).collect();
    let past = if past.is_empty() {
        "No recent scans.".into()
    } else {
        format!("Recent scans: {}.", past.join("; "))
    };
    let planned = if planned.is_empty() {
        "None planned in this period.".into()
    } else {
        format!("Planned: {}.", planned.join("; "))
    };
    format!("{}. {past} {planned}", row.label)
}

pub fn scan_timeline_panel(
    snapshot: &MonitoringSnapshot,
    connected: bool,
    window: &Window,
    cx: &App,
) -> impl IntoElement + use<> {
    let look = look(cx);
    let now = now_ms();
    let automatic =
        store(cx).application.as_ref().is_some_and(|app| app.preferences.automatic_repository_scans);
    let line = scan_timeline(snapshot, now, |project| project.repository.is_none() || automatic);
    let (start, end) = (line.start, line.end);
    let span = (end - start) as f64;
    let place = move |at: i64| relative(((at - start) as f64 / span) as f32);
    let label = |at: i64| match line.step {
        step if step >= 24 * HOUR => month_day(at),
        step if step >= 6 * HOUR => local_format(at, "%a %-I %p"),
        _ => local_format(at, "%-I:%M %p"),
    };
    // The track moves under its target's name.
    let stacked = narrow(window, 700.);

    let shown = |kind| line.rows.iter().flat_map(|row| &row.marks).any(|mark| mark.outcome == kind);
    let legend = [TimelineOutcome::Complete, TimelineOutcome::Partial, TimelineOutcome::Failed]
        .into_iter()
        .chain(
            [TimelineOutcome::Cancelled, TimelineOutcome::Scanning].into_iter().filter(|kind| shown(*kind)),
        )
        .map(Some)
        .chain([None])
        .map(|kind| {
            let label = kind.map_or("Planned", |kind| outcome(kind).0);
            row().gap(px(6.)).child(mark(&look, kind, 16.)).child(label)
        });
    let head = row()
        .flex_wrap()
        .justify_between()
        .gap_x(px(20.))
        .gap_y(px(8.))
        .px(px(18.))
        .py(px(12.))
        .border_b_1()
        .border_color(look.border)
        .child(
            div()
                .id("timeline-title")
                .role(Role::Heading)
                .aria_label("Scan timeline")
                .font_size(&look, 14.)
                .strong()
                .child("Scan timeline"),
        )
        .child(
            row().flex_wrap().gap_x(px(16.)).gap_y(px(6.)).small(&look).muted_text(&look).children(legend),
        );

    // Centred on its time.
    let tick = |at: i64, text: String| {
        div()
            .absolute()
            .left(place(at))
            .ml(px(-60.))
            .w(px(120.))
            .text_center()
            .whitespace_nowrap()
            .child(text)
    };
    let room = |share: f64, distance: i64| distance as f64 > span * share;
    let axis = div().pt(px(12.)).pr(px(24.)).pl(px(if stacked { 24. } else { LABEL + 36. })).child(
        div()
            .relative()
            .h(px(18.))
            .small(&look)
            .muted_text(&look)
            // A label needs room beside its neighbours, the edges, and Now.
            .children(
                line.ticks
                    .iter()
                    .filter(|at| {
                        room(0.09, (*at - now).abs()) && room(0.03, *at - start) && room(0.03, end - *at)
                    })
                    .map(|at| tick(*at, label(*at))),
            )
            .child(tick(now, "Now".into()).text_color(look.link).strong()),
    );

    let rows = line.rows.iter().map(|item| {
        let badge = match &item.project {
            Some(project) => project_badge(&look, &project.name, project.icon.as_ref(), 36.),
            None => row()
                .flex_none()
                .justify_center()
                .size(px(36.))
                .rounded(px(9.))
                .border_1()
                .border_color(look.border)
                .bg(look.background)
                .muted_text(&look)
                .child(Glyph::new("laptop").size(18.)),
        };
        let latest: AnyElement = match &item.latest {
            Some(latest) => row()
                .child(format!("{} · ", outcome(latest.outcome).0))
                .child(timestamp(Some(&iso(latest.at))))
                .into_any_element(),
            None => "No recorded scan".into_any_element(),
        };
        let point = |id: String, at: i64, tip: String, kind| {
            div()
                .absolute()
                .top(relative(0.5))
                .left(place(at))
                .mt(px(-11.))
                .ml(px(-11.))
                .id(SharedString::from(id))
                .tooltip(tooltip(tip))
                .child(mark(&look, kind, 22.))
        };
        let name = row()
            .gap(px(11.))
            .min_w_0()
            // Whole-pixel text lines would lose half a pixel in each, which adds up over the rows.
            .min_h(px(55.5))
            .py(px(9.))
            .when(!stacked, |this| this.flex_none().w(px(LABEL)))
            .child(badge)
            .child(
                div()
                    .min_w_0()
                    .child(div().font_size(&look, 13.).strong().child(item.label.clone()))
                    .child(subtext(&look, latest)),
            );
        let track = div()
            .id("track")
            .role(Role::Image)
            .aria_label(describe(item))
            .relative()
            .map(|this| if stacked { this.h(px(34.)) } else { this.flex_1().min_w_0() })
            .child(div().absolute().top(relative(0.5)).left_0().right_0().h(px(1.)).bg(mix(
                look.muted_foreground,
                0.3,
                look.card,
            )))
            .child(div().absolute().top_0().bottom_0().left(place(now)).w(px(1.)).bg(look.primary))
            .children(item.marks.iter().map(|mark| {
                let tip = format!("{}, {}{}", outcome(mark.outcome).0, exact(mark.at), times(mark));
                point(format!("mark-{}", mark.at), mark.at, tip, Some(mark.outcome))
            }))
            .children(
                item.planned
                    .iter()
                    .map(|at| point(format!("planned-{at}"), *at, format!("Planned, {}", exact(*at)), None)),
            );
        div()
            .id(SharedString::from(item.id.clone()))
            .flex()
            .map(|this| if stacked { this.flex_col() } else { this.gap(px(18.)) })
            .child(name)
            .child(track)
    });

    let paused = snapshot.settings.paused;
    let manual =
        line.rows.iter().filter(|row| row.project.as_ref().is_some_and(|p| p.repository.is_some())).count();
    let note = if paused {
        "Schedules are paused, so nothing is planned.".to_owned()
    } else {
        let mut note =
            "Planned times are estimates: one interval after each target's last attempt.".to_owned();
        if !connected {
            note.push_str(" This is the last-known schedule; its current state is unverified.");
        }
        if !automatic && manual > 0 {
            let repositories = plural_of(manual, "repository scans", "repositories scan");
            note.push_str(&format!(" {repositories} only when you ask."));
        }
        note
    };
    panel(&look)
        .mb(px(24.))
        .rounded(px(12.))
        .font_weight(FontWeight::NORMAL)
        .child(head)
        .child(axis)
        .child(column().pr(px(24.)).pl(px(if stacked { 24. } else { 18. })).children(rows))
        .child(div().px(px(18.)).pt(px(8.)).pb(px(14.)).small(&look).muted_text(&look).child(note))
}
