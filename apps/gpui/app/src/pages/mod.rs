//! The pages, and the dialogs and drawers more than one of them opens.

pub mod add_project;
mod attention;
mod computer;
mod drift;
pub mod everything;
pub mod export_dialog;
pub mod palette;
mod parent_folder;
mod project_detail;
mod project_row;
mod projects;
mod repository_picker;
mod service;
mod settings;
pub mod shared;
mod this_pc;
mod timeline;
mod tool_list;
mod tool_updates;
pub mod update_drawer;
mod welcome;

use std::rc::Rc;

use gpui::{AnyView, App, AppContext, Context, Entity, Render, Window};
use gpui_component::input::InputState;

use crate::nav::Route;

pub trait Page: Render {
    /// Reads what the route asks for beyond the page: a filter, a project, a setting's row.
    fn new(route: &Route, window: &mut Window, cx: &mut Context<Self>) -> Self
    where
        Self: Sized;
    /// The same page was asked for again, with this route.
    fn navigate(&mut self, _route: &Route, _window: &mut Window, _cx: &mut Context<Self>) {}
    /// The field the "Focus page search" shortcut focuses.
    fn search(&self) -> Option<Entity<InputState>> {
        None
    }
}

type Navigate = Rc<dyn Fn(&Route, &mut Window, &mut App)>;
type Search = Rc<dyn Fn(&App) -> Option<Entity<InputState>>>;
/// The page on screen, whichever it is.
#[derive(Clone)]
pub struct OpenPage {
    pub view: AnyView,
    pub navigate: Navigate,
    pub search: Search,
}
fn page<P: Page>(route: &Route, window: &mut Window, cx: &mut App) -> OpenPage {
    let entity = cx.new(|cx| P::new(route, window, cx));
    let (target, reader) = (entity.clone(), entity.clone());
    OpenPage {
        view: entity.into(),
        navigate: Rc::new(move |route, window, cx| {
            target.update(cx, |page, cx| page.navigate(route, window, cx));
        }),
        search: Rc::new(move |cx| reader.read(cx).search()),
    }
}
pub fn open(route: &Route, window: &mut Window, cx: &mut App) -> OpenPage {
    match route {
        Route::Attention { .. } => page::<attention::Attention>(route, window, cx),
        Route::Pc { .. } => page::<this_pc::ThisPc>(route, window, cx),
        Route::Projects { .. } => page::<projects::Projects>(route, window, cx),
        Route::Service => page::<service::Service>(route, window, cx),
        Route::Welcome => page::<welcome::Welcome>(route, window, cx),
        Route::Computer(_) => page::<computer::Computer>(route, window, cx),
        Route::Settings { .. } => page::<settings::Settings>(route, window, cx),
    }
}
