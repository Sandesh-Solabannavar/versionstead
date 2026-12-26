//! Findings in a table for each target they belong to, and the drawer with one finding's evidence.

use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
};

use gpui::{
    AnyElement, App, AppContext, Context, Div, ElementId, FocusHandle, FontWeight, InteractiveElement,
    IntoElement, ParentElement, Render, Role, SharedString, Stateful, StatefulInteractiveElement, Styled,
    Window, div, prelude::FluentBuilder, relative,
};
use versionstead_core::{
    attention::FindingSection,
    model::{EvidenceStatus, Finding, FindingKind},
    sources::safe_external_url,
    text::now_ms,
    view::{AttentionGroup, finding_summary, findings_retained, is_effective_day, relative_time},
};

use super::super::shared::{RuleApplied, ScanTarget, finding_items, scan_button};
use crate::{
    layers::{self, LayerId},
    store::{store, store_entity},
    ui::{
        Checkbox, DrawerFrame, Evidence, Glyph, Look, LookExt, Size, Table, TableColumn, TextLink, badge,
        column, details_list, evidence_badge, finding_badges, look, notice, project_badge, px, release_facts,
        row, row_actions, spacer, stale_badge, subtext, table_column, text_width, timestamp,
    },
};
use versionstead_core::{model::TargetKind, text::Tone, text::plural};

/// A target's mark: its project's icon, or a laptop for this PC.
pub fn target_icon(look: &Look, group: &AttentionGroup, size: f32) -> Div {
    match &group.project {
        Some(project) => project_badge(look, &project.name, project.icon.as_ref(), size),
        None => row()
            .flex_none()
            .justify_center()
            .size(px(36.))
            .rounded(px(9.))
            .border_1()
            .border_color(look.border)
            .bg(look.background)
            .child(Glyph::new("laptop").size(18.).color(look.muted_foreground)),
    }
}
/// Says when a target's evidence is too old to rely on.
pub fn target_stale(look: &Look, pc: bool, last_success: Option<&str>, cx: &App) -> Option<AnyElement> {
    let settings = &store(cx).snapshot.as_ref()?.settings;
    let interval = if pc { settings.pc_interval_minutes } else { settings.project_interval_minutes };
    stale_badge(look, last_success, interval)
}
/// Whether the evidence is stale, and whether a scan of the target is waiting.
pub fn target_badges(look: &Look, group: &AttentionGroup, cx: &App) -> Vec<AnyElement> {
    let last = group.evidence.last_success.as_deref();
    let queued = group.queued.then(|| badge(look, Tone::Info, "Queued").into_any_element());
    target_stale(look, group.kind == TargetKind::Pc, last, cx).into_iter().chain(queued).collect()
}
/// Scans this group's target again.
pub fn target_scan(group: &AttentionGroup, label: &'static str, cx: &App) -> AnyElement {
    let pc = group.kind == TargetKind::Pc;
    let target = if pc { ScanTarget::Pc } else { ScanTarget::Projects };
    let project = group.project.as_ref().map(|project| project.id.as_str());
    let subject = if pc { "this PC" } else { &group.label };
    scan_button(target, project, label, Size::Compact, Some(subject), cx).into_any_element()
}

/// `.item-label`: a row's name, which opens it.
pub fn item_label(
    look: &Look,
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    focus: Option<&FocusHandle>,
    open: impl Fn(&mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let label = label.into();
    let (look, link) = (*look, look.link);
    div()
        .id(id)
        .role(Role::Button)
        .aria_label(label.clone())
        .map(|this| match focus {
            Some(focus) => this.track_focus(&focus.clone().tab_stop(true)),
            None => this.focusable(),
        })
        .tab_index(0)
        .cursor_pointer()
        .rounded(px(2.))
        .text_size(look.table_font.map_or_else(|| look.font(12.), px))
        .line_height(relative(1.5))
        .medium()
        .hover(move |style| style.text_color(link))
        .focus_visible(move |style| style.ring(&look))
        .child(label)
        .on_click(move |_, window, cx| {
            cx.stop_propagation();
            open(window, cx);
        })
}

type Select = Rc<dyn Fn(&[String], bool, &mut App)>;
type Applied = Rc<dyn Fn(&str, &[String], &mut App)>;
/// What a page does with the rows of its finding tables.
#[derive(Clone)]
pub struct TableActions {
    pub select: Select,
    /// A rule hid or showed this finding; the IDs are its table's, in order.
    pub applied: Applied,
}
/// What every finding table of a page shares.
#[derive(Clone)]
pub struct TableContext {
    /// Changes with the filter and search, so each table starts at its first page.
    pub key: SharedString,
    pub cooldown_days: u32,
    /// What each rule says, by its ID.
    pub rules: Rc<HashMap<String, String>>,
    /// Beside the queue a table has checkboxes, and source and last seen stay in the evidence drawer.
    pub compact: bool,
    pub selected: Rc<HashSet<String>>,
    /// The row that focus was moved to, and the handle it has.
    pub focus: Option<(String, FocusHandle)>,
    pub actions: TableActions,
}
/// A target's name, state and scan button, above its table.
pub fn section_head(look: &Look, group: &AttentionGroup, size: f32) -> Div {
    let title: SharedString = group.title().to_owned().into();
    row().flex_wrap().gap(px(10.)).mb(px(8.)).child(target_icon(look, group, size)).child(
        div()
            .id("target")
            .role(Role::Heading)
            .aria_label(title.clone())
            .font_size(look, 13.)
            .strong()
            .child(title),
    )
}
/// Findings of one kind, in a table for each target they belong to, `gap` pixels apart.
pub fn finding_sections(
    look: &Look,
    sections: &Rc<Vec<FindingSection>>,
    retained: impl Fn(&AttentionGroup) -> EvidenceStatus,
    context: &TableContext,
    window: &Window,
    cx: &App,
) -> Vec<AnyElement> {
    sections
        .iter()
        .enumerate()
        .map(|(index, FindingSection { group, .. })| {
            div()
                .id(SharedString::from(group.id.clone()))
                .when(index > 0, |this| this.mt(px(24.)))
                .child(
                    section_head(look, group, if context.compact { 36. } else { 24. })
                        .child(evidence_badge(look, group.evidence.status))
                        .children(target_badges(look, group, cx))
                        .child(spacer())
                        .child(target_scan(group, "Scan now", cx)),
                )
                .child(findings_table(
                    sections.clone(),
                    index,
                    findings_retained(retained(group)),
                    context.clone(),
                    window,
                    cx,
                ))
                .into_any_element()
        })
        .collect()
}
/// The width a finding's badges wrap at.
const CHECKS: f32 = 220.;

/// The web's checkbox cell is 40px high, which its row's height comes from.
fn select_cell(pad: f32) -> Div {
    row().h(px(40. + 2. * pad)).px(px(4.))
}
/// The version found, and the one it could become.
fn version_text(finding: &Finding, candidate: bool) -> String {
    let version = finding.installed_version.as_deref().unwrap_or("Unknown");
    match finding.available_version.as_ref().filter(|_| candidate) {
        Some(candidate) => format!("{version} → {candidate}"),
        None => version.into(),
    }
}
fn effective_text(finding: &Finding) -> Option<String> {
    let date = finding.effective_date.as_deref().filter(|date| is_effective_day(Some(date)))?;
    (finding.kind == FindingKind::Lifecycle).then(|| format!("Effective {date}"))
}
/// How wide text in a table is, by the size it has unless the owner set one for tables.
struct Measure<'a> {
    look: &'a Look,
    window: &'a Window,
}
impl Measure<'_> {
    fn text(&self, text: &str, size: f32, weight: FontWeight) -> f32 {
        text_width(text, self.look.table_font.unwrap_or(size * self.look.scale), weight, self.window)
    }
    fn mono(&self, text: &str, size: f32) -> f32 {
        let mut run = self.window.text_style().to_run(text.len());
        run.font.family = self.look.mono.into();
        let size = self.look.table_font.unwrap_or(size * self.look.scale);
        self.window
            .text_system()
            .shape_line(text.to_owned().into(), gpui::px(size), &[run], None)
            .width
            .into()
    }
    fn head(&self, label: &str) -> f32 {
        self.text(label, 10., FontWeight::MEDIUM)
    }
}
/// The widest of a column's cells.
fn widest(cells: impl Iterator<Item = f32>) -> f32 {
    cells.fold(0., f32::max)
}
/// A finding table's columns, each as wide as its content asks for.
fn finding_columns(
    look: &Look,
    findings: &[Finding],
    retained: bool,
    context: &TableContext,
    window: &Window,
) -> Vec<TableColumn> {
    let measure = Measure { look, window };
    let (regular, medium) = (FontWeight::NORMAL, FontWeight::MEDIUM);
    let name = widest(findings.iter().map(|finding| {
        let package =
            finding.package_name.as_ref().map_or(0., |package| measure.mono(package, 10.).min(260.));
        (21. + measure.text(&finding.name, 12., medium).min(260.)).max(package)
    }));
    let version = widest(findings.iter().map(|finding| {
        let below = effective_text(finding).or_else(|| retained.then(|| "Previous, unverified".into()));
        let advisory = finding.kind == FindingKind::Advisory;
        let boundary = finding.available_version.as_ref().filter(|_| advisory);
        let boundary =
            boundary.map_or(0., |version| measure.mono(&format!("Provider boundary: {version}"), 10.));
        measure
            .mono(&version_text(finding, !advisory), 11.)
            .max(below.map_or(0., |text| measure.mono(&text, 10.)))
            .max(boundary)
    }));
    let now = now_ms();
    let (mut checks, mut badge) = (0_f32, 0_f32);
    for finding in findings {
        let badges = versionstead_core::view::finding_badges(finding, context.cooldown_days, now);
        let widths =
            badges.iter().map(|badge| 14. + text_width(&badge.label, 12. * look.scale, medium, window));
        let widths: Vec<f32> = widths.collect();
        let rule = finding.rule_id.as_ref().and_then(|rule| context.rules.get(rule));
        let rule = rule.map_or(0., |rule| measure.text(rule, 10., regular).min(260.));
        badge = badge.max(widest(widths.iter().copied()).min(CHECKS)).max(rule);
        checks =
            checks.max((widths.iter().sum::<f32>() + 4. * (widths.len() as f32 - 1.)).min(CHECKS)).max(rule);
    }
    let (package, evidence) = (measure.head("Affected package"), measure.head("Version evidence"));
    // Beside the queue the checkbox is the first cell, which has no padding on its left.
    let edge = if context.compact { 18. } else { 9. };
    let first = if context.compact { package + edge } else { 220. };
    let mut columns = vec![
        table_column("Affected package", first, 1.).fit(name.max(package) + edge),
        table_column("Version evidence", evidence + 18., 1.).fit(version + 18.),
        table_column("Finding", badge + 18., 1.).fit(checks + 18.),
    ];
    if context.compact {
        columns.insert(0, table_column("", 33., 0.).hidden());
    } else {
        let source = widest(findings.iter().map(|finding| measure.text(&finding.source, 11., regular)));
        let seen = |finding: &Finding| measure.text(&relative_time(&finding.last_seen_at, now), 11., regular);
        let seen = widest(findings.iter().map(seen));
        for (label, width) in [("Source", source), ("Last seen", seen)] {
            let width = width.max(measure.head(label)) + 18.;
            columns.push(table_column(label, width, 1.).fit(width));
        }
    }
    let actions = if context.compact { 50. } else { 41. };
    columns.push(table_column("Actions", actions, 1.).fit(actions).hidden());
    columns
}
fn findings_table(
    sections: Rc<Vec<FindingSection>>,
    index: usize,
    retained: bool,
    context: TableContext,
    window: &Window,
    cx: &App,
) -> Table {
    let findings = &sections[index].findings;
    let label = format!("{} findings", sections[index].group.label);
    let base = |finding: &Finding| format!("{}, {}", finding.name, finding_summary(finding));
    let names = versionstead_core::view::unique_row_labels(findings, base, |finding| finding.id.clone());
    let ids: Rc<[String]> = findings.iter().map(|finding| finding.id.clone()).collect();
    let chosen = ids.iter().filter(|id| context.selected.contains(*id)).count();
    let head = context.compact.then(|| {
        let (ids, select, all) = (ids.clone(), context.actions.select.clone(), chosen == ids.len());
        let change = move |checked, _: &mut Window, cx: &mut App| select(&ids, checked, cx);
        let name = format!("Select all findings in {label}");
        select_cell(8.).child(Checkbox::new("all", name, all && chosen > 0, change).mixed(chosen > 0 && !all))
    });
    let columns = finding_columns(&look(cx), findings, retained, &context, window);
    let (rows, compact) = (findings.len(), context.compact);
    let id = SharedString::from(format!("findings-{}", context.key));
    // The menu at a row's end, which a right-click on the row also opens.
    let menu = {
        let (sections, ids, applied) = (sections.clone(), ids.clone(), context.actions.applied.clone());
        Rc::new(move |row: usize, _: &mut Window, cx: &mut App| {
            let FindingSection { group, findings } = &sections[index];
            let (ids, applied) = (ids.clone(), applied.clone());
            let hidden: RuleApplied = Rc::new(move |id, cx| applied(id, &ids, cx));
            finding_items(&findings[row], group.project.as_deref(), Some(hidden), cx)
        })
    };
    let own_menu = menu.clone();
    let cells = move |row_index: usize, _: &mut Window, cx: &mut App| {
        let look = look(cx);
        let FindingSection { findings, .. } = &sections[index];
        let finding = &findings[row_index];
        let name = names.get(&finding.id).unwrap_or(&finding.name);
        let select = context.compact.then(|| {
            let (id, change) = (finding.id.clone(), context.actions.select.clone());
            let checked = context.selected.contains(&finding.id);
            let change =
                move |checked, _: &mut Window, cx: &mut App| change(std::slice::from_ref(&id), checked, cx);
            select_cell(0.)
                .child(Checkbox::new("pick", format!("Select {name}"), checked, change))
                .into_any_element()
        });
        let focus = context.focus.as_ref().filter(|(row, _)| *row == finding.id).map(|(_, handle)| handle);
        let id = finding.id.clone();
        let package = column()
            .child(
                row()
                    .items_start()
                    .gap(px(7.))
                    .child(
                        div()
                            .flex_none()
                            .mt(px(2.))
                            .child(Glyph::new("package").size(14.).color(look.muted_foreground)),
                    )
                    .child(div().min_w_0().max_w(px(260.)).child(item_label(
                        &look,
                        "name",
                        finding.name.clone(),
                        focus,
                        move |window, cx| open_finding(id.clone(), window, cx),
                    ))),
            )
            .children(package_name(&look, finding));
        let boundary = finding.available_version.as_ref();
        let advisory = finding.kind == FindingKind::Advisory;
        let version = div()
            .mono(&look)
            .child(version_text(finding, !advisory))
            .children(
                boundary
                    .filter(|_| advisory)
                    .map(|version| subtext(&look, format!("Provider boundary: {version}"))),
            )
            .children(effective_text(finding).map(|text| subtext(&look, text)))
            .when(retained, |this| this.child(subtext(&look, "Previous, unverified")));
        let rule = finding.rule_id.as_ref().and_then(|rule| context.rules.get(rule));
        let checks = div()
            .child(finding_badges(&look, finding, context.cooldown_days).gap(px(4.)).max_w(px(CHECKS)))
            .children(rule.map(|rule| subtext(&look, rule.clone())));
        let quiet = |child: AnyElement| div().muted_text(&look).child(child).into_any_element();
        let menu = menu.clone();
        let actions = row_actions("actions", format!("Actions for {name}"), move |window, cx| {
            menu(row_index, window, cx)
        });
        let mut cells: Vec<_> = select.into_iter().collect();
        cells.extend([package.into_any_element(), version.into_any_element(), checks.into_any_element()]);
        if !context.compact {
            cells.push(quiet(finding.source.clone().into_any_element()));
            cells.push(quiet(timestamp(Some(&finding.last_seen_at))));
        }
        cells.push(row().child(actions).into_any_element());
        cells
    };
    let table = Table::new(id, label, columns, rows, cells)
        .pad(if compact { 10. } else { 13. })
        .menu(move |row, window, cx| own_menu(row, window, cx));
    match head {
        Some(head) => table.first_head(head),
        None => table,
    }
}
/// The package behind a name that is not its own, such as an alias.
fn package_name(look: &Look, finding: &Finding) -> Option<Div> {
    let package = finding.package_name.as_ref().filter(|package| **package != finding.name)?;
    Some(subtext(look, package.clone()).font_family(look.mono))
}

/// Findings a later successful check stopped reporting, with when; read-only.
pub fn resolved_section(
    look: &Look,
    sections: &Rc<Vec<FindingSection>>,
    index: usize,
    key: &SharedString,
    resolved_at: &Rc<HashMap<String, String>>,
    window: &Window,
) -> AnyElement {
    let FindingSection { group, findings } = &sections[index];
    let (measure, now) = (Measure { look, window }, now_ms());
    let column = |label: &'static str, width: &dyn Fn(&Finding) -> f32| {
        let width = widest(findings.iter().map(width)).max(measure.head(label)) + 18.;
        table_column(label, width, 1.).fit(width)
    };
    let regular = FontWeight::NORMAL;
    let columns = vec![
        table_column("Affected package", 220., 1.).fit(
            9. + widest(findings.iter().map(|finding| {
                let package =
                    finding.package_name.as_ref().map_or(0., |package| measure.mono(package, 10.).min(260.));
                measure.text(&finding.name, 11., regular).max(package)
            })),
        ),
        column("Version evidence", &|finding| {
            measure.mono(&version_text(finding, finding.kind == FindingKind::Update), 11.)
        }),
        column("Reported as", &|finding| measure.text(finding_summary(finding), 11., regular)),
        table_column("Resolved", 60., 1.).fit(
            9. + widest(findings.iter().map(|finding| {
                let time = resolved_at.get(&finding.id).map(|time| relative_time(time, now));
                measure.text(time.as_deref().unwrap_or("Not yet"), 11., regular)
            })),
        ),
    ];
    let (sections, resolved_at) = (sections.clone(), resolved_at.clone());
    let cells = move |row: usize, _: &mut Window, cx: &mut App| {
        let look = crate::ui::look(cx);
        let finding = &sections[index].findings[row];
        let version = version_text(finding, finding.kind == FindingKind::Update);
        vec![
            div().child(finding.name.clone()).children(package_name(&look, finding)).into_any_element(),
            div().mono(&look).child(version).into_any_element(),
            finding_summary(finding).into_any_element(),
            div()
                .muted_text(&look)
                .child(timestamp(resolved_at.get(&finding.id).map(String::as_str)))
                .into_any_element(),
        ]
    };
    let label = format!("{} resolved findings", group.label);
    div()
        .id(SharedString::from(group.id.clone()))
        .when(index > 0, |this| this.mt(px(24.)))
        .child(section_head(look, group, 24.).child(badge(
            look,
            Tone::Neutral,
            plural(findings.len(), "resolved finding"),
        )))
        .child(Table::new(key.clone(), label, columns, findings.len(), cells))
        .into_any_element()
}

struct FindingDetails {
    layer: LayerId,
    id: String,
}
/// Opens a finding's evidence. The drawer closes when the finding is no longer reported.
pub fn open_finding(id: String, window: &mut Window, cx: &mut App) {
    layers::drawer(window, cx, |layer, _, cx| {
        cx.new(|cx| {
            cx.observe(&store_entity(cx), |this: &mut FindingDetails, _, cx| {
                if this.finding(cx).is_none() {
                    layers::close(this.layer, cx);
                }
                cx.notify();
            })
            .detach();
            FindingDetails { layer, id }
        })
    });
}
impl FindingDetails {
    fn finding(&self, cx: &App) -> Option<Finding> {
        store(cx).snapshot.as_ref()?.findings.iter().find(|finding| finding.id == self.id).cloned()
    }
}
impl Render for FindingDetails {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let (Some(finding), Some(snapshot)) = (self.finding(cx), store(cx).snapshot.clone()) else {
            return div().into_any_element();
        };
        let cooldown = snapshot.settings.release_cooldown_days.unwrap_or(3);
        let project = snapshot.projects.iter().find(|project| project.id == finding.subject_id);
        let inventory = &snapshot.inventory;
        let evidence = match project {
            Some(project) => &project.evidence,
            None if finding.kind == FindingKind::Update => {
                inventory.update_evidence.as_ref().unwrap_or(&inventory.evidence)
            }
            None => &inventory.evidence,
        };
        let lifecycle = finding.kind == FindingKind::Lifecycle;
        let runtime = lifecycle && finding.package_name.is_none();
        let advisory = finding.kind == FindingKind::Advisory;
        let text = |value: &str| SharedString::from(value.to_owned()).into_any_element();
        let mono = |value: &Option<String>, missing: &'static str| {
            div().mono(&look).child(value.clone().unwrap_or_else(|| missing.into())).into_any_element()
        };
        let observed = if runtime { "Declared or installed version" } else { "Observed version" };
        let mut facts = vec![
            ("Affected target", text(&finding.subject_label)),
            (observed, mono(&finding.installed_version, "Unknown")),
        ];
        if runtime {
            // A day, not a moment: a local-time tooltip would show the evening before west of UTC.
            let day = finding.effective_date.as_deref().filter(|day| is_effective_day(Some(day)));
            facts.push(("Effective date", text(day.unwrap_or("No date announced"))));
        } else if !lifecycle {
            // npm publishes no date for a deprecation, so there is nothing to show for one.
            let term = if advisory { "Provider-listed fixed boundary" } else { "Candidate version" };
            facts.push((term, mono(&finding.available_version, "Not established")));
        }
        facts.push(("Source", text(&finding.source)));
        facts.push(("First detected", timestamp(Some(&finding.detected_at))));
        facts.push(("Last seen", timestamp(Some(&finding.last_seen_at))));
        if finding.kind == FindingKind::Update {
            facts.extend(release_facts(&finding, cooldown));
        }
        let next = match finding.kind {
            FindingKind::Other => {
                "A newer Versionstead reported this kind of finding. Review its description and source, or update this app to see it in full."
            }
            FindingKind::Coverage => {
                "Review the missing input or access limitation, then request a new read-only scan. Previous evidence remains visible."
            }
            _ if runtime => {
                "Plan a move to a release line with longer support. Versionstead does not change runtimes or project files."
            }
            FindingKind::Lifecycle => {
                "Read the publisher's message and plan a replacement or a supported version. Versionstead does not change project files."
            }
            _ => {
                "Review the source evidence before choosing an update. Versionstead does not install software or change project files during monitoring."
            }
        };
        let paragraph =
            |text: SharedString| div().text_size(look.font(12.)).line_height(relative(1.7)).child(text);
        let evidence = Evidence::new(evidence);
        let body = column()
            .child(finding_badges(&look, &finding, cooldown).max_w(px(220.)))
            .child(
                div()
                    .id("finding-name")
                    .role(Role::Heading)
                    .aria_label(finding.name.clone())
                    .mt(px(14.))
                    .mb(px(12.))
                    .font_size(&look, 16.)
                    .strong()
                    .child(finding.name.clone()),
            )
            .child(paragraph(finding.description.clone().into()))
            .child(details_list(&look, facts))
            .child(match project {
                Some(project) => evidence.fingerprint(project.input_fingerprint.clone().flatten()),
                None => evidence,
            })
            .when(advisory, |this| {
                this.child(notice(&look, true).mt(px(0.)).mb(px(16.)).child(
                    "A provider-listed fixed boundary does not establish that a candidate release resolves every advisory. Review affected ranges, release branches, and all findings before updating.",
                ))
            })
            .child(
                div()
                    .pt(px(24.))
                    .border_t_1()
                    .border_color(look.border)
                    .child(div().mb(px(8.)).font_size(&look, 13.).strong().child("What you can do next"))
                    .child(paragraph(next.into()).muted_text(&look))
                    .children(finding.advisory_url.as_deref().and_then(safe_external_url).map(|url| {
                        row().mt(px(12.)).child(TextLink::external("source", "Open advisory source ↗", url))
                    })),
            );
        DrawerFrame::new(self.layer, "Finding evidence", body).into_any_element()
    }
}
