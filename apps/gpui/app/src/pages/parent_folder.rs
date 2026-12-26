//! "Several projects": adds the ticked ones among those directly inside one folder.

use std::{collections::HashSet, time::Duration};

use gpui::{
    AnyElement, App, AppContext, Context, Entity, EventEmitter, FocusHandle, InteractiveElement, IntoElement,
    KeyDownEvent, ParentElement, Render, ScrollHandle, SharedString, StatefulInteractiveElement, Styled,
    Window, div, prelude::FluentBuilder,
};
use gpui_component::input::{InputEvent, InputState};
use serde_json::json;
use versionstead_core::{
    keys::platform_name,
    model::{FoundProject, FoundProjects, MAX_PROJECTS, Project, ProjectMode},
    sources::folder_placeholder,
    text::plural,
};

use super::{
    add_project::{MODES, back_button, browse_folder, picker_foot},
    repository_picker::{Picked, list_box, named},
    shared::{error_text, form_field},
};
use crate::{
    layers::{self, LayerId},
    store::{Change, action, store, store_entity},
    ui::{Button, Checkbox, Field, Look, LookExt, Select, column, fail_into, look, px, row, scroll_area},
};

pub struct ParentFolder {
    layer: LayerId,
    path: Entity<InputState>,
    found: Option<FoundProjects>,
    /// The paths of the ticked projects. Nothing is ticked beforehand.
    selected: HashSet<String>,
    mode: ProjectMode,
    working: bool,
    /// The newest search; the answer to a stopped one is dropped.
    search: u32,
    /// The project to open at the end.
    first: Option<String>,
    error: Option<SharedString>,
    folder_error: Option<SharedString>,
    /// What a request found or why it failed. Focus moves there: its button went inactive and lost it.
    outcome: FocusHandle,
    scroll: ScrollHandle,
}
impl EventEmitter<Picked> for ParentFolder {}

/// Folder names in a sentence, the first few when there are many.
fn name_list(names: &[String]) -> String {
    match names.len() {
        0..=5 => names.join(", "),
        count => format!("{} and {} more", names[..5].join(", "), count - 5),
    }
}
/// The found projects that are not monitored yet. The coordinator also ignores case on Windows when it
/// looks for a project it already has.
fn open_projects(found: &FoundProjects, monitored: &[&str], platform: &str) -> Vec<FoundProject> {
    let key = |path: &str| if platform == "win32" { path.to_lowercase() } else { path.to_owned() };
    let monitored: HashSet<String> = monitored.iter().map(|path| key(path)).collect();
    found.projects.iter().filter(|project| !monitored.contains(&key(&project.path))).cloned().collect()
}

impl ParentFolder {
    pub fn new(layer: LayerId, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
        let example = folder_placeholder(platform_name());
        let example = example.rfind(['/', '\\']).map_or(example, |end| &example[..end]);
        let path = cx.new(|cx| InputState::new(window, cx).placeholder(example));
        path.update(cx, |path, cx| path.focus(window, cx));
        cx.subscribe_in(&path, window, |this: &mut Self, _, event, window, cx| match event {
            InputEvent::PressEnter { .. } => this.find(window, cx),
            _ => cx.notify(),
        })
        .detach();
        Self {
            layer,
            path,
            found: None,
            selected: HashSet::new(),
            mode: ProjectMode::Maintained,
            working: false,
            search: 0,
            first: None,
            error: None,
            folder_error: None,
            outcome: cx.focus_handle(),
            scroll: ScrollHandle::new(),
        }
    }
    fn open(&self, cx: &App) -> Vec<FoundProject> {
        let Some((found, snapshot)) = self.found.as_ref().zip(store(cx).snapshot.as_ref()) else {
            return Vec::new();
        };
        let monitored: Vec<_> = snapshot.projects.iter().map(|project| project.path.as_str()).collect();
        open_projects(found, &monitored, &snapshot.runtime.platform)
    }
    /// One step back. Escape stops a running search, and waits for projects being added.
    fn back(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.working {
            if self.found.is_none() {
                self.search += 1;
                self.working = false;
            }
        } else if self.found.take().is_some() {
            self.error = None;
            self.path.update(cx, |path, cx| path.focus(window, cx));
        } else {
            cx.emit(Picked::Back);
        }
        cx.notify();
    }
    fn find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let path = self.path.read(cx).value().trim().to_owned();
        if self.working || path.is_empty() || !store(cx).connected() {
            return;
        }
        self.search += 1;
        (self.working, self.error, self.folder_error) = (true, None, None);
        let (search, view, handle) = (self.search, cx.weak_entity(), window.window_handle());
        let done = move |result: crate::client::Reply<FoundProjects>, cx: &mut App| {
            let _ = handle.update(cx, |_, window, cx| {
                let _ = view.update(cx, |this, cx| {
                    if this.search != search {
                        return;
                    }
                    this.working = false;
                    this.selected.clear();
                    match result {
                        Ok(found) => this.found = Some(found),
                        Err(error) => this.error = Some(error.message.into()),
                    }
                    window.focus(&this.outcome, cx);
                    cx.notify();
                });
            });
        };
        let (path, wait) =
            ("/api/projects/find".to_owned(), (json!({ "path": path }), Duration::from_secs(30)));
        store_entity(cx).update(cx, |store, cx| store.request("POST", path, Some(wait.0), wait.1, done, cx));
        cx.notify();
    }
    fn add(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let chosen = self.chosen(&self.open(cx));
        (self.working, self.error, self.first) = (true, None, None);
        // Closing now would lose the error of the one that fails.
        layers::set_dismissible(self.layer, false, cx);
        self.add_next(chosen, 0, window, cx);
        cx.notify();
    }
    fn chosen(&self, open: &[FoundProject]) -> Vec<FoundProject> {
        open.iter().filter(|project| self.selected.contains(&project.path)).cloned().collect()
    }
    /// One after the other: the first failure stops the rest, which stay ticked.
    fn add_next(
        &mut self,
        chosen: Vec<FoundProject>,
        index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let layer = self.layer;
        let Some(FoundProject { path, name, .. }) = chosen.get(index).cloned() else {
            layers::set_dismissible(layer, true, cx);
            cx.emit(Picked::Added(self.first.take().unwrap_or_default()));
            cx.emit(Picked::Done);
            return;
        };
        let (view, handle) = (cx.weak_entity(), window.window_handle());
        let notice = format!("{} added. Read-only scans are scheduled.", plural(index + 1, "project"));
        Change::<Project>::new("/api/projects", json!({ "path": path, "mode": self.mode }), notice)
            .key(action::ADD_PROJECT)
            .on_error(fail_into(&view, move |this: &mut Self, error| {
                let before = match index {
                    0 => String::new(),
                    1 => "1 project before it was added. ".into(),
                    count => format!("{count} projects before it were added. "),
                };
                this.error = Some(format!("{name}: {error} {before}Untick it or try again.").into());
            }))
            .then(move |project, cx| {
                let _ = handle.update(cx, |_, window, cx| {
                    let _ = view.update(cx, |this, cx| {
                        match project {
                            Some(project) => {
                                this.first.get_or_insert(project.id);
                                this.add_next(chosen, index + 1, window, cx);
                            }
                            None => {
                                this.working = false;
                                layers::set_dismissible(layer, true, cx);
                                window.focus(&this.outcome, cx);
                            }
                        }
                        cx.notify();
                    });
                });
            })
            .send(cx);
    }

    fn render_folder(&self, look: &Look, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let label = "Parent folder path";
        let browse = Button::new("browse")
            .label("Browse folders…")
            .disabled(self.working || !store(cx).connected())
            .on_press(cx.listener(|this, _, window, cx| {
                this.folder_error = None;
                cx.notify();
                browse_folder(window, cx, |this, path, window, cx| match path {
                    Ok(path) => this.path.update(cx, |field, cx| field.set_value(path, window, cx)),
                    Err(error) => this.folder_error = Some(error.into()),
                });
            }));
        let error = self.folder_error.clone();
        vec![
            form_field(look, label, Field::new(&self.path, label)).into_any_element(),
            row().mt(px(-18.)).child(browse).into_any_element(),
            div()
                .children(error.map(|error| div().id("folder").child(error_text(look, error))))
                .child(div().small(look).muted_text(look).child(
                    "Looks one level down for folders with a package.json and a supported lockfile, by file name only. You choose which of them to add.",
                ))
                .into_any_element(),
        ]
    }
    fn render_found(
        &self,
        look: &Look,
        found: &FoundProjects,
        open: &[FoundProject],
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let blocked = self.working || !store(cx).connected();
        let quiet = |text: String| div().small(look).muted_text(look).child(text);
        let summary = if found.projects.is_empty() {
            format!(
                "No project with a supported lockfile directly inside {}. To add that folder itself, choose Local folder.",
                found.path
            )
        } else {
            format!("{} directly inside {}.", plural(found.projects.len(), "project"), found.path)
        };
        let failed = self.error.is_some();
        let mut parts =
            vec![quiet(summary).when(!failed, |this| this.track_focus(&self.outcome)).into_any_element()];
        let rows = found.projects.iter().enumerate().map(|(index, project)| {
            let already = !open.iter().any(|item| item.path == project.path);
            let off = blocked || already;
            let (view, path) = (cx.entity(), project.path.clone());
            let toggle = move |cx: &mut App| {
                view.update(cx, |this, cx| {
                    if !this.selected.remove(&path) {
                        this.selected.insert(path.clone());
                    }
                    cx.notify();
                })
            };
            let whole = toggle.clone();
            let checked = already || self.selected.contains(&project.path);
            let manager = project.package_manager.as_str();
            let about = if already { format!("{manager} · already added") } else { manager.into() };
            row()
                .id(SharedString::from(project.path.clone()))
                .gap(px(12.))
                .p(px(12.))
                .when(index > 0, |this| this.border_t_1().border_color(look.border))
                .child(
                    div().ml(px(28.)).child(
                        Checkbox::new("select", project.name.clone(), checked, move |_, _, cx| toggle(cx))
                            .disabled(off),
                    ),
                )
                .child(named(look, &project.name, about))
                // The whole line is the checkbox's label.
                .when(!off, |this| this.cursor_pointer().on_click(move |_, _, cx| whole(cx)))
        });
        if !found.projects.is_empty() {
            let list = scroll_area("found", &self.scroll).max_h(px(378.)).children(rows);
            parts.push(list_box(look).child(list).into_any_element());
        }
        let notes = [
            (!found.unsupported.is_empty()).then(|| {
                format!(
                    "Not listed, because they have a package.json but not exactly one supported lockfile, or use links for them: {}.",
                    name_list(&found.unsupported)
                )
            }),
            (!found.unreadable.is_empty())
                .then(|| format!("Could not be read: {}.", name_list(&found.unreadable))),
            found.truncated.then(|| {
                "This folder holds too many folders to search them all, so some projects may be missing here.".into()
            }),
        ];
        parts.extend(notes.into_iter().flatten().map(|note| quiet(note).into_any_element()));
        if !open.is_empty() {
            let view = cx.entity();
            let mode = Select::new("mode", "Maintenance intent", self.mode, MODES, move |mode, _, cx| {
                view.update(cx, |this, cx| {
                    this.mode = *mode;
                    cx.notify();
                });
            });
            let field = form_field(look, "Maintenance intent", mode.disabled(blocked).w_full());
            parts.push(field.into_any_element());
        }
        parts
    }
}
impl Render for ParentFolder {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let store = store(cx);
        let connected = store.connected();
        let monitored = store.snapshot.as_ref().map_or(0, |snapshot| snapshot.projects.len());
        let room = MAX_PROJECTS.saturating_sub(monitored);
        let blocked = self.working || !connected;
        let open = self.open(cx);
        let count = self.chosen(&open).len();
        let all = !open.is_empty() && count == open.len();
        let (parts, foot) = match &self.found {
            Some(found) => {
                let paths: HashSet<String> =
                    if all { HashSet::new() } else { open.iter().map(|item| item.path.clone()).collect() };
                let label = if self.working {
                    "Adding…".into()
                } else {
                    format!("Add {}", plural(count, "project"))
                };
                let foot = picker_foot(&look)
                    .child(
                        Button::new("select-all")
                            .small()
                            .label(if all { "Clear selection" } else { "Select all" })
                            .disabled(blocked || open.is_empty())
                            .on_press(cx.listener(move |this, _, _, cx| {
                                this.selected = paths.clone();
                                cx.notify();
                            })),
                    )
                    .child(
                        Button::new("add")
                            .primary()
                            .label(label)
                            .disabled(blocked || count == 0 || count > room)
                            .on_press(cx.listener(|this, _, window, cx| this.add(window, cx))),
                    );
                (self.render_found(&look, found, &open, cx), foot)
            }
            None => {
                let layer = self.layer;
                let foot = picker_foot(&look)
                    .child(
                        Button::new("cancel").label("Cancel").on_click(move |_, cx| layers::close(layer, cx)),
                    )
                    // It stays active while searching: disabled, it would lose focus, and Escape would close
                    // the dialog instead of stopping the search.
                    .child(
                        Button::new("find")
                            .primary()
                            .label(if self.working { "Searching…" } else { "Find projects" })
                            .disabled(!connected || self.path.read(cx).value().trim().is_empty())
                            .on_press(cx.listener(|this, _, window, cx| this.find(window, cx))),
                    );
                (self.render_folder(&look, cx), foot)
            }
        };
        let limit = (count > room).then(|| {
            format!(
                "Versionstead monitors up to {MAX_PROJECTS} projects, so you can add {room} more. Untick some first."
            )
        });
        column()
            .gap(px(12.))
            .capture_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape" {
                    cx.stop_propagation();
                    this.back(window, cx);
                }
            }))
            .child(
                row().child(
                    back_button(if self.found.is_some() { "Folder" } else { "Sources" })
                        .disabled(self.working)
                        .on_press(cx.listener(|this, _, window, cx| this.back(window, cx))),
                ),
            )
            .children(parts)
            .children(limit.map(|limit| div().id("limit").child(error_text(&look, limit))))
            .children(
                self.error.clone().map(|error| {
                    div().id("failure").track_focus(&self.outcome).child(error_text(&look, error))
                }),
            )
            .child(foot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use versionstead_core::model::PackageManager;

    #[test]
    fn monitored_projects_cannot_be_added_again_and_long_lists_are_cut() {
        let project = |path: &str| FoundProject {
            path: path.into(),
            name: path.into(),
            package_manager: PackageManager::Npm,
        };
        let found = FoundProjects {
            path: "C:\\code".into(),
            projects: vec![project("C:\\code\\Shop"), project("C:\\code\\docs")],
            unsupported: Vec::new(),
            unreadable: Vec::new(),
            truncated: false,
        };
        let open = |platform| open_projects(&found, &["c:\\code\\shop"], platform).len();
        assert_eq!([open("win32"), open("linux")], [1, 2]);
        let names: Vec<_> = ["a", "b", "c", "d", "e", "f", "g"].map(String::from).into();
        assert_eq!(name_list(&names), "a, b, c, d, e and 2 more");
        assert_eq!(name_list(&names[..5]), "a, b, c, d, e");
    }
}
