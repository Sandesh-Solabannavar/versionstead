//! The Projects page: every selected folder, the detail of one, and the versions they do not share.

use std::{rc::Rc, sync::Arc};

use gpui::{
    AnyElement, App, AppContext, Context, Entity, InteractiveElement, IntoElement, ParentElement, Render,
    Styled, Window, div,
};
use gpui_component::input::{InputEvent, InputState};
use versionstead_core::{
    drift::{DriftCoverage, DriftRow, drift_coverage, version_drift},
    exports::ExportScope,
    model::{MonitoringSnapshot, TargetKind},
    projects::{OpenProject, matches_dependency, matches_project, open_projects},
    text::plural,
};

use super::{
    Page, add_project,
    drift::{drift_table, matching},
    project_detail::{ProjectDetail, Removed, heading, open_dependency, remove_item},
    project_row::project_row,
    shared::{ScanTarget, cancel_scan_button, export_button, project_items, scan_button, workspace_skeleton},
};
use crate::{
    nav::Route,
    shell::reveal,
    store::{Connection, action, store, store_entity},
    ui::{
        Button, Field, Look, LookExt, Memo, Place2D, ScanProgress, Size, SplitRow, SplitState, SplitView,
        Variant, empty_state, look, page_heading, px, row, split_chevron, split_glyph, split_group, view,
    },
};

#[derive(Clone, PartialEq)]
enum Selection {
    /// The project with the worst findings.
    First,
    Project(String),
    Drift,
}
pub struct Projects {
    selection: Selection,
    split: SplitState,
    query: Entity<InputState>,
    detail: Entity<ProjectDetail>,
    /// The project and dependency a link asked for, until there is a snapshot to find them in.
    asked: Option<(String, Option<String>)>,
    /// Where the selected row was drawn, for scrolling to it.
    row: Place2D,
    all: Memo<u64, (Vec<OpenProject>, Vec<DriftRow>, DriftCoverage)>,
    found: Memo<(u64, String), Found>,
}

/// The projects and drift rows that match the search.
type Found = (Vec<OpenProject>, Rc<Vec<DriftRow>>);

impl Page for Projects {
    fn new(route: &Route, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Search projects or packages…"));
        cx.subscribe(&query, |_, _, event, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
        })
        .detach();
        let detail = cx.new(|cx| ProjectDetail::new(None, cx));
        cx.subscribe(&detail, |this, _, _: &Removed, cx| {
            this.split.open = false;
            cx.notify();
        })
        .detach();
        cx.observe_in(&store_entity(cx), window, |this, _, window, cx| {
            this.open_asked(window, cx);
            cx.notify();
        })
        .detach();
        let mut this = Self {
            selection: Selection::First,
            split: SplitState::new(false, cx),
            query,
            detail,
            asked: None,
            row: Place2D::default(),
            all: Memo::default(),
            found: Memo::default(),
        };
        this.navigate(route, window, cx);
        this
    }
    /// A link to a project or one of its dependencies (the command palette, Add project) opens that
    /// project, and the dependency's evidence.
    fn navigate(&mut self, route: &Route, window: &mut Window, cx: &mut Context<Self>) {
        let Route::Projects { project: Some(project), dependency } = route else { return };
        self.selection = Selection::Project(project.clone());
        self.split.open = true;
        self.asked = Some((project.clone(), dependency.clone()));
        self.query.update(cx, |query, cx| query.set_value("", window, cx));
        // After the page change's own focus move, so the project keeps focus.
        cx.defer_in(window, Self::open_asked);
        cx.notify();
    }
    fn search(&self) -> Option<Entity<InputState>> {
        Some(self.query.clone())
    }
}
impl Projects {
    fn open_asked(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(snapshot) = store(cx).snapshot.clone() else { return };
        let Some((project, dependency)) = self.asked.take() else { return };
        let Some(found) = snapshot.projects.iter().find(|item| item.id == project) else { return };
        self.split.focus(window, cx);
        // Its row has a place once it is drawn.
        cx.on_next_frame(window, |_, window, cx| {
            cx.on_next_frame(window, |this, _, cx| {
                reveal(this.row.get(), cx);
                cx.notify();
            });
            cx.notify();
        });
        if let Some(dependency) = dependency.filter(|id| found.dependencies.iter().any(|item| item.id == *id))
        {
            open_dependency(None, project, dependency, window, cx);
        }
    }
    fn select(&mut self, selection: Selection, window: &mut Window, cx: &mut Context<Self>) {
        self.selection = selection;
        self.split.show(window, cx);
        cx.notify();
    }

    fn body(
        &mut self,
        look: &Look,
        snapshot: &Arc<MonitoringSnapshot>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let version = store(cx).version;
        let all = self
            .all
            .get(version, || (open_projects(snapshot), version_drift(snapshot), drift_coverage(snapshot)));
        let search = self.query.read(cx).value().trim().to_lowercase();
        let (projects, drift, coverage) = &*all;
        let found = self.found.get((version, search.clone()), || {
            let matches = |item: &&OpenProject| {
                matches_project(&item.project, &search)
                    || item
                        .project
                        .dependencies
                        .iter()
                        .any(|dependency| matches_dependency(dependency, &search))
            };
            (projects.iter().filter(matches).cloned().collect(), Rc::new(matching(drift, &search)))
        });
        let (visible, drifting) = &*found;
        let drift_open = self.selection == Selection::Drift;
        let chosen = |item: &&OpenProject| self.selection == Selection::Project(item.project.id.clone());
        let current = if drift_open {
            None
        } else {
            visible.iter().find(chosen).or(visible.first()).map(|item| &item.project)
        };

        let mut rows = split_group(look, "Projects", Some(visible.len()), None);
        if visible.is_empty() {
            rows = rows.child(
                div()
                    .px(px(16.))
                    .py(px(4.))
                    .font_size(look, 12.)
                    .muted_text(look)
                    .child("No projects match this search."),
            );
        }
        for item in visible {
            let id = item.project.id.clone();
            let selected = current.is_some_and(|project| project.id == id);
            let row = project_row(
                look,
                item,
                snapshot,
                selected,
                &self.split,
                cx.listener(move |this, _, window, cx| {
                    this.select(Selection::Project(id.clone()), window, cx)
                }),
            );
            let (project, this) = (item.project.clone(), cx.weak_entity());
            let row = row.menu(Rc::new(move |_, cx| {
                let this = this.clone();
                let removed = move |cx: &mut App| {
                    let _ = this.update(cx, |this, cx| {
                        this.split.open = false;
                        cx.notify();
                    });
                };
                project_items(&project, Some(remove_item(&project, removed)), cx)
            }));
            rows = rows.child(if selected {
                let detail = self.detail.clone();
                div()
                    .relative()
                    .child(self.row.track())
                    // The selected project's own shortcuts work from its row too.
                    .on_key_down(move |event, window, cx| {
                        detail.update(cx, |detail, cx| detail.key(event, window, cx));
                    })
                    .child(row)
                    .into_any_element()
            } else {
                row.into_any_element()
            });
        }
        let about = match drift.len() {
            0 if coverage.compared == 0 => "Nothing to compare yet".into(),
            0 => {
                let matches = if coverage.compared == 1 { "matches" } else { "match" };
                let missing = match coverage.unchecked.len() {
                    0 => String::new(),
                    count => format!(" · {} not compared", plural(count, "target")),
                };
                format!("{} {matches}{missing}", plural(coverage.compared, "shared package"))
            }
            count => format!("{} at different versions", plural(count, "package")),
        };
        let across = split_group(look, "Across projects", None, None).child(
            SplitRow::new(
                "drift",
                "Version drift",
                cx.listener(|this, _, window, cx| this.select(Selection::Drift, window, cx)),
            )
            .current(drift_open, &self.split)
            .icon(split_glyph(look, "git-compare-arrows"))
            .detail(about)
            .trailing(split_chevron(look)),
        );

        let detail = if drift_open {
            vec![
                div()
                    .child(
                        heading("drift-title", "Version drift").font_size(look, 18.).strong(),
                    )
                    .child(div().mt(px(2.)).small(look).muted_text(look).child(
                        "Packages your projects use at different versions, and npm and Bun copies of the same global tool. Computed from collected evidence; it creates no notifications.",
                    ))
                    .into_any_element(),
                drift_table(look, drifting.clone(), drift.len(), coverage, snapshot, &search, window),
            ]
        } else if let Some(project) = current {
            self.detail.update(cx, |detail, _| detail.show(&project.id, &search));
            vec![view(&self.detail)]
        } else {
            let all = Button::new("show-all").label("Show all projects").on_press(cx.listener(
                |this, _, window, cx| {
                    this.query.update(cx, |query, cx| query.set_value("", window, cx));
                    cx.notify();
                },
            ));
            let text = "Search matches project names, folders, package managers, and the packages each project uses.";
            vec![
                empty_state(look, "No projects match this search", text, vec![all.into_any_element()])
                    .into_any_element(),
            ]
        };
        let label = if drift_open { "Version drift" } else { "Selected project" };
        let split = SplitView::new(
            &self.split,
            "Projects",
            label,
            "All projects",
            cx.listener(|this, _, window, cx| {
                this.split.back(window, cx);
                cx.notify();
            }),
        )
        .list([rows.into_any_element(), across.into_any_element()])
        .detail(detail);
        let search = Field::new(&self.query, "Search projects and dependencies").search().max_w(px(245.));
        div().child(row().justify_end().mb(px(13.)).child(search)).child(split).into_any_element()
    }
}
impl Render for Projects {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let store = store(cx);
        let (snapshot, connection) = (store.snapshot.clone(), store.connection);
        let can_add = store.connected() && !store.is_pending(action::ADD_PROJECT);
        let add = |id: &'static str| {
            Button::new(id).primary().label("Add project").disabled(!can_add).on_click(add_project::open)
        };
        let actions = vec![
            export_button(ExportScope::All, cx).into_any_element(),
            scan_button(ScanTarget::Projects, None, "Scan projects", Size::Small, None, cx)
                .variant(Variant::Default)
                .into_any_element(),
            add("add-project").small().icon("plus").into_any_element(),
        ];
        let progress = ScanProgress::local(cx).kind(TargetKind::Project);
        let body = match &snapshot {
            None if connection == Connection::Connecting => workspace_skeleton(&look, 3),
            None => empty_state(
                &look,
                "Waiting for your coordinator",
                "Connect to read your selected folders and saved project evidence.",
                Vec::new(),
            )
            .into_any_element(),
            Some(snapshot) if snapshot.projects.is_empty() => empty_state(
                &look,
                "Select your first project",
                "Start with an npm, pnpm, or Bun project. Supported manifests and lockfiles provide requested ranges, resolved versions, and source identities. No folder is scanned until you select it.",
                vec![add("add-first").into_any_element()],
            )
            .into_any_element(),
            Some(snapshot) => self.body(&look, snapshot, window, cx),
        };
        div()
            .child(page_heading(
                &look,
                "Projects",
                "What to fix, update, and review in each project, and the versions they do not share.",
                actions,
            ))
            .child(match cancel_scan_button(cx) {
                Some(cancel) => progress.cancel(cancel),
                None => progress,
            })
            .child(body)
    }
}
