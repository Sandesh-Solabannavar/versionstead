//! "Export findings": built in this window from the snapshot it holds.

use gpui::{
    App, AppContext, ClipboardItem, Context, Entity, FocusHandle, InteractiveElement, IntoElement,
    ParentElement, Render, Role, SharedString, StatefulInteractiveElement, Styled, Window, div,
    prelude::FluentBuilder,
};
use versionstead_core::{
    exports::{ExportFile, ExportFormat, ExportScope, copyable_text, export_findings},
    text::now_ms,
    view::unique_row_labels,
};

use super::{project_detail::paragraph, shared::form_actions};
use crate::{
    layers::{self, LayerId},
    store::{store, store_entity},
    toast,
    ui::{Button, DialogFrame, Look, LookExt, Select, look, px, row},
};

struct ExportDialog {
    layer: LayerId,
    scope: ExportScope,
    format: ExportFormat,
    /// What the last copy did; a dialog says it itself, as a toast would sit outside it.
    status: &'static str,
    /// The first field, which has focus when the dialog opens.
    focus: FocusHandle,
}

/// Opens "Export findings" with this scope chosen.
pub fn open(scope: ExportScope, window: &mut Window, cx: &mut App) {
    layers::dialog(window, cx, |layer, window, cx| -> Entity<ExportDialog> {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        cx.new(|cx| {
            cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
            ExportDialog { layer, scope, format: ExportFormat::Markdown, status: "", focus }
        })
    });
}

impl ExportDialog {
    fn build(&self, cx: &App) -> Option<ExportFile> {
        let snapshot = store(cx).snapshot.as_ref()?;
        Some(export_findings(snapshot, &self.scope, self.format, now_ms()))
    }
    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(file) = self.build(cx) else { return };
        let folder = std::env::home_dir().unwrap_or_default();
        let downloads = folder.join("Downloads");
        let folder = if downloads.is_dir() { downloads } else { folder };
        let path = cx.prompt_for_new_path(&folder, Some(&file.filename));
        let layer = self.layer;
        cx.spawn_in(window, async move |_, cx| {
            let path = match path.await {
                Ok(Ok(Some(path))) => path,
                Ok(Err(_)) => {
                    let _ = cx.update(|_, cx| {
                        toast::report_error("This desktop has no file dialog. Use Copy instead.", cx);
                    });
                    return;
                }
                _ => return,
            };
            let written = cx.background_spawn(async move { std::fs::write(path, file.text) }).await;
            let _ = cx.update(|_, cx| match written {
                Ok(()) => layers::close(layer, cx),
                Err(_) => toast::report_error("The export could not be saved there.", cx),
            });
        })
        .detach();
    }
}
/// `.filter-control`: a quiet label before its control.
fn control(look: &Look, label: &'static str, control: impl IntoElement) -> gpui::Div {
    row().min_w_0().gap(px(8.)).small(look).muted_text(look).child(label).child(control)
}
impl Render for ExportDialog {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let layer = self.layer;
        let snapshot = store(cx).snapshot.clone();
        let projects = snapshot.as_ref().map_or(&[][..], |snapshot| &snapshot.projects[..]);
        // Folders can share a name; the list numbers the ones that do ("twin (1 of 2)").
        let names = unique_row_labels(projects, |project| project.name.clone(), |project| project.id.clone());
        // A paired computer's evidence is not in this snapshot, so "all" is not "everything".
        let mut scopes = vec![
            (ExportScope::All, SharedString::from("This PC and all projects")),
            (ExportScope::Pc, "This PC".into()),
        ];
        scopes.extend(projects.iter().map(|project| {
            let name = names.get(&project.id).unwrap_or(&project.name).clone();
            (ExportScope::Project(project.id.clone()), name.into())
        }));
        let formats = [
            (ExportFormat::Markdown, "Markdown, for an issue or pull request"),
            (ExportFormat::Csv, "CSV, for a spreadsheet"),
            (ExportFormat::Json, "JSON"),
        ];
        let this = cx.entity();
        let choose_scope = {
            let this = this.clone();
            move |scope: &ExportScope, _: &mut Window, cx: &mut App| {
                this.update(cx, |this, cx| {
                    this.scope = scope.clone();
                    this.status = "";
                    cx.notify();
                });
            }
        };
        let choose_format = move |format: &ExportFormat, _: &mut Window, cx: &mut App| {
            this.update(cx, |this, cx| {
                this.format = *format;
                this.status = "";
                cx.notify();
            });
        };
        let body = div()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(12.))
                    .child(control(
                        &look,
                        "Include",
                        Select::new("scope", "Include", self.scope.clone(), scopes, choose_scope)
                            .small()
                            .track_focus(&self.focus),
                    ))
                    .child(control(
                        &look,
                        "Format",
                        Select::new("format", "Format", self.format, formats, choose_format).small(),
                    )),
            )
            .when(!store(cx).connected(), |this| {
                this.child(paragraph(&look).muted_text(&look).child(
                    "The coordinator is not connected, so this holds the last evidence received; each target's scan times show how old it is.",
                ))
            })
            .child(
                paragraph(&look)
                    .id("status")
                    .role(Role::Status)
                    .aria_label(self.status)
                    .min_h(px(20.))
                    .muted_text(&look)
                    .child(self.status),
            )
            .child(
                form_actions()
                    .child(
                        Button::new("close").label("Close").on_click(move |_, cx| layers::close(layer, cx)),
                    )
                    .child(
                        Button::new("copy")
                            .icon("copy")
                            .label("Copy")
                            .aria_label("Copy export")
                            .disabled(snapshot.is_none())
                            .on_press(cx.listener(|this, _, _, cx| {
                                if let Some(file) = this.build(cx) {
                                    cx.write_to_clipboard(ClipboardItem::new_string(copyable_text(&file).into()));
                                    this.status = "Export copied.";
                                    cx.notify();
                                }
                            })),
                    )
                    .child(
                        Button::new("save")
                            .primary()
                            .icon("file-down")
                            .label("Save file…")
                            .disabled(snapshot.is_none())
                            .on_press(cx.listener(|this, _, window, cx| this.save(window, cx))),
                    ),
            );
        DialogFrame::new(layer, "Export findings", body).description(
            "Built in this window from the evidence it holds, with each target's scan times, coverage, and incomplete checks. Snoozed and ignored findings are included and marked. Local folder paths, global tool locations, and this PC's name are left out; project and package names are not, so read it before you share it.",
        )
    }
}
