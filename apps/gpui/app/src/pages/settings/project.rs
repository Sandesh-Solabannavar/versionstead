//! "Projects": the name, icon and saved commands of each project, and its removal.

use std::{cell::RefCell, rc::Rc, sync::Arc};

use gpui::{
    AnyElement, App, AppContext, Context, Div, Entity, InteractiveElement, IntoElement, KeyDownEvent,
    ParentElement, Render, Role, SharedString, StatefulInteractiveElement, Styled, Subscription, Window, div,
    prelude::FluentBuilder,
};
use gpui_component::input::{InputEvent, InputState};
use serde_json::{Value, json};
use versionstead_core::{
    keys::format_shortcut,
    model::{Project, ProjectAction, ProjectIcon},
    settings::{
        ProjectChanges, ProjectSettingsGroup, ProjectSettingsMember, action_for_chord,
        group_settings_projects, validate_project_changes,
    },
};

use super::{
    controls::{SettingGroup, SettingRow},
    project_dialogs::{action_glyph, choose_icon, choose_icon_file, edit_action},
};
use crate::{
    layers::{self, LayerId},
    nav::{self, Route},
    pages::{add_project::provider_name, project_detail::open_action, shared::error_text},
    prefs::prefs,
    shell::{chord, typing},
    store::{Change, action, store, store_entity},
    theme::look,
    ui::{
        Answer, Button, Field, Glyph, Look, LookExt, Size, SplitRow, SplitState, SplitView, column,
        detail_head, empty_state, fail_into, mix, open_confirm, path_text, project_badge, px, row,
        split_group,
    },
};

pub(super) const MAC: bool = cfg!(target_os = "macos");

/// One PC and its projects. Only this PC's can be changed here.
struct Environment {
    id: String,
    label: SharedString,
    groups: Vec<ProjectSettingsGroup>,
}
impl Environment {
    fn new(id: &str, label: &str, device: &str, projects: &[Arc<Project>]) -> Self {
        let members = projects.iter().map(|project| ProjectSettingsMember {
            environment: id.into(),
            label: device.into(),
            project: project.clone(),
        });
        let groups = group_settings_projects(members.collect());
        Self { id: id.into(), label: label.to_owned().into(), groups }
    }
    fn local(&self) -> bool {
        self.id == "local"
    }
}

pub struct Section {
    split: SplitState,
    environments: Vec<Environment>,
    /// The project and the PC a link or a click asked for.
    asked: (Option<String>, Option<String>),
    detail: Option<Entity<Detail>>,
}
impl Section {
    pub fn new(route: &Route, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe_in(&store_entity(cx), window, |this, _, window, cx| this.refresh(window, cx)).detach();
        let split = SplitState::new(false, cx);
        let mut this = Self { split, environments: Vec::new(), asked: (None, None), detail: None };
        this.navigate(route, window, cx);
        this
    }
    pub fn navigate(&mut self, route: &Route, window: &mut Window, cx: &mut Context<Self>) {
        if let Route::Settings { project, environment, .. } = route {
            self.split.open |= project.is_some();
            self.asked = (project.clone(), environment.clone());
        }
        self.refresh(window, cx);
    }
    fn choose(&mut self, key: &str, environment: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.asked = (Some(key.into()), Some(environment.into()));
        self.refresh(window, cx);
        self.split.show(window, cx);
    }
    /// The entry to show. A link may name no PC: the project alone then picks it.
    fn selected(&self) -> Option<(&Environment, &ProjectSettingsGroup)> {
        let entries = || {
            self.environments
                .iter()
                .flat_map(|environment| environment.groups.iter().map(move |group| (environment, group)))
        };
        let (key, environment) = &self.asked;
        let named = |group: &ProjectSettingsGroup| Some(&group.key) == key.as_ref();
        entries()
            .find(|(pc, group)| named(group) && Some(&pc.id) == environment.as_ref())
            .or_else(|| entries().find(|(_, group)| named(group)))
            .or_else(|| entries().next())
    }
    fn refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let store = store(cx);
        self.environments = match (&store.snapshot, &store.application) {
            (Some(snapshot), Some(application)) => {
                let local = Environment::new("local", "This PC", &snapshot.device.label, &snapshot.projects);
                let paired = application.computers.iter().map(|computer| {
                    let evidence = store.computer_evidence.get(&computer.id);
                    let projects = evidence.map_or(&[][..], |evidence| &evidence.snapshot.projects);
                    Environment::new(&computer.id, &computer.label, &computer.label, projects)
                });
                [local].into_iter().chain(paired).collect()
            }
            _ => Vec::new(),
        };
        let shown =
            self.selected().map(|(pc, group)| ((pc.id.clone(), group.key.clone()), group.members.clone()));
        match (shown, &self.detail) {
            (Some((id, members)), Some(detail)) if detail.read(cx).id == id => {
                detail.update(cx, |detail, cx| detail.update(members, window, cx));
            }
            (shown, _) => {
                if let Some(old) = self.detail.take() {
                    old.update(cx, |old, cx| old.leave(cx));
                }
                self.detail = shown.map(|(id, members)| cx.new(|cx| Detail::new(id, members, window, cx)));
            }
        }
        cx.notify();
    }
    fn list(&self, look: &Look, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let selected = self.selected().map(|(pc, group)| (&pc.id, &group.key));
        self.environments
            .iter()
            .map(|pc| {
                let note = (!pc.local()).then(|| "Read-only".into());
                let rows = pc.groups.iter().map(|group| {
                    let project = &group.members[0].project;
                    let (key, id) = (group.key.clone(), pc.id.clone());
                    let choose =
                        cx.listener(move |this: &mut Self, _, window, cx| this.choose(&key, &id, window, cx));
                    SplitRow::new(SharedString::from(group.key.clone()), group.name.clone(), choose)
                        .current(selected == Some((&pc.id, &group.key)), &self.split)
                        .icon(project_badge(look, &project.name, project.icon.as_ref(), 36.))
                        .detail(path_text(location(project)))
                });
                split_group(look, pc.label.clone(), Some(pc.groups.len()), note)
                    .id(SharedString::from(pc.id.clone()))
                    .when(pc.groups.is_empty(), |this| {
                        let none = div().px(px(16.)).py(px(4.)).font_size(look, 12.).muted_text(look);
                        this.child(none.child("No projects on this PC."))
                    })
                    .children(rows)
                    .into_any_element()
            })
            .collect()
    }
}
impl Render for Section {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let list = self.list(&look, cx);
        let detail = match (self.selected(), &self.detail) {
            (Some((pc, group)), Some(detail)) => {
                let project = &group.members[0].project;
                let id = project.id.clone();
                let open = pc.local().then(|| {
                    Button::new("open-project")
                        .label("Open in Projects")
                        .on_click(move |_, cx| nav::go(Route::project(id.clone()), cx))
                        .into_any_element()
                });
                let badge = project_badge(&look, &project.name, project.icon.as_ref(), 36.);
                let head = detail_head(
                    &look,
                    badge,
                    group.name.clone(),
                    location(project),
                    open.into_iter().collect(),
                );
                vec![head.into_any_element(), detail.clone().into_any_element()]
            }
            _ => {
                let text = "Add a project from Projects to configure its name, icon, and actions here.";
                vec![empty_state(&look, "No projects yet", text, Vec::new()).into_any_element()]
            }
        };
        let back = cx.listener(|this: &mut Self, _, window, cx| {
            this.split.back(window, cx);
            cx.notify();
        });
        let split = SplitView::new(&self.split, "Projects", "Selected project", "All projects", back)
            .list(list)
            .detail(detail);
        div().mt(px(8.)).child(split)
    }
}
/// Where a project's evidence is read from: its repository, or its folder.
fn location(project: &Project) -> String {
    match &project.repository {
        Some(repository) => format!("{} · {}", provider_name(repository.provider), repository.name),
        None => project.path.clone(),
    }
}

/// The selected project: its settings, which are the same for each of its entries.
pub(super) struct Detail {
    /// The PC and the group.
    id: (String, String),
    members: Vec<ProjectSettingsMember>,
    name: Entity<InputState>,
    /// Why the last change failed.
    error: Option<SharedString>,
    saving: bool,
    /// The dialog about this project, which goes when the project does.
    dialog: Option<LayerId>,
    _keys: Subscription,
}
impl Detail {
    fn new(
        id: (String, String),
        members: Vec<ProjectSettingsMember>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let text = members[0].project.name.clone();
        let name = cx.new(|cx| {
            InputState::new(window, cx)
                .default_value(text)
                .validate(|text, _| text.encode_utf16().count() <= 160)
        });
        cx.subscribe_in(&name, window, |this: &mut Self, _, event, window, cx| match event {
            InputEvent::PressEnter { .. } => window.blur(cx),
            InputEvent::Blur => this.save_name(cx),
            _ => {}
        })
        .detach();
        let keys = cx.observe_keystrokes(|this, event, window, cx| {
            if this.remote() || this.project().repository.is_some() || layers::any_open(cx) || typing(window)
            {
                return;
            }
            let Some(chord) = chord(&event.keystroke) else { return };
            let project = this.project().clone();
            let saved = project.actions.as_deref().unwrap_or_default();
            if let Some(action) = action_for_chord(saved, &chord, &prefs(cx).bindings) {
                open_action(&project, action, window, cx);
            }
        });
        Self { id, members, name, error: None, saving: false, dialog: None, _keys: keys }
    }
    /// Takes what the coordinator now holds. A name changed there replaces the field's text.
    fn update(&mut self, members: Vec<ProjectSettingsMember>, window: &mut Window, cx: &mut Context<Self>) {
        let old = std::mem::replace(&mut self.members, members);
        let name = &self.project().name;
        if old[0].project.name != *name {
            let name = name.clone();
            self.name.update(cx, |field, cx| field.set_value(name, window, cx));
        }
        cx.notify();
    }
    /// Another project takes its place: an edited name is saved, as when its field loses focus.
    fn leave(&mut self, cx: &mut Context<Self>) {
        if store(cx)
            .snapshot
            .as_ref()
            .is_some_and(|now| now.projects.iter().any(|p| p.id == self.project().id))
        {
            self.save_name(cx);
        }
        if let Some(dialog) = self.dialog {
            layers::close(dialog, cx);
        }
    }
    pub fn project(&self) -> &Arc<Project> {
        &self.members[0].project
    }
    pub fn actions(&self) -> &[ProjectAction] {
        self.project().actions.as_deref().unwrap_or_default()
    }
    fn remote(&self) -> bool {
        self.id.0 != "local"
    }
    /// Only this project's own changes hold its controls.
    fn disabled(&self, cx: &App) -> bool {
        let store = store(cx);
        let removing =
            |member: &ProjectSettingsMember| store.is_pending(&action::remove_project(&member.project.id));
        self.remote() || self.saving || !store.connected() || self.members.iter().any(removing)
    }
    fn save_name(&mut self, cx: &mut Context<Self>) {
        let name = self.name.read(cx).value().to_string();
        if name != self.project().name && !self.disabled(cx) {
            self.change(ProjectChanges { name: Some(name), ..Default::default() }, |_, _| {}, cx);
        }
    }
    pub fn refuse(&mut self, error: impl Into<SharedString>, cx: &mut Context<Self>) {
        self.error = Some(error.into());
        cx.notify();
    }
    /// Saves a change on every entry, one after the other. `done` learns why it failed, if it did: the
    /// page shows that, and so does a dialog that asked, beside its own form.
    pub fn change(
        &mut self,
        changes: ProjectChanges,
        done: impl FnOnce(Option<String>, &mut App) + 'static,
        cx: &mut Context<Self>,
    ) {
        if self.saving {
            return done(Some("Another change is still saving.".into()), cx);
        }
        let checked = if self.remote() {
            Err("Edit this project on its own PC.".into())
        } else {
            validate_project_changes(&changes)
        };
        if let Err(error) = checked {
            self.refuse(error.clone(), cx);
            return done(Some(error), cx);
        }
        (self.saving, self.error) = (true, None);
        cx.notify();
        let this = cx.weak_entity();
        let finish = move |error: Option<String>, cx: &mut App| {
            let _ = this.update(cx, |this, cx| {
                this.saving = false;
                cx.notify();
            });
            if let Some(error) = error.clone() {
                // In a toast when another project is shown by now.
                fail_into(&this, |this: &mut Self, error| this.error = Some(error.into()))(error, cx);
            }
            done(error, cx);
        };
        save_entries(json!(changes), self.members.clone().into_iter(), finish, cx);
    }
    fn remove(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let what = match &self.members[..] {
            [only] => only.project.name.clone(),
            all => format!("all {} selected entries", all.len()),
        };
        let this = cx.weak_entity();
        self.dialog = Some(open_confirm(
            "Remove project?",
            format!(
                "Remove {what}, its current dependencies, findings, icon, and actions? Project files remain on disk. Historical scan records retain their observed labels."
            ),
            "Remove project",
            true,
            window,
            cx,
            // After a failure, only what is left is tried again.
            move |answer, _, cx| match this.read_with(cx, |this, _| this.members.clone()) {
                Ok(members) => remove_entries(members.into_iter(), answer, cx),
                Err(_) => answer.done(cx),
            },
        ));
    }

    fn identity(&self, look: &Look, disabled: bool, cx: &mut Context<Self>) -> impl IntoElement {
        let project = self.project();
        let about = match &project.icon {
            Some(ProjectIcon::Lucide { name, color }) => format!("{name} · {color}"),
            Some(ProjectIcon::Monogram { text, color }) => format!("{text} · {color}"),
            Some(ProjectIcon::Emoji { emoji }) => emoji.clone(),
            Some(ProjectIcon::Image { .. }) => "Custom image".into(),
            None => "Automatic".into(),
        };
        let reset = project.icon.is_some().then(|| {
            Button::new("reset-icon")
                .ghost()
                .icon("rotate-ccw")
                .w(px(42.))
                .aria_label("Reset project icon")
                .disabled(disabled)
                .on_press(cx.listener(|this, _, _, cx| {
                    this.change(ProjectChanges { icon: Some(None), ..Default::default() }, |_, _| {}, cx);
                }))
        });
        let name = div()
            .w(px(256.))
            .min_w_0()
            .capture_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape" {
                    let name = this.project().name.clone();
                    this.name.update(cx, |field, cx| field.set_value(name, window, cx));
                }
            }))
            .on_mouse_down_out(cx.listener(|this, _, window, cx| {
                use gpui::Focusable;
                if this.name.focus_handle(cx).is_focused(window) {
                    window.blur(cx);
                }
            }))
            .child(Field::new(&self.name, "Project name").disabled(disabled));
        SettingGroup::new("Identity")
            .mt(px(8.))
            .child(
                SettingRow::new("Name", "The shared name for these project entries in monitoring views.")
                    .child(name),
            )
            .child(
                SettingRow::new("Project icon", about).child(
                    controls()
                        .child(project_badge(look, &project.name, project.icon.as_ref(), 36.))
                        .children(reset)
                        .child(Button::new("choose-icon").label("Choose icon").disabled(disabled).on_press(
                            cx.listener(|this, _, window, cx| {
                                this.dialog = Some(choose_icon(this, window, cx));
                            }),
                        ))
                        .child(
                            Button::new("choose-file")
                                .label("Choose file")
                                .disabled(disabled)
                                .on_press(cx.listener(|_, _, _, cx| choose_icon_file(cx))),
                        ),
                ),
            )
    }
    fn commands(&self, look: &Look, disabled: bool, cx: &mut Context<Self>) -> impl IntoElement {
        let project = self.project();
        let note = |text: &'static str| {
            div().px(px(16.)).py(px(14.)).font_size(look, 13.).muted_text(look).child(text).into_any_element()
        };
        let rows: Vec<AnyElement> = if project.repository.is_some() {
            vec![note(
                "This repository is monitored through its provider. Add a local checkout to run custom commands.",
            )]
        } else if self.actions().is_empty() {
            vec![note("No actions configured.")]
        } else {
            let row = |action: &ProjectAction| {
                let id = |use_: &str| SharedString::from(format!("{use_}-{}", action.id));
                let (run, edit) = (action.clone(), action.clone());
                // Names are the owner's, so the ID keeps two rows apart, not the label.
                div().id(id("action")).child(
                    // On one line, as a page shows it; the editor keeps the command's own lines.
                    SettingRow::new(action.name.clone(), one_line(&action.command))
                        .unsearchable()
                        .mark(Glyph::new(action_glyph(action.icon)).size(15.).color(look.foreground))
                        .child(
                            controls()
                                .children(action.shortcut.as_deref().filter(|chord| !chord.is_empty()).map(
                                    |chord| {
                                        div()
                                            .font_family(look.mono)
                                            .font_size(look, 13.)
                                            .child(format_shortcut(chord, MAC))
                                    },
                                ))
                                .child(
                                    Button::new(id("run"))
                                        .size(Size::Compact)
                                        .icon("play")
                                        .label("Run")
                                        .aria_label(format!("Run {}", action.name))
                                        .disabled(disabled)
                                        .on_press(cx.listener(move |this, _, window, cx| {
                                            open_action(&this.project().clone(), &run, window, cx);
                                        })),
                                )
                                .child(
                                    Button::new(id("edit"))
                                        .ghost()
                                        .icon("settings-2")
                                        .w(px(42.))
                                        .aria_label(format!("Edit {}", action.name))
                                        .disabled(disabled)
                                        .on_press(cx.listener(move |this, _, window, cx| {
                                            this.dialog = Some(edit_action(Some(edit.clone()), window, cx));
                                        })),
                                ),
                        ),
                )
            };
            self.actions().iter().map(|action| row(action).into_any_element()).collect()
        };
        let add = Button::new("add-action")
            .size(Size::Compact)
            .icon("plus")
            .label("Add action")
            .disabled(disabled || project.repository.is_some())
            .on_press(cx.listener(|this, _, window, cx| this.dialog = Some(edit_action(None, window, cx))));
        SettingGroup::new("Actions")
            .mt(px(24.))
            .child(
                SettingRow::new(
                    "Actions",
                    "Commands that run in this project's local checkout, with optional shortcuts.",
                )
                .child(add),
            )
            .children(rows)
    }
}
impl Render for Detail {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let disabled = self.disabled(cx);
        let hint = self.remote().then(|| {
            let label = &self.members[0].label;
            row()
                .id("remote")
                .role(Role::Note)
                .mb(px(16.))
                .gap(px(10.))
                .px(px(16.))
                .py(px(14.))
                .rounded(px(14.))
                .border_1()
                .border_color(mix(look.primary, 0.4, look.border))
                .font_size(&look, 13.)
                .muted_text(&look)
                .child(Glyph::new("info").size(16.).color(look.primary))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .child(format!("This project belongs to {label}. Change its settings on that PC.")),
                )
        });
        let every = self.members.len() > 1;
        let remove = Button::new("remove")
            .danger()
            .icon("trash-2")
            .label(if every { "Remove all entries" } else { "Remove project" })
            .disabled(disabled)
            .on_press(cx.listener(|this, _, window, cx| this.remove(window, cx)));
        // Not a block, whose children's margins would merge.
        column()
            .children(hint)
            .children(self.error.clone().map(|error| div().mb(px(16.)).child(error_text(&look, one_line(&error)))))
            .child(self.identity(&look, disabled, cx))
            .child(self.commands(&look, disabled, cx))
            .child(
                SettingGroup::new("Danger").mt(px(24.)).child(
                    SettingRow::new(
                        if every { "Remove this project everywhere" } else { "Remove project" },
                        "Deletes selected project entries and current evidence. Files on disk are not touched.",
                    )
                    .child(remove),
                ),
            )
    }
}
/// Text as a page shows it, whose line breaks are only spaces.
pub(super) fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}
/// A row's controls, on another line when they do not fit.
fn controls() -> Div {
    row().min_w_0().flex_wrap().gap(px(8.))
}

/// Sends a change for one entry after the other, and stops at the first that fails.
fn save_entries(
    body: Value,
    mut members: std::vec::IntoIter<ProjectSettingsMember>,
    finish: impl FnOnce(Option<String>, &mut App) + 'static,
    cx: &mut App,
) {
    let Some(member) = members.next() else { return finish(None, cx) };
    let cause = Rc::new(RefCell::new(String::new()));
    let failed = cause.clone();
    Change::<Project>::new(
        format!("/api/projects/{}", member.project.id),
        body.clone(),
        "Project settings saved.",
    )
    .method("PATCH")
    .on_error(move |error, _| *failed.borrow_mut() = error)
    .then(move |saved, cx| {
        if saved.is_some() {
            return save_entries(body, members, finish, cx);
        }
        let cause = cause.take();
        let cause = if cause.is_empty() { ".".into() } else { format!(": {cause}") };
        finish(Some(format!("Could not save {} on {}{cause}", member.project.name, member.label)), cx);
    })
    .send(cx);
}
fn remove_entries(mut members: std::vec::IntoIter<ProjectSettingsMember>, answer: Answer, cx: &mut App) {
    let Some(member) = members.next() else { return answer.done(cx) };
    let failed = answer.clone();
    Change::<Value>::new(format!("/api/projects/{}", member.project.id), json!({}), "Project removed.")
        .method("DELETE")
        .key(action::remove_project(&member.project.id))
        .on_error(move |error, cx| failed.fail(error, cx))
        .then(move |removed, cx| {
            if removed.is_some() {
                remove_entries(members, answer, cx);
            }
        })
        .send(cx);
}
