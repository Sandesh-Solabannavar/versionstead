//! The window's frame: titlebar, sidebar, banners and the page, with the workspace's shortcuts.

use std::{cell::RefCell, time::Duration};

use gpui::{
    AnyElement, App, AppContext, Bounds, Context, Div, Entity, FocusHandle, Focusable, Global,
    InteractiveElement, IntoElement, KeyDownEvent, Keystroke, Modifiers, ModifiersChangedEvent, MouseButton,
    MouseDownEvent, MouseMoveEvent, MouseUpEvent, ParentElement, Pixels, Render, Role, ScrollHandle,
    SharedString, Stateful, StatefulInteractiveElement, Styled, Subscription, Window, div, point,
    prelude::FluentBuilder, relative, size,
};
use gpui_component::{
    FocusTrapElement,
    input::{InputEvent, InputState},
};
use serde_json::{Value, json};
use versionstead_core::{
    appearance::{self, Appearance, Theme},
    computers::{ConnectionTone, LatestEvidence, computer_status, latest_evidence},
    keys::{Bindings, Command, KeyPress, has_command_modifier, key_chord},
    model::{AppUpdateStatus, RuntimeHost},
    settings::{SETTINGS_SECTIONS, SettingItem, SettingsPath, search_settings},
    text::{now_ms, plural},
    view::{AttentionFilter, attention_groups, boot_host_badge, platform_label, restart_advice},
};

use crate::{
    desktop, layers,
    nav::{self, Route},
    pages::{self, OpenPage},
    prefs::{self, SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN, prefs},
    store::{Change, Connection, action, store, store_entity},
    toast::{self, Toast},
    ui::*,
};

/// The build this interface expects from a coordinator.
const FEATURES: &str = "settings-repositories-connections-v10";
const COLLECTOR: &str = "npm-bun-global-v1";
/// The width up to which the page needs the room more than the sidebar does.
const SIDEBAR_BESIDE: f32 = 900.;

/// What the look depends on beyond the preferences.
struct Surroundings {
    system_dark: bool,
    zoom_level: f32,
}
impl Global for Surroundings {}
struct ContentScroll(ScrollHandle);
impl Global for ContentScroll {}

/// The scroll position of the page; a page moves it to a row it was asked to show.
pub fn content_scroll(cx: &App) -> ScrollHandle {
    cx.global::<ContentScroll>().0.clone()
}
/// Scrolls the page just far enough to show what was last drawn at `bounds`.
pub fn reveal(bounds: Bounds<Pixels>, cx: &App) {
    let scroll = content_scroll(cx);
    let (shown, offset) = (scroll.bounds(), scroll.offset());
    let below = (bounds.bottom() - shown.bottom()).max(Pixels::ZERO);
    let above = (shown.top() - bounds.top()).max(Pixels::ZERO);
    scroll.set_offset(point(offset.x, offset.y - below + above));
}
pub fn init(cx: &mut App) {
    cx.set_global(Surroundings { system_dark: true, zoom_level: 0. });
    cx.set_global(ContentScroll(ScrollHandle::new()));
}
/// Puts the preferences, the system's light or dark setting and the zoom in force.
pub fn apply_look(cx: &mut App) {
    let around = cx.global::<Surroundings>();
    // Chromium's zoom levels: each is a factor of 1.2.
    crate::theme::apply(around.system_dark, 1.2_f32.powf(around.zoom_level), cx);
}
pub fn set_system_dark(dark: bool, cx: &mut App) {
    if cx.global::<Surroundings>().system_dark != dark {
        cx.global_mut::<Surroundings>().system_dark = dark;
        apply_look(cx);
    }
}
/// Zooms by half a level, or back to none.
pub fn zoom(step: Option<f32>, cx: &mut App) {
    let around = cx.global_mut::<Surroundings>();
    around.zoom_level = step.map_or(0., |step| (around.zoom_level + step).clamp(-5., 5.));
    apply_look(cx);
}

/// The chord a key press is, as shortcuts are stored.
pub fn chord(key: &Keystroke) -> Option<String> {
    let name = match key.key.as_str() {
        "up" => "ArrowUp",
        "down" => "ArrowDown",
        "left" => "ArrowLeft",
        "right" => "ArrowRight",
        "space" => " ",
        key => key,
    };
    let held = key.modifiers;
    let press = KeyPress {
        key: name,
        code: "",
        ctrl_key: held.control,
        meta_key: held.platform,
        alt_key: held.alt,
        shift_key: held.shift,
    };
    key_chord(press, cfg!(target_os = "macos"))
}
/// Whether a text field has focus, so plain keys are typing.
pub fn typing(window: &Window) -> bool {
    window.context_stack().iter().any(|context| context.contains("Input"))
}
/// Requests a scan of `target`, as every scan button and shortcut does.
pub fn request_scan(target: &'static str, project: Option<&str>, notice: &'static str, cx: &mut App) {
    let key = action::scan(target, project);
    if store(cx).is_pending(&key) {
        return;
    }
    let mut body = json!({ "target": target });
    if let Some(project) = project {
        body["projectId"] = json!(project);
    }
    Change::<Value>::new("/api/scans", body, notice).key(key).send(cx);
}
pub fn set_paused(paused: bool, cx: &mut App) {
    let key = action::setting("paused");
    if store(cx).is_pending(&key) {
        return;
    }
    let notice = if paused { "Scheduled scans paused." } else { "Scheduled scans resumed." };
    Change::<Value>::new("/api/settings", json!({ "paused": paused }), notice)
        .method("PATCH")
        .key(key)
        .send(cx);
}

fn section_icon(path: SettingsPath) -> &'static str {
    match path {
        SettingsPath::Scanning => "timer",
        SettingsPath::Notifications => "bell",
        SettingsPath::Project => "folder-cog",
        SettingsPath::SourceControl => "git-branch",
        SettingsPath::Connections => "link-2",
        SettingsPath::General => "settings-2",
        SettingsPath::Appearance => "palette",
        SettingsPath::Keybindings => "keyboard",
    }
}
fn page_title(route: &Route) -> &'static str {
    match route {
        Route::Attention { .. } => "Needs attention",
        Route::Pc { .. } => "This PC",
        Route::Projects { .. } => "Projects",
        Route::Service => "Background service",
        Route::Welcome => "Welcome",
        Route::Computer(_) => "Connected PC",
        Route::Settings { path, .. } => path.section().label,
    }
}

pub struct Shell {
    route: Route,
    visits: u64,
    page: OpenPage,
    titlebar: FocusHandle,
    toggle: FocusHandle,
    sidebar: FocusHandle,
    /// In a narrow window the sidebar is open over the page. The saved choice is for wide windows.
    sidebar_over: bool,
    sidebar_scroll: ScrollHandle,
    content: FocusHandle,
    /// The control that last had focus in the titlebar, the sidebar and the page, for F6.
    last_focus: [Option<FocusHandle>; 3],
    last_area: Option<usize>,
    /// The sidebar edge is being dragged: where it began, and how wide the sidebar was.
    resizing: Option<(Pixels, f32)>,
    drag_width: Option<f32>,
    /// The titlebar is held; moving the pointer moves the window.
    moving: bool,
    settings_search: Entity<InputState>,
    settings_selected: usize,
    token: Entity<InputState>,
    token_error: Option<SharedString>,
    /// The connection banner was dismissed; that lasts until the connection is next lost.
    dismissed_connection: bool,
    /// The start time of the coordinator whose older-build banner was dismissed.
    dismissed_build: Option<String>,
    /// By the store's version and the minute: evidence also becomes stale with time.
    attention: RefCell<Memo<(u64, i64), usize>>,
    alt_tap: bool,
    modifiers_held: bool,
    _subscriptions: Vec<Subscription>,
}
impl Shell {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let route = nav::route(cx);
        let page = pages::open(&route, window, cx);
        window.set_window_title(&format!("{} · Versionstead", page_title(&route)));
        let settings_search = cx.new(|cx| InputState::new(window, cx).placeholder("Search settings…"));
        let token = cx.new(|cx| InputState::new(window, cx).placeholder("Local access code").masked(true));
        let content = layers::layers(cx).read(cx).content.clone();
        window.focus(&content, cx);
        let subscriptions = vec![
            cx.observe_in(&nav::nav_entity(cx), window, Self::navigated),
            cx.observe(&store_entity(cx), |this, store, cx| {
                if store.read(cx).connection != Connection::Disconnected {
                    this.dismissed_connection = false;
                }
                cx.notify();
            }),
            cx.observe(&layers::layers(cx), |_, _, cx| cx.notify()),
            cx.observe(&toast::toasts(cx), |_, _, cx| cx.notify()),
            cx.subscribe_in(&settings_search, window, |this, _, event, _, cx| {
                if matches!(event, InputEvent::Change) {
                    this.settings_selected = 0;
                }
                cx.notify();
            }),
            cx.subscribe_in(&token, window, |this, _, event, _, cx| match event {
                InputEvent::PressEnter { .. } => this.authenticate(cx),
                _ => cx.notify(),
            }),
            // Read when the window crosses the width, so a sidebar over the page never outlives it.
            cx.observe_window_bounds(window, |this, window, _| {
                this.sidebar_over &= narrow(window, SIDEBAR_BESIDE);
            }),
            cx.observe_window_appearance(window, |_, window, cx| {
                set_system_dark(crate::theme::is_dark(window.appearance()), cx);
            }),
            // What had focus is gone, such as a pressed "Show more". Without focus no shortcut would work.
            cx.on_focus_lost(window, |this, window, cx| window.focus(&this.content, cx)),
        ];
        // Relative times read right without anything else redrawing the window.
        cx.spawn_in(window, async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(30)).await;
                if this.update(cx, |_, cx| cx.notify()).is_err() {
                    break;
                }
            }
        })
        .detach();
        Self {
            route,
            visits: 0,
            page,
            titlebar: cx.focus_handle(),
            toggle: cx.focus_handle(),
            sidebar: cx.focus_handle(),
            sidebar_over: false,
            sidebar_scroll: ScrollHandle::new(),
            content,
            last_focus: [None, None, None],
            last_area: None,
            resizing: None,
            drag_width: None,
            moving: false,
            settings_search,
            settings_selected: 0,
            token,
            token_error: None,
            dismissed_connection: false,
            dismissed_build: None,
            attention: RefCell::default(),
            alt_tap: false,
            modifiers_held: false,
            _subscriptions: subscriptions,
        }
    }

    fn navigated(&mut self, nav: Entity<nav::Nav>, window: &mut Window, cx: &mut Context<Self>) {
        let (route, visits) = (nav.read(cx).route.clone(), nav.read(cx).visits);
        if visits == self.visits {
            return;
        }
        self.visits = visits;
        self.cover(false, window, cx);
        if route.same_page(&self.route) {
            (self.page.navigate.clone())(&route, window, cx);
        } else {
            layers::close_all(cx);
            self.page = pages::open(&route, window, cx);
            content_scroll(cx).set_offset(gpui::Point::default());
            // A link to one setting focuses that setting itself.
            if !matches!(route, Route::Settings { target: Some(_), .. }) {
                window.focus(&self.content, cx);
            }
        }
        window.set_window_title(&format!("{} · Versionstead", page_title(&route)));
        self.route = route;
        cx.notify();
    }

    fn sidebar_shown(&self, window: &Window, cx: &App) -> bool {
        if narrow(window, SIDEBAR_BESIDE) { self.sidebar_over } else { !prefs(cx).sidebar_collapsed }
    }
    /// Opens or closes the sidebar over a narrow window's page. One that hides hands its focus on.
    fn cover(&mut self, open: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.sidebar_over != open {
            self.sidebar_over = open;
            if !open && self.sidebar.contains_focused(window, cx) {
                window.focus(&self.toggle, cx);
            }
            cx.notify();
        }
    }
    fn show_sidebar(&mut self, shown: bool, window: &mut Window, cx: &mut Context<Self>) {
        if narrow(window, SIDEBAR_BESIDE) {
            self.cover(shown, window, cx);
        } else {
            prefs::update(cx, |prefs| prefs.sidebar_collapsed = !shown);
        }
    }

    fn authenticate(&mut self, cx: &mut Context<Self>) {
        let token = self.token.read(cx).value().trim().to_owned();
        let Some(address) = store(cx).client.as_ref().map(|client| client.address) else { return };
        if token.is_empty() {
            return;
        }
        self.token_error = None;
        let client = crate::client::Client { address, token };
        let probe = client.clone();
        let work = crate::client::blocking(move || {
            probe.send("GET", "/api/monitoring/progress", None, None, Duration::from_secs(10)).map(|_| ())
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                match result {
                    Some(Ok(())) => {
                        store_entity(cx).update(cx, |store, cx| store.connect(Some(client), None, cx));
                        let done = Toast::success("Connected to your local coordinator.");
                        toast::add(done.id("action-feedback"), cx);
                    }
                    Some(Err(error)) => this.token_error = Some(error.message.into()),
                    None => {}
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// F6 and Shift+F6: focus moves to the next of the titlebar, the sidebar and the page, and there to
    /// what had focus before.
    fn cycle(&mut self, back: bool, window: &mut Window, cx: &mut Context<Self>) {
        let areas = [&self.titlebar, &self.sidebar, &self.content];
        let shown = |area: usize| match area {
            1 => self.sidebar_shown(window, cx),
            2 => !self.sidebar_over,
            _ => true,
        };
        let current = areas.iter().position(|area| area.contains_focused(window, cx)).or(self.last_area);
        let step = if back { 2 } else { 1 };
        let mut next = current.map_or(if back { 2 } else { 0 }, |area| (area + step) % 3);
        if !shown(next) {
            next = (next + step) % 3;
        }
        self.last_area = Some(next);
        let area = areas[next].clone();
        match self.last_focus[next].clone().filter(|handle| area.contains(handle, window)) {
            Some(handle) => window.focus(&handle, cx),
            None => {
                window.focus(&area, cx);
                if next < 2 {
                    window.focus_next(cx);
                }
            }
        }
        cx.notify();
    }
    fn remember_focus(&mut self, window: &Window, cx: &App) {
        let areas = [&self.titlebar, &self.sidebar, &self.content];
        let found = areas.iter().position(|area| area.contains_focused(window, cx));
        if let (Some(area), Some(focused)) = (found, window.focused(cx))
            && focused != *areas[area]
        {
            self.last_focus[area] = Some(focused);
            self.last_area = Some(area);
        }
    }

    fn key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let held = event.keystroke.modifiers;
        if held.control && !held.alt && !held.platform {
            let step = match event.keystroke.key.as_str() {
                "=" | "+" | "add" => Some(Some(0.5)),
                "-" | "_" | "subtract" => Some(Some(-0.5)),
                "0" => Some(None),
                _ => None,
            };
            if let Some(step) = step {
                cx.stop_propagation();
                return zoom(step, cx);
            }
            match event.keystroke.key.as_str() {
                "w" => return window.remove_window(),
                "m" => return window.minimize_window(),
                "q" => return cx.quit(),
                _ => {}
            }
        }
        if event.keystroke.key == "f11" && !held.modified() {
            return window.toggle_fullscreen();
        }
        if event.is_held || layers::any_open(cx) {
            return;
        }
        if event.keystroke.key == "escape" && !held.modified() {
            // The settings search keeps Escape only while there is something in it to clear.
            let search = self.settings_search.read(cx).focus_handle(cx).is_focused(window);
            if typing(window) && !search {
                return;
            }
            if self.sidebar_over {
                self.cover(false, window, cx);
            } else if self.route.is_settings() {
                nav::back_to_workspace(cx);
            }
            return;
        }
        if event.keystroke.key == "f6" && !held.control && !held.alt && !held.platform {
            if toast::toasts(cx).read(cx).is_empty() {
                self.cycle(held.shift, window, cx);
                cx.stop_propagation();
            }
            return;
        }
        let bindings = &prefs(cx).bindings;
        let Some(command) = chord(&event.keystroke).and_then(|chord| bindings.command(&chord)) else {
            return;
        };
        // Typing fields keep their keys, except the palette's shortcut when it holds Ctrl or Alt.
        let palette = command == Command::Palette && has_command_modifier(bindings.get(Command::Palette));
        if typing(window) && !palette {
            return;
        }
        cx.stop_propagation();
        match command {
            Command::Palette => pages::palette::open(window, cx),
            Command::Settings => nav::go(Route::settings(SettingsPath::General), cx),
            Command::Attention => nav::go(Route::ATTENTION, cx),
            Command::Pc => nav::go(Route::PC, cx),
            Command::Projects => nav::go(Route::PROJECTS, cx),
            Command::Service => nav::go(Route::Service, cx),
            Command::Search => {
                let field = if self.route.is_settings() {
                    Some(self.settings_search.clone())
                } else {
                    (self.page.search)(cx)
                };
                if let Some(field) = field {
                    if self.route.is_settings() && !self.sidebar_shown(window, cx) {
                        self.show_sidebar(true, window, cx);
                    }
                    field.update(cx, |field, cx| field.focus(window, cx));
                }
            }
            Command::Undo => toast::undo_last(cx),
            Command::Back => nav::step(false, cx),
            Command::Forward => nav::step(true, cx),
            Command::Refresh => store_entity(cx).update(cx, |store, cx| {
                store.refresh(cx);
                store.refresh_application(cx);
            }),
            Command::Scan if store(cx).connected() => {
                request_scan("all", None, "Read-only scans requested.", cx);
            }
            Command::Pause if store(cx).connected() => {
                if let Some(paused) = store(cx).snapshot.as_ref().map(|snapshot| snapshot.settings.paused) {
                    set_paused(!paused, cx);
                }
            }
            Command::Scan | Command::Pause => {}
        }
    }

    /// Alt pressed and let go alone opens the menu a menu bar would hold.
    fn modifiers(&mut self, event: &ModifiersChangedEvent, window: &mut Window, cx: &mut Context<Self>) {
        let held = event.modifiers;
        if held == Modifiers::alt() && !self.modifiers_held {
            self.alt_tap = true;
        } else if held.number_of_modifiers() > 0 {
            self.alt_tap = false;
        } else if std::mem::take(&mut self.alt_tap) && !layers::any_open(cx) {
            open_menu(
                menu_bar(window, cx),
                Bounds::new(point(px(12.), px(40.)), size(px(0.), px(0.))),
                false,
                window,
                cx,
            );
        }
        self.modifiers_held = held.number_of_modifiers() > 0;
    }

    /// The targets behind the sidebar's count. A paired PC whose evidence is missing counts as one.
    fn attention_count(&self, cx: &App) -> usize {
        let store = store(cx);
        let now = now_ms();
        *self.attention.borrow_mut().get((store.version, now / 60_000), || {
            let groups = |snapshot| attention_groups(snapshot, AttentionFilter::All, "", Some(now)).len();
            let own = store.snapshot.as_deref().map_or(0, groups);
            let computers = store.application.iter().flat_map(|application| &application.computers);
            let theirs = computers.map(|computer| {
                let held = store.computer_evidence.get(&computer.id);
                let unreadable = store.unreadable_evidence.get(&computer.id).map(String::as_str);
                let latest = latest_evidence(computer, held.map(|held| held.digest.as_str()), unreadable);
                let missing = computer.error.is_some() || held.is_none() || latest == LatestEvidence::Failed;
                held.map_or(0, |held| groups(&held.snapshot)).max(usize::from(missing))
            });
            own + theirs.sum::<usize>()
        })
    }

    fn render_titlebar(&self, look: &Look, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        let collapsed = !self.sidebar_shown(window, cx);
        let store = store(cx);
        let settings = self.route.is_settings();
        let (status, online) = match store.connection {
            Connection::Connected => ("Connected", true),
            Connection::Connecting => ("Connecting", false),
            Connection::Unauthorized => ("Access code required", false),
            Connection::Disconnected => ("Disconnected", false),
        };
        let general = matches!(self.route, Route::Settings { path: SettingsPath::General, .. });
        row()
            .id("titlebar")
            .track_focus(&self.titlebar)
            .flex_none()
            .h(px(layers::TITLEBAR))
            .justify_between()
            .gap(px(12.))
            .px(px(12.))
            .border_b_1()
            .border_color(look.border)
            .bg(look.card)
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, event: &MouseDownEvent, window, _| {
                    if event.click_count == 2 {
                        window.zoom_window();
                    } else {
                        this.moving = true;
                    }
                }),
            )
            .on_mouse_up(MouseButton::Left, cx.listener(|this, _, _, _| this.moving = false))
            .on_mouse_move(cx.listener(|this, _, window, _| {
                if std::mem::take(&mut this.moving) {
                    window.start_window_move();
                }
            }))
            .child(
                row()
                    .flex_1()
                    .min_w_0()
                    .gap(px(10.))
                    .child(app_logo(look, 24.))
                    .child(
                        Button::new("toggle-sidebar")
                            .ghost()
                            .small()
                            .w(px(32.))
                            .icon("panel-left")
                            .aria_label(if collapsed { "Show sidebar" } else { "Hide sidebar" })
                            .expanded(!collapsed)
                            .track_focus(&self.toggle)
                            .on_press(cx.listener(move |this, _, window, cx| {
                                this.show_sidebar(collapsed, window, cx);
                            })),
                    )
                    .child(
                        row()
                            .min_w_0()
                            .gap(px(9.))
                            .font_size(look, 12.)
                            .child(if settings {
                                div().muted_text(look).child("Settings").into_any_element()
                            } else {
                                spaced("Versionstead", -0.4)
                                    .id("home")
                                    .role(Role::Link)
                                    .aria_label("Versionstead home")
                                    .strong()
                                    .muted_text(look)
                                    .cursor_pointer()
                                    .on_click(|_, _, cx| nav::go(Route::ATTENTION, cx))
                                    .into_any_element()
                            })
                            .child(div().muted_text(look).child("/"))
                            .child(div().strong().truncate().child(page_title(&self.route))),
                    ),
            )
            .child(
                row()
                    .flex_none()
                    .gap(px(10.))
                    .when(general, |this| this.child(restore_defaults(cx)))
                    .child(
                        row()
                            .gap(px(7.))
                            .font_size(look, 10.)
                            .muted_text(look)
                            .child(status_dot(if online { look.primary } else { look.muted_foreground }))
                            .child(div().id("connection").role(Role::Status).aria_label(status).child(status))
                            .child(
                                Button::new("refresh")
                                    .ghost()
                                    .icon("refresh-cw")
                                    .aria_label("Refresh coordinator state")
                                    .disabled(store.refreshing)
                                    .on_click(|_, cx| {
                                        store_entity(cx).update(cx, |store, cx| store.refresh(cx))
                                    }),
                            ),
                    )
                    .children(window_buttons(look, window)),
            )
    }

    fn render_sidebar(&self, look: &Look, width: f32, small: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let store = store(cx);
        let settings = self.route.is_settings();
        let connected = store.connected();
        let snapshot = store.snapshot.clone();
        let host = snapshot.as_ref().map(|snapshot| snapshot.runtime.host);
        let service = match &snapshot {
            _ if !connected => "Service health unknown".to_owned(),
            Some(snapshot) if snapshot.settings.paused => "Coordinator running · scans paused".into(),
            Some(snapshot) if host == Some(RuntimeHost::BootTask) => {
                format!("{} connected", boot_host_badge(&snapshot.runtime.platform))
            }
            _ => "Session coordinator running".into(),
        };
        let inner = if settings {
            self.render_settings_navigation(look, cx)
        } else {
            self.render_navigation(look, cx)
        };
        div()
            .id("sidebar")
            // Over the page its focus trap tracks the handle.
            .when(!self.sidebar_over, |this| this.track_focus(&self.sidebar))
            .role(Role::Complementary)
            .relative()
            .flex_none()
            .w(px(width))
            .flex()
            .flex_col()
            .min_h_0()
            .bg(look.sidebar)
            .border_r_1()
            .border_color(look.border)
            .child(
                scrolls(div().id("sidebar-inner"), &self.sidebar_scroll)
                    .flex_1()
                    .min_h_0()
                    .px(px(12.))
                    .pt(px(if settings { 12. } else { 20. }))
                    .pb(px(20.))
                    .child(inner),
            )
            .child(
                div()
                    .flex_none()
                    .px(px(19.))
                    .py(px(14.))
                    .border_t_1()
                    .border_color(look.border)
                    .child(
                        row()
                            .id("service")
                            .role(Role::Link)
                            .aria_label(service.clone())
                            .gap(px(8.))
                            .mb(px(14.))
                            .small(look)
                            .rounded(px(2.))
                            .focusable()
                            .tab_index(0)
                            .cursor_pointer()
                            .focus_visible(|style| style.ring(look))
                            .child(status_dot(if connected { look.primary } else { look.muted_foreground }))
                            .child(div().min_w_0().child(service))
                            .on_click(|_, _, cx| nav::go(Route::Service, cx)),
                    )
                    .child(utility_controls(look, small, cx))
                    .child(
                        row()
                            .justify_between()
                            .mt(px(14.))
                            .font_size(look, 10.)
                            .muted_text(look)
                            .child("Versionstead")
                            .child("Local workspace"),
                    ),
            )
            .when(!self.sidebar_over, |this| this.child(self.render_resizer(look, width, cx)))
    }

    fn render_resizer(&self, look: &Look, width: f32, cx: &mut Context<Self>) -> impl IntoElement {
        let line = div().absolute().top_0().bottom_0().left(px(3.)).w(px(2.));
        let accent = look.primary;
        div()
            .id("sidebar-resizer")
            .group("sidebar-resizer")
            .role(Role::Splitter)
            .aria_label("Resize sidebar")
            .absolute()
            .top_0()
            .bottom_0()
            .right(px(-5.))
            .w(px(9.))
            .cursor_col_resize()
            .focusable()
            .tab_index(0)
            .child(
                line.when(self.resizing.is_some(), |this| this.bg(accent))
                    .group_hover("sidebar-resizer", move |style| style.bg(accent)),
            )
            .focus_visible(move |style| style.bg(accent.opacity(0.5)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, event: &MouseDownEvent, _, cx| {
                    if event.click_count == 2 {
                        this.resizing = None;
                        prefs::update(cx, |prefs| prefs.sidebar_width = SIDEBAR_DEFAULT);
                    } else {
                        this.resizing = Some((event.position.x, width));
                    }
                    cx.notify();
                }),
            )
            .on_key_down(move |event, _, cx| {
                let step = if event.keystroke.modifiers.shift { 48. } else { 16. };
                let next = match event.keystroke.key.as_str() {
                    "left" => width - step,
                    "right" => width + step,
                    "home" => SIDEBAR_MIN,
                    "end" => SIDEBAR_MAX,
                    _ => return,
                };
                cx.stop_propagation();
                prefs::update(cx, |prefs| prefs.sidebar_width = prefs::clamp_sidebar(next));
            })
    }

    fn render_navigation(&self, look: &Look, cx: &mut Context<Self>) -> Div {
        let store = store(cx);
        let snapshot = store.snapshot.as_deref();
        let count = snapshot.map(|_| self.attention_count(cx));
        let device = snapshot.map_or("This PC".to_owned(), |snapshot| snapshot.device.label.clone());
        let platform = snapshot.map_or("Local computer".to_owned(), |snapshot| {
            platform_label(&snapshot.device.platform).to_owned()
        });
        let here = |route: &Route| std::mem::discriminant(route) == std::mem::discriminant(&self.route);
        let link = |id: &'static str, icon, label: &'static str, route: Route| {
            nav_link(look, id, icon, label, here(&route), route)
        };
        let number = |count: usize| {
            div()
                .ml_auto()
                .min_w(px(19.))
                .px(px(4.))
                .rounded(px(4.))
                .bg(look.card)
                .muted_text(look)
                .text_center()
                .font_size(look, 10.)
                .child(count.to_string())
        };
        let computers = store.application.as_ref().map(|application| application.computers.clone());
        let computers = computers.filter(|computers| !computers.is_empty()).map(|computers| {
            let links = computers.into_iter().map(|computer| {
                let status = computer_status(&computer);
                let route = Route::Computer(computer.id.clone());
                let active = self.route == route;
                let id = SharedString::from(format!("computer-{}", computer.id));
                nav_link(look, id, "monitor", computer.label, active, route).when(
                    status.tone != ConnectionTone::Connected,
                    |this| {
                        let warning = status.tone == ConnectionTone::Warning;
                        this.child(
                            div()
                                .flex_none()
                                .ml_auto()
                                .font_size(look, 10.)
                                .text_color(if warning { look.warning } else { look.muted_foreground })
                                .child(status.label),
                        )
                    },
                )
            });
            div()
                .mt(px(20.))
                .child(nav_heading(look, "Connected PCs"))
                .child(column().gap(px(4.)).children(links))
        });
        div()
            .child(
                row()
                    .gap(px(9.))
                    .px(px(8.))
                    .pb(px(23.))
                    .muted_text(look)
                    .child(Glyph::new("monitor").size(18.))
                    .child(
                        div()
                            .min_w_0()
                            .child(
                                div()
                                    .mb(px(2.))
                                    .font_size(look, 12.)
                                    .strong()
                                    .text_color(look.foreground)
                                    .child(device),
                            )
                            .child(div().small(look).child(platform)),
                    ),
            )
            .child(nav_heading(look, "Workspace"))
            .child(
                column()
                    .gap(px(4.))
                    .child(
                        link("nav-attention", "circle-alert", "Needs attention", Route::ATTENTION).when_some(
                            count,
                            |this, count| {
                                let need = if count == 1 { "needs" } else { "need" };
                                this.aria_label(format!(
                                    "Needs attention, {} {need} attention",
                                    plural(count, "target")
                                ))
                                .child(number(count))
                            },
                        ),
                    )
                    .child(link("nav-pc", "monitor", "This PC", Route::PC))
                    .child(
                        link("nav-projects", "folder", "Projects", Route::PROJECTS)
                            .children(snapshot.map(|snapshot| number(snapshot.projects.len()))),
                    )
                    .child(link("nav-service", "timer", "Background service", Route::Service)),
            )
            .children(computers)
            .child(
                div()
                    .mt(px(28.))
                    .mx(px(9.))
                    .text_size(look.font(11.))
                    .line_height(relative(1.65))
                    .muted_text(look)
                    .child("Scans collect evidence. You decide when to update your software."),
            )
    }

    fn choose_setting(&mut self, item: &SettingItem, window: &mut Window, cx: &mut Context<Self>) {
        self.settings_search.update(cx, |field, cx| field.set_value("", window, cx));
        let target = item.target.clone();
        nav::go(Route::Settings { path: item.path, target, project: None, environment: None }, cx);
    }
    fn render_settings_navigation(&self, look: &Look, cx: &mut Context<Self>) -> Div {
        let query = self.settings_search.read(cx).value().to_string();
        let found = search_settings(&query, true);
        let selected = self.settings_selected.min(found.len().saturating_sub(1));
        let hint = query.is_empty() && prefs(cx).bindings.get(Command::Search) == "/";
        let list = if query.trim().is_empty() {
            let mut groups: Vec<&str> = SETTINGS_SECTIONS.iter().map(|section| section.group).collect();
            groups.dedup();
            column().children(groups.into_iter().enumerate().map(|(index, group)| {
                let sections = SETTINGS_SECTIONS.iter().filter(move |section| section.group == group);
                div()
                    .when(index > 0, |this| this.mt(px(18.)))
                    .child(nav_heading(look, group).mb(px(4.)))
                    .child(column().gap(px(4.)).children(sections.map(|section| {
                        let active =
                            matches!(&self.route, Route::Settings { path, .. } if *path == section.path);
                        nav_link(
                            look,
                            section.label,
                            section_icon(section.path),
                            section.label,
                            active,
                            Route::settings(section.path),
                        )
                    })))
            }))
        } else if found.is_empty() {
            div().p(px(8.)).small(look).muted_text(look).child("No matching settings")
        } else {
            column().gap(px(4.)).children(found.iter().enumerate().map(|(index, item)| {
                let (item, look) = (item.clone(), *look);
                let page = item.path.section().label;
                column()
                    .id(("setting", index))
                    .role(Role::ListBoxOption)
                    .aria_label(item.label)
                    .aria_selected(index == selected)
                    .gap(px(3.))
                    .px(px(10.))
                    .py(px(8.))
                    .rounded(px(8.))
                    .border_1()
                    .border_color(gpui::transparent_black())
                    .when(index == selected, |this| this.bg(look.card).border_color(look.border))
                    .hover(move |style| style.bg(look.card).border_color(look.border))
                    .cursor_pointer()
                    .text_size(px(12.))
                    .line_height(relative(1.5))
                    .child(item.label)
                    .child(div().text_size(px(10.)).muted_text(&look).child(page))
                    .on_click(cx.listener(move |this, _, window, cx| this.choose_setting(&item, window, cx)))
            }))
        };
        column()
            .child(
                Button::new("settings-back")
                    .ghost()
                    .muted()
                    .icon("arrow-left")
                    .label("Back to workspace")
                    .px(px(8.))
                    .mb(px(12.))
                    .on_click(|_, cx| nav::back_to_workspace(cx))
                    .self_start(),
            )
            .child(
                div()
                    .mb(px(if query.trim().is_empty() { 14. } else { 12. }))
                    .capture_key_down(cx.listener(move |this, event: &KeyDownEvent, window, cx| {
                        let query = this.settings_search.read(cx).value().to_string();
                        let found = search_settings(&query, true);
                        let count = found.len();
                        match event.keystroke.key.as_str() {
                            "escape" if !query.is_empty() => {
                                this.settings_search.update(cx, |field, cx| field.set_value("", window, cx));
                            }
                            "down" if count > 0 => this.settings_selected = (selected + 1) % count,
                            "up" if count > 0 => this.settings_selected = (selected + count - 1) % count,
                            "enter" if count > 0 && !query.trim().is_empty() => {
                                this.choose_setting(&found[selected], window, cx);
                            }
                            _ => return,
                        }
                        cx.stop_propagation();
                        cx.notify();
                    }))
                    .child(
                        Field::new(&self.settings_search, "Search settings")
                            .search()
                            .font(12. / look.scale)
                            .when(hint, |this| {
                                this.trailing(
                                    div()
                                        .font_family(look.mono)
                                        .text_size(px(13.))
                                        .muted_text(look)
                                        .child("/"),
                                )
                            }),
                    ),
            )
            .child(list)
    }

    /// Banners are for the connection. A failed action is reported once, by the action itself.
    fn render_notice(&self, look: &Look, cx: &mut Context<Self>) -> Option<AnyElement> {
        let store = store(cx);
        let banner = |warning: bool| {
            row()
                .id("banner")
                .role(Role::Status)
                .flex_none()
                .flex_wrap()
                .justify_between()
                .gap_x(px(20.))
                .gap_y(px(8.))
                .px(px(25.))
                .py(px(10.))
                .border_b_1()
                .border_color(look.border)
                .small(look)
                .map(|this| {
                    if warning {
                        this.bg(look.warning_soft).text_color(look.warning)
                    } else {
                        this.bg(look.muted).muted_text(look)
                    }
                })
        };
        let words = |title: &'static str, text: String| {
            div()
                .min_w_0()
                .child(div().strong().font_weight(gpui::FontWeight::BOLD).child(title))
                .child(div().line_height(relative(1.6)).child(text))
        };
        match store.connection {
            Connection::Connecting => {
                Some(banner(false).child("Connecting to the local coordinator…").into_any_element())
            }
            Connection::Unauthorized => {
                let empty = self.token.read(cx).value().trim().is_empty();
                Some(
                    banner(true)
                        .child(
                            div().w_full().font_size(look, 13.).strong().child("Connect to your local coordinator"),
                        )
                        .child(div().line_height(relative(1.6)).child(
                            "Versionstead could not use this coordinator's access code. Run this command in the project folder to read it.",
                        ))
                        .child(div().w_full().max_w(px(448.)).child(CommandBlock::new(
                            "access",
                            "pnpm run access",
                            "Copy command that shows the access code",
                        )))
                        .child(
                            row()
                                .gap(px(8.))
                                .child(Field::new(&self.token, "Local access code").w(px(200.)))
                                .child(
                                    Button::new("authenticate")
                                        .primary()
                                        .label("Connect")
                                        .disabled(empty)
                                        .on_press(cx.listener(|this, _, _, cx| this.authenticate(cx))),
                                ),
                        )
                        .children(self.token_error.clone().map(|error| {
                            div().id("token-error").role(Role::Alert).text_color(look.destructive).child(error)
                        }))
                        .into_any_element(),
                )
            }
            Connection::Disconnected if !self.dismissed_connection => {
                let kept = if store.snapshot.is_some() {
                    "Last received evidence remains readable with its original scan times."
                } else {
                    "No saved evidence is available in this session."
                };
                let reason = store.connection_error.clone().unwrap_or_default();
                Some(
                    banner(true)
                        .child(words(
                            "Disconnected · background health unknown",
                            format!("{reason} {kept}").trim().to_owned(),
                        ))
                        .child(
                            row()
                                .flex_none()
                                .gap(px(8.))
                                .child(
                                    Button::new("retry")
                                        .label(if store.refreshing {
                                            "Reconnecting…"
                                        } else {
                                            "Retry connection"
                                        })
                                        .disabled(store.refreshing)
                                        .on_click(|_, cx| desktop::reconnect(cx)),
                                )
                                .child(Button::new("dismiss").ghost().label("Dismiss").on_press(
                                    cx.listener(|this, _, window, cx| {
                                        this.dismissed_connection = true;
                                        window.focus(&this.content, cx);
                                        cx.notify();
                                    }),
                                )),
                        )
                        .into_any_element(),
                )
            }
            Connection::Connected => {
                let snapshot = store.snapshot.as_ref()?;
                let runtime = &snapshot.runtime;
                let current = snapshot.scan_progress.is_some()
                    && snapshot.inventory.collector.as_deref() == Some(COLLECTOR)
                    && snapshot.features.as_deref() == Some(FEATURES);
                if current || self.dismissed_build.as_ref() == Some(&runtime.started_at) {
                    return None;
                }
                let started = runtime.started_at.clone();
                let advice = restart_advice(runtime.host, true, &runtime.platform);
                Some(
                    banner(true)
                        .child(words(
                            "Monitoring is running an older build",
                            format!(
                                "Restart monitoring to load the current settings and connection features. {advice}"
                            ),
                        ))
                        .child(Button::new("dismiss").ghost().label("Dismiss").on_press(cx.listener(
                            move |this, _, window, cx| {
                                this.dismissed_build = Some(started.clone());
                                window.focus(&this.content, cx);
                                cx.notify();
                            },
                        )))
                        .into_any_element(),
                )
            }
            Connection::Disconnected => None,
        }
    }
}

/// A link in the sidebar.
fn nav_link(
    look: &Look,
    id: impl Into<SharedString>,
    icon: &'static str,
    label: impl Into<SharedString>,
    active: bool,
    route: Route,
) -> Stateful<Div> {
    let (look, label) = (*look, label.into());
    row()
        .id(id.into())
        .role(Role::Link)
        .aria_label(label.clone())
        .aria_selected(active)
        .gap(px(9.))
        .min_h(px(36.))
        .px(px(10.))
        .py(px(7.))
        .rounded(px(8.))
        .border_1()
        .font_size(&look, 12.)
        .medium()
        .cursor_pointer()
        .focusable()
        .tab_index(0)
        .focus_visible(move |style| style.ring(&look))
        .map(|this| {
            if active {
                this.bg(look.card).border_color(look.border).text_color(look.foreground).steady_hover()
            } else {
                this.border_color(gpui::transparent_black())
                    .muted_text(&look)
                    .hover(move |style| style.bg(look.accent).text_color(look.foreground))
            }
        })
        .child(Glyph::new(icon).when(active, |icon| icon.color(look.primary)))
        .child(div().min_w_0().truncate().child(label))
        .on_click(move |_, _, cx| nav::go(route.clone(), cx))
}
fn nav_heading(look: &Look, text: &str) -> Div {
    eyebrow(look, text).px(px(10.)).pb(px(8.))
}

/// The sidebar's Settings and release buttons, with the version running.
fn utility_controls(look: &Look, small: bool, cx: &App) -> Div {
    let update = store(cx).application.as_ref().map(|application| application.update.clone());
    let available = update.as_ref().is_some_and(|update| update.status == AppUpdateStatus::Available);
    let checking = update.as_ref().is_some_and(|update| update.status == AppUpdateStatus::Checking);
    let latest = update.as_ref().and_then(|update| update.latest_version.clone()).unwrap_or_default();
    let tip = if available {
        format!("Versionstead {latest} available")
    } else {
        "Versionstead updates".to_owned()
    };
    let utility = |id, label: SharedString| {
        Button::new(id).ghost().aria_label(label.clone()).tooltip(label).icon_size(17.).size_9().muted()
    };
    row()
        .gap(px(8.))
        .when(!small, |this| this.pt(px(12.)).border_t_1().border_color(look.border))
        .child(
            utility("settings", "Settings".into())
                .icon("settings-2")
                .on_click(|_, cx| nav::go(Route::settings(SettingsPath::General), cx)),
        )
        .child(
            div()
                .relative()
                .child(
                    utility("updates", tip.into())
                        .icon(if checking { "refresh-cw" } else { "download" })
                        .spin(checking)
                        .when(available, |this| this.accent())
                        .on_click(pages::update_drawer::open),
                )
                .when(available, |this| {
                    this.child(
                        div()
                            .absolute()
                            .right(px(6.))
                            .top(px(6.))
                            .size(px(5.))
                            .rounded_full()
                            .bg(look.primary),
                    )
                }),
        )
        .children(update.map(|update| {
            div().ml_auto().small(look).muted_text(look).child(format!("v{}", update.current_version))
        }))
}

/// Minimise, maximise and close, when the desktop asks applications to draw them. A tiling desktop asks
/// for none, which leaves the titlebar clear as Electron's does.
fn window_buttons(look: &Look, window: &Window) -> Vec<AnyElement> {
    let button = |id: &'static str, label: &'static str, icon: &'static str| {
        Button::new(id).ghost().small().w(px(36.)).icon(icon).icon_size(14.).aria_label(label)
    };
    let maximized = window.is_maximized();
    let _ = look;
    desktop::window_buttons()
        .iter()
        .map(|name| {
            match *name {
                "minimize" => {
                    button("minimize", "Minimize", "minus").on_click(|window, _| window.minimize_window())
                }
                "maximize" if maximized => {
                    button("maximize", "Restore", "copy").on_click(|window, _| window.zoom_window())
                }
                "maximize" => {
                    button("maximize", "Maximize", "square").on_click(|window, _| window.zoom_window())
                }
                _ => button("close", "Close", "x").on_click(|window, _| window.remove_window()),
            }
            .into_any_element()
        })
        .collect()
}

fn restore_defaults(cx: &App) -> Button {
    let prefs = prefs(cx);
    let halves = appearance::read_theme_halves(&Value::Null, &prefs.themes());
    let changed = prefs.sidebar_collapsed
        || prefs.sidebar_width != SIDEBAR_DEFAULT
        || prefs.theme != Theme::System
        || prefs.compact
        || prefs.reduced_motion
        || prefs.appearance != Appearance::default()
        || prefs.bindings != Bindings::default()
        || prefs.halves != halves;
    Button::new("restore-defaults")
        .ghost()
        .size(Size::Compact)
        .icon("rotate-ccw")
        .label("Restore device defaults")
        .disabled(!changed)
        .on_click(|window, cx| {
            confirm(
                "Restore device defaults?",
                "Reset appearance, keyboard shortcuts, and sidebar visibility and width on this device. Custom themes, monitoring schedules, projects, and connections are kept.",
                "Restore defaults",
                false,
                window,
                cx,
                |answer, _, cx| {
                    prefs::update(cx, |prefs| {
                        prefs.theme = Theme::System;
                        prefs.compact = false;
                        prefs.reduced_motion = false;
                        prefs.appearance = Appearance::default();
                        prefs.bindings = Bindings::default();
                        prefs.halves = appearance::read_theme_halves(&Value::Null, &[]);
                        prefs.sidebar_collapsed = false;
                        prefs.sidebar_width = SIDEBAR_DEFAULT;
                    });
                    answer.done(cx);
                    toast::add(Toast::success("Device defaults restored.").id("action-feedback"), cx);
                },
            );
        })
}

/// The View and Window menus of the web application in one list, with Edit first in a text field.
fn menu_bar(window: &Window, cx: &App) -> Vec<MenuItem> {
    use gpui_component::input::{Copy, Cut, Delete, Paste, Redo, SelectAll, Undo};
    let edit = |label: &'static str, keys: &'static str, action: fn() -> Box<dyn gpui::Action>| {
        MenuItem::new(label, move |window, cx| window.dispatch_action(action(), cx)).detail(keys)
    };
    let zoomed = cx.global::<Surroundings>().zoom_level != 0.;
    let mut items = vec![
        MenuItem::heading("Edit"),
        edit("Undo", "Ctrl+Z", || Box::new(Undo)),
        edit("Redo", "Ctrl+Shift+Z", || Box::new(Redo)),
        edit("Cut", "Ctrl+X", || Box::new(Cut)),
        edit("Copy", "Ctrl+C", || Box::new(Copy)),
        edit("Paste", "Ctrl+V", || Box::new(Paste)),
        edit("Delete", "", || Box::new(Delete)),
        edit("Select All", "Ctrl+A", || Box::new(SelectAll)),
    ];
    if !typing(window) {
        items.clear();
    }
    items.extend([
        MenuItem::heading("View"),
        MenuItem::new("Actual Size", |_, cx| zoom(None, cx)).detail("Ctrl+0").disabled(!zoomed),
        MenuItem::new("Zoom In", |_, cx| zoom(Some(0.5), cx)).detail("Ctrl++"),
        MenuItem::new("Zoom Out", |_, cx| zoom(Some(-0.5), cx)).detail("Ctrl+-"),
        MenuItem::new("Toggle Full Screen", |window, _| window.toggle_fullscreen()).detail("F11"),
        MenuItem::heading("Window"),
        MenuItem::new("Minimize", |window, _| window.minimize_window()).detail("Ctrl+M"),
        MenuItem::new("Close", |window, _| window.remove_window()).detail("Ctrl+W"),
    ]);
    items
}

impl Focusable for Shell {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.content.clone()
    }
}
impl Render for Shell {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        window.set_rem_size(px(16.));
        if window.focused(cx).is_none() {
            // Shortcuts reach the workspace through whatever has focus, so something always does.
            window.focus(&self.content, cx);
        }
        self.remember_focus(window, cx);
        let prefs = prefs(cx);
        let width = self.drag_width.unwrap_or(prefs.sidebar_width);
        let (shown, over) = (self.sidebar_shown(window, cx), self.sidebar_over);
        // Over the page it leaves a strip of it to click on.
        let width = if over { width.min(window.viewport_size().width / px(1.) - 48.) } else { width };
        let scroll = content_scroll(cx);
        let keys = scroll.clone();
        let sidebar = shown.then(|| self.render_sidebar(&look, width, narrow(window, 700.), cx));
        let (beside, cover) = if over { (None, sidebar) } else { (sidebar, None) };
        let cover = cover.map(|sidebar| {
            div()
                .absolute()
                .inset_0()
                .top(px(layers::TITLEBAR))
                .occlude()
                .bg(gpui::black().opacity(0.4))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _, window, cx| this.cover(false, window, cx)),
                )
                .child(
                    sidebar
                        .h_full()
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .focus_trap("sidebar", &self.sidebar),
                )
        });
        let content = div().flex_1().min_w_0().min_h_0().flex().flex_col().child(
            scroll_area("content", &scroll)
                .track_focus(&self.content)
                .role(Role::Main)
                .flex_1()
                .min_h_0()
                .on_key_down(move |event, window, cx| {
                    if !typing(window) {
                        scroll_keys(&keys, event, cx);
                    }
                })
                .children(self.render_notice(&look, cx))
                .child(
                    div()
                        .w_full()
                        .when_some(look.content_width, |this, width| this.max_w(px(width)))
                        .mx_auto()
                        .px(px(24.))
                        .pt(px(25.))
                        .pb(px(40.))
                        .child(self.page.view.clone()),
                ),
        );
        div()
            .id("shell")
            .relative()
            .size_full()
            .flex()
            .flex_col()
            .bg(look.background)
            .text_color(look.foreground)
            .font_family(look.sans)
            .font_size(&look, 14.)
            .on_key_down(cx.listener(Self::key))
            .on_modifiers_changed(cx.listener(Self::modifiers))
            .capture_key_down(cx.listener(|this, _, _, _| this.alt_tap = false))
            .capture_any_mouse_down(cx.listener(|this, _, _, _| this.alt_tap = false))
            .when(self.resizing.is_some(), |this| {
                this.cursor_col_resize()
                    .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, _, cx| {
                        if let Some((start, width)) = this.resizing {
                            let moved = f32::from(event.position.x - start) / crate::theme::zoom();
                            this.drag_width = Some(prefs::clamp_sidebar(width + moved));
                            cx.notify();
                        }
                    }))
                    .on_mouse_up(
                        MouseButton::Left,
                        cx.listener(|this, _: &MouseUpEvent, _, cx| {
                            this.resizing = None;
                            if let Some(width) = this.drag_width.take() {
                                prefs::update(cx, |prefs| prefs.sidebar_width = width);
                            }
                            cx.notify();
                        }),
                    )
            })
            .child(self.render_titlebar(&look, window, cx))
            .child(div().flex_1().min_h_0().flex().children(beside).child(content))
            .children(cover)
            .child(layers::layers(cx))
            .child(toast::toasts(cx))
    }
}
