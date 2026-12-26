//! Where the window is: the web interface's routes, without URLs.

use gpui::{App, AppContext, Context, Entity, Global};
use versionstead_core::{model::SummaryFilter, settings::SettingsPath, view::AttentionFilter};

#[derive(Clone, Debug, PartialEq)]
pub enum Route {
    /// `item` is the finding group to open; `filter` the view a notification asked for.
    Attention {
        filter: Option<AttentionFilter>,
        item: Option<String>,
    },
    /// `item` is the installation whose evidence to open.
    Pc {
        item: Option<String>,
    },
    Projects {
        project: Option<String>,
        dependency: Option<String>,
    },
    Service,
    Welcome,
    Computer(String),
    /// `target` is a setting's row to scroll to and mark.
    Settings {
        path: SettingsPath,
        target: Option<String>,
        project: Option<String>,
        environment: Option<String>,
    },
}
impl Route {
    pub const ATTENTION: Self = Self::Attention { filter: None, item: None };
    pub const PC: Self = Self::Pc { item: None };
    pub const PROJECTS: Self = Self::Projects { project: None, dependency: None };
    pub fn project(id: impl Into<String>) -> Self {
        Self::Projects { project: Some(id.into()), dependency: None }
    }
    pub const fn settings(path: SettingsPath) -> Self {
        Self::Settings { path, target: None, project: None, environment: None }
    }
    /// Whether another route shows the same page, so its state is kept.
    pub fn same_page(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Computer(a), Self::Computer(b)) => a == b,
            (Self::Settings { path: a, .. }, Self::Settings { path: b, .. }) => a == b,
            _ => std::mem::discriminant(self) == std::mem::discriminant(other),
        }
    }
    pub fn is_settings(&self) -> bool {
        matches!(self, Self::Settings { .. })
    }
}

pub struct Nav {
    pub route: Route,
    /// The page "Back to workspace" returns to.
    workspace: Route,
    /// Grows with every navigation, so a page can tell a repeated one from none.
    pub visits: u64,
    /// The routes before and after this one, nearest last, for Back and Forward.
    past: Vec<Route>,
    future: Vec<Route>,
}
impl Nav {
    fn show(&mut self, route: Route, cx: &mut Context<Self>) {
        if !route.is_settings() {
            self.workspace = route.clone();
        }
        self.route = route;
        self.visits += 1;
        cx.notify();
    }
    /// Moves to the nearest route of one list and leaves this one on the other. The first page has
    /// nothing before it.
    fn step(&mut self, forward: bool, cx: &mut Context<Self>) {
        let (from, to) = match forward {
            true => (&mut self.future, &mut self.past),
            false => (&mut self.past, &mut self.future),
        };
        if let Some(route) = from.pop() {
            to.push(self.route.clone());
            self.show(route, cx);
        }
    }
}
struct AppNav(Entity<Nav>);
impl Global for AppNav {}

pub fn init(cx: &mut App) {
    let nav = cx.new(|_| Nav {
        route: Route::ATTENTION,
        workspace: Route::ATTENTION,
        visits: 0,
        past: Vec::new(),
        future: Vec::new(),
    });
    cx.set_global(AppNav(nav));
}
pub fn nav_entity(cx: &App) -> Entity<Nav> {
    cx.global::<AppNav>().0.clone()
}
pub fn route(cx: &App) -> Route {
    cx.global::<AppNav>().0.read(cx).route.clone()
}
pub fn go(route: Route, cx: &mut App) {
    nav_entity(cx).update(cx, |nav, cx| {
        if route != nav.route {
            nav.past.push(nav.route.clone());
            nav.future.clear();
        }
        nav.show(route, cx);
    });
}
/// The Back and Forward shortcuts.
pub fn step(forward: bool, cx: &mut App) {
    nav_entity(cx).update(cx, |nav, cx| nav.step(forward, cx));
}
pub fn back_to_workspace(cx: &mut App) {
    let route = nav_entity(cx).read(cx).workspace.clone();
    go(route, cx);
}
/// What a notification's Review opens.
pub fn review(filter: SummaryFilter, cx: &mut App) {
    let filter = match filter {
        SummaryFilter::Updates => AttentionFilter::Updates,
        SummaryFilter::Advisories => AttentionFilter::Advisories,
        SummaryFilter::All => AttentionFilter::All,
    };
    go(Route::Attention { filter: Some(filter), item: None }, cx);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[gpui::test]
    fn back_and_forward_retrace_the_pages(cx: &mut gpui::TestAppContext) {
        cx.update(|cx| {
            init(cx);
            step(false, cx);
            assert_eq!(route(cx), Route::ATTENTION);
            go(Route::PC, cx);
            go(Route::PC, cx);
            go(Route::PROJECTS, cx);
            step(false, cx);
            assert_eq!(route(cx), Route::PC);
            step(false, cx);
            assert_eq!(route(cx), Route::ATTENTION);
            step(true, cx);
            assert_eq!(route(cx), Route::PC);
            go(Route::Service, cx);
            step(true, cx);
            assert_eq!(route(cx), Route::Service);
        });
    }
}
