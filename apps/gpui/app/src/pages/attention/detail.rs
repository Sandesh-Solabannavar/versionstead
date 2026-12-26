//! The detail beside the queue: one package's fix and advisories, or what a target's checks missed.

use std::rc::Rc;

use gpui::{
    AnyElement, Context, Div, InteractiveElement, IntoElement, ParentElement, Role, SharedString,
    StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder,
};
use versionstead_core::{
    attention::{self, PackageFix, PackageItem, installed_copies},
    model::{Finding, FindingKind, ScanEvidence, TargetKind},
    sources::safe_external_url,
    text::{Tone, now_ms, plural_of},
    upgrade::dependency_why_command,
    view::{AttentionGroup, SNOOZE_DAYS, advisory_name, rule_label, update_kind_badges},
};

use super::{
    super::shared::{RuleApplied, package_items, rule_items},
    Attention, Derived,
    findings::{item_label, open_finding, target_badges, target_icon, target_scan, target_stale},
};
use crate::{
    store::store,
    ui::{
        Button, CommandBlock, Evidence, Glyph, Look, LookExt, MenuButton, MenuItem, Size, TextLink, badge,
        badges, column, detail_foot, detail_head, detail_title, narrow, notice, open_external, px, row,
        row_actions, run, severity, subtext, timestamp, tool_icon,
    },
};

fn advisories(count: usize) -> String {
    plural_of(count, "advisory", "advisories")
}
/// `.fix-card`: its blocks 10px apart.
fn card(look: &Look) -> Div {
    column().gap(px(10.)).p(px(16.)).rounded(px(10.)).border_1().border_color(look.border).bg(look.background)
}
fn quiet(look: &Look, text: impl IntoElement) -> Div {
    div().small(look).muted_text(look).child(text)
}

impl Attention {
    pub(super) fn package_detail(
        &self,
        look: &Look,
        item: &PackageItem,
        data: &Rc<Derived>,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let held = self.busy || !store(cx).connected();
        let ids: Vec<String> = item.rule_targets.iter().map(|finding| finding.id.clone()).collect();
        let group = data.groups.iter().find(|group| group.id == item.subject_id);
        let checked = group.and_then(|group| group.evidence.last_success.as_deref());
        let page = cx.entity();
        let snooze = {
            let (page, ids) = (page.clone(), ids.clone());
            move |_: &mut Window, _: &mut gpui::App| {
                let mut items: Vec<_> = SNOOZE_DAYS
                    .into_iter()
                    .map(|days| {
                        let (page, ids) = (page.clone(), ids.clone());
                        MenuItem::new(format!("{days} days"), move |_, cx| {
                            page.update(cx, |this, cx| this.snooze(ids.clone(), days, cx));
                        })
                    })
                    .collect();
                let (page, ids) = (page.clone(), ids.clone());
                items.push(MenuItem::new("Until a date…", move |window, cx| {
                    page.update(cx, |this, cx| this.snooze_until(ids.clone(), window, cx));
                }));
                items
            }
        };
        let (package, project) = (item.package_name.clone(), item.project.clone());
        let snooze_label = format!("Snooze {}", item.name);
        let actions = vec![
            MenuButton::new(
                "snooze",
                |id| Button::new(id).small().label("Snooze").aria_label(snooze_label).disabled(held),
                snooze,
            )
            .into_any_element(),
            Button::new("ignore")
                .small()
                .label("Ignore…")
                .disabled(held)
                .on_press(cx.listener(move |this, _, window, cx| this.ignore(ids.clone(), window, cx)))
                .into_any_element(),
            row_actions("more", format!("More actions for {}", item.name), move |_, cx| {
                package_items(package.as_deref(), &[], None, project.as_deref(), cx)
            })
            .into_any_element(),
        ];
        let icon =
            tool_icon(look, &item.name, None, Some(item.package_name.as_ref().unwrap_or(&item.name)), 36.);
        let about = format!("{} · {}", item.subject_label, attention::package_role(item));
        let mut blocks = vec![detail_head(look, icon, item.name.clone(), about, actions).into_any_element()];
        if item.retained {
            let text = "The last scan did not finish, so these advisories are from an earlier one.";
            blocks.push(notice(look, true).mt(px(-2.)).child(text).into_any_element());
        }
        blocks.push(match &item.fix {
            Some(fix) => fix_card(look, item, fix, narrow(window, 600.)).into_any_element(),
            None => no_fix_card(look, item).into_any_element(),
        });
        let count = item.advisories.len();
        let title =
            crate::ui::rich([run("Advisories "), run(count.to_string()).color(look.muted_foreground)]);
        blocks.push(detail_title(look, title).into_any_element());
        let versions = installed_copies(&item.advisories).len() > 1;
        let list =
            item.advisories.iter().map(|finding| advisory(look, finding, versions, narrow(window, 600.)));
        blocks.push(column().mt(px(-12.)).children(list).into_any_element());
        let mut sources: Vec<&str> = Vec::new();
        for finding in &item.advisories {
            if !sources.contains(&finding.source.as_str()) {
                sources.push(&finding.source);
            }
        }
        let elsewhere: Vec<_> =
            data.queue.packages().filter(|other| other.name == item.name && other.key != item.key).collect();
        let last = elsewhere.len().saturating_sub(1);
        blocks.push(
            detail_foot(look)
                .child(format!("Source: {}", sources.join(", ")))
                .child(row().gap(px(4.)).child("Checked").child(timestamp(checked)).children(target_stale(
                    look,
                    item.project.is_none(),
                    checked,
                    cx,
                )))
                .when(!elsewhere.is_empty(), |this| {
                    this.child(row().flex_wrap().gap_x(px(4.)).child("Also in").children(
                        elsewhere.iter().enumerate().map(|(index, other)| {
                            let (page, key) = (page.clone(), other.key.clone());
                            let id = SharedString::from(other.key.clone());
                            row()
                                .child(TextLink::new(id, other.subject_label.clone(), move |window, cx| {
                                    page.update(cx, |this, cx| this.choose(&key, window, cx));
                                }))
                                .when(index < last, |this| this.child(","))
                        }),
                    ))
                })
                .into_any_element(),
        );
        blocks
    }

    /// A target whose checks have gaps: what is missing, and a rescan.
    pub(super) fn gap_detail(
        &self,
        look: &Look,
        group: &AttentionGroup,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let Some(snapshot) = store(cx).snapshot.clone() else { return Vec::new() };
        let pc = group.kind == TargetKind::Pc;
        let label = group.title().to_owned();
        let mut actions = target_badges(look, group, cx);
        actions.push(target_scan(group, "Scan again", cx));
        let about = if group.only_stale() {
            "The evidence is older than twice its scan interval, so newer problems may be missing."
        } else {
            "Checks that did not finish could hide a problem."
        };
        let icon = target_icon(look, group, 36.);
        let mut blocks = vec![detail_head(look, icon, label.clone(), about, actions).into_any_element()];
        let page = cx.entity();
        let gaps = || group.findings.iter().filter(|finding| finding.kind == FindingKind::Coverage);
        // A gap's description already holds the scan's errors, so the evidence below repeats none of them.
        let unsaid = |evidence: &ScanEvidence| {
            let mut evidence = evidence.clone();
            evidence.errors.retain(|error| !gaps().any(|finding| finding.description.contains(error)));
            Evidence::new(&evidence)
        };
        let now = now_ms();
        blocks.extend(gaps().map(|finding| {
            let rules = snapshot.finding_rules.iter().flatten();
            let rule = rules.into_iter().find(|rule| Some(&rule.id) == finding.rule_id.as_ref());
            let (id, finding, page, key) =
                (finding.id.clone(), finding.clone(), page.clone(), attention::gap_key(group));
            notice(look, true)
                .id(SharedString::from(id.clone()))
                .mt(px(-2.))
                .flex()
                .items_center()
                .gap(px(8.))
                .child(div().flex_1().min_w_0().child(finding.description.clone()).children(
                    rule.map(|rule| row().child(badge(look, Tone::Neutral, rule_label(rule, now)))),
                ))
                .child(
                    Button::new("details")
                        .ghost()
                        .size(Size::Compact)
                        .label("View scan details")
                        .on_click(move |window, cx| open_finding(id.clone(), window, cx)),
                )
                .child(row_actions(
                    "snooze",
                    format!("Snooze options for {label} incomplete checks"),
                    move |_, cx| {
                        let rows = page.read(cx).visible_rows(cx);
                        let (page, key) = (page.clone(), key.clone());
                        let applied: RuleApplied = Rc::new(move |_, cx| {
                            page.update(cx, |this, cx| this.recover(&rows, |row| row == key, false, cx));
                        });
                        rule_items(&finding, Some(applied), cx)
                    },
                ))
                .into_any_element()
        }));
        let evidence = unsaid(if pc { &snapshot.inventory.evidence } else { &group.evidence });
        let evidence = match &group.project {
            Some(project) => evidence.fingerprint(project.input_fingerprint.clone().flatten()),
            None => evidence,
        };
        let updates = snapshot.inventory.update_evidence.as_ref().filter(|_| pc);
        blocks.push(
            div()
                .child(evidence)
                .children(updates.map(|updates| {
                    div().id("updates").child(unsaid(updates).title("Global tool upgrade checks"))
                }))
                .into_any_element(),
        );
        blocks
    }
}

fn fix_card(look: &Look, item: &PackageItem, fix: &PackageFix, narrow: bool) -> Div {
    let count = item.advisories.len();
    let complete = fix.covered == count;
    let (icon, color) =
        if complete { ("shield-check", look.success) } else { ("shield-alert", look.warning) };
    let mut result = Some(
        row()
            .min_w_0()
            .gap(px(7.))
            .when(!narrow, |this| this.ml_auto())
            .font_size(look, 12.)
            .strong()
            .text_color(color)
            .child(Glyph::new(icon).size(16.).color(color))
            .child(div().min_w_0().child(match (complete, count) {
                (true, 1) => "Listed fix for this advisory".to_owned(),
                (true, _) => format!("Listed fix for all {count} advisories"),
                _ => format!("Listed fix for {} of {}", fix.covered, advisories(count)),
            })),
    );
    let fact = |term: &'static str, value: Div| {
        div().child(quiet(look, term)).child(value.mt(px(2.)).font_size(look, 18.).strong())
    };
    let steps = fix.steps.iter().map(|step| {
        let kind = badges(look, &update_kind_badges(Some(&step.from), Some(&step.to)));
        let versions = div()
            .flex()
            .flex_wrap()
            .min_w_0()
            .gap_x(px(36.))
            .gap_y(px(10.))
            .child(fact("Installed", div().child(step.from.clone())))
            .child(fact("Update to", row().flex_wrap().gap(px(8.)).child(step.to.clone()).children(kind)));
        row().gap(px(24.)).child(versions).children(if narrow { None } else { result.take() })
    });
    let steps: Vec<_> = steps.collect();
    card(look)
        .child(column().gap(px(12.)).children(steps).children(result))
        .child(column().gap(px(10.)).children(fix.commands.iter().map(|option| {
            let label = format!("Copy update command for {} in {}", item.name, option.place);
            let id = SharedString::from(option.command.clone());
            div()
                .when(fix.commands.len() > 1, |this| this.child(quiet(look, option.place.clone()).mb(px(4.))))
                .child(CommandBlock::new(id, option.command.clone(), label))
        })))
        .child(quiet(
            look,
            match &fix.newer {
                Some(newer) => format!("Versionstead does not run this. {newer} is also available."),
                None => "Versionstead does not run this.".into(),
            },
        ))
}
fn no_fix_card(look: &Look, item: &PackageItem) -> Div {
    let copies = installed_copies(&item.advisories);
    let listed = copies.iter().any(|copy| copy.fix.is_some());
    let (title, text) = match (item.direct.is_empty(), listed) {
        (true, _) => (
            "Another package brings this in",
            "Update the package that depends on it, or add an override in this project.",
        ),
        (_, true) => (
            "No command to copy",
            "It is an alias, comes from another source, or sits in a workspace path that cannot be quoted safely. Update it in the project's own files.",
        ),
        _ => (
            "No fixed version listed",
            "The advisory lists no version that fixes it. Read the advisory for a workaround, or plan a replacement.",
        ),
    };
    let why = item.project.as_ref().filter(|_| item.direct.is_empty());
    let why = why.and_then(|project| dependency_why_command(project, item.package_name.as_deref()));
    card(look)
        .child(div().font_size(look, 14.).strong().child(title))
        .child(div().font_size(look, 13.).muted_text(look).child(text))
        .child(column().children(copies.into_iter().map(|copy| {
            let fixed = match copy.fix {
                None => div().child("No fixed version listed"),
                Some(fix) => row()
                    .flex_wrap()
                    .gap_x(px(4.))
                    .child("Fixed in")
                    .child(div().mono(look).child(fix))
                    .when(copy.unlisted > 0, |this| {
                        this.child(format!("· {} with no listed fix", copy.unlisted))
                    }),
            };
            // One, one and two shares of the width.
            let share = |share: f32, cell: Div| cell.flex_grow(share).flex_shrink(share).flex_basis(px(0.));
            let version = copy.version.unwrap_or_else(|| "Unknown version".into());
            div()
                .flex()
                .gap(px(12.))
                .py(px(7.))
                .border_b_1()
                .border_color(look.border)
                .font_size(look, 12.)
                .child(share(1., div().min_w(px(80.)).mono(look).child(version)))
                .child(share(1., div().min_w(px(80.)).muted_text(look).child(advisories(copy.advisories))))
                .child(share(2., div().min_w_0().child(fixed)))
        })))
        .children(why.map(|command| {
            column()
                .gap(px(10.))
                .child(quiet(look, "To see what depends on it, run this in the project:"))
                .child(CommandBlock::new("why", command, format!("Copy command that explains {}", item.name)))
        }))
}
/// One advisory of the package; `version` also says which installed copy it concerns.
fn advisory(look: &Look, finding: &Finding, version: bool, narrow: bool) -> AnyElement {
    let id = finding.id.clone();
    let link = finding.advisory_url.as_deref().and_then(safe_external_url).map(|url| {
        let name: SharedString = advisory_name(&url).to_owned().into();
        let look = *look;
        row()
            .id("source")
            .role(Role::Link)
            .aria_label(name.clone())
            .focusable()
            .tab_index(0)
            .cursor_pointer()
            .flex_none()
            .gap(px(8.))
            .rounded(px(2.))
            .small(&look)
            .muted_text(&look)
            .focus_visible(move |style| style.ring(&look))
            .child(name)
            .child(Glyph::new("external-link").size(13.).color(look.muted_foreground))
            .on_click(move |_, _, cx| open_external(&url, cx))
    });
    // "Unknown severity" is wider than the column.
    let severity = severity(look, finding.severity).flex_none().min_w(px(92.));
    let name = div()
        .flex_1()
        .min_w_0()
        .child(row().child(div().min_w_0().child(item_label(
            look,
            "title",
            attention::advisory_title(finding),
            None,
            move |window, cx| open_finding(id.clone(), window, cx),
        ))))
        .when(version, |this| {
            let version = finding.installed_version.clone().unwrap_or_default();
            this.child(subtext(look, version).font_family(look.mono))
        });
    let line = div()
        .id(SharedString::from(finding.id.clone()))
        .py(px(10.))
        .border_b_1()
        .border_color(look.border)
        .font_size(look, 12.);
    if narrow {
        line.child(row().justify_between().gap(px(12.)).child(severity).children(link))
            .child(row().mt(px(4.)).child(name))
            .into_any_element()
    } else {
        line.flex().items_center().gap(px(12.)).child(severity).child(name).children(link).into_any_element()
    }
}
