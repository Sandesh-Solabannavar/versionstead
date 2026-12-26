//! "Version drift": packages in use at more than one version, on the Projects page.

use std::{collections::HashSet, rc::Rc};

use gpui::{
    AnyElement, App, AppContext, Context, Div, FontWeight, InteractiveElement, IntoElement, ParentElement,
    Render, Role, SharedString, StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder,
    relative,
};
use versionstead_core::{
    drift::{DriftCoverage, DriftRow, DriftScope, UsageAction, behind_first, usage_action, version_drift},
    model::{EvidenceStatus, MonitoringSnapshot},
    text::plural,
    versions::parse_semver,
    view::{pc_update_hold, unique_row_labels, update_kind_badges},
};

use super::project_detail::{around, heading, item_label, mixed_paragraph, paragraph};
use crate::{
    layers::{self, LayerId},
    store::{store, store_entity},
    ui::{
        CommandBlock, DrawerFrame, Glyph, Look, LookExt, Table, TextLink, badges, column, empty_state, look,
        px, row, subtext, table_column, text_width, tool_icon,
    },
};

/// The rows that match a search, which is trimmed and in lower case.
pub fn matching(rows: &[DriftRow], search: &str) -> Vec<DriftRow> {
    let matches = |row: &&DriftRow| {
        let uses = row.usages.iter().map(|usage| format!("{} {}", usage.subject_label, usage.name));
        format!("{} {}", row.package_name, uses.collect::<Vec<_>>().join(" ")).to_lowercase().contains(search)
    };
    rows.iter().filter(matches).cloned().collect()
}
/// One target's versions of a package, each once: with whether it is behind.
fn versions<'a>(row: &'a DriftRow, subject: &str) -> Vec<(&'a str, bool)> {
    let mut found: Vec<(&str, bool)> = Vec::new();
    for usage in row.usages.iter().filter(|usage| usage.subject_id == subject) {
        match found.iter_mut().find(|(version, _)| *version == usage.version) {
            Some(held) => held.1 = usage.behind,
            None => found.push((&usage.version, usage.behind)),
        }
    }
    found
}
/// "Global tool · npm and Bun"; a project's package has no such line.
fn scope_note(row: &DriftRow) -> Option<String> {
    let mut places: Vec<&str> = Vec::new();
    for usage in row.usages.iter().filter(|_| row.scope == DriftScope::Global) {
        if !places.contains(&usage.place.as_str()) {
            places.push(&usage.place);
        }
    }
    (!places.is_empty()).then(|| format!("Global tool · {}", places.join(" and ")))
}

/// Packages in use at several versions, with a column for each project; a row opens its copies. `rows` are
/// the ones that match the search, of `total`.
pub fn drift_table(
    look: &Look,
    rows: Rc<Vec<DriftRow>>,
    total: usize,
    coverage: &DriftCoverage,
    snapshot: &MonitoringSnapshot,
    search: &str,
    window: &Window,
) -> AnyElement {
    if rows.is_empty() {
        return if total > 0 {
            let text = format!(
                "Search matches package names, aliases, and the projects that use them. Clear the search to see all {}.",
                plural(total, "drifting package")
            );
            empty_state(look, "No drifting packages match this search", text, Vec::new())
        } else {
            let DriftCoverage { compared, unchecked, earlier } = coverage;
            let title =
                if *compared > 0 { "No version drift in compared packages" } else { "No versions to compare yet" };
            let found = if *compared > 0 {
                let resolve = if *compared == 1 { "resolves" } else { "each resolve" };
                format!("{} with more than one copy {resolve} to one version.", plural(*compared, "package"))
            } else {
                "No package has more than one copy in collected evidence.".into()
            };
            let mut text = vec![format!(
                "{found} Only direct registry dependencies, and npm and Bun global tools, with SemVer versions are compared."
            )];
            if !unchecked.is_empty() {
                text.push(format!("Not compared, no successful scan yet: {}.", unchecked.join(", ")));
            }
            if !earlier.is_empty() {
                text.push(format!(
                    "Compared from earlier evidence, the latest scan did not succeed: {}.",
                    earlier.join(", ")
                ));
            }
            empty_state(look, title, column().gap(px(8.)).children(text), Vec::new())
        }
        .into_any_element();
    }
    let labels =
        unique_row_labels(&snapshot.projects, |project| project.name.clone(), |project| project.id.clone());
    let used: HashSet<&str> =
        rows.iter().flat_map(|row| row.usages.iter().map(|usage| usage.subject_id.as_str())).collect();
    let mut targets: Vec<(String, String)> = snapshot
        .projects
        .iter()
        .map(|project| (project.id.clone(), labels.get(&project.id).unwrap_or(&project.name).clone()))
        .collect();
    targets.push((snapshot.device.id.clone(), "This PC".into()));
    targets.retain(|(id, _)| used.contains(id.as_str()));

    let size = |size: f32| look.table_font.unwrap_or(size * look.scale);
    let width = |text: &str, font: f32, weight| text_width(text, size(font), weight, window);
    let (mut package, mut align) = (0_f32, 0_f32);
    for row in rows.iter() {
        let note = scope_note(row).map_or(0., |note| width(&note, 10., FontWeight::NORMAL));
        package = package.max(width(&row.package_name, 12., FontWeight::MEDIUM).max(note).min(260.));
        align = align.max(width(&align_label(row), 11., FontWeight::MEDIUM));
    }
    let mut columns = vec![table_column("Package", 170., 1.).fit(package + 51.)];
    columns.extend(targets.iter().map(|(id, label)| {
        let (mut least, mut fit) = (width(label, 10., FontWeight::MEDIUM), 0_f32);
        for row in rows.iter() {
            let mut line = 0.;
            for (version, behind) in versions(row, id) {
                let icon = if behind || version == row.target { 18. } else { 0. };
                let one = icon + width(version, 11., FontWeight::NORMAL);
                least = least.max(one);
                line += one + if line > 0. { 12. } else { 0. };
            }
            fit = fit.max(line);
        }
        table_column(label.clone(), least + 19., 1.).fit(fit + 19.)
    }));
    columns.push(table_column("Align to", align + 19., 1.).fit(align + 19.).hidden());
    let id = SharedString::from(format!("drift:{search}"));
    Table::new(id, "Version drift", columns, rows.len(), move |index, _, cx| {
        let (look, item) = (crate::ui::look(cx), &rows[index]);
        let open = |key: &str| {
            let key = key.to_owned();
            move |window: &mut Window, cx: &mut App| open_drift(key.clone(), window, cx)
        };
        let package = row()
            .gap(px(11.))
            .child(tool_icon(&look, &item.package_name, None, Some(&item.package_name), 30.))
            .child(
                div()
                    .min_w_0()
                    .child(item_label(&look, item.package_name.clone(), open(&item.key)))
                    .children(scope_note(item).map(|note| subtext(&look, note))),
            );
        let mut cells = vec![package.into_any_element()];
        cells.extend(targets.iter().map(|(id, _)| drift_cell(&look, item, id)));
        let align = align_label(item);
        cells.push(
            div()
                .flex()
                .child(
                    TextLink::new("align", align.clone(), open(&item.key))
                        .aria_label(format!("{align}: {}", item.package_name))
                        .line_height(relative(4. / 3.)),
                )
                .into_any_element(),
        );
        cells
    })
    .pad(10.)
    .into_any_element()
}
fn align_label(row: &DriftRow) -> String {
    format!("Align to {}", row.target)
}
/// Aligned, behind, or a newer prerelease the row leaves alone.
fn drift_cell(look: &Look, item: &DriftRow, subject: &str) -> AnyElement {
    let found = versions(item, subject);
    if found.is_empty() {
        return div()
            .id("unused")
            .role(Role::Label)
            .aria_label("Not in use")
            .muted_text(look)
            .child("—")
            .into_any_element();
    }
    row()
        .flex_wrap()
        .gap_x(px(12.))
        .gap_y(px(4.))
        .children(found.into_iter().enumerate().map(|(index, (version, behind))| {
            let icon = if behind {
                Some(("arrow-down", look.warning))
            } else {
                (version == item.target).then_some(("check", look.success))
            };
            row()
                .id(index)
                .role(Role::Label)
                .aria_label(if behind { format!("{version} (behind)") } else { version.to_owned() })
                .flex_none()
                .gap(px(5.))
                .when(behind, |this| this.text_color(look.warning))
                .children(icon.map(|(icon, color)| Glyph::new(icon).size(13.).color(color)))
                .child(version.to_owned())
        }))
        .into_any_element()
}

/// Every copy of one package, its version, and the command that moves it to the version the row aligns to.
struct DriftDrawer {
    layer: LayerId,
    key: String,
}
fn find_row(key: &str, cx: &App) -> Option<DriftRow> {
    version_drift(store(cx).snapshot.as_ref()?).into_iter().find(|row| row.key == key)
}
fn open_drift(key: String, window: &mut Window, cx: &mut App) {
    layers::drawer(window, cx, |layer, _, cx| {
        cx.new(|cx| {
            cx.observe(&store_entity(cx), |this: &mut DriftDrawer, _, cx| {
                // A scan can align every copy, which leaves nothing to show.
                if find_row(&this.key, cx).is_none() {
                    layers::close(this.layer, cx);
                }
                cx.notify();
            })
            .detach();
            DriftDrawer { layer, key }
        })
    });
}
impl Render for DriftDrawer {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let store = store(cx);
        let hold = pc_update_hold(store.connected(), store.snapshot.as_deref());
        let partial = store
            .snapshot
            .as_ref()
            .is_some_and(|snapshot| snapshot.inventory.evidence.status == EvidenceStatus::Partial);
        let body = match find_row(&self.key, cx) {
            Some(row) => drift_body(&look, &row, hold, partial),
            None => div(),
        };
        DrawerFrame::new(self.layer, "Version drift", body)
    }
}
fn drift_body(look: &Look, item: &DriftRow, hold: Option<&'static str>, partial: bool) -> Div {
    let stable = parse_semver(Some(&item.target)).is_some_and(|version| version.pre.is_empty());
    let basis = if stable {
        "the newest stable version in use"
    } else {
        "the newest prerelease in use, since no stable version is in use"
    };
    let mut about = "Versions come from each target's latest collected evidence; a target that failed or was never scanned may be out of date.".to_owned();
    if item.scope == DriftScope::Global && partial {
        about += " This PC's last scan was partial: a global location it could not read keeps the copies from an earlier scan, so a copy listed here may be out of date.";
    }
    let copies = behind_first(&item.usages);
    let last = copies.len().saturating_sub(1);
    let copies = copies.into_iter().enumerate().map(|(index, usage)| {
        let mono = |text: &str| div().mono(look).child(text.to_owned());
        let badge = usage.behind.then(|| update_kind_badges(Some(&usage.version), Some(&item.target)));
        let note = |text: String| div().small(look).child(text);
        column()
            .id(index)
            .role(Role::ListItem)
            .gap(px(6.))
            .when(index < last, |this| this.pb(px(12.)).border_b_1().border_color(look.border))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_baseline()
                    .gap_x(px(8.))
                    .child(div().font_size(look, 13.).font_weight(FontWeight::BOLD).child(usage.subject_label.clone()))
                    .child(mono(&usage.place)),
            )
            .when(usage.name != item.package_name, |this| {
                this.child(mono(&format!("Alias: {}", usage.name)).muted_text(look))
            })
            .child(
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(mono(&usage.version))
                    .children(badge.into_iter().flat_map(|badge| badges(look, &badge))),
            )
            .child(match usage_action(item.scope, &usage, hold) {
                UsageAction::Unchanged => note("No change needed".into()).muted_text(look).into_any_element(),
                UsageAction::None => note(
                    "No safe command (an alias, a source that is not the registry, or a workspace path that cannot be quoted)"
                        .into(),
                )
                .into_any_element(),
                UsageAction::Held => {
                    note(format!("{} before copying a command.", hold.unwrap_or_default())).into_any_element()
                }
                UsageAction::Copy => CommandBlock::new(
                    "align",
                    usage.command.clone().unwrap_or_default(),
                    format!("Copy align command for {} {}", usage.subject_label, usage.place),
                )
                .into_any_element(),
            })
    });
    div()
        .child(
            heading("name", item.package_name.clone()).mt(px(14.)).font_size(look, 16.).strong(),
        )
        .child(mixed_paragraph(
            look,
            around(look, "Copies align to ", item.target.clone(), &format!(": {basis}.")),
        ))
        .child(paragraph(look).child(
            "Each command moves one older copy to it; run a project command in that project's folder. A copy at or newer than it is left as it is. Versionstead never runs these commands.",
        ))
        .child(paragraph(look).muted_text(look).child(about))
        .child(
            column()
                .id("copies")
                .role(Role::List)
                .aria_label(format!("{} copies", item.package_name))
                .mt(px(16.))
                .gap(px(12.))
                .children(copies),
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use versionstead_core::drift::DriftUsage;

    #[test]
    fn search_reads_packages_and_projects_and_versions_are_listed_once() {
        let usage = |subject: &str, version: &str, behind| DriftUsage {
            subject_id: subject.into(),
            subject_label: subject.into(),
            place: "npm".into(),
            name: "zod".into(),
            version: version.into(),
            behind,
            command: None,
        };
        let rows = [DriftRow {
            key: "zod".into(),
            package_name: "zod".into(),
            scope: DriftScope::Global,
            target: "4.0.0".into(),
            versions: vec!["4.0.0".into(), "3.0.0".into()],
            usages: vec![
                usage("Shop", "3.0.0", true),
                usage("Shop", "3.0.0", true),
                usage("Docs", "4.0.0", false),
            ],
        }];
        assert_eq!(["shop", "zod", "vite"].map(|search| matching(&rows, search).len()), [1, 1, 0]);
        assert_eq!(versions(&rows[0], "Shop"), [("3.0.0", true)]);
        assert_eq!(scope_note(&rows[0]).as_deref(), Some("Global tool · npm"));
    }
}
