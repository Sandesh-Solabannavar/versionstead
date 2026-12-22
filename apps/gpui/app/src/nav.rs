//! Where the window is: the web interface's routes, without URLs.

use gpui::{App, AppContext, Entity, Global};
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
}
struct AppNav(Entity<Nav>);
impl Global for AppNav {}

pub fn init(cx: &mut App) {
    let nav = cx.new(|_| Nav { route: Route::ATTENTION, workspace: Route::ATTENTION, visits: 0 });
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
        if !route.is_settings() {
            nav.workspace = route.clone();
        }
        nav.route = route;
        nav.visits += 1;
        cx.notify();
    });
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
