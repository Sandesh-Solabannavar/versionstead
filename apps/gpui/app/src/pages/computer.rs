//! A paired PC: what it last sent, shown as This PC and Projects show this one's own.

use std::rc::Rc;

use gpui::{
    AnyElement, AppContext, Context, Entity, FocusHandle, InteractiveElement, IntoElement, ParentElement,
    Render, Role, StatefulInteractiveElement, Styled, Window, div, point, px as exact,
};
use gpui_component::input::{InputEvent, InputState};
use serde_json::json;
use versionstead_core::{
    computers::{ConnectionTone, LatestEvidence, computer_status},
    model::{ConnectedComputer, MonitoringSnapshot},
    projects::{OpenProject, matches_dependency, matches_project, open_projects},
    settings::SettingsPath,
    text::plural_of,
    view::{finding_counts, finding_summary, unlisted_pc_findings},
};

use super::{
    Page,
    project_detail::ProjectDetail,
    project_row::project_row,
    shared::{connection_failure, project_items},
    tool_list::{ToolList, tool_coverage},
    tool_updates::{Updater, latest, update_all_button, update_state},
};
use crate::{
    nav::{Route, go},
    shell::content_scroll,
    store::{Change, Connection, action, change_application, store, store_entity},
    ui::{
        Button, Field, Look, LookExt, Memo, Place2D, ScanProgress, Size, SplitState, SplitView, TextLink,
        bullets, column, empty_state, inline, look, named_heading, notice, px, row, split_group, status_dot,
        timestamp, view,
    },
};

/// The page of one paired PC; another PC has a page of its own, so no filter, search or selection carries
/// over.
pub struct Computer {
    id: String,
    updater: Entity<Updater>,
    tools: Entity<ToolList>,
    detail: Entity<ProjectDetail>,
    query: Entity<InputState>,
    selected: Option<String>,
    split: SplitState,
    /// The projects section, which "Go to projects" scrolls to and focuses.
    projects: (Place2D, FocusHandle),
    /// The first search field on the page.
    search: Entity<InputState>,
    /// The projects of the evidence with this digest.
    all: Memo<String, Vec<OpenProject>>,
}

impl Page for Computer {
    fn new(route: &Route, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let id = if let Route::Computer(id) = route { id.clone() } else { String::new() };
        let updater = Updater::new(Some(id.clone()), cx);
        cx.observe(&updater, |_, _, cx| cx.notify()).detach();
        cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
        let tools = ToolList::new(&updater, window, cx);
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Search projects or packages…"));
        cx.subscribe(&query, |_, _, event, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
        })
        .detach();
        Self {
            detail: cx.new(|cx| ProjectDetail::new(Some(id.clone()), cx)),
            search: tools.read(cx).search.clone(),
            id,
            updater,
            tools,
            query,
            selected: None,
            split: SplitState::new(false, cx),
            projects: (Place2D::default(), cx.focus_handle()),
            all: Memo::default(),
        }
    }
    fn search(&self) -> Option<Entity<InputState>> {
        Some(self.search.clone())
    }
}
impl Computer {
    fn show_projects(&self, window: &mut Window, cx: &mut Context<Self>) {
        let (place, focus) = &self.projects;
        let scroll = content_scroll(cx);
        let (offset, limit) = (scroll.offset(), scroll.max_offset().y);
        let y = offset.y + scroll.bounds().top() + px(16.) - place.get().top();
        scroll.set_offset(point(offset.x, y.clamp(-limit, exact(0.))));
        window.focus(focus, cx);
        cx.notify();
    }

    fn heading(&self, look: &Look, computer: &ConnectedComputer, cx: &Context<Self>) -> AnyElement {
        let store = store(cx);
        // The page's actions and Connections' environment menu share one key, so they wait for each other.
        let key = action::environment(&computer.id);
        let unavailable = store.is_pending(&key) || !store.connected() || computer.enabled == Some(false);
        let ask = |id: &'static str, label: &'static str, path: &'static str, done: &'static str| {
            let (key, body) = (key.clone(), json!({ "id": computer.id }));
            Button::new(id).label(label).small().disabled(unavailable).on_click(move |_, cx| {
                change_application(Change::new(path, body.clone(), done).key(key.clone()), cx);
            })
        };
        let mut actions: Vec<AnyElement> = Vec::new();
        actions.extend(update_all_button(&self.updater, cx).map(IntoElement::into_any_element));
        actions.push(
            ask("refresh", "Refresh", "computers/refresh", "Paired evidence refreshed.").into_any_element(),
        );
        actions.push(
            ask("scan", "Scan now", "computers/scan", "Paired scan requested.")
                .primary()
                .icon("refresh-cw")
                .into_any_element(),
        );
        let status = computer_status(computer);
        let dot = match status.tone {
            ConnectionTone::Connected => look.primary,
            ConnectionTone::Warning => look.warning,
            ConnectionTone::Idle => look.muted_foreground,
        };
        let address = computer
            .ssh
            .as_ref()
            .map_or_else(|| computer.origin.clone(), |ssh| format!("SSH · {}", ssh.host));
        let state = row()
            .self_center()
            .gap(px(6.))
            .mr(px(3.3))
            .child(status_dot(dot))
            .child(status.label)
            .into_any_element();
        // A word at a time, so the line wraps as text does.
        let words = format!("· {address} · Last received ");
        let words = words.split_inclusive(' ').map(|word| div().child(word.to_owned()).into_any_element());
        let received = timestamp(computer.checked_at.as_deref());
        let description = inline(std::iter::once(state).chain(words).chain([received]));
        named_heading(look, computer.label.clone().into(), description, actions).into_any_element()
    }

    fn evidence(
        &mut self,
        look: &Look,
        digest: &str,
        snapshot: &std::sync::Arc<MonitoringSnapshot>,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let mut body = Vec::new();
        let device = &snapshot.device.id;
        let advisories = finding_counts(
            snapshot.findings.iter().filter(|item| item.subject_id != *device && item.rule_id.is_none()),
            device,
        )
        .advisories;
        // The tools come first and can be many, so advisories below them are announced here.
        if advisories > 0 {
            let count = plural_of(advisories, "advisory", "advisories");
            body.push(
                page_notice(look, true)
                    .child(format!("{count} in this PC's projects"))
                    .child(
                        Button::new("go-to-projects")
                            .size(Size::Compact)
                            .label("Go to projects")
                            .on_press(cx.listener(|this, _, window, cx| this.show_projects(window, cx))),
                    )
                    .into_any_element(),
            );
        }
        let notices = unlisted_pc_findings(snapshot);
        if !notices.is_empty() {
            let list = bullets(notices.iter().map(|finding| {
                format!("{}: {}. {}", finding.name, finding_summary(finding), finding.description)
            }));
            let title = div().font_size(look, 14.).strong().child("Also needs attention on this PC");
            body.push(
                page_notice(look, false)
                    .child(column().child(title).child(list.mt(px(6.))))
                    .into_any_element(),
            );
        }
        let inventory = &snapshot.inventory;
        let scanned = inventory.evidence.last_attempt.is_some() || !inventory.installations.is_empty();
        self.search = if scanned { self.tools.read(cx).search.clone() } else { self.query.clone() };
        body.push(if scanned {
            view(&self.tools)
        } else {
            empty_state(
                look,
                "This PC's global tools have not been scanned",
                "Scan now asks that PC for a read-only scan of its tools and selected projects.",
                Vec::new(),
            )
            .into_any_element()
        });
        if !snapshot.projects.is_empty() {
            body.push(
                div()
                    .id("connected-projects")
                    .role(Role::Region)
                    .aria_label("Projects on this PC")
                    .relative()
                    .mt(px(28.))
                    .track_focus(&self.projects.1)
                    .child(self.projects.0.track())
                    .child(self.projects(look, digest, snapshot, cx))
                    .into_any_element(),
            );
        }
        body.push(tool_coverage(look, snapshot));
        body
    }

    /// The PC's projects, as Projects shows this PC's own, to read only.
    fn projects(
        &mut self,
        look: &Look,
        digest: &str,
        snapshot: &std::sync::Arc<MonitoringSnapshot>,
        cx: &mut Context<Self>,
    ) -> SplitView {
        let all = self.all.get(digest.to_owned(), || open_projects(snapshot));
        let search = self.query.read(cx).value().trim().to_lowercase();
        let visible: Vec<_> = all
            .iter()
            .filter(|OpenProject { project, .. }| {
                matches_project(project, &search)
                    || project.dependencies.iter().any(|item| matches_dependency(item, &search))
            })
            .collect();
        let current = visible
            .iter()
            .find(|item| Some(&item.project.id) == self.selected.as_ref())
            .or(visible.first())
            .map(|item| item.project.id.clone());
        let field = Field::new(&self.query, "Search projects and dependencies").search();
        let mut rows = split_group(look, "Projects", Some(visible.len()), Some("Read-only".into()))
            .child(div().mx(px(16.)).mb(px(10.)).child(field));
        if visible.is_empty() {
            let text = div().px(px(16.)).py(px(4.)).font_size(look, 12.).muted_text(look);
            rows = rows.child(text.child("No projects match this search."));
        }
        for item in visible {
            let id = item.project.id.clone();
            let selected = current.as_ref() == Some(&id);
            let select = cx.listener(move |this, _, window, cx| {
                this.selected = Some(id.clone());
                this.split.show(window, cx);
                cx.notify();
            });
            let project = item.project.clone();
            rows = rows.child(
                project_row(look, item, snapshot, selected, &self.split, select)
                    .menu(Rc::new(move |_, cx| project_items(&project, None, cx))),
            );
        }
        let detail = if let Some(id) = current {
            self.detail.update(cx, |detail, _| detail.show(&id, &search));
            view(&self.detail)
        } else {
            let all = Button::new("show-all").label("Show all projects").on_press(cx.listener(
                |this, _, window, cx| {
                    this.query.update(cx, |query, cx| query.set_value("", window, cx));
                    cx.notify();
                },
            ));
            let text = "Search matches project names, folders, package managers, and packages.";
            empty_state(look, "No projects match this search", text, vec![all.into_any_element()])
                .into_any_element()
        };
        let back = cx.listener(|this, _, window, cx| {
            this.split.back(window, cx);
            cx.notify();
        });
        SplitView::new(&self.split, "Projects", "Selected project", "All projects", back)
            .list([rows.into_any_element()])
            .detail([detail])
    }
}
/// A notice between the page's parts, with its action at the right.
fn page_notice(look: &Look, warning: bool) -> gpui::Div {
    notice(look, warning)
        .flex()
        .flex_wrap()
        .items_center()
        .justify_between()
        .gap_x(px(20.))
        .gap_y(px(8.))
        .mt_0()
        .mb(px(18.))
}
/// The page without evidence to show. Its text is the page's own size, as in the web interface.
fn message(look: &Look, title: &'static str, text: impl IntoElement, actions: Vec<AnyElement>) -> AnyElement {
    let text = div().font_size(look, 13.).child(text);
    empty_state(look, title, text, actions).into_any_element()
}

impl Render for Computer {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let store = store(cx);
        let page = div();
        // Until the coordinator's settings arrive, no PC is known to be missing.
        let Some(application) = store.application.clone() else {
            return page.child(if let Some(error) = store.application_error.clone() {
                let retry = Button::new("retry").label("Retry").on_click(|_, cx| {
                    store_entity(cx).update(cx, |store, cx| store.refresh_application(cx));
                });
                message(&look, "Paired PCs could not be read", error, vec![retry.into_any_element()])
            } else if store.connection == Connection::Connected {
                message(&look, "Loading…", "Reading this PC from your local coordinator.", Vec::new())
            } else {
                let text = "Connect to your local coordinator to read paired PCs.";
                message(&look, "Waiting for your coordinator", text, Vec::new())
            });
        };
        let Some(computer) = application.computers.iter().find(|computer| computer.id == self.id) else {
            let link = TextLink::new("open-connections", "Open Connections to pair a PC", |_, cx| {
                go(Route::settings(SettingsPath::Connections), cx);
            });
            let text = row().child(link).child(".");
            return page.child(message(&look, "PC is not connected", text, Vec::new()));
        };
        let connected = store.connected();
        let held = store.computer_evidence.get(&self.id).cloned();
        // Held evidence of an earlier digest is not what this PC last sent, so it says so.
        let latest = latest(computer, cx);
        let error = computer.error.as_ref().filter(|error| !error.is_empty());
        let retry = || {
            let id = self.id.clone();
            Button::new("retry-evidence").label("Retry").small().disabled(!connected).on_click(
                move |_, cx| {
                    store_entity(cx).update(cx, |store, cx| store.retry_evidence(&id, cx));
                },
            )
        };
        let mut page = page.child(self.heading(&look, computer, cx));
        if computer.enabled == Some(false) {
            page = page.child(page_notice(&look, false).child(
                "This environment is disabled. Enable it in Connections to resume refreshing and scanning. Saved evidence is retained.",
            ));
        }
        let shown = if held.is_some() { " Showing what it last sent." } else { "" };
        page = page.children(
            connection_failure(&look, computer, shown, cx).map(|failure| failure.mt_0().mb(px(18.))),
        );
        let Some(held) = held else {
            return page.child(match latest {
                LatestEvidence::None => message(
                    &look,
                    "No evidence received",
                    "Check that the other PC is running and reachable on your LAN or tailnet.",
                    Vec::new(),
                ),
                LatestEvidence::Failed => message(
                    &look,
                    "Evidence could not be read",
                    "Your coordinator holds what this PC last sent, but reading it failed.",
                    vec![retry().into_any_element()],
                ),
                _ => message(&look, "Loading evidence", "Reading what this PC last sent.", Vec::new()),
            });
        };
        if latest != LatestEvidence::Current {
            let failed = latest == LatestEvidence::Failed;
            let text = if failed {
                "The latest evidence this PC sent could not be read. Earlier evidence is shown."
            } else {
                "Earlier evidence is shown while the latest this PC sent is read."
            };
            let earlier = page_notice(&look, failed).id("earlier-evidence").role(Role::Status);
            page = page.child(earlier.child(text).children(failed.then(retry)));
        }
        page.child(ScanProgress::new(Some(held.snapshot.clone()), error.is_none() && connected))
            .children(update_state(&self.updater, cx))
            .children(self.evidence(&look, &held.digest, &held.snapshot, cx))
    }
}
