//! This PC: its globally installed tools, their versions, and their updates.

use gpui::{
    AnyElement, Context, Entity, IntoElement, ParentElement, Render, Window, div, prelude::FluentBuilder,
};
use gpui_component::input::InputState;
use versionstead_core::{exports::ExportScope, model::TargetKind, view::restart_advice};

use super::{
    Page,
    shared::{ScanTarget, cancel_scan_button, export_button, scan_button},
    tool_list::{ToolList, open_evidence, tool_coverage},
    tool_updates::{Updater, update_all_button, update_state},
};
use crate::{
    nav::Route,
    store::store,
    ui::{ScanProgress, Size, empty_state, look, page_heading},
};

pub struct ThisPc {
    updater: Entity<Updater>,
    tools: Entity<ToolList>,
    search: Entity<InputState>,
}
impl Page for ThisPc {
    fn new(route: &Route, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let updater = Updater::new(None, cx);
        cx.observe(&updater, |_, _, cx| cx.notify()).detach();
        let tools = ToolList::new(&updater, window, cx);
        let search = tools.read(cx).search.clone();
        let mut this = Self { updater, tools, search };
        this.navigate(route, window, cx);
        this
    }
    /// A link to one installation (the command palette) opens its evidence.
    fn navigate(&mut self, route: &Route, window: &mut Window, cx: &mut Context<Self>) {
        if let Route::Pc { item: Some(item) } = route {
            let (updater, item) = (self.updater.clone(), item.clone());
            // After the shell has moved focus to the page, so the drawer keeps it.
            window.defer(cx, move |window, cx| open_evidence(&updater, &item, window, cx));
        }
    }
    fn search(&self) -> Option<Entity<InputState>> {
        Some(self.search.clone())
    }
}
impl Render for ThisPc {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let snapshot = store(cx).snapshot.clone();
        let scan = |label| scan_button(ScanTarget::Pc, None, label, Size::Small, None, cx).into_any_element();
        let mut actions: Vec<AnyElement> = Vec::new();
        actions.extend(update_all_button(&self.updater, cx).map(IntoElement::into_any_element));
        actions.push(export_button(ExportScope::Pc, cx).into_any_element());
        actions.push(scan("Scan now"));
        let body: Vec<AnyElement> = match &snapshot {
            None => vec![
                empty_state(
                    &look,
                    "Global tool inventory unavailable",
                    "Connect to the local coordinator to read collected global tools.",
                    Vec::new(),
                )
                .into_any_element(),
            ],
            Some(snapshot) if snapshot.inventory.collector.as_deref() != Some("npm-bun-global-v1") => {
                let runtime = &snapshot.runtime;
                let text = format!(
                    "Restart monitoring to detect global tools. {}",
                    restart_advice(runtime.host, true, &runtime.platform)
                );
                vec![
                    empty_state(&look, "Global tool scanner update required", text, Vec::new())
                        .into_any_element(),
                ]
            }
            Some(snapshot)
                if snapshot.inventory.evidence.last_attempt.is_none()
                    && snapshot.inventory.installations.is_empty() =>
            {
                vec![
                    empty_state(
                        &look,
                        "Scan this PC to check your global tools",
                        "Detect npm and Bun, read their global packages, find AI coding CLIs, and check public versions. Scans do not install or upgrade anything.",
                        vec![scan("Scan this PC")],
                    )
                    .into_any_element(),
                ]
            }
            Some(snapshot) => vec![self.tools.clone().into_any_element(), tool_coverage(&look, snapshot)],
        };
        let progress =
            ScanProgress::local(cx).kind(TargetKind::Pc).map(|this| match cancel_scan_button(cx) {
                Some(cancel) => this.cancel(cancel),
                None => this,
            });
        div()
            .child(page_heading(
                &look,
                "This PC",
                "Globally installed npm and Bun tools and AI coding CLIs, their installed versions, and available updates.",
                actions,
            ))
            .child(progress)
            .children(update_state(&self.updater, cx))
            .children(body)
    }
}
