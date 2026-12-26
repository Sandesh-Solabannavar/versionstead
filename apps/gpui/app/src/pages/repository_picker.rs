//! The repositories a connected account can read: choose some, confirm each one's branch, monitor them.

use std::time::Duration;

use gpui::{
    AnyElement, App, AppContext, Context, Entity, EventEmitter, InteractiveElement, IntoElement,
    KeyDownEvent, ListAlignment, ListSizingBehavior, ListState, ParentElement, Render, Role, ScrollHandle,
    SharedString, StatefulInteractiveElement, Styled, Window, div, list, prelude::FluentBuilder,
};
use gpui_component::{
    input::{InputEvent, InputState},
    scroll::ScrollableElement,
};
use serde_json::json;
use versionstead_core::{
    model::{Project, ProjectMode, ProviderKind, Repository},
    sources::repository_matches,
    text::Tone,
};

use super::{
    add_project::{MODES, back_button, picker_foot, provider_name, search_line},
    shared::{error_text, field_label},
};
use crate::{
    layers::{self, LayerId},
    store::{Change, action, store, store_entity},
    ui::{
        Button, Checkbox, Field, Glyph, Look, LookExt, Select, badge, column, fail_into, look, px, row,
        scroll_area,
    },
};

/// What the dialog around the picker does next.
pub enum Picked {
    Back,
    /// A repository is monitored now, as the project with this ID; more may follow.
    Added(String),
    Done,
}
pub struct RepositoryPicker {
    layer: LayerId,
    kind: ProviderKind,
    /// The repository an address named, to find once and confirm at once.
    wanted: Option<String>,
    repositories: Option<Vec<Repository>>,
    /// The places in `repositories` of those the search matches.
    matching: Vec<usize>,
    rows: ListState,
    query: Entity<InputState>,
    /// Each chosen repository's ID with its branch or ref.
    selected: Vec<(String, Entity<InputState>)>,
    chosen_scroll: ScrollHandle,
    mode: ProjectMode,
    confirming: bool,
    loading: bool,
    submitting: bool,
    /// The newest read; an older one's answer is dropped.
    read: u32,
    error: Option<SharedString>,
    add_error: Option<SharedString>,
}
impl EventEmitter<Picked> for RepositoryPicker {}

impl RepositoryPicker {
    pub fn new(
        layer: LayerId,
        kind: ProviderKind,
        repository: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
        let query = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Search repositories or paste a repository URL…")
                .default_value(repository.clone().unwrap_or_default())
        });
        query.update(cx, |query, cx| query.focus(window, cx));
        cx.subscribe(&query, |this, _, event, cx| {
            if matches!(event, InputEvent::Change) {
                this.search(cx);
            }
        })
        .detach();
        let mut this = Self {
            layer,
            kind,
            wanted: repository,
            repositories: None,
            matching: Vec::new(),
            rows: ListState::new(0, ListAlignment::Top, px(200.)),
            query,
            selected: Vec::new(),
            chosen_scroll: ScrollHandle::new(),
            mode: ProjectMode::Maintained,
            confirming: false,
            loading: false,
            submitting: false,
            read: 0,
            error: None,
            add_error: None,
        };
        this.load(window, cx);
        this
    }
    fn load(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.read += 1;
        (self.loading, self.error) = (true, None);
        let (read, view, handle) = (self.read, cx.weak_entity(), window.window_handle());
        let path = format!("/api/application/repositories/{}", self.kind.as_str());
        let done = move |result: crate::client::Reply<Vec<Repository>>, cx: &mut App| {
            let _ = handle.update(cx, |_, window, cx| {
                let _ = view.update(cx, |this, cx| {
                    if this.read != read {
                        return;
                    }
                    this.loading = false;
                    match result {
                        Ok(repositories) => this.found(repositories, window, cx),
                        Err(error) => this.error = Some(error.message.into()),
                    }
                    cx.notify();
                    // The read may have found the account's access gone.
                    let store = store_entity(cx);
                    cx.defer(move |cx| store.update(cx, |store, cx| store.refresh_application(cx)));
                });
            });
        };
        store_entity(cx)
            .update(cx, |store, cx| store.request("GET", path, None, Duration::from_secs(30), done, cx));
        cx.notify();
    }
    fn found(&mut self, repositories: Vec<Repository>, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(wanted) = self.wanted.take().map(|name| name.to_lowercase()) {
            match repositories.iter().find(|repository| repository.name.to_lowercase() == wanted) {
                Some(repository) => {
                    self.selected.clear();
                    self.select(repository, window, cx);
                    self.confirm(window, cx);
                }
                None => {
                    let error = "This repository was not found among the account's accessible repositories. \
                                 Check its URL and token access.";
                    self.error = Some(error.into());
                }
            }
        }
        self.repositories = Some(repositories);
        self.search(cx);
    }
    fn search(&mut self, cx: &mut Context<Self>) {
        let query = self.query.read(cx).value();
        let all = self.repositories.iter().flatten().enumerate();
        self.matching =
            all.filter(|(_, item)| repository_matches(item, &query)).map(|(index, _)| index).collect();
        self.rows.reset(self.matching.len());
        cx.notify();
    }
    fn select(&mut self, repository: &Repository, window: &mut Window, cx: &mut Context<Self>) {
        let branch = repository.default_branch.clone();
        let field = cx.new(|cx| {
            InputState::new(window, cx)
                .default_value(branch)
                .validate(|text, _| text.encode_utf16().count() <= 200)
        });
        self.selected.push((repository.id.clone(), field));
    }
    fn toggle(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(repository) = self.repositories.as_ref().and_then(|all| all.get(index)).cloned() else {
            return;
        };
        match self.selected.iter().position(|(id, _)| *id == repository.id) {
            Some(at) => drop(self.selected.remove(at)),
            None => self.select(&repository, window, cx),
        }
        cx.notify();
    }
    fn confirm(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.confirming = true;
        if let [(_, field)] = &self.selected[..] {
            field.update(cx, |field, cx| field.focus(window, cx));
        }
        cx.notify();
    }
    fn back(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.submitting {
            return;
        }
        if self.confirming {
            self.confirming = false;
            self.query.update(cx, |query, cx| query.focus(window, cx));
            cx.notify();
        } else {
            cx.emit(Picked::Back);
        }
    }

    fn add(&mut self, cx: &mut Context<Self>) {
        self.submitting = true;
        (self.error, self.add_error) = (None, None);
        // Closing now would lose the error of the one that fails.
        layers::set_dismissible(self.layer, false, cx);
        self.add_next(cx);
        cx.notify();
    }
    /// One after the other: the first failure stops the rest, which stay chosen.
    fn add_next(&mut self, cx: &mut Context<Self>) {
        let layer = self.layer;
        let Some((id, field)) = self.selected.first().cloned() else {
            layers::set_dismissible(layer, true, cx);
            let store = store_entity(cx);
            store.update(cx, |store, cx| store.refresh_application(cx));
            cx.emit(Picked::Done);
            return;
        };
        let body = json!({
            "kind": self.kind,
            "repositoryId": id,
            "ref": field.read(cx).value(),
            "mode": self.mode,
        });
        let view = cx.weak_entity();
        Change::<Project>::new("/api/application/repositories", body, "Repository selected for monitoring.")
            .key(action::ADD_PROJECT)
            .on_error(fail_into(&view, |this: &mut Self, error| {
                // The cause, then what it left behind.
                let kept = "Selection stopped. Completed repositories remain selected for monitoring; retry \
                            the remaining ones.";
                this.add_error = Some(format!("{error} {kept}").into());
            }))
            .then(move |project, cx| {
                let _ = view.update(cx, |this, cx| {
                    match project {
                        Some(project) => {
                            cx.emit(Picked::Added(project.id));
                            this.selected.retain(|(selected, _)| *selected != id);
                            this.add_next(cx);
                        }
                        None => {
                            this.submitting = false;
                            layers::set_dismissible(layer, true, cx);
                        }
                    }
                    cx.notify();
                });
            })
            .send(cx);
    }

    fn render_row(&self, index: usize, blocked: bool, cx: &mut Context<Self>) -> AnyElement {
        let look = look(cx);
        let Some(repository) = self.repositories.as_ref().and_then(|all| all.get(index)) else {
            return div().into_any_element();
        };
        let checked = self.selected.iter().any(|(id, _)| *id == repository.id);
        let view = cx.entity();
        row()
            .id(SharedString::from(repository.id.clone()))
            .w_full()
            .gap(px(12.))
            .p(px(12.))
            .when(self.matching.first() != Some(&index), |this| this.border_t_1().border_color(look.border))
            .cursor_pointer()
            .child(
                div().ml(px(28.)).child(
                    Checkbox::new(
                        "select",
                        format!("Select {}", repository.name),
                        checked,
                        move |_, window, cx| {
                            view.update(cx, |this, cx| this.toggle(index, window, cx));
                        },
                    )
                    .disabled(blocked),
                ),
            )
            .child(named(&look, &repository.name, format!("Default: {}", repository.default_branch)))
            .when(repository.private, |this| {
                let lock = Glyph::new("lock-keyhole").size(14.);
                this.child(div().id("private").role(Role::Image).aria_label("Private repository").child(lock))
            })
            // The whole line is the checkbox's label.
            .when(!blocked, |this| {
                this.on_click(cx.listener(move |this, _, window, cx| this.toggle(index, window, cx)))
            })
            .into_any_element()
    }
    fn render_choice(&self, look: &Look, blocked: bool, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let mut parts =
            vec![search_line(15., Field::new(&self.query, "Search repositories")).into_any_element()];
        if self.loading {
            parts.push(
                div()
                    .id("loading")
                    .role(Role::Status)
                    .small(look)
                    .muted_text(look)
                    .child("Loading accessible repositories…")
                    .into_any_element(),
            );
        }
        let rows = list(
            self.rows.clone(),
            cx.processor(move |this, row: usize, _, cx| {
                let index = this.matching.get(row).copied();
                index.map_or_else(|| div().into_any_element(), |index| this.render_row(index, blocked, cx))
            }),
        );
        parts.push(
            list_box(look)
                .child(
                    div()
                        .relative()
                        .child(rows.with_sizing_behavior(ListSizingBehavior::Infer).max_h(px(378.)))
                        .vertical_scrollbar(&self.rows),
                )
                .into_any_element(),
        );
        if let Some(all) = self.repositories.as_ref().filter(|_| !self.loading && self.matching.is_empty()) {
            let text = if all.is_empty() {
                "No readable repositories found for this account."
            } else {
                "No matching repositories. Try another name or URL."
            };
            parts.push(div().muted_text(look).child(text).into_any_element());
        }
        parts
    }
    fn render_confirmation(&self, look: &Look, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let name = provider_name(self.kind);
        let chosen = self.repositories.iter().flatten().filter_map(|repository| {
            let field = self.selected.iter().find(|(id, _)| *id == repository.id)?;
            Some((repository, &field.1))
        });
        let items = chosen.enumerate().map(|(index, (repository, field))| {
            let access = if repository.private { "Private" } else { "Public" };
            let label = format!("Branch or ref for {}", repository.name);
            column()
                .gap(px(12.))
                .p(px(12.))
                .when(index > 0, |this| this.border_t_1().border_color(look.border))
                .child(named(look, &repository.name, format!("{access} · {name}")))
                .child(field_label(look, "Branch or ref", Field::new(field, label).disabled(self.submitting)))
        });
        let automatic =
            store(cx).application.as_ref().is_some_and(|app| app.preferences.automatic_repository_scans);
        let note = if automatic {
            "A read-only scan follows your automatic-scanning and scheduling preferences."
        } else {
            "Automatic repository scans are off. Scan manually from Projects."
        };
        let view = cx.entity();
        let mode =
            Select::new("mode", "Repository maintenance intent", self.mode, MODES, move |mode, _, cx| {
                view.update(cx, |this, cx| {
                    this.mode = *mode;
                    cx.notify();
                });
            });
        vec![
            list_box(look)
                .child(scroll_area("chosen", &self.chosen_scroll).max_h(px(378.)).children(items))
                .into_any_element(),
            field_label(look, "Maintenance intent", mode.disabled(self.submitting).w_full())
                .mb(px(14.))
                .into_any_element(),
            div()
                .small(look)
                .muted_text(look)
                .child(format!(
                    "{note} Files are read through the provider; packages and repository scripts are never executed."
                ))
                .into_any_element(),
        ]
    }
}
/// `.repository-list`
pub fn list_box(look: &Look) -> gpui::Div {
    div().rounded(px(8.)).border_1().border_color(look.border).overflow_hidden()
}
/// A repository's name with a quiet line below it.
pub fn named(look: &Look, name: &str, about: String) -> gpui::Div {
    div()
        .flex_1()
        .min_w_0()
        .child(div().font_weight(gpui::FontWeight::BOLD).child(name.to_owned()))
        .child(div().mt(px(3.)).font_size(look, 10.).muted_text(look).child(about))
}
impl Render for RepositoryPicker {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let name = provider_name(self.kind);
        let state = store(cx);
        let application = state.application.as_ref();
        let provider = application.and_then(|app| app.providers.iter().find(|item| item.kind == self.kind));
        let available = provider.is_some_and(|provider| {
            provider.enabled && provider.account.as_ref().is_some_and(|account| !account.is_empty())
        });
        let blocked = self.submitting || !state.connected() || !available;
        let (count, confirming) = (self.selected.len(), self.confirming);
        let about = if confirming {
            "Confirm the repositories and refs to monitor. Only this selection will be scanned.".into()
        } else {
            format!("Choose from the repositories your connected {name} account can read.")
        };
        let parts = if confirming {
            self.render_confirmation(&look, cx)
        } else {
            self.render_choice(&look, blocked, cx)
        };
        let label = match (self.submitting, confirming) {
            (true, _) => "Adding…".into(),
            (_, true) => {
                format!("Monitor {count} {}", if count == 1 { "repository" } else { "repositories" })
            }
            _ => "Continue".into(),
        };
        let refresh = format!("Refresh {name} repositories");
        column()
            .gap(px(12.))
            .capture_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape" {
                    cx.stop_propagation();
                    this.back(window, cx);
                }
            }))
            .child(
                row()
                    .justify_between()
                    .gap(px(12.))
                    .child(
                        back_button(if confirming { "Repositories" } else { "Sources" })
                            .disabled(self.submitting)
                            .on_press(cx.listener(|this, _, window, cx| this.back(window, cx))),
                    )
                    .when(!confirming, |this| {
                        this.child(
                            Button::new("refresh")
                                .ghost()
                                .icon("refresh-cw")
                                .icon_size(14.)
                                .spin(self.loading)
                                .aria_label(refresh)
                                .disabled(self.loading || self.submitting)
                                .on_press(cx.listener(|this, _, window, cx| this.load(window, cx))),
                        )
                    }),
            )
            .child(div().small(&look).muted_text(&look).child(about))
            .when(!available, |this| {
                let text = "This provider is disconnected or paused. Enable it in Source Control before adding \
                            repositories.";
                this.child(div().id("unavailable").child(error_text(&look, text)))
            })
            .children(parts)
            .children(self.error.clone().map(|error| div().id("read").child(error_text(&look, error))))
            .children(self.add_error.clone().map(|error| div().id("add").child(error_text(&look, error))))
            .child(
                picker_foot(&look)
                    .child(div().small(&look).muted_text(&look).child(format!("{count} selected")))
                    .child(
                        Button::new("continue")
                            .primary()
                            .label(label)
                            .disabled(blocked || count == 0)
                            .on_press(cx.listener(|this, _, window, cx| {
                                if this.confirming { this.add(cx) } else { this.confirm(window, cx) }
                            })),
                    ),
            )
            .when(confirming, |this| {
                this.child(badge(&look, Tone::Neutral, format!("{name} · Read-only monitoring")))
            })
    }
}
