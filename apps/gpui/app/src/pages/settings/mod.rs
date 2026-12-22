//! Settings: one page for each section, which a search or a link can open at one of its rows.

mod appearance;
mod appearance_previews;
mod connections;
pub mod controls;
mod general;
mod keybindings;
mod notifications;
mod project;
mod project_dialogs;
mod scanning;
mod source_control;
mod theme_dialogs;

use gpui::{
    AnyElement, AppContext, Context, Entity, InteractiveElement, IntoElement, ParentElement, Render, Role,
    StatefulInteractiveElement, Styled, Window, div,
};
use serde_json::{Value, json};
use versionstead_core::{model::ApplicationSnapshot, settings::SettingsPath};

use super::Page;
use crate::{
    nav::Route,
    store::{Change, action, change_application, store, store_entity},
    theme::look,
    ui::{Button, LookExt, empty_state, px, row, title},
};

/// The section on screen. Each is its own view, so it keeps its dialogs and fields.
enum Section {
    Scanning(Entity<scanning::Section>),
    Notifications(Entity<notifications::Section>),
    Project(Entity<project::Section>),
    SourceControl(Entity<source_control::Section>),
    Connections(Entity<connections::Section>),
    General(Entity<general::Section>),
    Appearance(Entity<appearance::Section>),
    Keybindings(Entity<keybindings::Section>),
}
pub struct Settings {
    path: SettingsPath,
    section: Section,
}
/// What a link asked for: the section and the row in it.
fn wanted(route: &Route) -> (SettingsPath, Option<String>) {
    match route {
        Route::Settings { path, target, .. } => (*path, target.clone()),
        _ => (SettingsPath::General, None),
    }
}
impl Page for Settings {
    fn new(route: &Route, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let (path, target) = wanted(route);
        controls::mark(target, cx);
        cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
        let section = match path {
            SettingsPath::Scanning => {
                Section::Scanning(cx.new(|cx| scanning::Section::new(route, window, cx)))
            }
            SettingsPath::Notifications => {
                Section::Notifications(cx.new(|cx| notifications::Section::new(route, window, cx)))
            }
            SettingsPath::Project => Section::Project(cx.new(|cx| project::Section::new(route, window, cx))),
            SettingsPath::SourceControl => {
                Section::SourceControl(cx.new(|cx| source_control::Section::new(route, window, cx)))
            }
            SettingsPath::Connections => {
                Section::Connections(cx.new(|cx| connections::Section::new(route, window, cx)))
            }
            SettingsPath::General => Section::General(cx.new(|cx| general::Section::new(route, window, cx))),
            SettingsPath::Appearance => {
                Section::Appearance(cx.new(|cx| appearance::Section::new(route, window, cx)))
            }
            SettingsPath::Keybindings => {
                Section::Keybindings(cx.new(|cx| keybindings::Section::new(route, window, cx)))
            }
        };
        Self { path, section }
    }
    fn navigate(&mut self, route: &Route, window: &mut Window, cx: &mut Context<Self>) {
        controls::mark(wanted(route).1, cx);
        match &self.section {
            Section::Project(section) => section.update(cx, |this, cx| this.navigate(route, window, cx)),
            Section::Appearance(section) => section.update(cx, |this, cx| this.navigate(route, window, cx)),
            _ => {}
        }
        cx.notify();
    }
}
impl Render for Settings {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let section = self.path.section();
        // Appearance and Keybindings live in this device's own file, so they need no coordinator.
        let device_only = matches!(self.path, SettingsPath::Appearance | SettingsPath::Keybindings);
        let body: AnyElement = if !device_only && store(cx).application.is_none() {
            let text = "Connect to your local coordinator to read its preferences.";
            empty_state(&look, "Loading settings", text, Vec::new()).into_any_element()
        } else {
            match &self.section {
                Section::Scanning(section) => section.clone().into_any_element(),
                Section::Notifications(section) => section.clone().into_any_element(),
                Section::Project(section) => section.clone().into_any_element(),
                Section::SourceControl(section) => section.clone().into_any_element(),
                Section::Connections(section) => section.clone().into_any_element(),
                Section::General(section) => section.clone().into_any_element(),
                Section::Appearance(section) => section.clone().into_any_element(),
                Section::Keybindings(section) => section.clone().into_any_element(),
            }
        };
        let error = store(cx).application_error.clone().filter(|_| !device_only);
        let banner = error.map(|error| {
            row()
                .id("settings-error")
                .mt(px(8.))
                .role(Role::Alert)
                .aria_label(error.clone())
                .flex_wrap()
                .justify_between()
                .gap_x(px(20.))
                .gap_y(px(8.))
                .px(px(25.))
                .py(px(10.))
                .border_b_1()
                .border_color(look.border)
                .bg(look.warning_soft)
                .text_color(look.warning)
                .small(&look)
                .child(div().min_w_0().child(error))
                .child(Button::new("retry").label("Retry").on_click(|_, cx| {
                    store_entity(cx).update(cx, |store, cx| store.refresh_application(cx));
                }))
        });
        let width = match self.path {
            SettingsPath::SourceControl | SettingsPath::Appearance => 850.,
            SettingsPath::Connections => 1008.,
            _ => 1000.,
        };
        div()
            .w_full()
            .max_w(px(width))
            .mx_auto()
            .font_size(&look, 13.)
            .child(
                title(&look, section.label)
                    .id("page-title")
                    .role(Role::Heading)
                    .aria_label(section.label)
                    .aria_level(1),
            )
            .child(div().mt(px(4.)).muted_text(&look).child(section.description))
            .children(banner)
            .child(body)
    }
}

/// Whether a control must wait: its own change is on its way, or nothing would receive one.
fn unavailable(key: &str, cx: &gpui::App) -> bool {
    !store(cx).connected() || store(cx).is_pending(key)
}
/// Saves one of the coordinator's settings.
fn save_setting(field: &'static str, value: Value, cx: &mut gpui::App) {
    Change::<Value>::new("/api/settings", json!({ field: value }), "Monitoring preferences saved.")
        .method("PATCH")
        .key(action::setting(field))
        .send(cx);
}
/// Saves one of the application's preferences.
fn save_preference(field: &'static str, value: bool, message: &'static str, cx: &mut gpui::App) {
    let change = Change::<ApplicationSnapshot>::new("preferences", json!({ field: value }), message);
    change_application(change.method("PATCH").key(action::preference(field)), cx);
}
