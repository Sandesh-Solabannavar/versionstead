//! "Needs attention": a queue of what the owner can fix now, what can wait and what was not checked,
//! beside the detail of the selected row; and the lists of hidden and resolved findings.

mod detail;
pub mod findings;
mod rules;

use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
    sync::Arc,
};

use gpui::{
    AnyElement, AppContext, Context, Entity, FocusHandle, InteractiveElement, IntoElement, ParentElement,
    Render, Role, SharedString, StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder,
};
use gpui_component::input::{InputEvent, InputState};
use serde_json::json;
use versionstead_core::{
    attention::{
        AttentionQueue, FindingSection, PackageItem, attention_queue, current_row, finding_names, gap_key,
        gap_summary, major_updates, queue_kind,
    },
    computers::{LatestEvidence, latest_evidence},
    exports::ExportScope,
    model::{ConnectedComputer, FindingKind, MonitoringSnapshot, TargetKind},
    text::{noun, now_ms, plural, plural_of},
    view::{
        AttentionFilter, AttentionGroup, attention_groups, finding_total, local_only_filter,
        newest_detection, rule_label, suppressed_count, unique_row_labels,
    },
};

use self::{
    findings::{TableActions, TableContext, finding_sections, resolved_section},
    rules::{Recover, neighbour},
};
use super::{
    Page,
    shared::{
        ScanTarget, cancel_scan_button, export_button, retry_failed_button, scan_button, workspace_skeleton,
    },
};
use crate::{
    layers,
    nav::{self, Route},
    store::{Change, Connection, action, store, store_entity},
    ui::{
        Button, Field, Look, LookExt, Memo, ScanProgress, Select, Size, SplitRow, SplitState, SplitView,
        TextLink, column, empty_state, inline, look, narrow, page_heading, px, row, severity, split_chevron,
        split_glyph, split_group, tab, tab_strip, timestamp, tool_icon,
    },
};

/// How many packages only others bring in show before "Show more".
const INDIRECT_LIMIT: usize = 5;

pub struct Attention {
    filter: AttentionFilter,
    search: Entity<InputState>,
    /// The device or project whose findings show, or "all".
    target: String,
    /// The selected row's key and place, so a row that leaves hands over to the one now there.
    selection: (String, usize),
    show_all: bool,
    split: SplitState,
    picked: HashSet<String>,
    /// A bulk rule is being saved.
    busy: bool,
    /// The minute is in the key because evidence also becomes stale with time.
    memo: Memo<(u64, i64, AttentionFilter, String, String), Derived>,
    /// What was drawn last, for actions on the rows on screen.
    shown: Option<Rc<Derived>>,
    current: Option<String>,
    recover: Option<Recover>,
    /// The row that focus was moved to when its neighbour left, and the handle it has.
    focused: Option<(String, FocusHandle)>,
    /// The pressed filter tab.
    tab: FocusHandle,
}

/// Everything read from the snapshot under the current filter, target and search.
struct Derived {
    groups: Vec<Arc<AttentionGroup>>,
    queue: AttentionQueue,
    /// Every row of the queue, in order.
    rows: Vec<String>,
    updates: Rc<Vec<FindingSection>>,
    lifecycle: Rc<Vec<FindingSection>>,
    other: Rc<Vec<FindingSection>>,
    /// The hidden or resolved findings of each target.
    listed: Rc<Vec<FindingSection>>,
    /// The findings a checkbox can choose, in order.
    selectable: Vec<String>,
    rules: Rc<HashMap<String, String>>,
    resolved_at: Rc<HashMap<String, String>>,
    new: usize,
    resolved: usize,
    hidden: usize,
    /// How many targets of each connected PC need attention.
    remote: HashMap<String, usize>,
}
impl Derived {
    fn section(&self, key: &str) -> Option<(&'static str, &'static str, &Rc<Vec<FindingSection>>)> {
        Some(match key {
            "updates" => (
                "Routine updates",
                "Newer releases with no advisory behind them. Copy a command from a row's menu.",
                &self.updates,
            ),
            "lifecycle" => (
                "Lifecycle notices",
                "Runtimes near or past end of support, and packages their publisher deprecated.",
                &self.lifecycle,
            ),
            "other" => ("Other findings", "Reported by a newer Versionstead than this one.", &self.other),
            _ => return None,
        })
    }
}
fn derive(
    snapshot: &MonitoringSnapshot,
    filter: AttentionFilter,
    target: &str,
    search: &str,
    now: i64,
    cx: &gpui::App,
) -> Derived {
    let kind = queue_kind(filter);
    let view = if kind.is_some() { AttentionFilter::All } else { filter };
    let mut groups = attention_groups(snapshot, view, search, Some(now));
    groups.retain(|group| target == "all" || group.id == target);
    let local = local_only_filter(view);
    let queue = attention_queue(
        if local { &[] } else { &groups },
        view == AttentionFilter::All && search.trim().is_empty(),
    );
    // These tabs count what they list, from the same views.
    let total = |change| {
        let groups = attention_groups(snapshot, change, "", None);
        finding_total(groups.iter().flat_map(|group| &group.findings), &snapshot.device.id)
    };
    let section = |group: &Arc<AttentionGroup>| FindingSection {
        group: group.clone(),
        findings: group.findings.clone(),
    };
    // A rule and a resolved history live on the PC that made them, so Snoozed & ignored and Resolved
    // list only this PC's own findings: a connected PC's evidence carries neither.
    // ponytail: a connected PC's hidden and resolved findings are reviewed on that PC; list them here
    // only if rules or resolved history are ever shared between PCs.
    let evidence = store(cx).computer_evidence.iter().filter(|_| !local_only_filter(filter));
    Derived {
        rows: queue.row_keys(),
        updates: Rc::new(queue.updates.clone()),
        lifecycle: Rc::new(queue.lifecycle.clone()),
        other: Rc::new(queue.other.clone()),
        listed: Rc::new(groups.iter().filter(|_| local).map(section).collect()),
        selectable: groups
            .iter()
            .filter(|_| !local)
            .flat_map(|group| &group.findings)
            .filter(|finding| finding.kind != FindingKind::Coverage)
            .map(|finding| finding.id.clone())
            .collect(),
        rules: Rc::new(
            snapshot
                .finding_rules
                .iter()
                .flatten()
                .map(|rule| (rule.id.clone(), rule_label(rule, now)))
                .collect(),
        ),
        resolved_at: Rc::new(
            snapshot
                .resolved_findings
                .iter()
                .flatten()
                .map(|item| (item.finding.id.clone(), item.resolved_at.clone()))
                .collect(),
        ),
        new: total(AttentionFilter::New),
        resolved: total(AttentionFilter::Resolved),
        hidden: suppressed_count(snapshot),
        remote: evidence
            .map(|(id, evidence)| {
                (id.clone(), attention_groups(&evidence.snapshot, filter, search, Some(now)).len())
            })
            .collect(),
        groups,
        queue,
    }
}
fn rule_targets(item: &PackageItem) -> Vec<String> {
    item.rule_targets.iter().map(|finding| finding.id.clone()).collect()
}
/// What a rule can hide of a target whose checks have gaps.
fn gap_targets(group: &AttentionGroup) -> Vec<String> {
    let gaps = group.findings.iter().filter(|finding| finding.kind == FindingKind::Coverage);
    gaps.map(|finding| finding.id.clone()).collect()
}

impl Page for Attention {
    fn new(route: &Route, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search packages or projects…"));
        cx.subscribe(&search, |_, _, event, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
        })
        .detach();
        let mut page = Self {
            filter: AttentionFilter::All,
            search,
            target: "all".into(),
            selection: (String::new(), 0),
            show_all: false,
            split: SplitState::new(false, cx),
            picked: HashSet::new(),
            busy: false,
            memo: Memo::default(),
            shown: None,
            current: None,
            recover: None,
            focused: None,
            tab: cx.focus_handle().tab_stop(true),
        };
        page.navigate(route, window, cx);
        page
    }
    /// Updates, Advisories, Lifecycle and Incomplete checks are links into the open queue.
    fn navigate(&mut self, route: &Route, _: &mut Window, cx: &mut Context<Self>) {
        let Route::Attention { filter, item } = route else { return };
        let filter = filter.unwrap_or(AttentionFilter::All);
        let kind = queue_kind(filter);
        if kind.is_some() && kind != queue_kind(self.filter) {
            self.split.open = true;
        }
        self.filter = filter;
        if let Some(item) = item {
            self.selection = (item.clone(), 0);
            self.split.open = true;
        }
        cx.notify();
    }
    fn search(&self) -> Option<Entity<InputState>> {
        Some(self.search.clone())
    }
}

impl Attention {
    fn choose(&mut self, key: &str, window: &mut Window, cx: &mut Context<Self>) {
        let rows = self.shown.as_ref().map_or(&[][..], |data| &data.rows);
        self.selection = (key.into(), rows.iter().position(|row| row == key).unwrap_or(0));
        if queue_kind(self.filter).is_some() {
            nav::go(Route::ATTENTION, cx);
        }
        self.split.show(window, cx);
        cx.notify();
    }
    fn pick(&mut self, ids: &[String], checked: bool, cx: &mut Context<Self>) {
        for id in ids {
            if checked {
                self.picked.insert(id.clone());
            } else {
                self.picked.remove(id);
            }
        }
        cx.notify();
    }
    /// A selected row never hides behind Show more.
    fn indirect_open(&self, data: &Derived, searching: bool) -> bool {
        self.show_all
            || searching
            || data
                .queue
                .indirect
                .iter()
                .skip(INDIRECT_LIMIT)
                .any(|item| Some(&item.key) == self.current.as_ref())
    }
    /// The rows on screen that a rule can take away, in order; a package's row stands for one finding per
    /// advisory.
    fn visible_rows(&self, cx: &gpui::App) -> Vec<String> {
        let Some(data) = &self.shown else { return Vec::new() };
        let searching = !self.search.read(cx).value().trim().is_empty();
        let indirect = if self.indirect_open(data, searching) { usize::MAX } else { INDIRECT_LIMIT };
        let queue = &data.queue;
        let packages =
            queue.fixable.iter().chain(&queue.unresolved).chain(queue.indirect.iter().take(indirect));
        let section = self.current.as_deref().and_then(|key| data.section(key));
        let tables = section.map_or(&data.listed, |(_, _, sections)| sections);
        packages
            .map(|item| item.key.clone())
            .chain(queue.incomplete.iter().map(|group| gap_key(group)))
            .chain(tables.iter().flat_map(|section| &section.findings).map(|finding| finding.id.clone()))
            .collect()
    }
    /// Focus goes to the row now in the place of the first one `removed`, once that is drawn. With `only`,
    /// not when it has moved to another control meanwhile.
    fn recover(
        &mut self,
        rows: &[String],
        removed: impl Fn(&str) -> bool,
        only: bool,
        cx: &mut Context<Self>,
    ) {
        self.recover = Some(Recover { row: neighbour(rows, removed), only });
        cx.notify();
    }
    fn focus_neighbour(&mut self, recover: Recover, window: &mut Window, cx: &mut Context<Self>) {
        let content = layers::layers(cx).read(cx).content.clone();
        let kept = window.focused(cx).filter(|focus| *focus != content && focus.is_rendered(window));
        if recover.only && kept.is_some() {
            return;
        }
        let Some(row) = recover.row.filter(|row| self.visible_rows(cx).contains(row)) else {
            return window.focus(&content, cx);
        };
        let queued = self.shown.as_ref().is_some_and(|data| data.rows.contains(&row));
        // An open detail hides the queue in a narrow window, and takes focus for it.
        let hidden = queued && self.split.open && narrow(window, 980.);
        if hidden || self.current.as_ref() == Some(&row) {
            self.split.focus(window, cx);
        } else {
            let focus = cx.focus_handle();
            window.focus(&focus, cx);
            self.focused = Some((row, focus));
            cx.notify();
        }
    }

    fn connected_pcs(
        &self,
        look: &Look,
        data: Option<&Derived>,
        small: bool,
        cx: &gpui::App,
    ) -> Option<AnyElement> {
        let store = store(cx);
        let application = store.application.as_ref().filter(|_| !local_only_filter(self.filter))?;
        let entry = |computer: &ConnectedComputer| {
            let held = store.computer_evidence.get(&computer.id);
            let unreadable = store.unreadable_evidence.get(&computer.id);
            let latest = latest_evidence(
                computer,
                held.map(|held| held.digest.as_str()),
                unreadable.map(String::as_str),
            );
            let targets = data.and_then(|data| data.remote.get(&computer.id)).copied().unwrap_or(0);
            let shown =
                targets > 0 || computer.error.is_some() || held.is_none() || latest == LatestEvidence::Failed;
            let state = match (held.is_some(), latest) {
                (true, latest) => format!(
                    "{} {} attention{}",
                    plural(targets, "target"),
                    noun(targets, "needs", "need"),
                    match latest {
                        LatestEvidence::Current => "",
                        LatestEvidence::Failed => " in earlier evidence; the latest could not be read",
                        _ => " in earlier evidence; the latest is being read",
                    }
                ),
                (_, LatestEvidence::None) => "No evidence received".into(),
                (_, LatestEvidence::Failed) => "Evidence could not be read".into(),
                _ => "Loading evidence…".into(),
            };
            shown.then(|| {
                let route = Route::Computer(computer.id.clone());
                row()
                    .id(SharedString::from(computer.id.clone()))
                    .justify_between()
                    .map(|this| if small { this.flex_wrap().gap(px(12.)) } else { this.gap(px(24.)) })
                    .p(px(16.))
                    .child(
                        div()
                            .min_w_0()
                            .min_h(px(36.))
                            .child(div().font_size(look, 13.).strong().child(computer.label.clone()))
                            .child(
                                row()
                                    .flex_wrap()
                                    .small(look)
                                    .muted_text(look)
                                    .child(format!("{state} · Last received "))
                                    .child(timestamp(computer.checked_at.as_deref()))
                                    .when(computer.error.is_some(), |this| {
                                        this.child(" · Unreachable, evidence retained")
                                    }),
                            ),
                    )
                    .child(
                        Button::new("view")
                            .label("View evidence")
                            .aria_label(format!("View evidence: {}", computer.label))
                            .on_click(move |_, cx| nav::go(route.clone(), cx)),
                    )
            })
        };
        let entries: Vec<_> = application.computers.iter().filter_map(entry).collect();
        (!entries.is_empty()).then(|| {
            div()
                .id("connected-pcs")
                .role(Role::Region)
                .aria_label("Connected PC attention")
                .my(px(28.))
                .child(
                    div()
                        .mx(px(16.))
                        .mb(px(12.))
                        .font_size(look, 13.)
                        .medium()
                        .muted_text(look)
                        .child("Connected PCs"),
                )
                .child(
                    column()
                        .rounded(px(14.))
                        .border_1()
                        .border_color(look.border)
                        .bg(look.card)
                        .overflow_hidden()
                        .children(entries.into_iter().enumerate().map(|(index, entry)| {
                            entry.when(index > 0, |this| this.border_t_1().border_color(look.border))
                        })),
                )
                .into_any_element()
        })
    }

    fn toolbar(
        &self,
        look: &Look,
        snapshot: &MonitoringSnapshot,
        data: &Derived,
        target: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let view = if queue_kind(self.filter).is_some() { AttentionFilter::All } else { self.filter };
        let tabs = [
            (AttentionFilter::All, "Open", None),
            (AttentionFilter::New, "New", Some(data.new)),
            (AttentionFilter::Suppressed, "Snoozed & ignored", Some(data.hidden)),
            (AttentionFilter::Resolved, "Resolved", Some(data.resolved)),
        ];
        let page = cx.entity();
        let names = unique_row_labels(
            &snapshot.projects,
            |project| project.name.clone(),
            |project| project.id.clone(),
        );
        let mut targets =
            vec![("all".into(), "All targets".into()), (snapshot.device.id.clone(), "This PC".into())];
        targets.extend(
            snapshot
                .projects
                .iter()
                .map(|project| (project.id.clone(), names.get(&project.id).unwrap_or(&project.name).clone())),
        );
        let choose = {
            let page = page.clone();
            move |target: &String, _: &mut Window, cx: &mut gpui::App| {
                page.update(cx, |this, cx| {
                    this.target.clone_from(target);
                    cx.notify();
                });
            }
        };
        // It covers every finding, so it is offered only while every new one is listed.
        let everything = view == AttentionFilter::New
            && data.new > 0
            && target == "all"
            && self.search.read(cx).value().trim().is_empty();
        let newest = newest_detection(&snapshot.findings).filter(|_| everything).map(str::to_owned);
        let seen = newest.map(|newest| {
            let key = action::setting("reviewedAt");
            Button::new("mark-seen")
                .small()
                .label("Mark all as seen")
                .disabled(!store(cx).connected() || store(cx).is_pending(&key))
                .on_press(cx.listener(move |_, _, window, cx| {
                    let (page, window) = (cx.weak_entity(), window.window_handle());
                    let notice = "Marked all findings as seen.";
                    Change::<serde_json::Value>::new(
                        "/api/settings",
                        json!({ "reviewedAt": newest }),
                        notice,
                    )
                    .method("PATCH")
                    .key(key.clone())
                    .then(move |saved, cx| {
                        // The button leaves with the last new finding, so focus moves to its tab.
                        let _ = window.update(cx, |_, window, cx| {
                            if let (Some(_), Some(page)) = (saved, page.upgrade()) {
                                window.focus(&page.read(cx).tab.clone(), cx);
                            }
                        });
                    })
                    .send(cx);
                }))
        });
        row()
            .flex_wrap()
            .gap(px(10.))
            .mb(px(13.))
            .child(tab_strip(look).id("filters").role(Role::Group).aria_label("Filter findings").children(
                tabs.map(|(filter, label, count)| {
                    let (page, current) = (page.clone(), view == filter);
                    let choose = move |_: &mut Window, cx: &mut gpui::App| {
                        if filter != view {
                            page.update(cx, |this, _| this.split.open = false);
                        }
                        let filter = Some(filter).filter(|filter| *filter != AttentionFilter::All);
                        nav::go(Route::Attention { filter, item: None }, cx);
                    };
                    tab(look, label, label, count, current, choose)
                        .when(current, |this| this.track_focus(&self.tab))
                }),
            ))
            .child(
                row()
                    .flex_grow(1.)
                    .flex_shrink(1.)
                    .flex_basis(px(360.))
                    .min_w_0()
                    .justify_end()
                    .gap(px(8.))
                    .children(seen)
                    .child(
                        Select::new("target", "Show findings for", target.to_owned(), targets, choose)
                            .small(),
                    )
                    .child(
                        Field::new(&self.search, "Search findings and targets")
                            .search()
                            .flex_grow(0.)
                            .flex_shrink(1.)
                            .flex_basis(px(245.)),
                    ),
            )
            .into_any_element()
    }

    fn bulk_bar(&self, look: &Look, active: &Rc<Vec<String>>, cx: &mut Context<Self>) -> AnyElement {
        let held = self.busy || !store(cx).connected();
        let count = plural(active.len(), "finding");
        let snooze = [7, 30, 90].map(|days| {
            let active = active.clone();
            Button::new(("snooze", days as usize))
                .small()
                .label(format!("Snooze {days} days"))
                .disabled(held)
                .on_press(cx.listener(move |this, _, _, cx| this.snooze(active.to_vec(), days, cx)))
        });
        let (chosen, dated) = (active.clone(), active.clone());
        row()
            .id("bulk")
            .role(Role::Group)
            .aria_label("Bulk finding actions")
            .flex_wrap()
            .justify_between()
            .gap(px(10.))
            .mb(px(12.))
            .px(px(13.))
            .py(px(9.))
            .rounded(px(8.))
            .border_1()
            .border_color(look.border)
            .bg(look.muted)
            .child(
                div()
                    .id("count")
                    .role(Role::Status)
                    .aria_label(format!("{count} selected"))
                    .font_size(look, 12.)
                    .strong()
                    .child(format!("{count} selected")),
            )
            .child(
                row()
                    .flex_wrap()
                    .gap(px(7.))
                    .children(snooze)
                    .child(
                        Button::new("snooze-until").small().label("Snooze until…").disabled(held).on_press(
                            cx.listener(move |this, _, window, cx| {
                                this.snooze_until(dated.to_vec(), window, cx);
                            }),
                        ),
                    )
                    .child(Button::new("ignore").small().label("Ignore…").disabled(held).on_press(
                        cx.listener(move |this, _, window, cx| this.ignore(chosen.to_vec(), window, cx)),
                    ))
                    .child(Button::new("clear").small().ghost().label("Clear").disabled(self.busy).on_press(
                        cx.listener(|this, _, _, cx| {
                            this.picked.clear();
                            cx.notify();
                        }),
                    )),
            )
            .into_any_element()
    }

    /// What replaces the lists when nothing is in them.
    fn nothing(&self, look: &Look, data: &Derived, reviewed_at: Option<&str>, narrowed: bool) -> AnyElement {
        let title = match self.filter {
            _ if narrowed => "No findings match this view",
            _ if !data.groups.is_empty() => "Collection is in progress",
            AttentionFilter::New if reviewed_at.is_some() => {
                "Nothing new since you last marked findings as seen"
            }
            AttentionFilter::New => "Nothing new since each target's previous scan",
            AttentionFilter::Resolved => "No resolved findings recorded",
            _ => "No recorded findings",
        };
        let note = match self.filter {
            // Said below, around its time.
            AttentionFilter::New if reviewed_at.is_some() => None,
            AttentionFilter::New => Some(
                "New means first detected after the target's previous successful scan. Targets last scanned by an older version start comparing at their next successful scan.",
            ),
            AttentionFilter::Resolved => Some(
                "A finding is listed for 30 days after a successful check stops reporting it. Resolutions from before this version, and on connected PCs, are not listed.",
            ),
            _ => None,
        };
        let hidden = (!local_only_filter(self.filter) && data.hidden > 0).then(|| {
            format!(
                "{} {} hidden; review {} under Snoozed & ignored.",
                plural(data.hidden, "snoozed or ignored finding"),
                noun(data.hidden, "is", "are"),
                noun(data.hidden, "it", "them"),
            )
        });
        let marked = reviewed_at.filter(|_| self.filter == AttentionFilter::New).map(|time| {
            // A word at a time, so the line wraps as text does.
            let words = |text: &'static str| {
                text.split_inclusive(' ').map(|word| div().child(word).into_any_element())
            };
            let after = "as seen. Anything found after that is listed here until you mark it too.";
            let time = row().mr(px(3.3)).child(timestamp(Some(time))).into_any_element();
            inline(words("You marked everything detected up to ").chain([time]).chain(words(after)))
        });
        let body = div()
            .child(
                "Change your filters to inspect other evidence. Missing or unsupported checks cannot establish safety.",
            )
            .children(marked)
            .children(note.map(|note| div().child(note)))
            .children(hidden.map(|hidden| div().child(hidden)));
        empty_state(look, title, body, Vec::new()).into_any_element()
    }

    fn package_row(
        &self,
        look: &Look,
        item: &PackageItem,
        active: &HashSet<String>,
        any: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let ids = rule_targets(item);
        let checked = ids.iter().all(|id| active.contains(id));
        let (key, page) = (item.key.clone(), cx.entity());
        let focus = self.focused.as_ref().filter(|(row, _)| *row == item.key).map(|(_, focus)| focus.clone());
        SplitRow::new(
            SharedString::from(item.key.clone()),
            item.name.clone(),
            cx.listener(move |this, _, window, cx| this.choose(&key, window, cx)),
        )
        .current(self.current.as_ref() == Some(&item.key), &self.split)
        .menu(self.package_menu(item, cx))
        .track_focus(focus)
        .icon(tool_icon(look, &item.name, None, Some(item.package_name.as_ref().unwrap_or(&item.name)), 36.))
        .detail(item.subject_label.clone())
        .trailing(column().items_end().child(severity(look, item.severity())).child(
            div().mt(px(2.)).small(look).muted_text(look).child(plural_of(
                item.advisories.len(),
                "advisory",
                "advisories",
            )),
        ))
        .pick(
            format!("Select {} in {}", item.name, item.subject_label),
            checked,
            any,
            move |checked, _, cx| page.update(cx, |this, cx| this.pick(&ids, checked, cx)),
        )
        .into_any_element()
    }
    fn queue(
        &self,
        look: &Look,
        data: &Derived,
        active: &HashSet<String>,
        searching: bool,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let queue = &data.queue;
        let any = queue.packages().any(|item| rule_targets(item).iter().all(|id| active.contains(id)));
        let mut list = Vec::new();
        let groups = [
            ("Fix now", "You can update these yourself", &queue.fixable),
            ("No direct fix", "No update command to offer", &queue.unresolved),
        ];
        for (title, note, items) in groups {
            if !items.is_empty() {
                let rows = items.iter().map(|item| self.package_row(look, item, active, any, cx));
                let rows: Vec<_> = rows.collect();
                list.push(
                    split_group(look, title, Some(items.len()), Some(note.into()))
                        .children(rows)
                        .into_any_element(),
                );
            }
        }
        let count = queue.indirect.len();
        if count > 0 {
            let open = self.indirect_open(data, searching);
            let shown = if open { count } else { INDIRECT_LIMIT };
            let rows: Vec<_> = queue
                .indirect
                .iter()
                .take(shown)
                .map(|item| self.package_row(look, item, active, any, cx))
                .collect();
            let more = (count > INDIRECT_LIMIT && (self.show_all || !open)).then(|| {
                let label = if self.show_all {
                    "Show fewer".into()
                } else {
                    format!("Show {} more", count - INDIRECT_LIMIT)
                };
                let page = cx.entity();
                let toggle = move |_: &mut Window, cx: &mut gpui::App| {
                    page.update(cx, |this, cx| {
                        this.show_all = !this.show_all;
                        cx.notify();
                    });
                };
                row().mt(px(4.)).mx(px(16.)).py(px(4.)).child(TextLink::new("more", label, toggle))
            });
            list.push(
                split_group(look, "Indirect", Some(count), Some("Another package brings these in".into()))
                    .children(rows)
                    .children(more)
                    .into_any_element(),
            );
        }
        let sum = |sections: &[FindingSection], count: fn(&AttentionGroup) -> usize| {
            sections.iter().map(|section| count(&section.group)).sum::<usize>()
        };
        let later: Vec<_> = [
            ("updates", "arrow-up", sum(&data.updates, |group| group.counts.updates), "routine update"),
            (
                "lifecycle",
                "calendar-clock",
                sum(&data.lifecycle, |group| group.counts.lifecycle),
                "lifecycle notice",
            ),
            ("other", "info", sum(&data.other, |group| group.counts.other), "other finding"),
        ]
        .into_iter()
        .filter(|(_, _, count, _)| *count > 0)
        .map(|(key, icon, count, name)| {
            let detail = match key {
                "updates" => match major_updates(&data.updates) {
                    0 => "None is a major version".into(),
                    major => format!("{major} {}", noun(major, "is a major version", "are major versions")),
                },
                "lifecycle" => finding_names(&data.lifecycle),
                _ => finding_names(&data.other),
            };
            self.glyph_row(look, key.into(), icon, plural(count, name), detail, cx)
        })
        .collect();
        if !later.is_empty() {
            list.push(split_group(look, "Later", None, None).children(later).into_any_element());
        }
        if !queue.incomplete.is_empty() {
            let count = queue.incomplete.len();
            let rows: Vec<_> = queue
                .incomplete
                .iter()
                .map(|group| {
                    let summary = if group.only_stale() {
                        row()
                            .gap(px(3.))
                            .child("Last checked")
                            .child(timestamp(group.evidence.last_success.as_deref()))
                            .into_any_element()
                    } else {
                        gap_summary(&group.evidence, group.project.as_deref()).into_any_element()
                    };
                    self.glyph_row(
                        look,
                        gap_key(group),
                        "circle-dashed",
                        group.title().to_owned(),
                        summary,
                        cx,
                    )
                })
                .collect();
            list.push(
                split_group(look, "Not checked", Some(count), Some("Could hide a problem".into()))
                    .children(rows)
                    .into_any_element(),
            );
        }
        list
    }
    /// A row for something other than one package.
    fn glyph_row(
        &self,
        look: &Look,
        key: String,
        icon: &'static str,
        title: String,
        detail: impl IntoElement,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let focus = self.focused.as_ref().filter(|(row, _)| *row == key).map(|(_, focus)| focus.clone());
        let current = self.current.as_ref() == Some(&key);
        SplitRow::new(
            SharedString::from(key.clone()),
            title,
            cx.listener(move |this, _, window, cx| this.choose(&key, window, cx)),
        )
        .current(current, &self.split)
        .track_focus(focus)
        .icon(split_glyph(look, icon))
        .detail(detail)
        .trailing(split_chevron(look))
        .into_any_element()
    }

    /// The selected row's detail, or that a linked kind has nothing in it.
    fn detail(
        &self,
        look: &Look,
        snapshot: &MonitoringSnapshot,
        data: &Rc<Derived>,
        table: &TableContext,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let Some(current) = &self.current else {
            let title = match queue_kind(self.filter) {
                Some(AttentionFilter::Updates) => "No updates in recorded evidence",
                Some(AttentionFilter::Advisories) => "No advisories in recorded evidence",
                Some(AttentionFilter::Lifecycle) => "No lifecycle notices in recorded evidence",
                Some(_) => "No incomplete checks recorded",
                None => return Vec::new(),
            };
            let body = "Missing or unsupported checks cannot establish safety.";
            return vec![empty_state(look, title, body, Vec::new()).into_any_element()];
        };
        if let Some((title, note, sections)) = data.section(current) {
            let updates = current == "updates";
            let status = |group: &AttentionGroup| match &snapshot.inventory.update_evidence {
                Some(evidence) if updates && group.kind == TargetKind::Pc => evidence.status,
                _ => group.evidence.status,
            };
            return vec![
                div()
                    .child(
                        div()
                            .id("detail-name")
                            .role(Role::Heading)
                            .aria_label(title)
                            .font_size(look, 18.)
                            .strong()
                            .child(title),
                    )
                    .child(div().mt(px(2.)).small(look).muted_text(look).child(note))
                    .into_any_element(),
                div()
                    .children(finding_sections(look, sections, status, table, window, cx))
                    .into_any_element(),
            ];
        }
        if let Some(item) = data.queue.packages().find(|item| item.key == *current) {
            return self.package_detail(look, item, data, window, cx);
        }
        let gap = data.queue.incomplete.iter().find(|group| gap_key(group) == *current);
        gap.map_or_else(Vec::new, |group| self.gap_detail(look, group, cx))
    }

    /// The toolbar and the lists under it.
    fn workspace(
        &mut self,
        look: &Look,
        snapshot: &MonitoringSnapshot,
        data: &Rc<Derived>,
        target: &str,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let searching = !self.search.read(cx).value().trim().is_empty();
        let kind = queue_kind(self.filter);
        self.current = current_row(&data.rows, kind, &self.selection.0, self.selection.1);
        let chosen = data.selectable.iter().filter(|id| self.picked.contains(*id));
        let active: Rc<Vec<String>> = Rc::new(chosen.cloned().collect());
        let selected: Rc<HashSet<String>> = Rc::new(active.iter().cloned().collect());
        let mut blocks = vec![self.toolbar(look, snapshot, data, target, cx)];
        if !active.is_empty() {
            blocks.push(self.bulk_bar(look, &active, cx));
        }
        let local = local_only_filter(self.filter);
        let empty = if local { data.groups.is_empty() } else { data.rows.is_empty() && kind.is_none() };
        if empty {
            let reviewed_at = snapshot.settings.reviewed_at.as_deref();
            blocks.push(self.nothing(look, data, reviewed_at, searching || target != "all"));
            return blocks;
        }
        let (picker, applier) = (cx.entity(), cx.entity());
        let table = TableContext {
            key: format!("{}:{}", self.filter.as_str(), self.search.read(cx).value()).into(),
            cooldown_days: snapshot.settings.release_cooldown_days.unwrap_or(3),
            rules: data.rules.clone(),
            compact: !local,
            selected: selected.clone(),
            focus: self.focused.clone(),
            actions: TableActions {
                select: Rc::new(move |ids, checked, cx| {
                    picker.update(cx, |this, cx| this.pick(ids, checked, cx));
                }),
                applied: Rc::new(move |id, rows, cx| {
                    applier.update(cx, |this, cx| this.recover(rows, |row| row == id, true, cx));
                }),
            },
        };
        if self.filter == AttentionFilter::Resolved {
            let sections = 0..data.listed.len();
            blocks.extend(sections.map(|index| {
                resolved_section(look, &data.listed, index, &table.key, &data.resolved_at, window)
            }));
        } else if local {
            let status = |group: &AttentionGroup| group.evidence.status;
            blocks.extend(finding_sections(look, &data.listed, status, &table, window, cx));
        } else {
            let list = self.queue(look, data, &selected, searching, cx);
            let detail = self.detail(look, snapshot, data, &table, window, cx);
            let back = cx.listener(|this: &mut Self, _: &gpui::ClickEvent, window, cx| {
                this.split.back(window, cx);
                cx.notify();
            });
            // Each row's detail keeps its own state, such as which command was copied.
            let shown = SharedString::from(format!("detail-{}", self.current.as_deref().unwrap_or_default()));
            let detail = column().id(shown).gap(px(16.)).children(detail).into_any_element();
            blocks.push(
                SplitView::new(&self.split, "Findings", "Selected finding", "All findings", back)
                    .list(list)
                    .detail([detail])
                    .into_any_element(),
            );
        }
        blocks
    }
}

impl Render for Attention {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let snapshot = store(cx).snapshot.clone();
        let search = self.search.read(cx).value().to_string();
        let target = snapshot
            .as_ref()
            .filter(|snapshot| {
                self.target == snapshot.device.id
                    || snapshot.projects.iter().any(|project| project.id == self.target)
            })
            .map_or_else(|| "all".to_owned(), |_| self.target.clone());
        let data = snapshot.as_ref().map(|snapshot| {
            let now = now_ms();
            let key = (store(cx).version, now / 60_000, self.filter, target.clone(), search.clone());
            self.memo.get(key, || derive(snapshot, self.filter, &target, &search, now, cx))
        });
        self.shown.clone_from(&data);
        let mut actions = vec![export_button(ExportScope::All, cx).into_any_element()];
        actions.extend(retry_failed_button(cx).map(IntoElement::into_any_element));
        actions
            .push(scan_button(ScanTarget::All, None, "Scan now", Size::Small, None, cx).into_any_element());
        let connected = self.connected_pcs(&look, data.as_deref(), narrow(window, 700.), cx);
        let body = match (&snapshot, &data) {
            (Some(snapshot), Some(data)) => {
                let attempted = snapshot.inventory.evidence.last_attempt.is_some()
                    || snapshot.projects.iter().any(|project| project.evidence.last_attempt.is_some());
                if !attempted && snapshot.findings.is_empty() && snapshot.projects.is_empty() {
                    let adding = !store(cx).connected() || store(cx).is_pending(action::ADD_PROJECT);
                    let actions = vec![
                        scan_button(ScanTarget::Pc, None, "Scan this PC", Size::Small, None, cx)
                            .into_any_element(),
                        Button::new("add")
                            .label("Select project folders")
                            .disabled(adding)
                            .on_click(super::add_project::open)
                            .into_any_element(),
                        Button::new("setup")
                            .ghost()
                            .label("Open setup checklist")
                            .on_click(|_, cx| nav::go(Route::Welcome, cx))
                            .into_any_element(),
                    ];
                    let text = "Collect a read-only inventory of this PC and select the projects you want to monitor. No evidence has been collected yet.";
                    vec![empty_state(&look, "Your monitoring starts here", text, actions).into_any_element()]
                } else {
                    self.workspace(&look, snapshot, data, &target, window, cx)
                }
            }
            _ if store(cx).connection == Connection::Connecting => vec![workspace_skeleton(&look, 3)],
            _ => {
                let text = "Connect to read saved evidence. Software health cannot be established until a scan completes.";
                vec![empty_state(&look, "Waiting for your coordinator", text, Vec::new()).into_any_element()]
            }
        };
        if let Some(recover) = self.recover.take() {
            cx.on_next_frame(window, |this, window, cx| this.focus_neighbour(recover, window, cx));
        }
        let about = "What you can fix now, what can wait, and what was not checked.";
        div()
            .child(page_heading(&look, "Needs attention", about, actions))
            .child(
                ScanProgress::local(cx).when_some(cancel_scan_button(cx), |this, cancel| this.cancel(cancel)),
            )
            .children(connected)
            .children(body)
    }
}
