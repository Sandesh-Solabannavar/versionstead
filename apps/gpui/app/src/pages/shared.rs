//! Controls more than one page has: scan buttons, package menus, and hiding a finding by a rule.

use std::rc::Rc;

use gpui::{
    AnyElement, App, AppContext, Context, Entity, InteractiveElement, IntoElement, ParentElement, Render,
    Role, SharedString, StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder,
};
use gpui_component::input::{InputEvent, InputState};
use serde_json::{Value, json};
use versionstead_core::{
    exports::{ExportScope, plain_text},
    model::{EvidenceStatus, Finding, FindingRule, Project, RuleMode, TargetKind},
    sources::safe_external_url,
    upgrade::npm_package_url,
    view::{self, UpgradeOption},
};

use crate::{
    layers::{self, LayerId},
    shell::request_scan,
    store::{Change, action, store},
    toast::{self, Toast},
    ui::{
        Button, DialogFrame, Field, Look, LookExt, MenuItem, Size, Variant, fail_into, look, px, row,
        skeleton_box,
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

/// Where a package can be copied or opened from.
pub fn package_items(
    package: Option<&str>,
    upgrades: &[UpgradeOption],
    advisory: Option<&str>,
    project: Option<&Project>,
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
    items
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
    let mut items =
        package_items(finding.package_name.as_deref(), &upgrades, finding.advisory_url.as_deref(), project);
    items.extend(rule_items(finding, applied, cx));
    items
}
fn remove_rule(rule: &str, key: String, notice: &'static str) -> Change<Value> {
    // Rule IDs are UUIDs the coordinator made, but the path is still built from checked characters.
    let rule: String = rule.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    Change::new(format!("/api/findings/rules/{rule}"), json!({}), notice).method("DELETE").key(key)
}
/// Says a finding was hidden, with Undo.
fn rule_toast(rule: &FindingRule, key: String, title: &'static str, undone: &'static str, cx: &mut App) {
    let (id, rule) = (format!("finding-rule-{}", rule.id), rule.id.clone());
    let toast = Toast::success(title).id(id.clone()).action("Undo", move |cx| {
        toast::close(&id, cx);
        remove_rule(&rule, key.clone(), undone).send(cx);
    });
    toast::add(toast, cx);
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
            let (id, key, applied) = (id.clone(), key.clone(), applied.clone());
            MenuItem::new(choice.label, move |_, cx| {
                let mut body = json!(choice.body);
                body["findingId"] = json!(id);
                let (id, applied, undo) = (id.clone(), applied.clone(), key.clone());
                Change::<FindingRule>::new("/api/findings/rules", body, "")
                    .key(key.clone())
                    .then(move |rule, cx| {
                        let Some(rule) = rule else { return };
                        if let Some(applied) = applied {
                            applied(&id, cx);
                        }
                        rule_toast(
                            &rule,
                            undo,
                            "Finding snoozed. It is listed under Snoozed & ignored.",
                            "Snooze undone. The finding is back in Needs attention.",
                            cx,
                        );
                    })
                    .send(cx);
            })
            .disabled(busy)
        })
        .collect();
    if view::can_ignore(finding) {
        let finding = finding.clone();
        items.push(
            MenuItem::new("Ignore…", move |window, cx| {
                ignore_finding(&finding, applied.clone(), window, cx);
            })
            .disabled(busy),
        );
    }
    items
}
/// Asks why a finding is ignored; the reason stays listed with the rule.
pub fn ignore_finding(finding: &Finding, applied: Option<RuleApplied>, window: &mut Window, cx: &mut App) {
    let description = format!(
        "{} in {}. It leaves Needs attention, counts, and notifications until you stop ignoring it. Find it under Snoozed & ignored.",
        view::finding_summary(finding),
        finding.subject_label
    );
    let (id, key) = (finding.id.clone(), action::finding_rule(&finding.id));
    let title = format!("Ignore {}?", finding.name);
    ask_reason(
        title,
        description,
        "Ignore finding",
        "Ignore finding",
        window,
        cx,
        move |reason, answer, cx| {
            let body = json!({ "findingId": id, "mode": RuleMode::Ignore, "reason": reason });
            let (id, applied, undo, failed) = (id.clone(), applied.clone(), key.clone(), answer.clone());
            Change::<FindingRule>::new("/api/findings/rules", body, "")
                .key(key.clone())
                .on_error(move |error, cx| failed.fail(error, cx))
                .then(move |rule, cx| {
                    let Some(rule) = rule else { return };
                    answer.done(cx);
                    if let Some(applied) = applied {
                        applied(&id, cx);
                    }
                    rule_toast(
                        &rule,
                        undo,
                        "Finding ignored. It is listed under Snoozed & ignored.",
                        "Ignore undone. The finding is back in Needs attention.",
                        cx,
                    );
                })
                .send(cx);
        },
    );
}

type Submit = Rc<dyn Fn(String, ReasonAnswer, &mut App)>;
struct Reason {
    layer: LayerId,
    title: SharedString,
    description: SharedString,
    label: SharedString,
    busy_label: SharedString,
    input: Entity<InputState>,
    pending: bool,
    error: Option<SharedString>,
    submit: Submit,
}
/// Tells an open reason dialog how its action went.
#[derive(Clone)]
pub struct ReasonAnswer {
    layer: LayerId,
    view: gpui::WeakEntity<Reason>,
}
impl ReasonAnswer {
    pub fn done(&self, cx: &mut App) {
        layers::close(self.layer, cx);
    }
    pub fn fail(&self, error: String, cx: &mut App) {
        layers::set_dismissible(self.layer, true, cx);
        fail_into(&self.view, |this: &mut Reason, error| {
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
    submit: impl Fn(String, ReasonAnswer, &mut App) + 'static,
) {
    let (title, description) = (title.into(), description.into());
    let (label, busy_label) = (label.into(), busy_label.into());
    layers::dialog(window, cx, |layer, window, cx| {
        let input = cx.new(|cx| InputState::new(window, cx));
        input.update(cx, |input, cx| input.focus(window, cx));
        cx.new(|cx| {
            cx.subscribe(&input, |this: &mut Reason, _, event, cx| match event {
                InputEvent::PressEnter { .. } => this.send(cx),
                _ => cx.notify(),
            })
            .detach();
            let submit = Rc::new(submit);
            Reason {
                layer,
                title,
                description,
                label,
                busy_label,
                input,
                pending: false,
                error: None,
                submit,
            }
        })
    });
}
impl Reason {
    /// The coordinator keeps a reason without control, zero-width and bidirectional characters, so the
    /// length that counts is the cleaned one.
    fn reason(&self, cx: &App) -> Option<String> {
        let reason = plain_text(&self.input.read(cx).value());
        (3..=200).contains(&reason.encode_utf16().count()).then_some(reason)
    }
    fn send(&mut self, cx: &mut Context<Self>) {
        let Some(reason) = self.reason(cx).filter(|_| !self.pending && store(cx).connected()) else { return };
        (self.pending, self.error) = (true, None);
        cx.notify();
        layers::set_dismissible(self.layer, false, cx);
        let answer = ReasonAnswer { layer: self.layer, view: cx.weak_entity() };
        (self.submit.clone())(reason, answer, cx);
    }
}
impl Render for Reason {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let layer = self.layer;
        let ready = !self.pending && store(cx).connected() && self.reason(cx).is_some();
        let body = div()
            .child(form_field(
                &look,
                "Reason (3 to 200 characters)",
                Field::new(&self.input, "Reason (3 to 200 characters)").disabled(self.pending),
            ))
            .children(self.error.clone().map(|error| error_text(&look, error)))
            .child(
                form_actions()
                    .child(
                        Button::new("cancel")
                            .label("Cancel")
                            .disabled(self.pending)
                            .on_click(move |_, cx| layers::close(layer, cx)),
                    )
                    .child(
                        Button::new("ignore")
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
