//! "Welcome": a checklist for a new workspace that blocks nothing and can be opened again.

use gpui::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement, Render, Role, SharedString,
    StatefulInteractiveElement, Styled, Window, div,
};
use versionstead_core::{model::RuntimeHost, settings::SettingsPath, text::plural};

use super::{
    Page, add_project,
    settings::controls::SettingGroup,
    shared::{ScanTarget, scan_button},
};
use crate::{
    nav::{self, Route},
    store::{action, store, store_entity},
    theme::look,
    ui::{Button, Glyph, Look, LookExt, Size, page_heading, px, row},
};

pub struct Welcome;
impl Page for Welcome {
    fn new(_: &Route, _: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
        Self
    }
}

/// One step: whether it is done, what it is, and what to do about it.
fn step(
    look: &Look,
    done: bool,
    title: &'static str,
    text: impl Into<SharedString>,
    actions: Vec<AnyElement>,
) -> AnyElement {
    let state = if done { "complete" } else { "not yet complete" };
    let (icon, color) = if done { ("circle-check", look.success) } else { ("circle", look.muted_foreground) };
    row()
        .justify_between()
        .gap(px(24.))
        .p(px(16.))
        .child(
            div()
                .flex()
                .items_start()
                .gap(px(12.))
                .min_w_0()
                .child(div().mt(px(2.)).flex_none().child(Glyph::new(icon).size(18.).color(color)))
                .child(
                    div()
                        .min_w_0()
                        .child(
                            div()
                                .id(title)
                                .role(Role::Heading)
                                .aria_label(format!("{title} ({state})"))
                                .font_size(look, 13.)
                                .strong()
                                .child(title),
                        )
                        .child(div().small(look).muted_text(look).child(text.into())),
                ),
        )
        .child(row().flex_none().flex_wrap().gap(px(8.)).children(actions))
        .into_any_element()
}

impl Render for Welcome {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let store = store(cx);
        let snapshot = store.snapshot.as_deref();
        let ready = snapshot.filter(|_| store.connected());
        let projects = snapshot.map_or(0, |snapshot| snapshot.projects.len());
        let providers = store.application.as_ref().map_or(0, |application| {
            let connected = |account: &Option<String>| account.as_ref().is_some_and(|name| !name.is_empty());
            application.providers.iter().filter(|item| item.enabled && connected(&item.account)).count()
        });
        let sources = projects > 0 || providers > 0;
        let scanned = snapshot.is_some_and(|snapshot| {
            snapshot.inventory.evidence.last_success.is_some()
                || snapshot.projects.iter().any(|project| project.evidence.last_success.is_some())
        });
        let complete = [ready.is_some(), sources, scanned].into_iter().filter(|done| *done).count();
        let can_add = store.connected() && !store.is_pending(action::ADD_PROJECT);

        let coordinator = match ready {
            Some(snapshot) => {
                let boot = snapshot.runtime.host == RuntimeHost::BootTask;
                let host = if boot { "background service" } else { "session host" };
                format!("Connected to {} ({host}).", snapshot.device.label)
            }
            None => "Waiting for your local loopback coordinator. Background scans stay read-only and never run project scripts.".into(),
        };
        let selected = if sources {
            let (projects, providers) =
                (plural(projects, "selected project"), plural(providers, "connected provider"));
            format!("{projects} and {providers}.")
        } else {
            "Select local npm, pnpm, or Bun folders, or connect read-only GitHub or GitLab repositories."
                .into()
        };
        let evidence = if scanned {
            "Initial evidence collected. Review findings under Needs attention or adjust schedules in Settings."
        } else {
            "Inspect installed global tools and selected lockfiles without installing or modifying packages."
        };
        let scan = if scanned { "Scan again" } else { "Run first scan" };
        let mut last =
            vec![scan_button(ScanTarget::All, None, scan, Size::Small, None, cx).into_any_element()];
        if scanned {
            let review = Button::new("review").primary().icon("play").label("Review findings");
            last.push(review.on_click(|_, cx| nav::go(Route::ATTENTION, cx)).into_any_element());
        }

        div()
            .font_size(&look, 13.)
            .child(page_heading(
                &look,
                "Welcome to Versionstead",
                "Get read-only visibility into installed tools and project dependencies on this PC, connected repositories, and paired computers.",
                vec![
                    Button::new("attention")
                        .label("Go to Needs attention")
                        .on_click(|_, cx| nav::go(Route::ATTENTION, cx))
                        .into_any_element(),
                ],
            ))
            .child(
                SettingGroup::new(format!("Setup checklist · {complete} of 3 complete"))
                    .child(step(
                        &look,
                        ready.is_some(),
                        "1. Verify local coordinator",
                        coordinator,
                        vec![
                            Button::new("service")
                                .icon("shield-check")
                                .label("Service status")
                                .on_click(|_, cx| nav::go(Route::Service, cx))
                                .into_any_element(),
                        ],
                    ))
                    .child(step(
                        &look,
                        sources,
                        "2. Add local projects or connect source control",
                        selected,
                        vec![
                            Button::new("add")
                                .icon("folder-plus")
                                .label("Add local project")
                                .disabled(!can_add)
                                .on_click(add_project::open)
                                .into_any_element(),
                            Button::new("source-control")
                                .ghost()
                                .icon("git-branch")
                                .label("Source control")
                                .on_click(|_, cx| nav::go(Route::settings(SettingsPath::SourceControl), cx))
                                .into_any_element(),
                        ],
                    ))
                    .child(step(&look, scanned, "3. Run your first read-only scan", evidence, last)),
            )
    }
}
