//! Blocks several pages share: headings, evidence, badges for findings, scan progress and commands.

use std::rc::Rc;

use gpui::{
    AnyElement, App, ClipboardItem, Div, ElementId, FontWeight, HighlightStyle, Hsla, InteractiveElement,
    IntoElement, ParentElement, RenderOnce, Role, SharedString, StatefulInteractiveElement, Styled,
    StyledText, Window, div, prelude::FluentBuilder, relative,
};
use versionstead_core::{
    model::{EvidenceStatus, Finding, MonitoringSnapshot, ScanEvidence, TargetKind},
    release,
    text::{Tone, local_date_time, now_ms, time_ms},
    view::{self, Badge},
};

use super::{
    Button, Details, Look, LookExt, badge, column, eyebrow, look, px, row, spaced, title, tooltip,
    with_tooltip,
};
use crate::{
    store::store,
    toast::{self, Toast},
};

/// Copies text and says so.
pub fn copy_text(text: &str, done: &'static str, cx: &mut App) {
    cx.write_to_clipboard(ClipboardItem::new_string(text.into()));
    toast::add(Toast::success(done).id("action-feedback"), cx);
}

/// One wrapping paragraph from runs with their own weight or colour.
pub fn rich(runs: impl IntoIterator<Item = Run>) -> StyledText {
    let (mut text, mut highlights, mut fonts) = (String::new(), Vec::new(), Vec::new());
    for run in runs {
        let start = text.len();
        text.push_str(&run.text);
        let range = start..text.len();
        // A font of its own needs a highlight too: one stretch of highlighted text has one font.
        if run.style != HighlightStyle::default() || run.font.is_some() {
            highlights.push((range.clone(), run.style));
        }
        fonts.extend(run.font.map(|font| (range, font)));
    }
    StyledText::new(text).with_highlights(highlights).with_font_family_overrides(fonts)
}
pub struct Run {
    text: SharedString,
    style: HighlightStyle,
    font: Option<SharedString>,
}
/// A run of `rich` text.
pub fn run(text: impl Into<SharedString>) -> Run {
    Run { text: text.into(), style: HighlightStyle::default(), font: None }
}
impl Run {
    /// Semibold, as `<strong>` reads in this interface.
    pub fn strong(mut self) -> Self {
        self.style.font_weight = Some(FontWeight::BOLD);
        self
    }
    pub fn color(mut self, color: Hsla) -> Self {
        self.style.color = Some(color);
        self
    }
    pub fn mono(mut self, look: &Look) -> Self {
        self.font = Some(look.mono.into());
        self
    }
}

/// How long ago (or until) a time is, with the exact local time as its tooltip.
pub fn timestamp(value: Option<&str>) -> AnyElement {
    let Some(value) = value else { return "Not yet".into_any_element() };
    let text = view::relative_time(value, now_ms());
    let Some(time) = time_ms(value) else { return text.into_any_element() };
    let id = SharedString::from(format!("time-{value}"));
    div().id(id).flex_none().tooltip(tooltip(local_date_time(time))).child(text).into_any_element()
}

/// Badges from the view model; one with a longer meaning has it as its tooltip.
pub fn badges(look: &Look, items: &[Badge]) -> Vec<AnyElement> {
    let look = *look;
    items
        .iter()
        .enumerate()
        .map(|(index, item)| {
            let label = badge(&look, item.tone, item.label.clone());
            match item.title {
                Some(title) => with_tooltip(("badge", index), title, label)
                    .role(Role::Label)
                    .aria_label(format!("{}. {title}", item.label))
                    .into_any_element(),
                None => label.into_any_element(),
            }
        })
        .collect()
}
/// The badges of a finding, wrapping as `.package-checks` does.
pub fn finding_badges(look: &Look, finding: &Finding, cooldown_days: u32) -> Div {
    row()
        .flex_wrap()
        .gap(px(5.))
        .children(badges(look, &view::finding_badges(finding, cooldown_days, now_ms())))
}
pub fn evidence_badge(look: &Look, status: EvidenceStatus) -> Div {
    let (label, tone) = match status {
        EvidenceStatus::NotScanned => ("Not scanned", Tone::Neutral),
        EvidenceStatus::Scanning => ("Scanning", Tone::Info),
        EvidenceStatus::Complete => ("Collected", Tone::Success),
        EvidenceStatus::Partial => ("Partial", Tone::Warning),
        EvidenceStatus::Failed => ("Failed", Tone::Error),
        EvidenceStatus::Unsupported => ("Unsupported", Tone::Warning),
    };
    badge(look, tone, label)
}
/// Marks evidence whose last success is older than twice its scan interval.
pub fn stale_badge(look: &Look, last_success: Option<&str>, interval_minutes: f64) -> Option<AnyElement> {
    let detail = "The last successful scan is older than twice the scan interval.";
    view::evidence_stale(last_success, interval_minutes, now_ms())
        .then(|| with_tooltip("stale", detail, badge(look, Tone::Warning, "Stale")).into_any_element())
}

/// `.details-list`: a term and its value on each row.
pub fn details_list(
    look: &Look,
    rows: impl IntoIterator<Item = (impl Into<SharedString>, AnyElement)>,
) -> Div {
    let look = *look;
    column().my(px(16.)).gap(px(8.)).small(&look).children(rows.into_iter().enumerate().map(
        move |(index, (term, value))| {
            div()
                .flex()
                .gap(px(16.))
                // A row is 16.5px. GPUI rounds sizes to whole pixels, so every second row has the extra one.
                .min_h(look.font(16. + (index % 2) as f32))
                .child(div().flex_none().w(px(150.)).text_color(look.muted_foreground).child(term.into()))
                .child(div().flex_1().min_w_0().child(value))
        },
    ))
}
/// An update's release evidence as rows of a details list; missing facts read unknown, never as a negative.
pub fn release_facts(finding: &Finding, cooldown_days: u32) -> Vec<(&'static str, AnyElement)> {
    let published = finding.published_at.as_deref();
    let age = release::release_age(published, cooldown_days, now_ms());
    let released = match published {
        None => "Release age unknown".into_any_element(),
        Some(value) => row()
            .flex_wrap()
            .child(timestamp(Some(value)))
            .children(
                age.and_then(|age| age.until_label)
                    .map(|until| SharedString::from(format!(" · wait until {until}"))),
            )
            .into_any_element(),
    };
    let text = |text: &str| SharedString::from(text.to_owned()).into_any_element();
    let deprecated = finding.candidate_deprecated.as_ref().map(|value| value.as_deref());
    vec![
        ("Install script", text(release::install_script_text(finding.install_script))),
        ("Candidate deprecation", text(&release::candidate_deprecation_text(deprecated))),
        ("Released", released),
        ("License", text(release::license_text(finding.license.as_deref()))),
        ("Provenance", text(release::provenance_text(finding.provenance))),
    ]
}

/// `.notice`: a bordered note; a warning one is tinted.
pub fn notice(look: &Look, warning: bool) -> Div {
    div()
        .mt(px(14.))
        .px(px(14.))
        .py(px(12.))
        .rounded(px(8.))
        .border_1()
        .border_color(look.border)
        .bg(if warning { look.warning_soft } else { look.muted })
        .small(look)
        .when(warning, |this| this.text_color(look.warning))
}
/// A list, one indented item a line. The web interface's reset leaves its lists without markers.
pub fn bullets(items: impl IntoIterator<Item = impl Into<SharedString>>) -> Div {
    column().children(items.into_iter().map(|item| div().pl(px(16.)).child(item.into())))
}

/// "Evidence & coverage": when a target was read, what it covers and what failed.
#[derive(IntoElement)]
pub struct Evidence {
    evidence: ScanEvidence,
    fingerprint: Option<Option<String>>,
    title: SharedString,
}
impl Evidence {
    pub fn new(evidence: &ScanEvidence) -> Self {
        Self { evidence: evidence.clone(), fingerprint: None, title: "Evidence & coverage".into() }
    }
    /// The project's collected input identity, or that there is none yet.
    pub fn fingerprint(mut self, value: Option<String>) -> Self {
        self.fingerprint = Some(value);
        self
    }
    pub fn title(mut self, title: impl Into<SharedString>) -> Self {
        self.title = title.into();
        self
    }
}
impl RenderOnce for Evidence {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let evidence = self.evidence;
        let fingerprint = self.fingerprint.map(|value| match value {
            None => div()
                .small(&look)
                .muted_text(&look)
                .child("Input fingerprint not collected yet.")
                .into_any_element(),
            Some(value) => {
                let short: String = value.chars().take(12).collect();
                let full = value.clone();
                Details::new(
                    "fingerprint",
                    "Collected input fingerprint",
                    row()
                        .gap(px(6.))
                        .child("Collected input fingerprint")
                        .child(div().mono(&look).text_color(look.foreground).child(format!("{short}…"))),
                    move |_, cx| {
                        let look = super::look(cx);
                        div()
                            .child(div().my(px(8.)).font_size(&look, 10.).child(
                                "SHA-256 identity of the inputs behind the retained project evidence.",
                            ))
                            .child(
                                CommandBlock::new("fingerprint-full", full, "Copy full input fingerprint")
                                    .done("Input fingerprint copied."),
                            )
                            .into_any_element()
                    },
                )
                .my(px(12.))
                .small(&look)
                .muted_text(&look)
                .into_any_element()
            }
        });
        div()
            .id("evidence")
            .role(Role::Group)
            .aria_label(self.title.clone())
            .py(px(16.))
            .mb(px(16.))
            .border_b_1()
            .border_color(look.border)
            .child(
                row()
                    .justify_between()
                    .gap(px(10.))
                    .mb(px(12.))
                    .child(div().font_size(&look, 14.).strong().child(self.title))
                    .child(evidence_badge(&look, evidence.status)),
            )
            .child(details_list(
                &look,
                [
                    ("Last successful evidence", timestamp(evidence.last_success.as_deref())),
                    ("Latest attempt", timestamp(evidence.last_attempt.as_deref())),
                ],
            ))
            .children(fingerprint)
            .child(if evidence.coverage.is_empty() {
                div()
                    .font_size(&look, 13.)
                    .muted_text(&look)
                    .child("No evidence has been collected for this target.")
                    .into_any_element()
            } else {
                row()
                    .flex_wrap()
                    .gap_x(px(20.))
                    .gap_y(px(6.))
                    .small(&look)
                    .muted_text(&look)
                    .pl(px(16.))
                    .children(evidence.coverage.iter().cloned())
                    .into_any_element()
            })
            .when(!evidence.errors.is_empty(), |this| {
                this.child(
                    notice(&look, true)
                        .child(div().font_size(&look, 13.).strong().child("Incomplete checks"))
                        .child(bullets(evidence.errors).mt(px(6.))),
                )
            })
    }
}

/// A command for the owner to run elsewhere, with its copy button. Versionstead never runs it.
#[derive(IntoElement)]
pub struct CommandBlock {
    id: ElementId,
    command: SharedString,
    label: SharedString,
    done: &'static str,
    say: Option<Rc<dyn Fn(&mut App)>>,
    fill: Option<Hsla>,
}
impl CommandBlock {
    pub fn new(
        id: impl Into<ElementId>,
        command: impl Into<SharedString>,
        label: impl Into<SharedString>,
    ) -> Self {
        Self {
            id: id.into(),
            command: command.into(),
            label: label.into(),
            done: "Command copied.",
            say: None,
            fill: None,
        }
    }
    pub fn done(mut self, done: &'static str) -> Self {
        self.done = done;
        self
    }
    /// The box's own colour, on a tinted surface.
    pub fn fill(mut self, color: Hsla) -> Self {
        self.fill = Some(color);
        self
    }
    /// Says it was copied in place of the toast, for a dialog with its own status line.
    pub fn say(mut self, say: impl Fn(&mut App) + 'static) -> Self {
        self.say = Some(Rc::new(say));
        self
    }
}
impl RenderOnce for CommandBlock {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let copied = window.use_keyed_state((self.id.clone(), "copied"), cx, |_, _| false);
        let icon = if *copied.read(cx) { "check" } else { "copy" };
        let (command, done, say) = (self.command.clone(), self.done, self.say);
        row()
            .min_w_0()
            .gap(px(8.))
            .p(px(8.))
            .rounded(px(6.))
            .border_1()
            .border_color(look.border)
            .bg(self.fill.unwrap_or_else(|| look.muted.opacity(0.4)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .font_family(look.mono)
                    .text_size(px(12. * look.scale * look.mono_scale))
                    .line_height(relative(4. / 3.))
                    .child(self.command),
            )
            .child(Button::new(self.id).ghost().icon(icon).icon_size(14.).aria_label(self.label).on_click(
                move |_, cx| {
                    match &say {
                        Some(say) => {
                            cx.write_to_clipboard(ClipboardItem::new_string(command.to_string()));
                            say(cx);
                        }
                        None => copy_text(&command, done, cx),
                    }
                    copied.update(cx, |copied, cx| {
                        *copied = true;
                        cx.notify();
                    });
                },
            ))
    }
}

/// The running, queued or last scan of this PC, a project, or either.
#[derive(IntoElement)]
pub struct ScanProgress {
    snapshot: Option<std::sync::Arc<MonitoringSnapshot>>,
    connected: bool,
    kind: Option<TargetKind>,
    cancel: Option<AnyElement>,
}
impl ScanProgress {
    /// Of the snapshot this device's coordinator sent.
    pub fn local(cx: &App) -> Self {
        let store = store(cx);
        Self::new(store.snapshot.clone(), store.connected())
    }
    pub fn new(snapshot: Option<std::sync::Arc<MonitoringSnapshot>>, connected: bool) -> Self {
        Self { snapshot, connected, kind: None, cancel: None }
    }
    pub fn kind(mut self, kind: TargetKind) -> Self {
        self.kind = Some(kind);
        self
    }
    /// Stops the scan shown here; offered beside a running scan only.
    pub fn cancel(mut self, cancel: impl IntoElement) -> Self {
        self.cancel = Some(cancel.into_any_element());
        self
    }
}
impl RenderOnce for ScanProgress {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let Some(snapshot) = self.snapshot else { return div().into_any_element() };
        let connected = self.connected;
        let matches = |kind: TargetKind| self.kind.is_none_or(|wanted| wanted == kind);
        let progress = snapshot.scan_progress.as_ref();
        let active = progress.and_then(|progress| progress.active.as_ref());
        let scan = active.filter(|scan| matches(scan.kind));
        let queued: Vec<_> =
            progress.iter().flat_map(|p| &p.queued).filter(|item| matches(item.kind)).collect();
        let last = snapshot.history.iter().find(|record| matches(record.kind));
        let stage = scan.map(view::scan_stage);
        let (status, trailing) = if let (Some(scan), Some(stage)) = (scan, &stage) {
            ([scan.target_label.clone(), format!(" · {}", stage.label)], stage.count.clone())
        } else if !queued.is_empty() {
            let state = match (connected, active) {
                (true, Some(_)) => "Waiting for the current scan to finish",
                (true, None) => "Waiting for the coordinator",
                (false, _) => "Last observed queue; current state unknown",
            };
            (["Scan queued".into(), format!(" · {state}")], String::new())
        } else if let Some(last) = last {
            let outcome = match last.status {
                _ if last.cancelled == Some(true) => "Cancelled by you",
                EvidenceStatus::Scanning => "Last observed scan",
                EvidenceStatus::Complete => "Complete",
                EvidenceStatus::Partial => "Completed with gaps",
                EvidenceStatus::Failed => "Failed",
                _ => "Unavailable",
            };
            let others = view::unfinished_target_count(&snapshot, |kind, _| matches(kind), &last.target_id);
            let others = match others {
                0 => String::new(),
                1 => " · 1 other target did not finish its checks".into(),
                count => format!(" · {count} other targets did not finish their checks"),
            };
            let received = if connected { "" } else { " · Last received evidence" };
            let took = match &last.finished_at {
                Some(finished) => view::scan_duration(&last.started_at, finished),
                None => "Current progress unavailable".into(),
            };
            ([last.target_label.clone(), format!(" · {outcome}{others}{received}")], took)
        } else {
            return div().into_any_element();
        };
        let label: SharedString = status.concat().into();
        let [strong, rest] = status;
        div()
            .id("scan-progress")
            .role(Role::Status)
            .aria_label(label)
            .px(px(15.))
            .py(px(13.))
            .mb(px(22.))
            .rounded(px(8.))
            .border_1()
            .border_color(look.border)
            .bg(look.muted)
            .font_size(&look, 12.)
            .child(
                row()
                    .flex_wrap()
                    .justify_between()
                    .gap_x(px(16.))
                    .gap_y(px(4.))
                    .child(div().min_w_0().child(rich([run(strong).strong(), run(rest)])))
                    .when(!trailing.is_empty(), |this| {
                        this.child(div().ml_auto().small(&look).muted_text(&look).child(trailing))
                    })
                    .children(self.cancel.filter(|_| scan.is_some())),
            )
            .when_some(scan.zip(stage), |this, (scan, stage)| {
                let share = stage.value.zip(stage.max).map(|(value, max)| (value / max) as f32);
                let ended = if connected { now_iso() } else { scan.updated_at.clone() };
                let unknown = if connected { "" } else { " · Last observed, current scan state unknown" };
                let took = view::scan_duration(&scan.started_at, &ended);
                this.child(scan_meter(&look, share, connected).mt(px(11.)).mb(px(8.))).child(
                    div().small(&look).muted_text(&look).child(format!("{took} · Stage progress{unknown}")),
                )
            })
            .when(!queued.is_empty(), |this| {
                let names =
                    queued.iter().map(|item| item.target_label.as_str()).collect::<Vec<_>>().join(" · ");
                this.child(div().mt(px(8.)).small(&look).muted_text(&look).child(format!("Queued: {names}")))
            })
            .into_any_element()
    }
}
/// The current time as the coordinator writes times.
pub fn now_iso() -> String {
    versionstead_core::text::iso(now_ms())
}
/// A thin progress bar; without a share it sweeps while `live`.
pub fn scan_meter(look: &Look, share: Option<f32>, live: bool) -> Div {
    use gpui::{Animation, AnimationExt};
    let track = div().relative().w_full().h(px(5.)).rounded(px(3.)).overflow_hidden().bg(look.border);
    let accent = look.primary;
    match share {
        Some(share) => track.child(div().h_full().w(relative(share.clamp(0., 1.))).bg(accent)),
        None if live && !look.reduced_motion => {
            let sweep = Animation::new(std::time::Duration::from_millis(1700)).repeat().with_max_fps(30.);
            let bar =
                div().absolute().top_0().h_full().w(relative(0.4)).rounded(px(3.)).bg(accent.opacity(0.7));
            track
                .child(bar.with_animation("sweep", sweep, |bar, delta| bar.left(relative(delta * 1.4 - 0.4))))
        }
        None => track.child(div().h_full().mx_auto().w(relative(0.4)).bg(accent.opacity(0.6))),
    }
}

/// A page's title block, with its actions at the right.
pub fn page_heading(
    look: &Look,
    name: &'static str,
    description: impl IntoElement,
    actions: Vec<AnyElement>,
) -> Div {
    named_heading(look, name.into(), description, actions)
}
/// `page_heading` for a page named after what it shows, such as a paired PC.
pub fn named_heading(
    look: &Look,
    name: SharedString,
    description: impl IntoElement,
    actions: Vec<AnyElement>,
) -> Div {
    div()
        .flex()
        .justify_between()
        .items_start()
        .gap(px(22.))
        .mb(px(20.))
        .child(
            div()
                .min_w_0()
                .child(eyebrow(look, "Personal workspace").mb(px(8.)))
                .child(title(look, &name).id("page-title").role(Role::Heading).aria_label(name).aria_level(1))
                .child(div().mt(px(7.)).font_size(look, 12.).muted_text(look).child(description)),
        )
        .when(!actions.is_empty(), |this| {
            this.child(row().flex_none().flex_wrap().gap(px(7.)).pt(px(7.)).children(actions))
        })
}
/// What a page or a panel shows when it has nothing to list.
pub fn empty_state(
    look: &Look,
    title: &'static str,
    body: impl IntoElement,
    actions: Vec<AnyElement>,
) -> Div {
    // The web's "◎", drawn: which font has that character, and how large, differs between systems.
    let ring = |size: f32| {
        row()
            .justify_center()
            .size(look.font(size))
            .rounded_full()
            .border_2()
            .border_color(look.muted_foreground)
    };
    div()
        .px(px(22.))
        .py(px(45.))
        .max_w(px(650.))
        .child(row().h(look.font(48.)).child(ring(20.).child(ring(13.))))
        .child(
            spaced(title, -0.3)
                .mt(px(14.))
                .mb(px(9.))
                .font_size(look, 18.)
                .strong()
                .id("empty-title")
                .role(Role::Heading)
                .aria_label(title),
        )
        .child(div().text_size(look.font(12.)).line_height(relative(1.8)).muted_text(look).child(body))
        .when(!actions.is_empty(), |this| {
            this.child(row().flex_wrap().gap(px(7.)).mt(px(20.)).children(actions))
        })
}
/// A section's title at the left and something at the right.
pub fn section_head(look: &Look, title: &'static str) -> Div {
    row().justify_between().gap(px(10.)).mb(px(12.)).child(
        div().id("section").role(Role::Heading).aria_label(title).font_size(look, 14.).strong().child(title),
    )
}
/// `.panel`: a bordered box on the card surface.
pub fn panel(look: &Look) -> Div {
    div().rounded(px(8.)).border_1().border_color(look.border).bg(look.card).overflow_hidden()
}
