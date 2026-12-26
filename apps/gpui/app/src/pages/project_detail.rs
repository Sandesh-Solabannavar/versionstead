//! Everything about one selected project, for Projects and for a connected PC's page.

use std::{collections::HashMap, rc::Rc, sync::Arc, time::Duration};

use gpui::{
    AnyElement, App, AppContext, Context, Div, Entity, EventEmitter, FocusHandle, FontWeight,
    InteractiveElement, IntoElement, KeyDownEvent, ParentElement, Render, Role, ScrollHandle, SharedString,
    Stateful, StatefulInteractiveElement, Styled, Task, Window, div, prelude::FluentBuilder, relative,
};
use serde_json::{Value, json};
use versionstead_core::{
    keys::{format_shortcut, platform_name},
    model::{
        ActionRun, ActionRunStatus, CheckStatus, Dependency, DependencyOrigin, EvidenceStatus, Finding,
        FindingKind, MonitoringSnapshot, PackageManager, Project, ProjectAction, ProjectMode, ProviderKind,
        Role as Use,
    },
    projects::{
        DependencyRow, DependencyTable, DependencyView, SecurityStep, copy_label, dependency_evidence,
        dependency_row_name, dependency_rows, dependency_table, row_upgrades, security_step, used_in,
        workspace_count,
    },
    settings::{SettingsPath, action_for_chord, command_runner_note},
    sources::safe_external_url,
    text::{Tone, now_ms, plural, plural_of},
    upgrade::{ProjectUpgradePlan, copy_all_text, project_upgrade_plan, upgrade_empty_text},
    versions::{CandidateKind, version_candidate},
    view::{self, AttentionFilter, Badge},
};

use super::shared::{
    MenuRun, OpenTarget, ScanTarget, error_text, form_actions, has_folder, open_project, package_items,
    project_items, scan_button,
};
use crate::{
    desktop::actions,
    layers::{self, LayerId, Place},
    nav::{self, Route},
    prefs::prefs,
    shell::chord,
    store::{Change, action, store, store_entity},
    ui::{
        Button, CommandBlock, Details, DialogFrame, DrawerFrame, Evidence, Glyph, Look, LookExt, Memo,
        MenuButton, MenuItem, Select, Size, Switch, Table, TextLink, badges, bullets, column, copy_text,
        detail_head, details_list, empty_state, evidence_badge, fail_into, finding_badges, look, notice,
        path_text, project_badge, px, release_facts, row, row_actions, scroll_area, split_glyph, subtext,
        tab, tab_strip, table_column, text_width, timestamp, tool_icon,
    },
};

/// The project shown was removed from monitoring.
pub struct Removed;

/// A project's evidence, and what does not depend on the search or the chosen filter.
struct Facts {
    project: Arc<Project>,
    findings: Vec<Finding>,
    rows: Vec<DependencyRow>,
    security: SecurityStep,
    plan: ProjectUpgradePlan,
}
struct Listing {
    table: DependencyTable,
    /// What each row's menu is named by.
    names: HashMap<String, String>,
    /// The widest Package, Version and Checks content, and the narrowest the last can be.
    widths: [f32; 4],
}

/// What to do next in a project, its packages, and the evidence behind them. The page that owns it calls
/// `show` as it renders and observes the store, which redraws this view too.
pub struct ProjectDetail {
    computer: Option<String>,
    project: String,
    search: String,
    chosen: Option<DependencyView>,
    tabs: Vec<FocusHandle>,
    facts: Memo<(u64, String, i64), Option<Facts>>,
    listing: Memo<(u64, String, String, Option<DependencyView>, u32), Listing>,
}
impl EventEmitter<Removed> for ProjectDetail {}
impl ProjectDetail {
    /// `computer` is the paired PC whose evidence the project is from. Its projects are view-only here:
    /// their scans and settings belong to that PC. `None` is this PC.
    pub fn new(computer: Option<String>, cx: &mut Context<Self>) -> Self {
        Self {
            computer,
            project: String::new(),
            search: String::new(),
            chosen: None,
            tabs: DependencyView::ALL.iter().map(|_| cx.focus_handle()).collect(),
            facts: Memo::default(),
            listing: Memo::default(),
        }
    }
    /// Shows this project; another one than before starts without a chosen filter. `search` is trimmed and
    /// in lower case.
    pub fn show(&mut self, project: &str, search: &str) {
        if self.project != project {
            self.project = project.into();
            self.chosen = None;
        }
        if self.search != search {
            self.search = search.into();
        }
    }
    /// Opens the project command whose shortcut was pressed. The page gives it the selected row's keys too.
    pub fn key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if event.is_held || self.computer.is_some() || layers::any_open(cx) {
            return;
        }
        let Some(project) = find_project(None, &self.project, cx) else { return };
        let Some(chord) = chord(&event.keystroke) else { return };
        let saved = project.actions.as_deref().unwrap_or_default();
        if let Some(action) = action_for_chord(saved, &chord, &prefs(cx).bindings).cloned() {
            cx.stop_propagation();
            open_action(&project, &action, window, cx);
        }
    }
    fn choose(&mut self, view: DependencyView, focus: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.chosen = Some(view);
        if focus && let Some(index) = DependencyView::ALL.iter().position(|item| *item == view) {
            window.focus(&self.tabs[index], cx);
        }
        cx.notify();
    }

    fn head(&self, look: &Look, project: &Arc<Project>, cx: &mut Context<Self>) -> AnyElement {
        let mut about = String::new();
        if project.package_manager != PackageManager::Unknown {
            about += &format!("{} · ", project.package_manager.as_str());
        }
        let repository = project.repository.as_ref().map(|repository| &repository.reference);
        if let Some(branch) = repository.or(project.git.as_ref().and_then(|git| git.branch.as_ref())) {
            about += &format!("{branch} · ");
        }
        let workspaces = workspace_count(project);
        if workspaces > 1 {
            about += &format!("{workspaces} workspaces · ");
        }
        let success = project.evidence.last_success.as_deref();
        about += match (success, &project.evidence.last_attempt) {
            (Some(_), _) => "checked ",
            (None, Some(_)) => "No successful scan yet",
            (None, None) => "Not scanned yet",
        };
        let own = self.computer.is_none();
        let mut actions = vec![evidence_badge(look, project.evidence.status).into_any_element()];
        if own {
            let id = Some(project.id.as_str());
            let scan =
                scan_button(ScanTarget::Projects, id, "Scan now", Size::Compact, Some(&project.name), cx);
            actions.push(scan.into_any_element());
        }
        let (item, this) = (project.clone(), cx.weak_entity());
        let more = row_actions("more", format!("More actions for {}", project.name), move |_, cx| {
            let this = this.clone();
            let removed = move |cx: &mut App| {
                let _ = this.update(cx, |_, cx| cx.emit(Removed));
            };
            project_items(&item, own.then(|| remove_item(&item, removed)), cx)
        });
        actions.push(more.into_any_element());
        detail_head(
            look,
            project_badge(look, &project.name, project.icon.as_ref(), 36.),
            project.name.clone(),
            row().flex_wrap().child(about).children(success.map(|time| timestamp(Some(time)))),
            actions,
        )
        .into_any_element()
    }
    fn place(&self, look: &Look, project: &Arc<Project>, cx: &App) -> AnyElement {
        row()
            .flex_wrap()
            .justify_between()
            .gap(px(9.))
            .child(path_text(project.path.clone()).max_w(px(600.)).mono(look).muted_text(look))
            .when(self.computer.is_none(), |this| {
                let (store, key) = (store(cx), action::project_mode(&project.id));
                let id = project.id.clone();
                let mode = Select::new(
                    "maintenance",
                    format!("Maintenance intent for {}", project.name),
                    project.mode,
                    [(ProjectMode::Maintained, "Maintained by me"), (ProjectMode::Watch, "Watch only")],
                    move |mode, _, cx| {
                        let path = format!("/api/projects/{id}");
                        Change::<Project>::new(path, json!({ "mode": mode }), "Maintenance intent saved.")
                            .method("PATCH")
                            .key(action::project_mode(&id))
                            .send(cx);
                    },
                )
                .small()
                .disabled(!store.connected() || store.is_pending(&key));
                this.child(
                    row()
                        .flex_wrap()
                        .gap(px(7.))
                        .child(mode)
                        .child(settings_link(project))
                        .children(commands_menu(project)),
                )
            })
            .into_any_element()
    }
    /// The three things there are to do in a project: fix, update, and review.
    fn next_steps(&self, look: &Look, facts: &Facts, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let Facts { project, rows, security, plan, .. } = facts;
        let cooldown = cooldown_days(self.computer.as_deref(), cx);
        let count = |view: DependencyView| rows.iter().filter(|row| row.views.contains(&view)).count();
        let (compatible, major) = (count(DependencyView::Compatible), count(DependencyView::Major));
        let name = &project.name;
        let copy = |id: &'static str, commands: Vec<String>, what: &str| {
            let label = copy_label(commands.len());
            let done = if commands.len() == 1 { "Command copied." } else { "Commands copied." };
            Button::new(id)
                .small()
                .icon("copy")
                .aria_label(format!("{label}: {what} for {name}"))
                .label(label)
                .on_click(move |_, cx| copy_text(&commands.join("\n"), done, cx))
        };
        let review = |id: &'static str, view: DependencyView, what: &str, cx: &mut Context<Self>| {
            Button::new(id)
                .small()
                .label("Review")
                .aria_label(format!("Review {what} for {name}"))
                .on_press(cx.listener(move |this, _, window, cx| this.choose(view, true, window, cx)))
        };
        let fix = if !security.commands.is_empty() {
            Some(copy("copy-fixes", security.commands.clone(), "security fixes").primary())
        } else {
            security
                .review
                .then(|| review("review-security", DependencyView::Security, "security findings", cx))
        };
        let (id, computer) = (project.id.clone(), self.computer.clone());
        let details = Button::new("upgrade-details")
            .small()
            .ghost()
            .label("Details")
            .aria_label(format!("Details: upgrade commands for {name}"))
            .on_click(move |window, cx| open_upgrades(computer.clone(), id.clone(), window, cx));
        let mut update = "Same major version.".to_owned();
        if cooldown > 0 {
            update += &format!(" Releases under {} old are held back.", plural(cooldown as usize, "day"));
        }
        let commands: Vec<_> = plan.commands.iter().map(|item| item.command.clone()).collect();
        let step =
            |icon: &'static str, end: Option<Button>, title: String, text: String, action: Option<Button>| {
                column()
                    .id(icon)
                    .flex_1()
                    .flex_basis(px(0.))
                    .min_w_0()
                    .items_start()
                    .gap(px(6.))
                    .p(px(14.))
                    .border_1()
                    .border_color(look.border)
                    .rounded(px(10.))
                    .bg(look.background)
                    .child(
                        row()
                            .w_full()
                            .justify_between()
                            .child(split_glyph(look, icon).bg(look.card))
                            .children(end),
                    )
                    .child(heading("step", title).mt(px(4.)).font_size(look, 14.).strong())
                    .child(
                        div().w_full().flex_1().mb(px(4.)).font_size(look, 12.).muted_text(look).child(text),
                    )
                    .children(action)
            };
        let single = crate::ui::narrow(window, 760.);
        div()
            .flex()
            .gap(px(12.))
            .when(single, |this| this.flex_col())
            .child(step("shield-alert", None, security.title.clone(), security.text.clone(), fix))
            .child(step(
                "arrow-up",
                Some(details),
                match compatible {
                    0 => "No compatible updates".into(),
                    count => plural(count, "compatible update"),
                },
                update,
                (!commands.is_empty()).then(|| copy("copy-updates", commands, "compatible updates")),
            ))
            .child(step(
                "arrow-up-right",
                None,
                if major > 0 { plural(major, "major update") } else { "No major updates".into() },
                "May break your code. Review one at a time.".into(),
                (major > 0).then(|| review("review-major", DependencyView::Major, "major updates", cx)),
            ))
            .into_any_element()
    }
    fn tabs(&self, look: &Look, listing: &Listing, project: &Project, cx: &mut Context<Self>) -> AnyElement {
        let this = cx.weak_entity();
        let tabs = listing.table.counts.iter().zip(&self.tabs).filter_map(|((view, count), focus)| {
            let (this, view) = (this.clone(), *view);
            (view == DependencyView::All || *count > 0).then(|| {
                tab(
                    look,
                    view.as_str(),
                    view.label(),
                    Some(*count),
                    listing.table.view == view,
                    move |window, cx| {
                        let _ = this.update(cx, |this, cx| this.choose(view, false, window, cx));
                    },
                )
                .track_focus(focus)
            })
        });
        tab_strip(look)
            .id("tabs")
            .role(Role::Group)
            .aria_label(format!("{} dependency visibility", project.name))
            .overflow_x_scroll()
            .children(tabs)
            .into_any_element()
    }
    fn table(&self, listing: &Rc<Listing>, facts: &Rc<Option<Facts>>, cx: &App) -> AnyElement {
        let Some(Facts { project, .. }) = &**facts else { return div().into_any_element() };
        let [package, version, checks, least] = listing.widths;
        let columns = vec![
            table_column("Package", 170., 1.).fit(package),
            table_column("Version", version, 1.).fit(version),
            table_column("Checks and findings", least, 1.).fit(checks),
            table_column("Actions", 50., 1.).fit(50.).hidden(),
        ];
        let id = format!("{}:{}", listing.table.view.as_str(), self.search);
        let (rows, project, computer) = (listing.clone(), project.clone(), self.computer.clone());
        let cooldown = cooldown_days(self.computer.as_deref(), cx);
        let label = format!("{} dependencies", project.name);
        let (listed, owner) = (listing.clone(), project.clone());
        Table::new(SharedString::from(id), label, columns, listing.table.rows.len(), move |index, _, cx| {
            let item = &rows.table.rows[index];
            let name = rows.names.get(&item.key).cloned().unwrap_or_default();
            dependency_cells(&look(cx), &project, item, name, computer.clone(), cooldown)
        })
        .menu(move |index, _, cx| dependency_items(&owner, &listed.table.rows[index], cx))
        .pad(10.)
        .into_any_element()
    }
}

impl Render for ProjectDetail {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let Some(snapshot) = evidence(self.computer.as_deref(), cx) else { return div().into_any_element() };
        let (version, now) = (store(cx).version, now_ms());
        let cooldown = cooldown_days(self.computer.as_deref(), cx);
        // A release leaves its cooldown as time passes, so the plan is made again every minute.
        let facts = self.facts.get((version, self.project.clone(), now / 60_000), || {
            let project = snapshot.projects.iter().find(|project| project.id == self.project)?.clone();
            let findings: Vec<_> = snapshot
                .findings
                .iter()
                .filter(|finding| finding.subject_id == project.id)
                .cloned()
                .collect();
            Some(Facts {
                rows: dependency_rows(&project, &findings),
                security: security_step(&project, &findings),
                plan: project_upgrade_plan(&project, &findings, false, cooldown, now),
                findings,
                project,
            })
        });
        let Some(Facts { project, findings, rows, .. }) = &*facts else { return div().into_any_element() };
        let sizes = (look.scale * 1000.) as u32 ^ look.table_font.unwrap_or(0.).to_bits();
        let key = (version, self.project.clone(), self.search.clone(), self.chosen, sizes);
        let listing = self.listing.get(key, || {
            let table = dependency_table(project, rows, &self.search, self.chosen);
            let names = view::unique_row_labels(&table.rows, dependency_row_name, |row| row.key.clone());
            let widths = column_widths(&look, &table.rows, cooldown, window);
            Listing { table, names, widths }
        });
        let own = self.computer.is_none();
        let status = project.evidence.status;
        let active = snapshot.scan_progress.as_ref().and_then(|progress| progress.active.as_ref());
        let scanning =
            status == EvidenceStatus::Scanning || active.is_some_and(|scan| scan.target_id == project.id);

        let mut blocks = vec![self.head(&look, project, cx), self.place(&look, project, cx)];
        if !project.evidence.errors.is_empty() {
            blocks.push(
                notice(&look, true)
                    .mt(px(-2.))
                    .child(heading("incomplete", "Incomplete checks").font_size(&look, 13.).strong())
                    .child(bullets(project.evidence.errors.clone()).mt(px(6.)))
                    .into_any_element(),
            );
        }
        blocks.extend(runtime_notice(&look, project, findings, &snapshot, own));
        if !project.dependencies.is_empty() {
            blocks.push(self.next_steps(&look, facts.as_ref().as_ref().unwrap(), window, cx));
            blocks.push(self.tabs(&look, &listing, project, cx));
            blocks.push(if listing.table.rows.is_empty() {
                let text = "Search matches package names, workspaces, and where a package comes from.";
                empty_state(&look, "No dependencies match this search", text, Vec::new()).into_any_element()
            } else {
                self.table(&listing, &facts, cx)
            });
        } else if scanning {
            blocks.push(
                div()
                    .id("scanning")
                    .role(Role::Status)
                    .muted_text(&look)
                    .child("Scanning… dependency records appear when this scan finishes.")
                    .into_any_element(),
            );
        } else {
            let (title, text) = if status == EvidenceStatus::NotScanned {
                (
                    "This project has not been scanned",
                    "Run a read-only scan to verify access and inspect supported project inputs.",
                )
            } else {
                (
                    "No dependency records collected",
                    "Review coverage and errors. Missing or unsupported inputs leave resolved dependency coverage incomplete.",
                )
            };
            let scan = own.then(|| {
                div()
                    .id("scan-empty")
                    .child(scan_button(
                        ScanTarget::Projects,
                        Some(&project.id),
                        "Scan now",
                        Size::Small,
                        None,
                        cx,
                    ))
                    .into_any_element()
            });
            blocks.push(empty_state(&look, title, text, scan.into_iter().collect()).into_any_element());
        }
        blocks.push(inputs(&look, project));
        column()
            .id(SharedString::from(project.id.clone()))
            .gap(px(16.))
            .on_key_down(cx.listener(Self::key))
            .children(blocks)
            .into_any_element()
    }
}

/// What the coordinator last said about this PC, or what a paired one last sent.
fn evidence(computer: Option<&str>, cx: &App) -> Option<Arc<MonitoringSnapshot>> {
    let store = store(cx);
    match computer {
        None => store.snapshot.clone(),
        Some(id) => store.computer_evidence.get(id).map(|evidence| evidence.snapshot.clone()),
    }
}
fn find_project(computer: Option<&str>, id: &str, cx: &App) -> Option<Arc<Project>> {
    evidence(computer, cx)?.projects.iter().find(|project| project.id == id).cloned()
}
fn cooldown_days(computer: Option<&str>, cx: &App) -> u32 {
    evidence(computer, cx).and_then(|snapshot| snapshot.settings.release_cooldown_days).unwrap_or(3)
}
fn lookup_label(status: CheckStatus) -> &'static str {
    match status {
        CheckStatus::Checked => "Checked",
        CheckStatus::NotChecked => "Not checked",
        CheckStatus::Failed => "Lookup failed",
        CheckStatus::Unsupported => "Not covered",
    }
}
pub(super) fn heading(id: &'static str, text: impl Into<SharedString>) -> Stateful<Div> {
    let text = text.into();
    div().id(id).role(Role::Heading).aria_label(text.clone()).child(text)
}
/// Text that wraps by word beside parts with another font or a tooltip, which one text element cannot hold.
pub fn words(text: &str) -> impl Iterator<Item = AnyElement> {
    text.split_inclusive(' ').map(|word| SharedString::from(word.to_owned()).into_any_element())
}
/// `.dialog-body > p`: a paragraph of 12px text, 12px below what is above it.
pub(super) fn paragraph(look: &Look) -> Div {
    div().mt(px(12.)).text_size(look.font(12.)).line_height(relative(1.7))
}
/// `paragraph`, for text with parts that are not plain text.
pub(super) fn mixed_paragraph(look: &Look, parts: impl IntoIterator<Item = AnyElement>) -> Div {
    paragraph(look).flex().flex_wrap().items_baseline().children(parts)
}
/// The parts of a sentence around a value in the monospace font.
pub(super) fn around(
    look: &Look,
    before: &str,
    value: impl Into<SharedString>,
    after: &str,
) -> Vec<AnyElement> {
    // The paragraph's line height: GPUI lines up boxes, not the text in them.
    let value =
        div().min_w_0().mono(look).line_height(look.font(20.4)).child(value.into()).into_any_element();
    words(before).chain([value]).chain(words(after)).collect()
}
/// `.item-label`: a row's name, which opens its details.
pub(super) fn item_label(
    look: &Look,
    label: impl Into<SharedString>,
    click: impl Fn(&mut Window, &mut App) + 'static,
) -> impl IntoElement {
    let (label, link) = (label.into(), look.link);
    div()
        .id("item")
        .role(Role::Button)
        .aria_label(label.clone())
        .max_w(px(260.))
        .text_size(look.table_font.map_or_else(|| look.font(12.), px))
        .line_height(relative(4. / 3.))
        .medium()
        .rounded(px(2.))
        .when(!look.word_wrap, |this| this.truncate())
        .focusable()
        .tab_index(0)
        .cursor_pointer()
        .hover(move |style| style.text_color(link))
        .focus_visible(|style| style.ring(look))
        .child(label)
        .on_click(move |_, window, cx| {
            cx.stop_propagation();
            click(window, cx);
        })
}

fn settings_link(project: &Project) -> TextLink {
    let key = match &project.repository {
        Some(repository) => format!("{}:{}", repository.provider.as_str(), repository.repository_id),
        None => format!("local:{}", project.id),
    };
    TextLink::new("project-settings", "Project settings", move |_, cx| {
        let (project, environment) = (Some(key.clone()), Some("local".into()));
        nav::go(Route::Settings { path: SettingsPath::Project, target: None, project, environment }, cx);
    })
}
/// The owner's saved commands. A repository has no folder to run them in.
fn commands_menu(project: &Arc<Project>) -> Option<MenuButton> {
    let saved = project.actions.as_ref().filter(|actions| !actions.is_empty())?;
    if project.repository.is_some() {
        return None;
    }
    let (saved, project) = (saved.clone(), project.clone());
    Some(MenuButton::new(
        "commands",
        |id| Button::new(id).size(Size::Compact).label("Actions"),
        move |_, _| {
            let item = |action: &ProjectAction| {
                let (project, saved) = (project.clone(), action.clone());
                let item = MenuItem::new(action.name.clone(), move |window, cx| {
                    open_action(&project, &saved, window, cx);
                })
                .leading("play");
                match action.shortcut.as_deref().filter(|shortcut| !shortcut.is_empty()) {
                    Some(shortcut) => item.detail(format_shortcut(shortcut, cfg!(target_os = "macos"))),
                    None => item,
                }
            };
            saved.iter().map(item).collect()
        },
    ))
}
fn runtime_notice(
    look: &Look,
    project: &Project,
    findings: &[Finding],
    snapshot: &MonitoringSnapshot,
    own: bool,
) -> Option<AnyElement> {
    let notices = view::runtime_notices(findings);
    if notices.is_empty() {
        return None;
    }
    let rules = snapshot.finding_rules.as_deref().unwrap_or_default();
    let lines = notices.iter().map(|item| {
        let rule = rules.iter().find(|rule| Some(&rule.id) == item.rule_id.as_ref());
        let rule = rule.map(|rule| format!(" ({})", view::rule_label(rule, now_ms()))).unwrap_or_default();
        format!("{}: {}{rule}", item.name, view::finding_summary(item))
    });
    let open = notices.iter().any(|item| item.rule_id.is_none());
    let filter = if open { AttentionFilter::Lifecycle } else { AttentionFilter::Suppressed };
    let review = TextLink::new("review-lifecycle", "Review in Needs attention", move |_, cx| {
        nav::go(Route::Attention { filter: Some(filter), item: None }, cx);
    })
    .aria_label(format!("Review in Needs attention: {}", project.name));
    Some(
        notice(look, false)
            .mt(px(-2.))
            .child(heading("runtime", "Runtime support").font_size(look, 13.).strong())
            .child(bullets(lines).mt(px(6.)))
            .when(own, |this| this.child(div().flex().mt(px(8.)).child(review)))
            .into_any_element(),
    )
}
/// The scan's inputs and what it covered, folded away at the end.
fn inputs(look: &Look, project: &Arc<Project>) -> AnyElement {
    const LABEL: &str = "Project inputs, scan evidence & coverage";
    let project = project.clone();
    Details::new("inputs", LABEL, LABEL, move |_, cx| {
        let look = crate::ui::look(cx);
        let repository = project.repository.as_ref().map(|repository| {
            let provider = if repository.provider == ProviderKind::Github { "GitHub" } else { "GitLab" };
            let commit = repository.commit.as_deref().unwrap_or("not yet checked");
            format!("{provider} · {} · Commit {commit}", repository.reference)
        });
        let git = project.git.as_ref().map(|git| {
            let branch = git.branch.as_deref().unwrap_or("Detached HEAD");
            let commit = git.commit.as_deref().unwrap_or("No commit");
            let state = if git.dirty { "Working tree has tracked changes" } else { "No tracked changes" };
            format!("Git · {branch} · {commit} · {state}")
        });
        let value = |label: &str, value: &str, mono: bool| {
            let value = div().min_w_0().medium().text_color(look.foreground).child(value.to_owned());
            div()
                .flex()
                .flex_wrap()
                .items_baseline()
                .max_w_full()
                .child(format!("{label}: "))
                .child(if mono { value.mono(&look) } else { value })
        };
        let path = |value: &Option<String>| value.clone().unwrap_or_else(|| "Not inspected".into());
        div()
            .children(repository)
            .children(git.map(|git| div().child(git)))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_baseline()
                    .gap_x(px(20.))
                    .gap_y(px(8.))
                    .pt(px(14.))
                    .pb(px(16.))
                    .font_size(&look, 10.)
                    .child(value("Package manager", project.package_manager.as_str(), false))
                    .child(value("Manifest", &path(&project.manifest_path), true))
                    .child(value("Lockfile", &path(&project.lockfile_path), true)),
            )
            .child(div().text_color(look.muted_foreground).child(
                Evidence::new(&project.evidence).fingerprint(project.input_fingerprint.clone().flatten()),
            ))
            .into_any_element()
    })
    .mt(px(-4.))
    .pt(px(12.))
    .border_t_1()
    .border_color(look.border)
    .small(look)
    .muted_text(look)
    .into_any_element()
}

/// The badges of a table row: how far its candidate moves, its advisories, and its findings' warnings.
fn check_badges(item: &DependencyRow, cooldown: u32) -> Vec<Badge> {
    let lead = &item.items[0];
    let candidate = lead.available_version.as_deref().or(lead.latest_version.as_deref());
    let mut list = Vec::new();
    if candidate.is_some() && lead.version_status == Some(CheckStatus::Checked) {
        list.extend(view::update_kind_badges(lead.resolved.as_deref(), candidate));
    }
    let (count, checked) = (lead.advisory_ids.len(), lead.advisory_status == CheckStatus::Checked);
    if count > 0 {
        let advisories = item.findings.iter().filter(|finding| finding.kind == FindingKind::Advisory);
        let label = if checked {
            plural_of(count, "known advisory", "known advisories")
        } else {
            format!("{} (previous, unverified)", plural_of(count, "advisory", "advisories"))
        };
        list.push(Badge::new(label, view::advisory_tone(advisories)));
    } else if !checked {
        let label = format!("Advisories: {}", lookup_label(lead.advisory_status).to_lowercase());
        list.push(Badge::new(label, Tone::Warning));
    }
    list.extend(view::package_signals(&item.findings, cooldown, now_ms()));
    list
}
/// Below a direct package's version: that its lookup found nothing, failed, or never ran.
fn version_note(lead: &Dependency) -> Option<String> {
    let candidate = lead.available_version.is_some() || lead.latest_version.is_some();
    if lead.role == Use::Transitive || (candidate && lead.version_status == Some(CheckStatus::Checked)) {
        return None;
    }
    Some(if candidate { "Previous, unverified".into() } else { version_candidate(lead, CandidateKind::Any) })
}
/// What the first page's columns need. See `TableColumn::fit`.
fn column_widths(look: &Look, rows: &[DependencyRow], cooldown: u32, window: &Window) -> [f32; 4] {
    const NORMAL: FontWeight = FontWeight::NORMAL;
    let size = |size: f32| look.table_font.unwrap_or(size * look.scale);
    let [mut package, mut version, mut least] = [0_f32; 3];
    let mut checks = text_width("Checks and findings", size(10.), NORMAL, window);
    for item in rows.iter().take(200) {
        let lead = &item.items[0];
        let name = text_width(&lead.name, size(12.), FontWeight::MEDIUM, window);
        let uses = text_width(&used_in(&item.items), size(10.), NORMAL, window);
        package = package.max(name.max(uses).min(260.));
        let mut change = text_width(lead.resolved.as_deref().unwrap_or("Unknown"), size(11.), NORMAL, window);
        if let Some(candidate) = lead.available_version.as_deref().or(lead.latest_version.as_deref()) {
            change += 27. + text_width(candidate, size(11.), FontWeight::SEMIBOLD, window);
        }
        let note =
            version_note(lead).map_or(0., |note| text_width(&note, size(10.), NORMAL, window).min(260.));
        version = version.max(change).max(note);
        let mut all = 0.;
        for badge in check_badges(item, cooldown) {
            let width = 14. + text_width(&badge.label, 12. * look.scale, FontWeight::MEDIUM, window);
            least = least.max(width);
            all += width + if all > 0. { 4. } else { 0. };
        }
        checks = checks.max(all.min(220.));
    }
    // The cells' own padding, and a pixel for rounding.
    [package + 51., version + 19., checks + 19., least + 19.]
}
/// What can be done with a dependency: its "…" menu and its row's right-click menu.
fn dependency_items(project: &Project, item: &DependencyRow, cx: &App) -> Vec<MenuItem> {
    let lead = &item.items[0];
    let package = (lead.origin == DependencyOrigin::Registry).then_some(lead.package_name.as_str());
    package_items(package, &row_upgrades(project, item), None, Some(project), cx)
}
fn dependency_cells(
    look: &Look,
    project: &Arc<Project>,
    item: &DependencyRow,
    name: String,
    computer: Option<String>,
    cooldown: u32,
) -> Vec<AnyElement> {
    let lead = &item.items[0];
    let candidate = lead.available_version.clone().or(lead.latest_version.clone());
    let (id, dependency) = (project.id.clone(), lead.id.clone());
    let package =
        row().gap(px(11.)).child(tool_icon(look, &lead.name, None, Some(&lead.package_name), 30.)).child(
            div()
                .min_w_0()
                .child(item_label(look, lead.name.clone(), move |window, cx| {
                    open_dependency(computer.clone(), id.clone(), dependency.clone(), window, cx);
                }))
                .child(subtext(look, used_in(&item.items)))
                .when(lead.package_name != lead.name, |this| {
                    this.child(subtext(look, format!("Alias: {}", lead.package_name)).font_family(look.mono))
                }),
        );
    let resolved = div()
        .when(candidate.is_some(), |this| this.muted_text(look))
        .child(lead.resolved.clone().unwrap_or_else(|| "Unknown".into()));
    let version = div()
        .child(row().gap(px(7.)).whitespace_nowrap().child(resolved).children(
            candidate.into_iter().flat_map(|candidate| {
                [
                    Glyph::new("arrow-right").size(13.).color(look.muted_foreground).into_any_element(),
                    div().strong().child(candidate).into_any_element(),
                ]
            }),
        ))
        .children(version_note(lead).map(|note| subtext(look, note)));
    let checks =
        row().flex_wrap().gap(px(4.)).max_w(px(220.)).children(badges(look, &check_badges(item, cooldown)));
    let (project, item) = (project.clone(), item.clone());
    let actions = row_actions("actions", format!("Actions for {name}"), move |_, cx| {
        dependency_items(&project, &item, cx)
    });
    vec![
        package.into_any_element(),
        version.into_any_element(),
        checks.into_any_element(),
        row().child(actions).into_any_element(),
    ]
}

struct DependencyDrawer {
    layer: LayerId,
    computer: Option<String>,
    project: String,
    dependency: String,
}
/// Opens "Dependency evidence" in a drawer. A project's table does this itself; a link to a dependency
/// does it too. `computer` is the paired PC the project is from.
pub fn open_dependency(
    computer: Option<String>,
    project: String,
    dependency: String,
    window: &mut Window,
    cx: &mut App,
) {
    layers::drawer(window, cx, |layer, _, cx| {
        cx.new(|cx| {
            cx.observe(&store_entity(cx), |this: &mut DependencyDrawer, _, cx| {
                let project = find_project(this.computer.as_deref(), &this.project, cx);
                // A scan can replace the record this shows.
                if !project
                    .is_some_and(|project| project.dependencies.iter().any(|item| item.id == this.dependency))
                {
                    layers::close(this.layer, cx);
                }
                cx.notify();
            })
            .detach();
            DependencyDrawer { layer, computer, project, dependency }
        })
    });
}
impl Render for DependencyDrawer {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let snapshot = evidence(self.computer.as_deref(), cx);
        let project = find_project(self.computer.as_deref(), &self.project, cx);
        let found = snapshot.zip(project).and_then(|(snapshot, project)| {
            let item = project.dependencies.iter().find(|item| item.id == self.dependency)?.clone();
            Some((snapshot, project, item))
        });
        let body = match found {
            Some((snapshot, project, item)) => {
                dependency_body(&look, &snapshot, &project, &item).into_any_element()
            }
            None => div().into_any_element(),
        };
        DrawerFrame::new(self.layer, "Dependency evidence", body)
    }
}
fn dependency_body(look: &Look, snapshot: &MonitoringSnapshot, project: &Project, item: &Dependency) -> Div {
    let recorded: Vec<_> =
        snapshot.findings.iter().filter(|finding| finding.subject_id == project.id).cloned().collect();
    let found = dependency_evidence(project, item, &recorded);
    let cooldown = snapshot.settings.release_cooldown_days.unwrap_or(3);
    let text = |text: String| SharedString::from(text).into_any_element();
    let mono = |text: &str| div().mono(look).child(text.to_owned()).into_any_element();
    let uses = column().gap(px(4.)).children(found.uses.iter().map(|item| {
        let role = match (item.role, &item.requested) {
            (Use::Transitive, _) => "Transitive dependency".into(),
            (role, requested) => {
                format!("{} · {}", requested.as_deref().unwrap_or("No range recorded"), role.as_str())
            }
        };
        div()
            .flex()
            .flex_wrap()
            .gap_x(px(10.))
            .gap_y(px(2.))
            .child(div().mono(look).child(view::workspace_label(&item.importer).to_owned()))
            .child(div().muted_text(look).child(role))
    }));
    let facts = [
        ("Package identity", mono(&item.package_name)),
        ("Resolved version", mono(item.resolved.as_deref().unwrap_or("Unknown"))),
        ("Compatible candidate", mono(&version_candidate(item, CandidateKind::Compatible))),
        ("Latest at source", mono(&version_candidate(item, CandidateKind::Latest))),
        (
            "Version lookup",
            text(
                match item.version_status {
                    Some(CheckStatus::Checked) => "Checked at scan time",
                    Some(CheckStatus::Failed) => "Failed · previous candidates unverified",
                    Some(CheckStatus::Unsupported) => "No registry version coverage",
                    _ => "Not checked",
                }
                .into(),
            ),
        ),
        ("Origin", text(item.origin.as_str().into())),
        (if found.uses.len() > 1 { "Workspaces" } else { "Workspace" }, uses.into_any_element()),
        ("Advisory lookup", text(lookup_label(item.advisory_status).into())),
        (
            "Advisory identifiers",
            text(match item.advisory_status {
                _ if !item.advisory_ids.is_empty() => item.advisory_ids.join(", "),
                CheckStatus::Checked => "No known matches at scan time".into(),
                _ => "Not established".into(),
            }),
        ),
        ("Lockfile input", mono(project.lockfile_path.as_deref().unwrap_or("Missing"))),
    ];
    let findings = found.findings.iter().map(|finding| {
        let mut facts = vec![
            ("Source", text(finding.source.clone())),
            ("Last seen", timestamp(Some(&finding.last_seen_at))),
        ];
        match finding.kind {
            FindingKind::Advisory => facts.push((
                "Provider-listed fixed boundary",
                mono(finding.available_version.as_deref().unwrap_or("Not established")),
            )),
            FindingKind::Update => facts.extend(release_facts(finding, cooldown)),
            _ => {}
        }
        let source = finding.advisory_url.as_deref().and_then(safe_external_url);
        div()
            .id(SharedString::from(finding.id.clone()))
            .child(finding_badges(look, finding, cooldown).gap(px(4.)).max_w(px(220.)))
            .child(paragraph(look).mt_0().child(finding.description.clone()))
            .child(details_list(look, facts))
            .children(source.map(|url| {
                // Padding: a margin would collapse into the list's.
                div().flex().pt(px(12.)).child(TextLink::external("advisory", "Open advisory source ↗", url))
            }))
    });
    div()
        .child(heading("name", item.name.clone()).mt(px(14.)).font_size(look, 16.).strong())
        .child(details_list(look, facts))
        .when(!found.findings.is_empty(), |this| {
            this.child(
                div()
                    .id("findings")
                    .pt(px(10.))
                    .border_t_1()
                    .border_color(look.border)
                    .child(heading("title", "Package findings").mt(px(14.)).mb(px(8.)).font_size(look, 13.).strong())
                    .children(findings),
            )
        })
        .child(Evidence::new(&project.evidence).fingerprint(project.input_fingerprint.clone().flatten()))
        .child(
            notice(look, false)
                .mt_0()
                .text_size(look.font(12.))
                .line_height(relative(1.7))
                .child("Requested ranges and resolved versions are separate evidence. Git, workspace, local, and unsupported sources do not inherit registry update or advisory coverage."),
        )
}

/// Copyable commands for a project's available updates, one per workspace and dependency type.
struct Upgrades {
    layer: LayerId,
    computer: Option<String>,
    project: String,
    major: bool,
    status: SharedString,
    /// The switch: what the dialog is about has focus first.
    focus: FocusHandle,
}
fn open_upgrades(computer: Option<String>, project: String, window: &mut Window, cx: &mut App) {
    // Near the top, as the web shows it.
    layers::open(Place::Top { width: 500., top: 16. }, window, cx, |layer, window, cx| {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        cx.new(|cx| {
            cx.observe(&store_entity(cx), |this: &mut Upgrades, _, cx| {
                if find_project(this.computer.as_deref(), &this.project, cx).is_none() {
                    layers::close(this.layer, cx);
                }
                cx.notify();
            })
            .detach();
            Upgrades { layer, computer, project, major: false, status: "".into(), focus }
        })
    });
}
impl Upgrades {
    fn say(this: &Entity<Self>, text: &'static str) -> impl Fn(&mut App) + 'static {
        let this = this.downgrade();
        move |cx| {
            let _ = this.update(cx, |this, cx| {
                this.status = text.into();
                cx.notify();
            });
        }
    }
}
impl Render for Upgrades {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let (layer, major) = (self.layer, self.major);
        let snapshot = evidence(self.computer.as_deref(), cx);
        let project = find_project(self.computer.as_deref(), &self.project, cx);
        let Some((snapshot, project)) = snapshot.zip(project) else {
            return DialogFrame::new(layer, "Upgrade commands", div());
        };
        let findings: Vec<_> =
            snapshot.findings.iter().filter(|finding| finding.subject_id == project.id).cloned().collect();
        let cooldown = cooldown_days(self.computer.as_deref(), cx);
        let plan = project_upgrade_plan(&project, &findings, major, cooldown, now_ms());
        let quiet = |text: String| paragraph(&look).muted_text(&look).child(text);
        let this = cx.entity();
        let switch = Switch::new("major", "Include major updates", major, {
            let this = this.clone();
            move |major, _, cx| {
                this.update(cx, |this, cx| {
                    (this.major, this.status) = (major, "".into());
                    cx.notify();
                });
            }
        })
        .track_focus(&self.focus);
        let mut scanned: Vec<_> = words("Based on the last successful scan, ").collect();
        scanned.push(
            row().child(timestamp(project.evidence.last_success.as_deref())).child(". ").into_any_element(),
        );
        if let Some(text) = view::latest_scan_notice(project.evidence.status) {
            scanned.push(div().text_color(look.destructive).child(text).into_any_element());
        }
        let commands = plan.commands.iter().enumerate().map(|(index, item)| {
            column()
                .gap(px(4.))
                .child(div().small(&look).child(format!(
                    "{} · {}",
                    item.place,
                    plural(item.packages, "package")
                )))
                .child(
                    CommandBlock::new(
                        ("command", index),
                        item.command.clone(),
                        format!("Copy upgrade command for {}", item.place),
                    )
                    .say(Self::say(&this, "Command copied.")),
                )
        });
        let (folder, place) = match &project.repository {
            Some(repository) => ("Run from your clone of ", &repository.url),
            None => ("Run from the folder ", &project.path),
        };
        let one = |count: usize, one: &'static str, many: &'static str| if count == 1 { one } else { many };
        let mut notes = Vec::new();
        if plan.unchecked > 0 {
            notes.push(format!(
                "{} could not be checked, so no command is offered for {}.",
                plural(plan.unchecked, "package"),
                one(plan.unchecked, "it", "them")
            ));
        }
        if plan.unsupported > 0 {
            notes.push(format!(
                "{} {} no safe command (an alias, a workspace path that cannot be quoted, or a package manager Versionstead has no command for); the row menu still copies the package name.",
                plural(plan.unsupported, "package"),
                one(plan.unsupported, "has", "have")
            ));
        }
        if plan.held > 0 {
            notes.push(format!(
                "{} {} left out.",
                plural(plan.held, "snoozed or ignored package"),
                one(plan.held, "is", "are")
            ));
        }
        if plan.too_new > 0 {
            notes.push(format!(
                "{} released within the release cooldown {} left out until {} old enough (Settings › Scanning); the Projects table says when.",
                plural(plan.too_new, "package"),
                one(plan.too_new, "is", "are"),
                one(plan.too_new, "it is", "they are")
            ));
        }
        if !plan.commands.is_empty() {
            notes.push(format!(
                "The release cooldown holds back only releases with a known date. A release with no known date{} is included.",
                if major { ", or a latest release newer than the compatible update," } else { "" }
            ));
        }
        let (text, done) = (
            copy_all_text(&plan),
            one(plan.commands.len(), "Upgrade command copied.", "Upgrade commands copied."),
        );
        let say = Self::say(&this, done);
        let terminal = (!plan.commands.is_empty() && has_folder(&project, cx)).then(|| {
            let (id, this) = (project.id.clone(), this.downgrade());
            Button::new("terminal").label("Open terminal here").on_click(move |_, cx| {
                let this = this.clone();
                let failed = move |error: &'static str, cx: &mut App| {
                    let _ = this.update(cx, |this, cx| {
                        this.status = error.into();
                        cx.notify();
                    });
                };
                open_project(&id, OpenTarget::Terminal, failed, cx);
            })
        });
        let body = div()
            .child(row().gap(px(8.)).child(switch).child(div().small(&look).child("Include major updates")))
            .child(quiet(
                if major {
                    "Each package moves to its latest release, including major versions."
                } else {
                    "Compatible updates only: no package changes its major version."
                }
                .into(),
            ))
            .child(mixed_paragraph(&look, scanned).muted_text(&look))
            .map(|this| {
                if plan.commands.is_empty() {
                    return this.child(quiet(upgrade_empty_text(plan.unchecked, major).into()));
                }
                this.child(column().mt(px(12.)).gap(px(8.)).children(commands)).child(
                    mixed_paragraph(&look, around(&look, folder, place.clone(), ".")).muted_text(&look),
                )
            })
            .children(notes.into_iter().map(quiet))
            .child(
                paragraph(&look)
                    .id("status")
                    .role(Role::Status)
                    .aria_label(self.status.clone())
                    .min_h(px(20.))
                    .muted_text(&look)
                    .child(self.status.clone()),
            )
            .child(
                form_actions()
                    .child(
                        Button::new("close").label("Close").on_click(move |_, cx| layers::close(layer, cx)),
                    )
                    .children(terminal)
                    .child(
                        Button::new("copy-all")
                            .primary()
                            .icon("copy")
                            .label("Copy all")
                            .disabled(plan.commands.is_empty())
                            .on_click(move |_, cx| {
                                cx.write_to_clipboard(gpui::ClipboardItem::new_string(text.clone()));
                                say(cx);
                            }),
                    ),
            );
        DialogFrame::new(layer, format!("Upgrade commands for {}", project.name), body)
            .description("Copy only. Versionstead never runs installs in project folders.")
    }
}

/// A menu's "Remove from monitoring…". `removed` runs once the project is gone.
pub fn remove_item(project: &Project, removed: impl Fn(&mut App) + 'static) -> MenuRun {
    let (id, name, removed) = (project.id.clone(), project.name.clone(), Rc::new(removed));
    Rc::new(move |window, cx| {
        let removed = removed.clone();
        remove_project(&id, &name, window, cx, move |cx| removed(cx));
    })
}
/// Confirms removing a project. A failure shows here, and the dialog stays until the request ends.
struct RemoveProject {
    layer: LayerId,
    id: String,
    name: String,
    error: Option<SharedString>,
    removed: Rc<dyn Fn(&mut App)>,
}
fn remove_project(
    id: &str,
    name: &str,
    window: &mut Window,
    cx: &mut App,
    removed: impl Fn(&mut App) + 'static,
) {
    let (id, name) = (id.to_owned(), name.to_owned());
    layers::dialog(window, cx, |layer, _, cx| {
        cx.new(|cx| {
            cx.observe(&store_entity(cx), |this: &mut RemoveProject, _, cx| {
                let removing = store(cx).is_pending(&action::remove_project(&this.id));
                layers::set_dismissible(this.layer, !removing, cx);
                if !removing && find_project(None, &this.id, cx).is_none() {
                    layers::close(this.layer, cx);
                }
                cx.notify();
            })
            .detach();
            RemoveProject { layer, id, name, error: None, removed: Rc::new(removed) }
        })
    });
}
impl RemoveProject {
    fn remove(&mut self, cx: &mut Context<Self>) {
        self.error = None;
        let failed = fail_into(&cx.weak_entity(), |this, error| this.error = Some(error.into()));
        let (layer, removed) = (self.layer, self.removed.clone());
        Change::<Value>::new(
            format!("/api/projects/{}", self.id),
            json!({}),
            "Project removed from monitoring.",
        )
        .method("DELETE")
        .key(action::remove_project(&self.id))
        .on_error(failed)
        .then(move |result, cx| {
            if result.is_some() {
                layers::close(layer, cx);
                removed(cx);
            }
        })
        .send(cx);
    }
}
impl Render for RemoveProject {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let (layer, store) = (self.layer, store(cx));
        let removing = store.is_pending(&action::remove_project(&self.id));
        let body = div()
            .child(paragraph(&look).child(
                "Remove this folder from monitoring. Its source files and installed dependencies will remain untouched.",
            ))
            .children(self.error.clone().map(|error| paragraph(&look).child(error_text(&look, error))))
            .child(
                form_actions()
                    .child(
                        Button::new("cancel")
                            .label("Cancel")
                            .disabled(removing)
                            .on_click(move |_, cx| layers::close(layer, cx)),
                    )
                    .child(
                        Button::new("remove")
                            .danger()
                            .label("Remove from monitoring")
                            .disabled(!store.connected() || removing)
                            .on_press(cx.listener(|this, _, _, cx| this.remove(cx))),
                    ),
            );
        DialogFrame::new(layer, format!("Remove {}?", self.name), body)
    }
}

/// A saved project command: what it will run, and the output of its latest run. Opening it runs nothing.
struct ActionOutput {
    layer: LayerId,
    project: Arc<Project>,
    action: ProjectAction,
    run: Option<ActionRun>,
    shell: Option<String>,
    pending: bool,
    error: Option<SharedString>,
    scroll: ScrollHandle,
    poll: Option<Task<()>>,
}
pub(super) fn open_action(project: &Arc<Project>, action: &ProjectAction, window: &mut Window, cx: &mut App) {
    let (project, action) = (project.clone(), action.clone());
    layers::open(Place::Dialog(800.), window, cx, |layer, _, cx| {
        cx.new(|cx| {
            let this = cx.weak_entity();
            // Without an answer the dialog says "your login shell" and does not name it.
            actions::shell(
                move |shell, cx| {
                    let _ = this.update(cx, |this: &mut ActionOutput, cx| {
                        this.shell = shell.ok();
                        cx.notify();
                    });
                },
                cx,
            );
            let this = cx.weak_entity();
            actions::latest(
                &project.id,
                &action.id,
                move |result, cx| {
                    let _ = this.update(cx, |this, cx| {
                        this.pending = false;
                        match result {
                            Ok(Some(run)) => this.show(run, cx),
                            Ok(None) => {}
                            Err(_) => this.error = Some("The command status could not be read.".into()),
                        }
                        cx.notify();
                    });
                },
                cx,
            );
            let scroll = ScrollHandle::new();
            ActionOutput {
                layer,
                project,
                action,
                run: None,
                shell: None,
                pending: true,
                error: None,
                scroll,
                poll: None,
            }
        })
    });
}
impl ActionOutput {
    /// Shows a run, and reads it twice a second until it ends.
    fn show(&mut self, run: ActionRun, cx: &mut Context<Self>) {
        self.poll = (run.status == ActionRunStatus::Running).then(|| {
            let id = run.id.clone();
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(Duration::from_millis(500)).await;
                let _ = this.update(cx, |_, cx| {
                    let this = cx.weak_entity();
                    actions::status(&id, move |result, cx| Self::polled(&this, result, cx), cx);
                });
            })
        });
        self.run = Some(run);
        cx.notify();
    }
    fn polled(this: &gpui::WeakEntity<Self>, result: Result<ActionRun, String>, cx: &mut App) {
        let _ = this.update(cx, |this, cx| match result {
            // A run started or stopped meanwhile is newer than this answer.
            Ok(run)
                if this
                    .run
                    .as_ref()
                    .is_some_and(|held| held.id == run.id && held.status == ActionRunStatus::Running) =>
            {
                this.show(run, cx);
            }
            Ok(_) => {}
            Err(_) => {
                this.error = Some("Command status is unavailable. Reopen this dialog to reconnect.".into());
                if let Some(run) = this.run.clone() {
                    this.show(run, cx);
                }
            }
        });
    }
    fn perform(&mut self, stop: bool, cx: &mut Context<Self>) {
        if self.pending {
            return;
        }
        (self.pending, self.error) = (true, None);
        cx.notify();
        let this = cx.weak_entity();
        let done = move |result: Result<ActionRun, String>, cx: &mut App| {
            let _ = this.update(cx, |this, cx| {
                this.pending = false;
                match result {
                    Ok(run) => this.show(run, cx),
                    Err(error) => this.error = Some(error.into()),
                }
                cx.notify();
            });
        };
        match &self.run {
            Some(run) if stop => actions::stop(&run.id, done, cx),
            _ => actions::run(&self.project.id, &self.action, done, cx),
        }
    }
}
impl Render for ActionOutput {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let layer = self.layer;
        let run_now = self.run.as_ref();
        let running = run_now.is_some_and(|run| run.status == ActionRunStatus::Running);
        let quiet = |text: &str| paragraph(&look).muted_text(&look).child(text.to_owned());
        let status: SharedString = match run_now {
            None => "Ready to run".into(),
            Some(run) => {
                let exit = run.exit_code.map(|code| format!(" · Exit {code}")).unwrap_or_default();
                format!("{}{exit}", run.status.as_str()).into()
            }
        };
        let code =
            || div().font_family(look.mono).p(px(12.)).border_1().border_color(look.border).rounded(px(8.));
        let output = run_now.map(|run| {
            let text =
                if run.output.is_empty() { "Waiting for output…".into() } else { run.output.clone() };
            code()
                .id("output-frame")
                .role(Role::Group)
                .aria_label("Command output")
                .mt(px(13.))
                .p(px(14.))
                .bg(look.background)
                .text_size(px(13.))
                .line_height(relative(1.5))
                .child(scroll_area("output", &self.scroll).max_h(px(310.)).child(text))
        });
        let error = self.error.clone().or_else(|| run_now?.error.clone().map(Into::into));
        let main = if running {
            Button::new("stop")
                .danger()
                .label("Stop command")
                .disabled(self.pending)
                .on_press(cx.listener(|this, _, _, cx| this.perform(true, cx)))
        } else {
            Button::new("run")
                .primary()
                .icon("play")
                .label(match (self.pending, run_now) {
                    (true, _) => "Starting…",
                    (_, Some(_)) => "Run again",
                    _ => "Run command",
                })
                .disabled(self.pending)
                .on_press(cx.listener(|this, _, _, cx| this.perform(false, cx)))
        };
        let changed = run_now.is_some_and(|run| run.command != self.action.command);
        let body = div()
            .child(code().bg(look.card).text_size(px(13.)).line_height(relative(1.5)).child(self.action.command.clone()))
            .when(changed, |this| {
                this.child(quiet(
                    "The saved command changed since this output was collected. Run again uses the command shown above.",
                ))
            })
            .child(quiet(&self.project.path))
            .child(paragraph(&look).id("status").role(Role::Status).aria_label(status.clone()).child(status))
            .children(output)
            .children(error.map(|error| paragraph(&look).child(error_text(&look, error))))
            .child(
                row()
                    .gap(px(8.))
                    .child(Button::new("close").label("Close").on_click(move |_, cx| layers::close(layer, cx)))
                    .child(main),
            )
            .child(quiet(
                "Commands run only when you launch them. Output stays in this desktop session. Stop, output limits, the ten-minute deadline, and Quit UI end tracked commands.",
            ));
        let runner = command_runner_note(platform_name(), self.shell.as_deref());
        DialogFrame::new(layer, self.action.name.clone(), body)
            .description(format!("Manual command in {}.{runner}", self.project.name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_package_that_was_not_checked_never_looks_clean() {
        let row = |advisories: &str, versions: &str, ids: &[&str]| {
            let item = serde_json::from_value::<Dependency>(serde_json::json!({
                "id": "ws", "name": "ws", "packageName": "ws", "requested": "^8.0.0", "requestedRange": "^8.0.0",
                "resolved": "8.0.0", "origin": "registry", "role": "production", "importer": ".",
                "availableVersion": "8.1.0", "latestVersion": "8.1.0", "versionSource": "npm registry",
                "versionStatus": versions, "advisoryStatus": advisories, "advisoryIds": ids,
            }));
            DependencyRow {
                key: "ws".into(),
                items: vec![item.unwrap()],
                findings: Vec::new(),
                views: Vec::new(),
            }
        };
        let labels = |row| check_badges(&row, 3).into_iter().map(|badge| badge.label).collect::<Vec<_>>();
        assert_eq!(labels(row("checked", "checked", &[])), ["Minor"]);
        assert_eq!(labels(row("failed", "checked", &[])), ["Minor", "Advisories: lookup failed"]);
        // Ids from an earlier check stay, marked as such; a stale update is not offered as one.
        assert_eq!(labels(row("failed", "failed", &["GHSA-1"])), ["1 advisory (previous, unverified)"]);
        assert_eq!(
            version_note(&row("checked", "failed", &[]).items[0]).as_deref(),
            Some("Previous, unverified")
        );
    }
}
