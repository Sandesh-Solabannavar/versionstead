//! "Add project": a folder on this PC, a repository's address, or a connected account's repositories.

use gpui::{
    AnyElement, App, AppContext, Context, Entity, FocusHandle, InteractiveElement, IntoElement, KeyDownEvent,
    ParentElement, PathPromptOptions, Render, Role, SharedString, StatefulInteractiveElement, Styled, Window,
    div, prelude::FluentBuilder, svg,
};
use gpui_component::input::{InputEvent, InputState};
use serde_json::json;
use versionstead_core::{
    keys::platform_name,
    model::{Project, ProjectMode, ProviderKind},
    settings::SettingsPath,
    sources::{folder_placeholder, repository_location},
    text::Tone,
};

use super::{
    parent_folder::ParentFolder,
    repository_picker::{Picked, RepositoryPicker},
    shared::{error_text, field_label, form_actions, form_field},
};
use crate::{
    layers::{self, LayerId},
    nav::{self, Route},
    store::{Change, action, store, store_entity},
    ui::{
        Button, DialogFrame, Field, Glyph, Look, LookExt, Select, Size, badge, brand, column, fail_into,
        inline, look, px, row,
    },
};

/// What a chosen project is for, as every form that adds one offers it.
pub const MODES: [(ProjectMode, &str); 2] =
    [(ProjectMode::Maintained, "Maintained by me"), (ProjectMode::Watch, "Watch only")];

#[derive(Clone, Copy, PartialEq)]
enum Source {
    Sources,
    Local,
    Parent,
    Url,
    Provider(ProviderKind),
}
struct AddProject {
    layer: LayerId,
    source: Source,
    query: Entity<InputState>,
    url: Entity<InputState>,
    path: Entity<InputState>,
    mode: ProjectMode,
    picker: Option<Entity<RepositoryPicker>>,
    parent: Option<Entity<ParentFolder>>,
    error: Option<SharedString>,
    folder_error: Option<SharedString>,
    /// Two for each source on screen: its row, and its "Setup required" button.
    stops: [FocusHandle; 16],
    added: Option<String>,
}

/// Opens "Add project"; the added project opens after it closes.
pub fn open(window: &mut Window, cx: &mut App) {
    show(None, window, cx);
}
/// Opens "Add project" at the repositories of one provider, as Source control's "Select repositories" does.
pub fn open_source(source: ProviderKind, window: &mut Window, cx: &mut App) {
    show(Some(source), window, cx);
}
fn show(source: Option<ProviderKind>, window: &mut Window, cx: &mut App) {
    layers::dialog(window, cx, |layer, window, cx| {
        cx.new(|cx: &mut Context<AddProject>| {
            cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
            let mut field = |placeholder: &'static str| {
                let field = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
                cx.observe(&field, |_, _, cx| cx.notify()).detach();
                field
            };
            let query = field("Search project sources…");
            let url = field("https://github.com/owner/repository");
            let path = field(folder_placeholder(platform_name()));
            url.update(cx, |url, cx| url.set_validator(|text, _| text.encode_utf16().count() <= 2048, cx));
            cx.subscribe_in(&url, window, |this: &mut AddProject, _, event, window, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.locate(window, cx);
                }
            })
            .detach();
            cx.subscribe_in(&path, window, |this: &mut AddProject, _, event, _, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.add_folder(cx);
                }
            })
            .detach();
            if source.is_none() {
                // However the dialog closes: some repositories may have been added before one failed.
                cx.on_release(|this: &mut AddProject, cx| {
                    if let Some(project) = this.added.take() {
                        nav::go(Route::project(project), cx);
                    }
                })
                .detach();
            }
            let mut this = AddProject {
                layer,
                source: Source::Sources,
                query,
                url,
                path,
                mode: ProjectMode::Maintained,
                picker: None,
                parent: None,
                error: None,
                folder_error: None,
                stops: std::array::from_fn(|_| cx.focus_handle().tab_stop(true)),
                added: None,
            };
            match source {
                Some(kind) => this.choose_provider(kind, None, window, cx),
                None => this.go(Source::Sources, window, cx),
            }
            this
        })
    });
}

/// A provider whose repositories can be listed: connected, enabled and working.
fn ready(kind: ProviderKind, cx: &App) -> bool {
    let application = store(cx).application.as_ref();
    let provider = application.and_then(|app| app.providers.iter().find(|provider| provider.kind == kind));
    let set = |text: &Option<String>| text.as_ref().is_some_and(|text| !text.is_empty());
    provider.is_some_and(|provider| set(&provider.account) && provider.enabled && !set(&provider.error))
}
pub fn provider_name(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::Github => "GitHub",
        ProviderKind::Gitlab => "GitLab",
    }
}

/// One line of the source list. Without a source it cannot be chosen: it needs setup, or is planned.
struct Choice {
    name: String,
    about: &'static str,
    icon: AnyElement,
    source: Option<Source>,
    setup: Option<ProviderKind>,
}
fn choices(look: &Look, query: &str, cx: &App) -> Vec<Choice> {
    let glyph = |name| Glyph::new(name).size(20.).into_any_element();
    let choice =
        |name: &str, about, icon, source| Choice { name: name.into(), about, icon, source, setup: None };
    let mut list = vec![
        choice("Local folder", "Browse a folder on this PC", glyph("folder-plus"), Some(Source::Local)),
        choice(
            "Several projects",
            "Choose from the projects inside one folder on this PC",
            glyph("folder-tree"),
            Some(Source::Parent),
        ),
        choice("Git URL", "Monitor a GitHub or GitLab repository URL", glyph("link-2"), Some(Source::Url)),
    ];
    let mut providers = [ProviderKind::Github, ProviderKind::Gitlab].map(|kind| (kind, ready(kind, cx)));
    providers.sort_by_key(|(_, ready)| !ready);
    list.extend(providers.map(|(kind, ready)| Choice {
        name: format!("{} repository", provider_name(kind)),
        about: if ready {
            "Choose repositories from your connected account"
        } else {
            "Connect and enable this provider in Source Control"
        },
        icon: match kind {
            ProviderKind::Github => {
                svg().path("brand/github.svg").size(px(20.)).text_color(look.foreground).into_any_element()
            }
            ProviderKind::Gitlab => brand("gitlab", 20.).into_any_element(),
        },
        source: ready.then_some(Source::Provider(kind)),
        setup: (!ready).then_some(kind),
    }));
    for (name, icon) in
        [("Azure DevOps", "azure-devops"), ("Bitbucket", "bitbucket"), ("Forgejo / Gitea", "forgejo")]
    {
        let icon = brand(icon, 20.).into_any_element();
        list.push(choice(&format!("{name} repository"), "Repository monitoring is planned", icon, None));
    }
    let query = query.to_lowercase();
    list.retain(|choice| {
        // The planned ones are found by the provider's name alone.
        let mut name = choice.name.to_lowercase();
        if choice.source == Some(Source::Parent) {
            name += " parent folder";
        }
        let planned = choice.source.is_none() && choice.setup.is_none();
        name.strip_suffix(" repository").filter(|_| planned).unwrap_or(&name).contains(&query)
    });
    list
}

impl AddProject {
    fn go(&mut self, source: Source, window: &mut Window, cx: &mut Context<Self>) {
        self.source = source;
        self.error = None;
        let field = match source {
            Source::Sources => {
                (self.picker, self.parent) = (None, None);
                self.query.update(cx, |query, cx| query.set_value("", window, cx));
                &self.query
            }
            Source::Local => {
                self.folder_error = None;
                self.mode = ProjectMode::Maintained;
                self.path.update(cx, |path, cx| path.set_value("", window, cx));
                &self.path
            }
            Source::Parent => {
                let layer = self.layer;
                let parent = cx.new(|cx| ParentFolder::new(layer, window, cx));
                cx.subscribe_in(&parent, window, |this, _, event, window, cx| this.picked(event, window, cx))
                    .detach();
                self.parent = Some(parent);
                return cx.notify();
            }
            Source::Url => &self.url,
            Source::Provider(kind) => return self.choose_provider(kind, None, window, cx),
        };
        field.update(cx, |field, cx| field.focus(window, cx));
        cx.notify();
    }
    /// `repository` is one named by its address: it goes straight to the confirmation.
    fn choose_provider(
        &mut self,
        kind: ProviderKind,
        repository: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.source = Source::Provider(kind);
        self.error = None;
        let layer = self.layer;
        let picker = cx.new(|cx| RepositoryPicker::new(layer, kind, repository, window, cx));
        cx.subscribe_in(&picker, window, |this, _, event, window, cx| this.picked(event, window, cx))
            .detach();
        self.picker = Some(picker);
        cx.notify();
    }
    fn picked(&mut self, event: &Picked, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            Picked::Back => self.go(Source::Sources, window, cx),
            Picked::Added(project) => self.added = Some(project.clone()),
            Picked::Done => layers::close(self.layer, cx),
        }
    }
    fn setup(&mut self, cx: &mut Context<Self>) {
        layers::close(self.layer, cx);
        nav::go(Route::settings(SettingsPath::SourceControl), cx);
    }

    /// Down and Enter leave the search for the first source; the arrows then walk the list.
    fn source_keys(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if event.keystroke.modifiers.modified() {
            return;
        }
        let list = choices(&look(cx), &self.query.read(cx).value(), cx);
        let connected = store(cx).connected();
        let stops: Vec<usize> = (list.iter().enumerate())
            .filter(|_| connected)
            .filter_map(|(index, choice)| match (choice.source, choice.setup) {
                (Some(_), _) => Some(2 * index),
                (None, Some(_)) => Some(2 * index + 1),
                (None, None) => None,
            })
            .collect();
        let at = stops.iter().position(|stop| self.stops[*stop].is_focused(window));
        let searching = gpui::Focusable::focus_handle(self.query.read(cx), cx).is_focused(window);
        let key = event.keystroke.key.as_str();
        let next = match (key, at) {
            ("down", Some(at)) => stops[(at + 1) % stops.len()],
            ("up", Some(at)) => stops[(at + stops.len() - 1) % stops.len()],
            ("down" | "enter", None) if searching => {
                let Some(first) = stops.iter().find(|stop| *stop % 2 == 0) else { return };
                *first
            }
            _ => return,
        };
        cx.stop_propagation();
        window.focus(&self.stops[next], cx);
        if key == "enter"
            && let Some(source) = list[next / 2].source
        {
            self.go(source, window, cx);
        }
    }
    fn render_sources(&self, look: &Look, cx: &mut Context<Self>) -> AnyElement {
        let connected = store(cx).connected();
        let list =
            choices(look, &self.query.read(cx).value(), cx).into_iter().enumerate().map(|(index, item)| {
                let enabled = connected && item.source.is_some();
                let row_focus = self.stops[2 * index].clone();
                let source = item.source;
                let option = row()
                    .id(SharedString::from(item.name.clone()))
                    .role(Role::Button)
                    .aria_label(item.name.clone())
                    .aria_description(item.about)
                    .flex_1()
                    .min_w_0()
                    .gap(px(8.))
                    .min_h(px(60.))
                    .px(px(11.))
                    .py(px(10.))
                    .rounded(px(8.))
                    .map(|this| {
                        if !enabled {
                            return this.opacity(0.6);
                        }
                        this.track_focus(&row_focus)
                            .tab_index(0)
                            .cursor_pointer()
                            .hover(|style| style.bg(look.accent))
                            .focus_visible(|style| style.bg(look.accent).ring(look))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                if let Some(source) = source {
                                    this.go(source, window, cx);
                                }
                            }))
                    })
                    .child(item.icon)
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .medium()
                            .child(
                                div()
                                    .text_size(look.font(13.))
                                    .line_height(look.font(18.571))
                                    .child(item.name),
                            )
                            .child(
                                div()
                                    .mt(px(3.))
                                    .text_size(look.font(11.))
                                    .line_height(look.font(15.714))
                                    .muted_text(look)
                                    .child(item.about),
                            ),
                    )
                    .when(source.is_some(), |this| this.child(Glyph::new("chevron-right").size(20.)));
                let trailing = match item.setup {
                    Some(kind) => Button::new(("setup", index))
                        .small()
                        .label("Setup required")
                        .aria_label(format!("Setup required for {}", provider_name(kind)))
                        .track_focus(&self.stops[2 * index + 1])
                        .disabled(!connected)
                        .text_color(look.warning)
                        .border_color(crate::ui::mix(look.warning, 0.3, look.border))
                        .bg(look.warning_soft)
                        .on_press(cx.listener(|this, _, _, cx| this.setup(cx)))
                        .into_any_element(),
                    None if source.is_none() => badge(look, Tone::Warning, "Coming soon").into_any_element(),
                    None => div().into_any_element(),
                };
                row().min_w_0().when(source.is_none(), |this| this.gap(px(8.))).child(option).child(trailing)
            });
        column()
            .gap(px(12.))
            .capture_key_down(cx.listener(Self::source_keys))
            .child(search_line(16., Field::new(&self.query, "Search project sources")))
            .child(div().mx(px(4.)).small(look).muted_text(look).child("Sources"))
            .child(column().gap(px(2.)).children(list))
            .child(
                picker_foot(look)
                    .child(
                        div()
                            .small(look)
                            .muted_text(look)
                            .child("Choose a source before selecting a project."),
                    )
                    .child(div().font_family(look.mono).font_size(look, 13.).child("Esc to close")),
            )
            .into_any_element()
    }

    /// Reads the repository a pasted address names.
    fn locate(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let url = self.url.read(cx).value();
        if url.trim().is_empty() || !store(cx).connected() {
            return;
        }
        let error = match repository_location(&url) {
            None => {
                "Enter a GitHub.com or GitLab.com repository URL, such as https://github.com/owner/repository."
            }
            Some(found) if !ready(found.kind, cx) => {
                "Connect and enable this provider in Source Control first."
            }
            Some(found) => return self.choose_provider(found.kind, Some(found.name), window, cx),
        };
        self.error = Some(error.into());
        cx.notify();
    }
    fn render_url(&self, look: &Look, cx: &mut Context<Self>) -> AnyElement {
        let ready = store(cx).connected() && !self.url.read(cx).value().trim().is_empty();
        column()
            .gap(px(12.))
            .capture_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape" {
                    cx.stop_propagation();
                    this.go(Source::Sources, window, cx);
                }
            }))
            .child(back_button("Sources").w_full().on_press(
                cx.listener(|this, _, window, cx| this.go(Source::Sources, window, cx)),
            ))
            .child(field_label(look, "Repository URL", Field::new(&self.url, "Repository URL")).mb(px(14.)))
            .child(div().small(look).muted_text(look).child(
                "HTTPS and git@ SSH URLs identify the repository. Versionstead reads it through the connected \
                 provider and asks you to confirm its branch before monitoring.",
            ))
            .children(self.error.clone().map(|error| {
                // Word by word, so the button follows the sentence's last one.
                let words = error.split(' ').map(|word| div().child(word.to_owned()).into_any_element());
                inline(words.collect::<Vec<_>>())
                    .id("error")
                    .role(Role::Alert)
                    .aria_label(error.clone())
                    .items_center()
                    .gap_x(look.font(3.6))
                    .font_size(look, 13.)
                    .text_color(look.destructive)
                    .child(
                        Button::new("error-setup")
                            .ghost()
                            .small()
                            .label("Source Control settings")
                            .on_press(cx.listener(|this, _, _, cx| this.setup(cx))),
                    )
            }))
            .child(
                form_actions().child(
                    Button::new("continue")
                        .primary()
                        .label("Continue")
                        .disabled(!ready)
                        .on_press(cx.listener(|this, _, window, cx| this.locate(window, cx))),
                ),
            )
            .into_any_element()
    }

    fn browse(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.folder_error = None;
        cx.notify();
        browse_folder(window, cx, |this, path, window, cx| match path {
            Ok(path) => this.path.update(cx, |field, cx| field.set_value(path, window, cx)),
            Err(error) => this.folder_error = Some(error.into()),
        });
    }
    fn folder_ready(&self, cx: &App) -> bool {
        let store = store(cx);
        let path = self.path.read(cx).value();
        !path.trim().is_empty() && !store.is_pending(action::ADD_PROJECT) && store.connected()
    }
    fn add_folder(&mut self, cx: &mut Context<Self>) {
        if !self.folder_ready(cx) {
            return;
        }
        self.error = None;
        let layer = self.layer;
        // Closing mid-request would lose its error, so the dialog stays until the request settles.
        layers::set_dismissible(layer, false, cx);
        let body = json!({ "path": self.path.read(cx).value().trim(), "mode": self.mode });
        let view = cx.weak_entity();
        Change::<Project>::new("/api/projects", body, "Project selected. A read-only scan is scheduled.")
            .key(action::ADD_PROJECT)
            .on_error(fail_into(&view, |this: &mut Self, error| this.error = Some(error.into())))
            .then(move |project, cx| {
                layers::set_dismissible(layer, true, cx);
                let Some(project) = project else { return };
                let _ = view.update(cx, |this, _| this.added = Some(project.id));
                layers::close(layer, cx);
            })
            .send(cx);
        cx.notify();
    }
    fn render_local(&self, look: &Look, cx: &mut Context<Self>) -> AnyElement {
        let adding = store(cx).is_pending(action::ADD_PROJECT);
        let layer = self.layer;
        let view = cx.entity();
        div()
            .capture_key_down(cx.listener(move |this, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape" {
                    cx.stop_propagation();
                    // Going back mid-request would drop the form, and the message with it.
                    if !adding {
                        this.go(Source::Sources, window, cx);
                    }
                }
            }))
            .child(
                row().mb(px(14.)).child(
                    back_button("Sources")
                        .disabled(adding)
                        .on_press(cx.listener(|this, _, window, cx| this.go(Source::Sources, window, cx))),
                ),
            )
            .child(form_field(look, "Local folder path", Field::new(&self.path, "Local folder path")))
            .child(
                row().mt(px(-6.)).mb(px(18.)).child(
                    Button::new("browse")
                        .label("Browse folders…")
                        .disabled(adding)
                        .on_press(cx.listener(|this, _, window, cx| this.browse(window, cx))),
                ),
            )
            .child(form_field(
                look,
                "Maintenance intent",
                Select::new("mode", "Maintenance intent", self.mode, MODES, move |mode, _, cx| {
                    view.update(cx, |this, cx| {
                        this.mode = *mode;
                        cx.notify();
                    });
                })
                .w_full(),
            ))
            .child(div().small(look).muted_text(look).child(
                "Only explicitly selected folders are inspected. Scans read manifests and supported lockfiles; \
                 they do not restore dependencies or execute project scripts.",
            ))
            .children(self.folder_error.clone().map(|error| div().id("folder").child(error_text(look, error))))
            .children(self.error.clone().map(|error| error_text(look, error)))
            .child(
                form_actions()
                    .child(
                        Button::new("cancel")
                            .label("Cancel")
                            .disabled(adding)
                            .on_click(move |_, cx| layers::close(layer, cx)),
                    )
                    .child(
                        Button::new("add")
                            .primary()
                            .label(if adding { "Adding…" } else { "Add project" })
                            .disabled(!self.folder_ready(cx))
                            .on_press(cx.listener(|this, _, _, cx| this.add_folder(cx))),
                    ),
            )
            .into_any_element()
    }
}
impl Render for AddProject {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let (title, body) = match (self.source, &self.picker) {
            (Source::Provider(kind), Some(picker)) => {
                (format!("Select {} repositories", provider_name(kind)), picker.clone().into_any_element())
            }
            (Source::Parent, _) => {
                ("Add several projects".into(), div().children(self.parent.clone()).into_any_element())
            }
            (Source::Local, _) => ("Select a project folder".into(), self.render_local(&look, cx)),
            (Source::Url, _) => ("Add from Git URL".into(), self.render_url(&look, cx)),
            _ => ("Add project".into(), self.render_sources(&look, cx)),
        };
        DialogFrame::new(self.layer, title, div().font_size(&look, 13.).child(body))
    }
}

/// Asks for a folder in the system's picker. `chosen` does not run when it is cancelled.
pub fn browse_folder<V: 'static>(
    window: &mut Window,
    cx: &mut Context<V>,
    chosen: impl FnOnce(&mut V, Result<String, &'static str>, &mut Window, &mut Context<V>) + 'static,
) {
    let answer = cx.prompt_for_paths(PathPromptOptions {
        files: false,
        directories: true,
        multiple: false,
        prompt: None,
    });
    cx.spawn_in(window, async move |this, cx| {
        let answer = answer.await;
        let _ = this.update_in(cx, |this, window, cx| {
            let path = match answer {
                Ok(Ok(None)) | Err(_) => return,
                Ok(Ok(Some(paths))) => {
                    // The same folder under one name, however it was reached.
                    let path = paths.first().and_then(|path| path.canonicalize().ok());
                    path.and_then(|path| path.to_str().map(str::to_owned))
                }
                Ok(Err(_)) => None,
            };
            let failed = "The folder picker could not be opened. Enter a local path instead.";
            chosen(this, path.ok_or(failed), window, cx);
            cx.notify();
        });
    })
    .detach();
}
/// Goes one step back in the dialog, to what it names.
pub fn back_button(label: &'static str) -> Button {
    Button::new("back").ghost().size(Size::Small).icon("arrow-left").label(label)
}
/// `.repository-search`: a search field with its magnifier before it.
pub fn search_line(icon: f32, field: Field) -> gpui::Div {
    row().gap(px(10.)).child(Glyph::new("search").size(icon)).child(field)
}
/// `.project-picker-footer`
pub fn picker_foot(look: &Look) -> gpui::Div {
    row()
        .flex_wrap()
        .justify_between()
        .gap(px(12.))
        .mt(px(8.))
        .pt(px(12.))
        .border_t_1()
        .border_color(look.border)
}
