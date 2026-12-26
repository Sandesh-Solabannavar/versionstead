//! Controls more than one page has: scan buttons, package menus, and hiding a finding by a rule.

use std::rc::Rc;

use gpui::{
    AnyElement, App, AppContext, Context, Div, Entity, InteractiveElement, IntoElement, KeyDownEvent,
    ParentElement, Render, Role, SharedString, StatefulInteractiveElement, Styled, Window, div,
    prelude::FluentBuilder,
};
use gpui_component::{
    calendar::{Calendar, CalendarState, Matcher},
    input::{InputEvent, InputState},
};
use serde_json::{Value, json};
use versionstead_core::{
    exports::{ExportScope, plain_text},
    model::{ConnectedComputer, EvidenceStatus, Finding, FindingRule, Project, RuleMode, TargetKind},
    sources::safe_external_url,
    text::{day_start, local_format, moved_day, now_ms, snooze_days, time_ms},
    upgrade::npm_package_url,
    view::{self, UpgradeOption},
};

use super::project_detail::words;
use crate::{
    desktop::helper,
    layers::{self, LayerId},
    shell::request_scan,
    store::{Change, action, change_application, store},
    toast::{self, Toast},
    ui::{
        Button, DialogFrame, Field, Look, LookExt, MenuItem, Size, Variant, bullets, fail_into, inline, look,
        notice, px, row, skeleton_box, timestamp,
    },
};

/// What a scan button asks for.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ScanTarget {
    All,
    Pc,
    Projects,
}
impl ScanTarget {
    fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Pc => "pc",
            Self::Projects => "projects",
        }
    }
}
/// Requests a scan; it reads "Scanning…" or "Queued…" while its target is in one. `subject` says what a
/// repeated button scans, so each one has its own accessible name.
pub fn scan_button(
    target: ScanTarget,
    project: Option<&str>,
    label: &'static str,
    size: Size,
    subject: Option<&str>,
    cx: &App,
) -> Button {
    let store = store(cx);
    let snapshot = store.snapshot.as_ref();
    let progress = snapshot.and_then(|snapshot| snapshot.scan_progress.as_ref());
    let active = progress.and_then(|progress| progress.active.as_ref());
    let unsupported = snapshot.is_some_and(|snapshot| {
        target != ScanTarget::Projects && snapshot.inventory.collector.as_deref() != Some("npm-bun-global-v1")
    });
    let queued = progress.is_some_and(|progress| {
        progress.queued.iter().any(|item| match target {
            ScanTarget::All => true,
            ScanTarget::Pc => item.kind == TargetKind::Pc,
            ScanTarget::Projects => {
                item.kind == TargetKind::Project && project.is_none_or(|id| id == item.target_id)
            }
        })
    });
    let scanning = snapshot.is_some_and(|snapshot| {
        let pc = snapshot.inventory.evidence.status == EvidenceStatus::Scanning;
        let reading = |item: &Project| item.evidence.status == EvidenceStatus::Scanning;
        match target {
            ScanTarget::Pc => pc || active.is_some_and(|scan| scan.kind == TargetKind::Pc),
            ScanTarget::All => pc || active.is_some() || snapshot.projects.iter().any(|item| reading(item)),
            ScanTarget::Projects => snapshot.projects.iter().any(|item| {
                project.is_none_or(|id| id == item.id)
                    && (reading(item) || active.is_some_and(|scan| scan.target_id == item.id))
            }),
        }
    });
    let text = match (scanning, queued) {
        (true, _) => "Scanning…",
        (_, true) => "Queued…",
        _ => label,
    };
    let (key, project) = (action::scan(target.as_str(), project), project.map(str::to_owned));
    let id = SharedString::from(format!("scan-{key}"));
    Button::new(id)
        .icon("refresh-cw")
        .label(text)
        .size(size)
        .variant(if size == Size::Compact { Variant::Default } else { Variant::Primary })
        .when_some(subject, |this, subject| {
            this.aria_label(format!("{}: {subject}", text.trim_end_matches('…')))
        })
        .disabled(!store.connected() || store.is_pending(&key) || scanning || queued || unsupported)
        .on_click(move |_, cx| {
            let notice = "Scan requested. Results will appear as collection finishes.";
            request_scan(target.as_str(), project.as_deref(), notice, cx);
        })
}
/// Stops the running scan before it writes evidence; the coordinator keeps the evidence it had.
pub fn cancel_scan_button(cx: &App) -> Option<Button> {
    let store = store(cx);
    let active = store.snapshot.as_ref()?.scan_progress.as_ref()?.active.as_ref()?;
    if active.writing == Some(true) {
        return None;
    }
    let scan = active.scan_id.clone();
    Some(
        Button::new("cancel-scan")
            .size(Size::Compact)
            .label("Cancel scan")
            .aria_label(format!("Cancel scan: {}", active.target_label))
            .disabled(!store.connected() || store.is_pending(action::CANCEL_SCAN))
            .on_click(move |window, cx| {
                // The button goes with the scan, so keyboard focus moves into the page.
                let content = layers::layers(cx).read(cx).content.clone();
                window.focus(&content, cx);
                let notice = "Scan cancelled. The previous evidence is kept.";
                Change::<Value>::new("/api/scans/cancel", json!({ "scanId": scan }), notice)
                    .key(action::CANCEL_SCAN)
                    .send(cx);
            }),
    )
}
/// Rescans every target whose last attempt failed or left gaps.
pub fn retry_failed_button(cx: &App) -> Option<Button> {
    let store = store(cx);
    let count = store.snapshot.as_ref().map_or(0, |snapshot| view::failed_target_count(snapshot));
    (count > 0).then(|| {
        Button::new("retry-failed")
            .small()
            .icon("refresh-cw")
            .label(format!("Retry failed checks ({count})"))
            .disabled(!store.connected() || store.is_pending(&action::scan("failed", None)))
            .on_click(|_, cx| {
                // The coordinator decides which targets to rescan when the request arrives, so this says
                // what was asked, not what was queued; the scan progress shows what runs.
                let notice =
                    "Retry requested. Targets that are already scanning or have recovered are skipped.";
                request_scan("failed", None, notice, cx);
            })
    })
}
/// Opens Export at a starting scope.
pub fn export_button(scope: ExportScope, cx: &App) -> Button {
    Button::new("export")
        .small()
        .icon("file-down")
        .label("Export")
        .disabled(store(cx).snapshot.is_none())
        .on_click(move |window, cx| super::export_dialog::open(scope.clone(), window, cx))
}

/// Whether a project's folder is on this PC. A paired PC's project has its folder there, and a provider's
/// repository has none. The path is compared too, so the folder that opens is always the one shown.
pub fn has_folder(project: &Project, cx: &App) -> bool {
    project.repository.is_none()
        && store(cx).snapshot.as_ref().is_some_and(|snapshot| {
            snapshot.projects.iter().any(|item| item.id == project.id && item.path == project.path)
        })
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum OpenTarget {
    Folder,
    Terminal,
}
/// Opens a project's folder, or a terminal in it. The helper looks the folder up by the project's ID.
pub fn open_project(
    project: &str,
    target: OpenTarget,
    failed: impl FnOnce(&'static str, &mut App) + 'static,
    cx: &mut App,
) {
    let (name, error) = match target {
        OpenTarget::Folder => ("folder", "The folder could not be opened. Check that it still exists."),
        OpenTarget::Terminal => (
            "terminal",
            "A terminal could not be opened. Check that the folder still exists and that this PC has a terminal app.",
        ),
    };
    let input = json!({ "projectId": project, "target": name });
    helper::call(
        "open-project",
        input,
        move |result: Result<(), String>, cx| {
            if result.is_err() {
                failed(error, cx);
            }
        },
        cx,
    );
}

/// Where a package can be copied or opened from.
pub fn package_items(
    package: Option<&str>,
    upgrades: &[UpgradeOption],
    advisory: Option<&str>,
    project: Option<&Project>,
    cx: &App,
) -> Vec<MenuItem> {
    let mut items: Vec<MenuItem> = upgrades
        .iter()
        .map(|option| {
            let label = if upgrades.len() > 1 {
                format!("Copy upgrade command ({})", option.place)
            } else {
                "Copy upgrade command".into()
            };
            MenuItem::copy(label, option.command.clone(), "Upgrade command copied.")
        })
        .collect();
    let npm = package.and_then(npm_package_url);
    // Without a command to copy (an alias, a source that is not the registry, no candidate), the name is
    // still useful.
    if let (true, true, Some(package)) = (upgrades.is_empty(), npm.is_some(), package) {
        items.push(MenuItem::copy("Copy package name", package, "Package name copied."));
    }
    let repository = project.and_then(|project| project.repository.as_ref());
    items.extend(npm.map(|url| MenuItem::link("Open on npm", url)));
    items.extend(advisory.and_then(safe_external_url).map(|url| MenuItem::link("Open advisory", url)));
    items.extend(
        repository
            .and_then(|repository| safe_external_url(&repository.url))
            .map(|url| MenuItem::link("Open repository", url)),
    );
    if let (Some(project), None) = (project, repository) {
        items.push(MenuItem::copy("Copy path", project.path.clone(), "Path copied."));
    }
    if let Some(project) = project.filter(|project| has_folder(project, cx)) {
        let open = |label: &'static str, target| {
            let id = project.id.clone();
            MenuItem::new(label, move |_, cx| {
                open_project(&id, target, toast::report_error, cx);
            })
        };
        items.push(open("Open folder", OpenTarget::Folder));
        items.push(open("Open terminal here", OpenTarget::Terminal));
    }
    items
}
/// What can be done with a project: its "…" menu and its row's right-click menu. Removing is for this
/// PC's own.
pub fn project_items(project: &Project, remove: Option<MenuRun>, cx: &App) -> Vec<MenuItem> {
    let mut items = package_items(None, &[], None, Some(project), cx);
    if let Some(remove) = remove {
        let store = store(cx);
        let busy = !store.connected() || store.is_pending(&action::remove_project(&project.id));
        let run = move |window: &mut Window, cx: &mut App| remove(window, cx);
        items.push(MenuItem::new("Remove from monitoring…", run).disabled(busy));
    }
    items
}
pub type MenuRun = Rc<dyn Fn(&mut Window, &mut App)>;

/// Why a paired PC could not be read, what to try, and when it is tried again.
pub fn connection_failure(look: &Look, computer: &ConnectedComputer, note: &str, cx: &App) -> Option<Div> {
    let error = computer.error.as_ref().filter(|error| !error.is_empty())?;
    let store = store(cx);
    let (id, key) = (computer.id.clone(), action::environment(&computer.id));
    let waits = !store.connected() || store.is_pending(&key) || computer.enabled == Some(false);
    let failure = computer.failure.as_ref();
    let steps = failure.map(|failure| failure.steps.clone()).unwrap_or_default();
    let again = failure.map(|failure| match failure.retry_at.as_deref() {
        None => div().child("It is not tried again until you pair again or choose Retry now."),
        Some(at) if time_ms(at).is_some_and(|time| time > now_ms()) => inline(
            words("Tries again ").chain([row().child(timestamp(Some(at))).child(".").into_any_element()]),
        ),
        Some(_) => div().child("Tries again in a moment."),
    });
    Some(
        notice(look, true)
            .flex()
            .flex_wrap()
            .items_start()
            .justify_between()
            .gap_x(px(20.))
            .gap_y(px(8.))
            .child(
                div()
                    .flex_1()
                    .flex_basis(px(300.))
                    // Only the failure is announced: the time to the next try changes on its own.
                    .child(
                        div()
                            .id(SharedString::from(format!("failure-{id}")))
                            .role(Role::Status)
                            .child(format!("{error}{note}")),
                    )
                    .when(!steps.is_empty(), |this| {
                        this.child(
                            bullets(steps)
                                .id("steps")
                                .role(Role::List)
                                .aria_label("What to try")
                                .mb(px(6.))
                                .text_color(look.foreground),
                        )
                    })
                    .children(again),
            )
            .child(
                Button::new(SharedString::from(format!("retry-{id}")))
                    .small()
                    .label("Retry now")
                    .aria_label(format!("Retry now: {}", computer.label))
                    .disabled(waits)
                    .on_click(move |_, cx| {
                        let notice = "Paired evidence refreshed.";
                        let change = Change::new("computers/refresh", json!({ "id": id }), notice);
                        change_application(change.key(key.clone()), cx);
                    }),
            ),
    )
}

/// Runs with the finding's ID once a rule was added to it or removed from it.
pub type RuleApplied = Rc<dyn Fn(&str, &mut App)>;

/// Everything a finding's menu offers.
pub fn finding_items(
    finding: &Finding,
    project: Option<&Project>,
    applied: Option<RuleApplied>,
    cx: &App,
) -> Vec<MenuItem> {
    let upgrades = store(cx)
        .snapshot
        .as_ref()
        .map_or_else(Vec::new, |snapshot| view::finding_upgrade_commands(finding, project, snapshot));
    let (package, advisory) = (finding.package_name.as_deref(), finding.advisory_url.as_deref());
    let mut items = package_items(package, &upgrades, advisory, project, cx);
    items.extend(rule_items(finding, applied, cx));
    items
}
fn remove_rule(rule: &str, key: String, notice: impl Into<String>) -> Change<Value> {
    // Rule IDs are UUIDs the coordinator made, but the path is still built from checked characters.
    let rule: String = rule.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    Change::new(format!("/api/findings/rules/{rule}"), json!({}), notice).method("DELETE").key(key)
}
/// What says that a finding was hidden, and that this was undone.
struct RuleNotice {
    done: &'static str,
    undone: &'static str,
}
const SNOOZED: RuleNotice = RuleNotice {
    done: "Finding snoozed. It is listed under Snoozed & ignored.",
    undone: "Snooze undone. The finding is back in Needs attention.",
};
const IGNORED: RuleNotice = RuleNotice {
    done: "Finding ignored. It is listed under Snoozed & ignored.",
    undone: "Ignore undone. The finding is back in Needs attention.",
};
/// Hides a finding by a rule and says so, with Undo. A failure goes to the dialog that asked, if one did.
fn add_rule(
    finding: &str,
    mut rule: Value,
    notice: &'static RuleNotice,
    answer: Option<Answer>,
    applied: Option<RuleApplied>,
    cx: &mut App,
) {
    let (id, key) = (finding.to_owned(), action::finding_rule(finding));
    rule["findingId"] = json!(id);
    let mut change = Change::<FindingRule>::new("/api/findings/rules", rule, "").key(key.clone());
    if let Some(answer) = answer.clone() {
        change = change.on_error(move |error, cx| answer.fail(error, cx));
    }
    change
        .then(move |rule, cx| {
            let Some(rule) = rule else { return };
            if let Some(answer) = answer {
                answer.done(cx);
            }
            if let Some(applied) = applied {
                applied(&id, cx);
            }
            let toast = Toast::success(notice.done).id(format!("finding-rule-{}", rule.id));
            toast::add(toast.undo(move |cx| remove_rule(&rule.id, key.clone(), notice.undone).send(cx)), cx);
        })
        .send(cx);
}
/// Snooze, ignore, or bring back a finding; the coordinator derives the rule's scope from the finding.
pub fn rule_items(finding: &Finding, applied: Option<RuleApplied>, cx: &App) -> Vec<MenuItem> {
    let store = store(cx);
    let key = action::finding_rule(&finding.id);
    let busy = !store.connected() || store.is_pending(&key);
    let id = finding.id.clone();
    if let Some(rule_id) = finding.rule_id.clone() {
        let rules = store.snapshot.iter().flat_map(|snapshot| snapshot.finding_rules.iter().flatten());
        let ignored = rules.into_iter().any(|rule| rule.id == rule_id && rule.mode == RuleMode::Ignore);
        let label = if ignored { "Stop ignoring" } else { "Unsnooze" };
        return vec![
            MenuItem::new(label, move |_, cx| {
                let (id, applied) = (id.clone(), applied.clone());
                remove_rule(&rule_id, key.clone(), "The finding is back in Needs attention.")
                    .then(move |result, cx| {
                        if let (Some(_), Some(applied)) = (result, applied) {
                            applied(&id, cx);
                        }
                    })
                    .send(cx);
            })
            .disabled(busy),
        ];
    }
    let mut items: Vec<MenuItem> = view::snooze_choices(finding)
        .into_iter()
        .map(|choice| {
            let (id, applied) = (id.clone(), applied.clone());
            MenuItem::new(choice.label, move |_, cx| {
                add_rule(&id, json!(choice.body), &SNOOZED, None, applied.clone(), cx);
            })
        })
        .collect();
    let (name, until) = (finding.name.clone(), applied.clone());
    items.push(MenuItem::new("Snooze until a date…", move |window, cx| {
        let (id, applied) = (id.clone(), until.clone());
        ask_day(&name, false, window, cx, move |until, answer, cx| {
            let rule = json!({ "mode": RuleMode::Snooze, "until": until });
            add_rule(&id, rule, &SNOOZED, Some(answer), applied.clone(), cx);
        });
    }));
    if view::can_ignore(finding) {
        let finding = finding.clone();
        items.push(MenuItem::new("Ignore…", move |window, cx| {
            ignore_finding(&finding, applied.clone(), window, cx);
        }));
    }
    items.into_iter().map(|item| item.disabled(busy)).collect()
}
/// Asks why a finding is ignored; the reason stays listed with the rule.
pub fn ignore_finding(finding: &Finding, applied: Option<RuleApplied>, window: &mut Window, cx: &mut App) {
    let description = format!(
        "{} in {}. It leaves Needs attention, counts, and notifications until you stop ignoring it. Find it under Snoozed & ignored.",
        view::finding_summary(finding),
        finding.subject_label
    );
    let (id, title) = (finding.id.clone(), format!("Ignore {}?", finding.name));
    let label = "Ignore finding";
    ask_reason(title, description, label, label, window, cx, move |reason, answer, cx| {
        let rule = json!({ "mode": RuleMode::Ignore, "reason": reason });
        add_rule(&id, rule, &IGNORED, Some(answer), applied.clone(), cx);
    });
}

enum Question {
    /// 3 to 200 characters.
    Reason(Entity<InputState>),
    /// The day findings come back.
    Day(Entity<CalendarState>),
}
type Submit = Rc<dyn Fn(String, Answer, &mut App)>;
/// A dialog that asks one thing before findings are hidden.
struct Ask {
    layer: LayerId,
    title: SharedString,
    description: SharedString,
    label: SharedString,
    busy_label: SharedString,
    question: Question,
    pending: bool,
    error: Option<SharedString>,
    submit: Submit,
}
/// Tells an open question how its action went.
#[derive(Clone)]
pub struct Answer {
    layer: LayerId,
    view: gpui::WeakEntity<Ask>,
}
impl Answer {
    pub fn done(&self, cx: &mut App) {
        layers::close(self.layer, cx);
    }
    pub fn fail(&self, error: String, cx: &mut App) {
        layers::set_dismissible(self.layer, true, cx);
        fail_into(&self.view, |this: &mut Ask, error| {
            this.pending = false;
            this.error = Some(error.into());
        })(error, cx);
    }
}
/// A dialog that asks for a reason of 3 to 200 characters. `submit` gets it cleaned, and answers with
/// `done` or `fail`; the button reads `busy_label` meanwhile.
pub fn ask_reason(
    title: impl Into<SharedString>,
    description: impl Into<SharedString>,
    label: impl Into<SharedString>,
    busy_label: impl Into<SharedString>,
    window: &mut Window,
    cx: &mut App,
    submit: impl Fn(String, Answer, &mut App) + 'static,
) {
    let (title, description) = (title.into(), description.into());
    let (label, busy_label) = (label.into(), busy_label.into());
    layers::dialog(window, cx, |layer, window, cx| {
        let input = cx.new(|cx| InputState::new(window, cx));
        input.update(cx, |input, cx| input.focus(window, cx));
        cx.new(|cx| {
            cx.subscribe(&input, |this: &mut Ask, _, event, cx| match event {
                InputEvent::PressEnter { .. } => this.send(cx),
                _ => cx.notify(),
            })
            .detach();
            let (question, submit) = (Question::Reason(input), Rc::new(submit));
            Ask {
                layer,
                title,
                description,
                label,
                busy_label,
                question,
                pending: false,
                error: None,
                submit,
            }
        })
    });
}
/// Asks for the day `what` comes back. `submit` gets the moment that day starts here.
pub fn ask_day(
    what: &str,
    many: bool,
    window: &mut Window,
    cx: &mut App,
    submit: impl Fn(String, Answer, &mut App) + 'static,
) {
    let title = format!("Snooze {what}?").into();
    let description = format!(
        "{} Needs attention, counts, and notifications until the day you choose begins. Until then, look under Snoozed & ignored.",
        if many { "They leave" } else { "It leaves" }
    )
    .into();
    layers::dialog(window, cx, |layer, window, cx| {
        let (first, last) = snooze_days(now_ms());
        let calendar = cx.new(|cx| {
            let outside = Matcher::interval(Some(first), Some(last));
            CalendarState::new(window, cx).disabled_matcher(outside)
        });
        window.focus(&calendar.read(cx).focus_handle.clone(), cx);
        cx.new(|cx| {
            cx.observe(&calendar, |_, _, cx| cx.notify()).detach();
            Ask {
                layer,
                title,
                description,
                label: "Snooze".into(),
                busy_label: "Snoozing…".into(),
                question: Question::Day(calendar),
                pending: false,
                error: None,
                submit: Rc::new(submit),
            }
        })
    });
}
impl Ask {
    fn value(&self, cx: &App) -> Option<String> {
        match &self.question {
            // The coordinator keeps a reason without control, zero-width and bidirectional characters, so
            // the length that counts is the cleaned one.
            Question::Reason(input) => {
                let reason = plain_text(&input.read(cx).value());
                (3..=200).contains(&reason.encode_utf16().count()).then_some(reason)
            }
            Question::Day(calendar) => day_start(calendar.read(cx).date().start()?),
        }
    }
    fn send(&mut self, cx: &mut Context<Self>) {
        let Some(value) = self.value(cx).filter(|_| !self.pending && store(cx).connected()) else { return };
        (self.pending, self.error) = (true, None);
        cx.notify();
        layers::set_dismissible(self.layer, false, cx);
        let answer = Answer { layer: self.layer, view: cx.weak_entity() };
        (self.submit.clone())(value, answer, cx);
    }
}
impl Render for Ask {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let layer = self.layer;
        let value = self.value(cx);
        let ready = !self.pending && store(cx).connected() && value.is_some();
        let field = match &self.question {
            Question::Reason(input) => {
                let label = "Reason (3 to 200 characters)";
                form_field(&look, label, Field::new(input, label).disabled(self.pending))
            }
            Question::Day(calendar) => {
                let day = value.as_deref().and_then(time_ms).map(|day| local_format(day, "%A, %B %-d, %Y"));
                let keyed =
                    calendar.read(cx).focus_handle.is_focused(window) && window.last_input_was_keyboard();
                // The component moves by key without showing where, so its keys are taken first and choose.
                let picker = div()
                    .id("calendar")
                    .role(Role::Group)
                    .aria_label("Snooze until. Arrow keys choose a day, Page Up and Page Down a month.")
                    .rounded(px(8.))
                    .when(keyed, |this| this.ring(&look))
                    .capture_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                        let key = event.keystroke.key.as_str();
                        let Question::Day(calendar) = &this.question else { return };
                        if event.keystroke.modifiers.modified()
                            || this.pending
                            || !calendar.read(cx).focus_handle.is_focused(window)
                        {
                            return;
                        }
                        if key == "enter" {
                            cx.stop_propagation();
                            return this.send(cx);
                        }
                        let day = calendar.read(cx).date().start();
                        if let Some(day) = moved_day(key, day, snooze_days(now_ms())) {
                            cx.stop_propagation();
                            calendar.update(cx, |calendar, cx| calendar.set_date(day, window, cx));
                        }
                    }))
                    .child(Calendar::new(calendar));
                form_field(&look, "Snooze until", picker).child(
                    div()
                        .id("day")
                        .role(Role::Status)
                        .muted_text(&look)
                        .child(day.unwrap_or_else(|| "Choose a day up to one year ahead.".into())),
                )
            }
        };
        let body =
            div().child(field).children(self.error.clone().map(|error| error_text(&look, error))).child(
                form_actions()
                    .child(
                        Button::new("cancel")
                            .label("Cancel")
                            .disabled(self.pending)
                            .on_click(move |_, cx| layers::close(layer, cx)),
                    )
                    .child(
                        Button::new("submit")
                            .primary()
                            .label(if self.pending { self.busy_label.clone() } else { self.label.clone() })
                            .disabled(!ready)
                            .on_press(cx.listener(|this, _, _, cx| this.send(cx))),
                    ),
            );
        DialogFrame::new(layer, self.title.clone(), body).description(self.description.clone())
    }
}

/// `.field`: a label over its control.
pub fn form_field(look: &Look, label: &'static str, control: impl IntoElement) -> gpui::Div {
    div().flex().flex_col().gap(px(6.)).mb(px(16.)).font_size(look, 12.).child(label).child(control)
}
/// `.field-label`: a muted label over its control; the form sets what follows it.
pub fn field_label(look: &Look, label: &'static str, control: impl IntoElement) -> gpui::Div {
    div().flex().flex_col().gap(px(6.)).font_size(look, 12.).muted_text(look).child(label).child(control)
}
/// `.form-actions`: a form's buttons, at its end.
pub fn form_actions() -> gpui::Div {
    row().justify_end().gap(px(8.)).mt(px(24.))
}
/// `.error-text`, announced when it appears.
pub fn error_text(look: &Look, error: impl Into<SharedString>) -> AnyElement {
    div().id("error").role(Role::Alert).text_color(look.destructive).child(error.into()).into_any_element()
}

/// Placeholder cards shown while the first snapshot is loading.
pub fn workspace_skeleton(look: &Look, rows: usize) -> AnyElement {
    let card = |id: (&'static str, usize), height: f32| {
        skeleton_box(look, id, |this| this.flex_1().w_full().h(px(height)).rounded(px(8.)))
    };
    div()
        .id("loading")
        .role(Role::Status)
        .aria_label("Loading workspace evidence")
        .flex()
        .flex_col()
        .gap(px(12.))
        .child(row().gap(px(12.)).children((0..4).map(|index| card(("card", index), 64.))))
        .child(div().flex().flex_col().gap(px(8.)).children((0..rows).map(|index| card(("row", index), 56.))))
        .into_any_element()
}
