//! "Background service": when scans run, how they ended, and what starts them.

use std::sync::Arc;

use gpui::{
    AnyElement, App, Context, Div, InteractiveElement, IntoElement, ParentElement, Render, Role,
    SharedString, StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder, relative,
};
use serde_json::{Value, json};
use versionstead_core::{
    model::{MonitoringSnapshot, RuntimeHost, ScanRecord, TargetKind},
    text::{now_ms, plural, time_ms},
    view::{
        BackgroundSetup, background_setup, delivery_status, interval_options, lifecycle_note, lifecycle_rows,
        scan_duration,
    },
};

use super::{
    Page,
    shared::{ScanTarget, cancel_scan_button, scan_button, workspace_skeleton},
    timeline::scan_timeline_panel,
};
use crate::{
    nav::Route,
    store::{Change, Connection, action, store, store_entity},
    theme::look,
    ui::{
        Button, CommandBlock, Details, Glyph, Look, LookExt, ScanProgress, Select, Size, Switch, Table,
        badge, badges, empty_state, evidence_badge, mix, narrow, page_heading, px, row, section_head,
        status_dot, subtext, table_column, timestamp,
    },
};
use versionstead_core::text::Tone;

const DESCRIPTION: &str = "When scans run, how they ended, and what starts them.";

pub struct Service;
impl Page for Service {
    fn new(_: &Route, _: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
        Self
    }
}

/// Each setting waits only for its own save, so changing one never holds back another.
fn unavailable(field: &str, cx: &App) -> bool {
    !store(cx).connected() || store(cx).is_pending(&action::setting(field))
}
fn change_setting(field: &'static str, value: Value, message: &'static str, cx: &mut App) {
    Change::<Value>::new("/api/settings", json!({ field: value }), message)
        .method("PATCH")
        .key(action::setting(field))
        .send(cx);
}
/// How a scan ended.
fn outcome_badge(look: &Look, scan: &ScanRecord) -> Div {
    if scan.cancelled == Some(true) {
        badge(look, Tone::Neutral, "Cancelled")
    } else {
        evidence_badge(look, scan.status)
    }
}

/// `.settings-section`: a titled box.
fn section(look: &Look, title: &'static str) -> Div {
    div().p(px(18.)).mb(px(20.)).rounded(px(8.)).border_1().border_color(look.border).bg(look.card).child(
        div()
            .id(title)
            .role(Role::Heading)
            .aria_label(title)
            .pb(px(14.))
            .border_b_1()
            .border_color(look.border)
            .font_size(look, 14.)
            .strong()
            .child(title),
    )
}
/// `.setting-row`: ruled off below unless it is the `last` thing in its box.
fn setting_row(
    look: &Look,
    title: &'static str,
    text: impl Into<SharedString>,
    control: Option<AnyElement>,
    last: bool,
) -> Div {
    row()
        .justify_between()
        .gap(px(16.))
        .pt(px(17.))
        .when(!last, |this| this.pb(px(17.)).border_b_1().border_color(look.border))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .child(
                    div()
                        .id(title)
                        .role(Role::Heading)
                        .aria_label(title)
                        .font_size(look, 13.)
                        .strong()
                        .child(title),
                )
                .child(
                    div()
                        .mt(px(5.))
                        .text_size(look.font(11.))
                        .line_height(relative(1.6))
                        .muted_text(look)
                        .child(text.into()),
                ),
        )
        .children(control)
}
/// `.settings-note`
fn note(look: &Look, text: impl Into<SharedString>) -> Div {
    div().mt(px(14.)).text_size(look.font(10.)).line_height(relative(1.7)).muted_text(look).child(text.into())
}

/// `.service-facts`: four facts side by side, or two by two in a narrow window.
fn facts(look: &Look, facts: [(&'static str, AnyElement, AnyElement); 4], narrow: bool) -> Div {
    let quiet = |text: AnyElement| div().small(look).muted_text(look).child(text);
    let cells = facts.into_iter().enumerate().map(|(index, (term, value, detail))| {
        let first = if narrow { index % 2 == 0 } else { index == 0 };
        div()
            .id(term)
            .role(Role::Group)
            .aria_label(term)
            .flex_none()
            .w(relative(if narrow { 0.5 } else { 0.25 }))
            .px(px(18.))
            .py(px(14.))
            .when(!first, |this| this.border_l_1())
            .when(narrow && index > 1, |this| this.border_t_1())
            .border_color(look.border)
            .child(quiet(term.into_any_element()))
            .child(div().mt(px(3.)).font_size(look, 16.).strong().child(value))
            .child(quiet(detail).mt(px(3.)))
    });
    div()
        .flex()
        .flex_wrap()
        .mb(px(14.))
        .rounded(px(12.))
        .border_1()
        .border_color(look.border)
        .bg(look.card)
        .children(cells)
}

fn interval(
    label: &'static str,
    field: &'static str,
    value: f64,
    choices: &[f64],
    message: &'static str,
    cx: &App,
) -> AnyElement {
    let choices: Vec<f64> = choices.iter().copied().chain([value]).collect();
    let options = interval_options(&choices).into_iter().map(|option| (option.value, option.label));
    Select::new(field, label, value, options, move |value, _, cx| {
        change_setting(field, json!(value), message, cx)
    })
    .small()
    .disabled(unavailable(field, cx))
    .into_any_element()
}

fn setup_command(setup: &BackgroundSetup) -> CommandBlock {
    CommandBlock::new("startup-command", setup.command.clone(), setup.label)
}

impl Render for Service {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let Some(snapshot) = store(cx).snapshot.clone() else {
            let retry = Button::new("retry")
                .label("Retry connection")
                .disabled(store(cx).refreshing)
                .on_click(|_, cx| store_entity(cx).update(cx, |store, cx| store.refresh(cx)));
            let body = if store(cx).connection == Connection::Connecting {
                workspace_skeleton(&look, 2)
            } else {
                empty_state(
                    &look,
                    "Coordinator health unknown",
                    "Connect before changing monitoring schedules. A disconnected UI cannot establish whether background work is running.",
                    Vec::new(),
                )
                .into_any_element()
            };
            return div()
                .child(page_heading(&look, "Background service", DESCRIPTION, vec![retry.into_any_element()]))
                .child(body);
        };
        let connected = store(cx).connected();
        let paused = snapshot.settings.paused;
        let pause = Button::new("pause")
            .small()
            .label(if paused { "Resume schedules" } else { "Pause schedules" })
            .disabled(unavailable("paused", cx))
            .on_click(move |_, cx| {
                let message = if paused {
                    "Scheduled scans resumed."
                } else {
                    "Scheduled scans paused. The coordinator remains running."
                };
                change_setting("paused", json!(!paused), message, cx);
            });
        let scan = scan_button(ScanTarget::All, None, "Scan now", Size::Small, None, cx);
        let mut progress = ScanProgress::new(Some(snapshot.clone()), connected);
        if let Some(cancel) = cancel_scan_button(cx) {
            progress = progress.cancel(cancel);
        }
        div()
            .font_size(&look, 13.)
            .child(page_heading(
                &look,
                "Background service",
                DESCRIPTION,
                vec![pause.into_any_element(), scan.into_any_element()],
            ))
            .child(progress)
            .child(render_facts(&look, &snapshot, connected, window))
            .child(scan_timeline_panel(&snapshot, connected, window, cx))
            .child(render_settings(&look, &snapshot, cx))
            .child(render_history(&look, &snapshot))
    }
}

fn render_facts(look: &Look, snapshot: &MonitoringSnapshot, connected: bool, window: &Window) -> Div {
    let paused = snapshot.settings.paused;
    let boot = snapshot.runtime.host == RuntimeHost::BootTask;
    let next = snapshot.runtime.next_scan_at.as_deref();
    let last = snapshot.history.first();
    let delivery = delivery_status(snapshot);
    let due = connected && next.and_then(time_ms).is_some_and(|at| at <= now_ms());
    facts(
        look,
        [
            (
                "Coordinator",
                row()
                    .gap(px(8.))
                    .child(status_dot(if connected { look.primary } else { look.muted_foreground }))
                    .child(if connected { "Running" } else { "Unknown" })
                    .into_any_element(),
                match (connected, boot) {
                    (false, _) => "Disconnected. Showing the last received evidence.",
                    (_, true) => "Starts when you sign in",
                    _ => "Only while Versionstead runs, window open or closed",
                }
                .into_any_element(),
            ),
            (
                "Next scan",
                if paused {
                    "Paused".into_any_element()
                } else if due {
                    "Due now".into_any_element()
                } else {
                    timestamp(next)
                },
                match (paused, connected) {
                    (true, _) => "Scan now still works",
                    (_, true) => "Overdue work runs after a restart",
                    _ => "Last-known schedule, unverified",
                }
                .into_any_element(),
            ),
            (
                "Last scan",
                last.map_or_else(|| "Not yet".into_any_element(), |last| timestamp(Some(&last.started_at))),
                match last {
                    Some(last) => row()
                        .flex_wrap()
                        .gap_x(px(4.))
                        .child(div().min_w_0().child(last.target_label.clone()))
                        .child(outcome_badge(look, last))
                        .into_any_element(),
                    None => "No scans have been attempted".into_any_element(),
                },
            ),
            (
                "Notifications waiting",
                if delivery.pending { "1 summary" } else { "None" }.into_any_element(),
                match snapshot.notification_next_at.as_deref() {
                    None => delivery.text.into_any_element(),
                    Some(next) => {
                        let next = versionstead_core::view::relative_time(next, now_ms());
                        format!("{} Next eligible summary: {next}.", delivery.text).into_any_element()
                    }
                },
            ),
        ],
        narrow(window, 1000.),
    )
}

fn render_settings(look: &Look, snapshot: &MonitoringSnapshot, cx: &App) -> Div {
    let settings = &snapshot.settings;
    // The host's platform decides what startup and sign-out can mean.
    let platform = snapshot.runtime.platform.as_str();
    let packaged = snapshot.runtime.packaged == Some(true);
    let setup = background_setup(platform, packaged);
    let boot = snapshot.runtime.host == RuntimeHost::BootTask;
    let schedule = section(look, "Scan schedule")
        .child(setting_row(
            look,
            "Global tools on this PC",
            "Read-only global tool collection and update checks for npm, Bun and AI coding CLIs.",
            Some(interval(
                "PC scan interval",
                "pcIntervalMinutes",
                settings.pc_interval_minutes,
                &[15., 60., 360., 720., 1440.],
                "PC scan interval saved.",
                cx,
            )),
            false,
        ))
        .child(setting_row(
            look,
            "Selected projects",
            "Manifest, supported lockfile, and verified lookups.",
            Some(interval(
                "Project scan interval",
                "projectIntervalMinutes",
                settings.project_interval_minutes,
                &[15., 60., 360., 1440.],
                "Project scan interval saved.",
                cx,
            )),
            true,
        ));
    let notify =
        Switch::new("notify", "Notify on new findings", settings.notify_new_findings, |on, _, cx| {
            change_setting("notifyNewFindings", json!(on), "Notification preference saved.", cx);
        })
        .disabled(unavailable("notifyNewFindings", cx));
    let notifications = section(look, "Notifications")
        .child(setting_row(
            look,
            "Notify with a summary",
            "New updates and advisories are grouped into one count-based notification after scanning, or into one daily digest when Settings › Notifications sets Notification delivery to a digest. Unchanged rescans stay quiet; closely spaced discoveries are combined during a five-minute cooldown. Quiet hours hold only the native notification.",
            Some(notify.into_any_element()),
            false,
        ))
        .child(note(
            look,
            "Findings collected while the desktop is closed stay saved. Reopening delivers one summary of the backlog; it does not replay an alert for each package.",
        ));
    let prompt = setup.as_ref().filter(|_| !boot).map(|setup| {
        let text = |text: &'static str| div().font_size(look, 12.).child(text);
        div()
            .mb(px(14.))
            .px(px(16.))
            .py(px(14.))
            .rounded(px(10.))
            .border_1()
            .border_color(mix(look.warning, 0.3, look.border))
            .bg(look.warning_soft)
            .child(
                row()
                    .id("setup")
                    .role(Role::Heading)
                    .aria_label("Keep scanning after you quit")
                    .gap(px(8.))
                    .font_size(look, 13.)
                    .strong()
                    .child(Glyph::new("log-in").size(15.))
                    .child("Keep scanning after you quit"),
            )
            .child(text(setup.intro).mt(px(6.)).mb(px(10.)))
            .child(setup_command(setup).fill(look.background))
            .child(text(setup.note).mt(px(10.)))
    });
    let lifecycle = section(look, "Lifecycle & access")
        .children(lifecycle_rows(platform, snapshot.runtime.host, true, packaged).into_iter().map(|item| {
            // The shared text names the other desktop app's runtime; this one stays in the tray as well.
            let text = item.text.replace("Electron", "Versionstead");
            let badge = item.badge.and_then(|item| badges(look, &[item]).pop());
            setting_row(look, item.title, text, badge, false)
        }))
        .child(note(look, lifecycle_note(platform, packaged)))
        .children(setup.filter(|_| boot).map(|setup| {
            Details::new("startup-help", setup.summary, setup.summary, move |_, cx| {
                let look = crate::theme::look(cx);
                let text = |text: &'static str| {
                    div().mt(px(10.)).line_height(relative(1.7)).muted_text(&look).child(text)
                };
                div()
                    .child(text(setup.intro))
                    .child(div().mt(px(10.)).child(setup_command(&setup)))
                    .child(text(setup.note))
                    .into_any_element()
            })
            .mt(px(14.))
            .small(look)
        }));
    div()
        .flex()
        .items_start()
        .gap(px(24.))
        .child(div().flex_1().min_w_0().child(schedule).child(notifications))
        .child(div().flex_1().min_w_0().children(prompt).child(lifecycle))
}

fn render_history(look: &Look, snapshot: &Arc<MonitoringSnapshot>) -> Div {
    let count = snapshot.history.len();
    let head = section_head(look, "Scan history")
        .child(div().small(look).muted_text(look).child(plural(count, "recorded attempt")));
    let body = if count == 0 {
        div().muted_text(look).child("No scans have been attempted yet.").into_any_element()
    } else {
        // The widths a browser gives these columns at the page's usual width.
        let columns = vec![
            table_column("Target", 150., 180.),
            table_column("Started", 140., 0.),
            table_column("Duration", 84., 0.),
            table_column("Outcome", 128., 0.),
            table_column("Coverage and errors", 220., 110.),
        ];
        let snapshot = snapshot.clone();
        Table::new("history", "Scan history", columns, count, move |index, _, cx| {
            history_cells(&crate::theme::look(cx), &snapshot.history[index])
        })
        .into_any_element()
    };
    div().mt(px(24.)).child(head).child(body)
}
fn history_cells(look: &Look, scan: &ScanRecord) -> Vec<AnyElement> {
    let kind = if scan.kind == TargetKind::Pc { "This PC" } else { "Project" };
    let duration = scan.finished_at.as_ref().map_or_else(
        || "Not finished".into(),
        |finished| scan_duration(&scan.started_at, finished).replace(" elapsed", ""),
    );
    let errors = scan.errors.iter().enumerate().map(|(index, error)| {
        let said = scan.cancelled == Some(true) && index == 0;
        subtext(look, SharedString::from(error.clone())).when(!said, |this| this.text_color(look.destructive))
    });
    let covered = if scan.coverage.is_empty() {
        div().muted_text(look).child("No coverage recorded").into_any_element()
    } else {
        let label = format!("{} covered", plural(scan.coverage.len(), "check"));
        let coverage = scan.coverage.join(" · ");
        Details::new("coverage", label.clone(), label, |_, _| coverage.into_any_element())
            .muted_text(look)
            .into_any_element()
    };
    vec![
        div().child(scan.target_label.clone()).child(subtext(look, kind)).into_any_element(),
        timestamp(Some(&scan.started_at)),
        duration.into_any_element(),
        div().flex().child(outcome_badge(look, scan)).into_any_element(),
        div().max_w(px(480.)).children(errors).child(covered).into_any_element(),
    ]
}
