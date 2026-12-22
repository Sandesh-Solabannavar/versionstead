//! Versionstead's native desktop application.

mod assets;
mod client;
mod desktop;
mod layers;
mod nav;
mod pages;
mod prefs;
mod shell;
mod store;
mod theme;
mod toast;
mod ui;

use std::{process::ExitCode, time::Duration};

use gpui::{
    AnyWindowHandle, App, AppContext, Bounds, Context, Global, QuitMode, Subscription, Task, TitlebarOptions,
    Window, WindowBounds, WindowHandle, WindowOptions, point, px, size,
};
use gpui_component::Root;
use prefs::WindowPlace;

/// The one window, while it is open.
#[derive(Default)]
struct AppWindow {
    handle: Option<AnyWindowHandle>,
    opening: Option<Task<()>>,
    /// What to do in the window once it is open.
    waiting: Vec<Box<dyn FnOnce(&mut Window, &mut App)>>,
    /// Saves the window's place once it has stopped moving.
    saving: Option<Task<()>>,
    subscriptions: Vec<Subscription>,
}
impl Global for AppWindow {}

/// The saved place while a display still holds it.
fn window_bounds(cx: &App) -> WindowBounds {
    const EDGE: f32 = 16.;
    let saved = prefs::prefs(cx).window;
    let fits = |place: &WindowPlace| {
        let edge = px(EDGE);
        let bounds = Bounds::new(point(px(place.x), px(place.y)), size(px(place.width), px(place.height)));
        cx.displays().iter().map(|display| display.bounds()).any(|display| {
            bounds.left() >= display.left() - edge
                && bounds.top() >= display.top() - edge
                && bounds.right() <= display.right() + edge
                && bounds.bottom() <= display.bottom() + edge
        })
    };
    let bounds = match saved.filter(fits) {
        Some(place) => Bounds::new(point(px(place.x), px(place.y)), size(px(place.width), px(place.height))),
        None => Bounds::centered(None, size(px(1280.), px(860.)), cx),
    };
    if saved.is_some_and(|place| place.maximized) {
        WindowBounds::Maximized(bounds)
    } else {
        WindowBounds::Windowed(bounds)
    }
}
fn remember_bounds(_: &mut Root, window: &mut Window, cx: &mut Context<Root>) {
    let (bounds, maximized) = match window.window_bounds() {
        WindowBounds::Windowed(bounds) => (bounds, false),
        WindowBounds::Maximized(bounds) => (bounds, true),
        // Full screen lasts for this window only.
        WindowBounds::Fullscreen(_) => return,
    };
    let place = WindowPlace {
        x: bounds.origin.x.as_f32().round(),
        y: bounds.origin.y.as_f32().round(),
        width: bounds.size.width.as_f32().round(),
        height: bounds.size.height.as_f32().round(),
        maximized,
    };
    let saving = cx.spawn(async move |_, cx| {
        cx.background_executor().timer(Duration::from_millis(250)).await;
        cx.update(|cx| prefs::remember_window(place, cx));
    });
    cx.global_mut::<AppWindow>().saving = Some(saving);
}

/// Shows the window, opening it when it was closed to the tray.
pub fn show_window(cx: &mut App) {
    with_window(cx, |window, _| window.activate_window());
}
/// Runs in the window unless it is closed to the tray.
pub fn with_open_window(cx: &mut App, run: impl FnOnce(&mut Window, &mut App) + 'static) {
    if cx.global::<AppWindow>().handle.is_some() {
        with_window(cx, run);
    }
}
pub fn with_window(cx: &mut App, run: impl FnOnce(&mut Window, &mut App) + 'static) {
    if let Some(handle) = cx.global::<AppWindow>().handle {
        let _ = handle.update(cx, |_, window, cx| run(window, cx));
        return;
    }
    let window = cx.global_mut::<AppWindow>();
    window.waiting.push(Box::new(run));
    if window.opening.is_none() {
        let opened = open_window(cx);
        let opening = cx.spawn(async move |cx| {
            let opened = opened.await;
            cx.update(|cx| {
                let window = cx.global_mut::<AppWindow>();
                window.opening = None;
                let waiting = std::mem::take(&mut window.waiting);
                match opened {
                    Ok(handle) => {
                        window.handle = Some(handle.into());
                        waiting.into_iter().for_each(|run| with_window(cx, run));
                    }
                    Err(error) => eprintln!("Versionstead: the window could not open: {error}"),
                }
            });
        });
        cx.global_mut::<AppWindow>().opening = Some(opening);
    }
}
fn open_window(cx: &mut App) -> Task<anyhow::Result<WindowHandle<Root>>> {
    let options = WindowOptions {
        window_bounds: Some(window_bounds(cx)),
        titlebar: Some(TitlebarOptions { title: Some("Versionstead".into()), ..Default::default() }),
        window_min_size: Some(size(px(680.), px(520.))),
        app_id: Some("versionstead".into()),
        ..Default::default()
    };
    cx.open_window(options, |window, cx| {
        shell::set_system_dark(theme::is_dark(window.appearance()), cx);
        store::store_entity(cx).update(cx, |store, cx| store.set_visible(true, cx));
        let shell = cx.new(|cx| shell::Shell::new(window, cx));
        cx.new(|cx| {
            let subscription = cx.observe_window_bounds(window, remember_bounds);
            cx.global_mut::<AppWindow>().subscriptions.push(subscription);
            Root::new(shell, window, cx)
        })
    })
}

fn main() -> ExitCode {
    let Some(mut instance) = desktop::instance::claim(&desktop::user_dir()) else { return ExitCode::SUCCESS };
    let (hidden, listener) = (instance.hidden, instance.listener());
    let app = gpui_platform::application().with_assets(ui::Assets).with_quit_mode(QuitMode::Explicit);
    app.run(move |cx: &mut App| {
        gpui_component::init(cx);
        // As the web interface draws text here, whatever order the display's subpixels have.
        cx.set_text_rendering_mode(gpui::TextRenderingMode::Grayscale);
        cx.set_global(prefs::Prefs::load(desktop::user_dir().join("preferences.json")));
        cx.set_global(AppWindow::default());
        shell::init(cx);
        layers::init(cx);
        toast::init(cx);
        nav::init(cx);
        store::init(cx);
        desktop::helper::init(cx);
        desktop::tools::init(cx);
        pages::everything::init(cx);
        shell::apply_look(cx);
        desktop::background::init(cx);
        desktop::instance::listen(listener, cx);
        desktop::open(cx);
        cx.on_app_quit(|cx| {
            desktop::background::shutdown(cx);
            async {}
        })
        .detach();
        // Closing the window keeps the application in the tray.
        cx.on_window_closed(|cx, closed| {
            if cx.global::<AppWindow>().handle.is_some_and(|handle| handle.window_id() == closed) {
                let window = cx.global_mut::<AppWindow>();
                window.handle = None;
                window.subscriptions.clear();
                layers::close_all(cx);
                store::store_entity(cx).update(cx, |store, cx| store.set_visible(false, cx));
            }
        })
        .detach();
        if !hidden {
            show_window(cx);
            cx.activate(true);
        }
    });
    drop(instance);
    ExitCode::SUCCESS
}
