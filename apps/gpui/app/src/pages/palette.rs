//! The command palette: one list of pages, settings, projects, packages and actions, and a field that
//! searches it. Escape clears the search, then closes it.

use std::sync::Arc;

use gpui::{
    App, AppContext, Context, Entity, InteractiveElement, IntoElement, ParentElement, Render, Role,
    ScrollHandle, SharedString, StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder,
    relative,
};
use gpui_component::input::{InputEvent, InputState, MoveDown, MoveUp};
use serde_json::{Value, json};
use versionstead_core::{
    exports::ExportScope,
    keys::format_shortcut,
    model::MonitoringSnapshot,
    palette::{
        PaletteAction, PaletteIndex, PaletteItem, PaletteKey, ScanChoice, active_index, palette_items,
        palette_key, results_notice,
    },
    settings::SettingsPath,
};

use super::{add_project, export_dialog};
use crate::{
    layers::{self, LayerId},
    nav::{self, Route},
    prefs::{self, prefs},
    shell::{request_scan, set_paused},
    store::{Change, action, store, store_entity},
    theme::look,
    ui::{DialogFrame, Field, LookExt, column, kbd, px, row, scroll_area},
};

struct Palette {
    layer: LayerId,
    query: Entity<InputState>,
    /// The option the owner moved to, by identity: a refresh can add or remove options before it.
    active: Option<String>,
    /// What the options come from, indexed again only when a new snapshot arrives.
    index: Option<(Arc<MonitoringSnapshot>, PaletteIndex)>,
    items: Vec<PaletteItem>,
    /// Its first child is the scroll bar, before the options.
    scroll: ScrollHandle,
}

/// Opens the command palette.
pub fn open(window: &mut Window, cx: &mut App) {
    layers::dialog(window, cx, |layer, window, cx| {
        cx.new(|cx| {
            let query = cx.new(|cx| {
                InputState::new(window, cx).placeholder("Search or run a command…").clean_on_escape()
            });
            query.update(cx, |query, cx| query.focus(window, cx));
            cx.observe(&store_entity(cx), |this: &mut Palette, _, cx| this.refresh(cx)).detach();
            cx.subscribe_in(&query, window, |this, _, event, window, cx| match event {
                InputEvent::Change => {
                    this.active = None;
                    this.refresh(cx);
                    this.scroll.scroll_to_item(0);
                }
                InputEvent::PressEnter { .. } => this.key("Enter", window, cx),
                _ => {}
            })
            .detach();
            let scroll = ScrollHandle::new();
            let mut palette = Palette { layer, query, active: None, index: None, items: Vec::new(), scroll };
            palette.refresh(cx);
            palette
        })
    });
}

impl Palette {
    fn refresh(&mut self, cx: &mut Context<Self>) {
        let store = store(cx);
        let snapshot = store.snapshot.clone();
        self.index = match (self.index.take(), snapshot) {
            (Some(index), Some(snapshot)) if Arc::ptr_eq(&index.0, &snapshot) => Some(index),
            (_, snapshot) => snapshot.map(|snapshot| {
                let index = PaletteIndex::new(&snapshot);
                (snapshot, index)
            }),
        };
        let workspace = self.index.as_ref().map(|(snapshot, index)| (&**snapshot, index));
        let query = self.query.read(cx).value();
        self.items = palette_items(workspace, &query, store.connected(), true, &prefs(cx).themes());
        cx.notify();
    }
    fn key(&mut self, key: &str, window: &mut Window, cx: &mut Context<Self>) {
        let active = active_index(&self.items, self.active.as_deref());
        match palette_key(key, false, active, self.items.len(), false) {
            Some(PaletteKey::Active(index)) => {
                self.active = Some(self.items[index].id.clone());
                self.scroll.scroll_to_item(index + 1);
                cx.notify();
            }
            Some(PaletteKey::Choose(index)) => self.choose(index, window, cx),
            None => {}
        }
    }
    fn choose(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let action = self.items[index].action.clone();
        layers::close(self.layer, cx);
        // After the palette has closed and returned focus, so a dialog an action opens returns it there.
        window
            .on_next_frame(move |window, _| window.on_next_frame(move |window, cx| run(action, window, cx)));
        window.refresh();
    }
}

fn run(action: PaletteAction, window: &mut Window, cx: &mut App) {
    match action {
        PaletteAction::Go { to, hash } => {
            let route = match to {
                "/" => Route::ATTENTION,
                "/pc" => Route::PC,
                "/projects" => Route::PROJECTS,
                "/service" => Route::Service,
                "/welcome" => Route::Welcome,
                _ => {
                    let path = SettingsPath::ALL.iter().find(|path| path.as_str() == to);
                    let path = *path.unwrap_or(&SettingsPath::General);
                    Route::Settings { path, target: hash, project: None, environment: None }
                }
            };
            nav::go(route, cx);
        }
        PaletteAction::Project { project_id, dependency_id } => {
            nav::go(Route::Projects { project: Some(project_id), dependency: dependency_id }, cx);
        }
        PaletteAction::Installation { installation_id } => {
            nav::go(Route::Pc { item: Some(installation_id) }, cx);
        }
        PaletteAction::ThemeMode { theme } => prefs::update(cx, |prefs| prefs.theme = theme),
        PaletteAction::ThemePalette { palette_id, .. } => {
            let dark = look(cx).dark;
            prefs::update(cx, |prefs| {
                let half = if dark { &mut prefs.halves.dark } else { &mut prefs.halves.light };
                *half = palette_id;
            });
        }
        PaletteAction::Scan { target, project_id } => {
            // The same notice as the Retry failed checks button.
            let notice = if target == ScanChoice::Failed {
                "Retry requested. Targets that are already scanning or have recovered are skipped."
            } else {
                "Scan requested. Results will appear as collection finishes."
            };
            request_scan(target.as_str(), project_id.as_deref(), notice, cx);
        }
        PaletteAction::Cancel { scan_id } => {
            let notice = "Scan cancelled. The previous evidence is kept.";
            Change::<Value>::new("/api/scans/cancel", json!({ "scanId": scan_id }), notice)
                .key(action::CANCEL_SCAN)
                .send(cx);
        }
        PaletteAction::Pause { paused } => set_paused(paused, cx),
        PaletteAction::AddProject => add_project::open(window, cx),
        PaletteAction::Export => export_dialog::open(ExportScope::All, window, cx),
    }
}

impl Render for Palette {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let selected = active_index(&self.items, self.active.as_deref());
        let bindings = &prefs(cx).bindings;
        let options = self.items.iter().enumerate().map(|(index, item)| {
            let shortcut =
                item.command.map(|command| format_shortcut(bindings.get(command), cfg!(target_os = "macos")));
            column()
                .id(SharedString::from(item.id.clone()))
                .role(Role::ListBoxOption)
                .aria_label(item.label.clone())
                .aria_selected(index == selected)
                .flex_none()
                .gap(px(3.))
                .px(px(10.))
                .py(px(8.))
                .rounded(px(8.))
                .border_1()
                .border_color(gpui::transparent_black())
                .when(index == selected, |this| this.bg(look.card).border_color(look.border))
                .hover(move |style| style.bg(look.card).border_color(look.border))
                .cursor_pointer()
                .child(item.label.clone())
                .child(
                    row()
                        .gap(px(8.))
                        .child(
                            div()
                                .text_size(px(10.))
                                .line_height(relative(1.5))
                                .muted_text(&look)
                                .child(item.detail.clone()),
                        )
                        .children(shortcut.filter(|text| !text.is_empty()).map(|text| kbd(&look, text))),
                )
                .on_click(cx.listener(move |this, _, window, cx| this.choose(index, window, cx)))
        });
        let height = px(420.).min(window.viewport_size().height * 0.6);
        let count = self.items.len();
        let body = div()
            .capture_action(cx.listener(|this, _: &MoveDown, window, cx| {
                cx.stop_propagation();
                this.key("ArrowDown", window, cx);
            }))
            .capture_action(cx.listener(|this, _: &MoveUp, window, cx| {
                cx.stop_propagation();
                this.key("ArrowUp", window, cx);
            }))
            .child(
                Field::new(
                    &self.query,
                    "Search or run a command: pages, settings, projects, packages, and actions",
                )
                .search()
                .font(12. / look.scale),
            )
            .child(
                scroll_area("commands", &self.scroll)
                    .role(Role::ListBox)
                    .aria_label(format!("Commands: {}", results_notice(count)))
                    .mt(px(12.))
                    .max_h(height)
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .text_size(px(12.))
                    .line_height(relative(1.5))
                    .children(options),
            )
            .when(count == 0, |this| {
                this.child(
                    div()
                        .id("no-commands")
                        .role(Role::Status)
                        .mt(px(12.))
                        .text_size(look.font(12.))
                        .line_height(relative(1.7))
                        .muted_text(&look)
                        .child(results_notice(0)),
                )
            });
        DialogFrame::new(self.layer, "Command palette", body)
    }
}
