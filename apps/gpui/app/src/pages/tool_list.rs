//! A PC's result, filters and global tools, and the evidence behind each one: for This PC and for a
//! connected PC's page.

use std::sync::Arc;

use gpui::{
    AnyElement, App, AppContext, Context, Entity, InteractiveElement, IntoElement, ParentElement, Render,
    Role, SharedString, StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder, relative,
};
use gpui_component::input::{InputEvent, InputState};
use versionstead_core::{
    model::{
        EvidenceStatus, Finding, FindingKind, Installation, MonitoringSnapshot, SourceStatus, UpdateStatus,
    },
    text::{Tone, now_ms, plural},
    view::{
        InventoryFilter, ToolGroup, ToolSource, filter_installations, global_tool_source_state,
        installation_candidate, installation_findings, installation_update, package_signals, pc_headline,
        pc_update_state, tool_detail, tool_groups, update_kind_badges,
    },
};

use super::{
    shared::{ScanTarget, scan_button},
    tool_updates::{Prepared, Updater, preparable, update_button, update_details},
};
use crate::{
    desktop::tools,
    layers::{self, LayerId},
    store::store,
    ui::{
        Button, Details, DrawerFrame, Evidence, Field, Glyph, Look, LookExt, Memo, Select, Size, badge,
        badges, column, details_list, empty_state, look, narrow, notice, px, release_facts, rich, row, run,
        stale_badge, subtext, timestamp, tool_icon,
    },
};

/// How many tools of a group show at first, and how many more each time.
const PAGE: usize = 200;
const FILTERS: [(InventoryFilter, &str); 4] = [
    (InventoryFilter::All, "All tools"),
    (InventoryFilter::Updates, "Updates available"),
    (InventoryFilter::Current, "Up to date"),
    (InventoryFilter::Unverified, "Unverified"),
];
const SOURCES: [(&str, &str); 4] =
    [("all", "All sources"), ("vendor", "AI tools"), ("npm", "npm"), ("bun", "Bun")];

type Key = (u64, InventoryFilter, &'static str, String);
/// What the filters leave to draw, with each tool's own findings.
struct Listed {
    counts: [usize; 4],
    groups: Vec<(ToolGroup, Vec<Vec<Finding>>)>,
}

pub struct ToolList {
    updater: Entity<Updater>,
    pub search: Entity<InputState>,
    source: &'static str,
    filter: InventoryFilter,
    listed: Memo<Key, Listed>,
}
impl ToolList {
    pub fn new(updater: &Entity<Updater>, window: &mut Window, cx: &mut App) -> Entity<Self> {
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search global tools…"));
        cx.new(|cx| {
            cx.observe(updater, |_, _, cx| cx.notify()).detach();
            cx.subscribe(&search, |_, _, event, cx| {
                if matches!(event, InputEvent::Change) {
                    cx.notify();
                }
            })
            .detach();
            let updater = updater.clone();
            Self { updater, search, source: "all", filter: InventoryFilter::All, listed: Memo::default() }
        })
    }

    fn summary(&self, look: &Look, snapshot: &MonitoringSnapshot, retained: bool) -> AnyElement {
        let inventory = &snapshot.inventory;
        let headline = pc_headline(inventory, retained);
        let icon = match headline.tone {
            Tone::Success => "circle-check",
            Tone::Info => "circle-arrow-up",
            Tone::Warning => "triangle-alert",
            _ => "circle-dashed",
        };
        let count =
            |status| inventory.installations.iter().filter(|item| item.update_status == status).count();
        let unverified = count(UpdateStatus::Unknown);
        let mut line = format!("{} installed", plural(inventory.installations.len(), "tool"));
        if unverified > 0 {
            line += &format!(" · {unverified} unverified");
        }
        let checked =
            inventory.update_evidence.as_ref().unwrap_or(&inventory.evidence).last_success.as_deref();
        if checked.is_some() {
            line += " · Last checked ";
        }
        // GPUI rounds a line of text down to whole pixels, which would add up.
        let quiet = || row().flex_wrap().min_h(look.font(16.5)).small(look).muted_text(look);
        div()
            .flex()
            .gap(px(12.))
            .mb(px(22.))
            .child(Glyph::new(icon).size(22.).mt(px(1.)).color(look.tone(headline.tone)))
            .child(
                column()
                    .flex_1()
                    .min_w_0()
                    .gap(px(4.))
                    .child(div().font_size(look, 16.).strong().child(headline.text))
                    .child(quiet().child(line).when(checked.is_some(), |this| {
                        let stale = stale_badge(look, checked, snapshot.settings.pc_interval_minutes);
                        this.child(timestamp(checked)).children(stale.map(|badge| div().ml(px(3.)).child(badge)))
                    }))
                    .when(unverified > 0, |this| {
                        this.child(div().min_h(look.font(16.5)).small(look).muted_text(look).child(
                            "Unverified means no confirmed update result, as for private, linked and unsupported packages. See the scan evidence below.",
                        ))
                    }),
            )
            .into_any_element()
    }
    fn toolbar(
        &self,
        look: &Look,
        counts: &[usize; 4],
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let wrapped = narrow(window, 1100.);
        let tabs = FILTERS.iter().zip(counts).enumerate().map(|(index, (&(filter, label), count))| {
            let pressed = self.filter == filter;
            row()
                .id(index)
                .role(Role::Button)
                .aria_label(format!("{label} {count}"))
                .aria_toggled(if pressed { gpui::Toggled::True } else { gpui::Toggled::False })
                .flex_none()
                .px(px(10.))
                .min_h(px(12.) + look.font(16.5))
                .rounded(px(5.))
                .small(look)
                .whitespace_nowrap()
                .focusable()
                .tab_index(0)
                .cursor_pointer()
                .focus_visible(|style| style.ring(look))
                .map(|this| {
                    if pressed {
                        this.bg(look.card).strong().shadow_xs().css_blur()
                    } else {
                        this.muted_text(look)
                    }
                })
                .child(label)
                .child(div().ml(px(7.)).font_size(look, 10.).muted_text(look).child(count.to_string()))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.filter = filter;
                    cx.notify();
                }))
        });
        let this = cx.entity();
        let choose = move |source: &&'static str, _: &mut Window, cx: &mut App| {
            this.update(cx, |this, cx| {
                this.source = source;
                cx.notify();
            });
        };
        row()
            .gap(px(12.))
            .mb(px(6.))
            .when(wrapped, |this| this.flex_wrap().justify_between())
            .child(
                row()
                    .id("tool-filter")
                    .role(Role::Group)
                    .aria_label("Global tool update filter")
                    .map(|this| if wrapped { this.w_full() } else { this.flex_1().min_w_0() })
                    .gap(px(3.))
                    .p(px(4.))
                    .rounded(px(8.))
                    .bg(look.muted)
                    .overflow_x_scroll()
                    .children(tabs),
            )
            .child(Select::new("source", "Global tool source", self.source, SOURCES, choose).small())
            .child(Field::new(&self.search, "Search global tools").w(px(180.)).flex_none())
            .into_any_element()
    }
    fn group(
        &self,
        look: &Look,
        (group, findings): &(ToolGroup, Vec<Vec<Finding>>),
        snapshot: &MonitoringSnapshot,
        previous: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let ToolGroup { source, items, manager } = group;
        let state = manager.as_ref().map(|manager| (manager, global_tool_source_state(manager)));
        let detected = manager.as_ref().is_some_and(|manager| manager.status == SourceStatus::Detected);
        let count = match items.len() {
            0 if detected => "No global tools installed".into(),
            0 => String::new(),
            count => plural(count, "tool"),
        };
        let name = source.label();
        // Another filter or search starts at the first page again.
        let key = format!("{name}:{:?}:{}:{}", self.filter, self.source, self.search.read(cx).value().trim());
        let limit = window.use_keyed_state(SharedString::from(key), cx, |_, _| PAGE);
        let shown = items.len().min(*limit.read(cx));
        let remaining = items.len() - shown;
        let error = manager.as_ref().filter(|manager| manager.status != SourceStatus::Unavailable);
        let error = error.and_then(|manager| manager.error.clone());
        let note = state.as_ref().filter(|(manager, _)| manager.status != SourceStatus::Detected);
        let note = note.map(|(_, state)| state.description.clone());
        let last = remaining == 0 && note.is_none() && error.is_none();
        let cooldown = snapshot.settings.release_cooldown_days.unwrap_or(3);
        let rows: Vec<_> = items[..shown]
            .iter()
            .zip(findings)
            .enumerate()
            .map(|(index, (item, findings))| {
                let row = self.row(look, item, findings, previous, cooldown, narrow(window, 850.), cx);
                row.when(last && index + 1 == shown, |this| this.rounded_b(px(9.))).into_any_element()
            })
            .collect();
        let quiet =
            |text: String, color| div().px(px(16.)).pb(px(14.)).small(look).text_color(color).child(text);
        div()
            .id(name)
            .role(Role::Region)
            .aria_label(name)
            .mt(px(14.))
            .rounded(px(10.))
            .border_1()
            .border_color(look.border)
            .bg(look.card)
            .child(
                row()
                    .gap(px(8.))
                    .min_h(px(40.))
                    .px(px(16.))
                    .py(px(8.))
                    .small(look)
                    .child(div().font_size(look, 12.).strong().child(name))
                    .when(!count.is_empty(), |this| this.child(div().muted_text(look).child(count)))
                    .children(state.map(|(_, state)| {
                        div().ml_auto().child(if state.tone == Tone::Warning {
                            badge(look, Tone::Warning, state.label)
                        } else {
                            div().muted_text(look).child(state.label)
                        })
                    })),
            )
            .children(rows)
            .when(remaining > 0, |this| {
                let label = format!("Show {} more ({remaining} remaining)", remaining.min(PAGE));
                this.child(row().py(px(12.)).child(Button::new("more").small().label(label).on_click(
                    move |_, cx| {
                        limit.update(cx, |limit, cx| {
                            *limit += PAGE;
                            cx.notify();
                        });
                    },
                )))
            })
            .children(note.map(|note| quiet(note, look.muted_foreground)))
            .children(error.map(|error| quiet(error, look.destructive)))
            .into_any_element()
    }
    #[allow(clippy::too_many_arguments)]
    fn row(
        &self,
        look: &Look,
        item: &Installation,
        findings: &[Finding],
        previous: bool,
        cooldown: u32,
        narrow: bool,
        cx: &mut Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        let select = |id: &str| {
            let (updater, id) = (self.updater.clone(), id.to_owned());
            move |_: &gpui::ClickEvent, window: &mut Window, cx: &mut App| {
                cx.stop_propagation();
                open_evidence(&updater, &id, window, cx);
            }
        };
        let hover = look.link;
        let name = row()
            .gap(px(12.))
            .child(tool_icon(look, &item.name, item.vendor, item.package_id.as_deref(), 36.))
            .child(
                div()
                    .min_w_0()
                    // The whole row opens it too, for the pointer; this is its one stop for the keyboard.
                    .child(
                        div().flex().child(
                            div()
                                .id("open")
                                .role(Role::Button)
                                .aria_label(item.name.clone())
                                .max_w(px(260.))
                                .rounded(px(2.))
                                .text_size(look.font(13.))
                                .line_height(relative(4. / 3.))
                                .medium()
                                .focusable()
                                .tab_index(0)
                                .group_hover("tool-row", move |style| style.text_color(hover))
                                .focus_visible(|style| style.ring(look))
                                .child(item.name.clone())
                                .on_click(select(&item.id)),
                        ),
                    )
                    .child(subtext(look, tool_detail(item))),
            );
        let version = row()
            .flex_wrap()
            .mono(look)
            // The space after a line's last word takes no room in the web interface.
            .mr(px(-6.))
            .child(item.version.clone())
            .when(item.available_version.is_some(), |this| {
                this.child(Glyph::new("arrow-right").size(13.).mx(px(6.)).color(look.muted_foreground))
                    // A word at a time, so a note after the version wraps as text does.
                    .children(
                        installation_candidate(item, previous)
                            .split_inclusive(' ')
                            .map(|word| div().strong().child(word.to_owned())),
                    )
            });
        let status = |icon: &'static str, color, text: &'static str| {
            row()
                .gap(px(6.))
                .small(look)
                .muted_text(look)
                .child(Glyph::new(icon).size(14.).color(color))
                .child(text)
        };
        let checks = row()
            .flex_wrap()
            .gap(px(4.))
            .max_w(px(220.))
            .when(narrow, |this| this.justify_end())
            .map(|this| match item.update_status {
                UpdateStatus::Unknown => {
                    this.child(status("circle-dashed", look.muted_foreground, "Unverified"))
                }
                _ if previous => this.child(badge(look, Tone::Neutral, "Previous result")),
                UpdateStatus::Available => {
                    let kind = update_kind_badges(Some(&item.version), item.available_version.as_deref());
                    this.child(badge(look, Tone::Info, "Update available")).children(badges(look, &kind))
                }
                UpdateStatus::Current => this.child(status("circle-check", look.success, "Up to date")),
            })
            .child(
                // Its own element, so the tooltips of these and of the badges before them keep apart.
                row()
                    .id("signals")
                    .flex_wrap()
                    .gap(px(4.))
                    .children(badges(look, &package_signals(findings, cooldown, now_ms()))),
            );
        let action = row()
            .flex_none()
            .justify_end()
            .gap(px(10.))
            .children(update_button(item, &self.updater, cx))
            .child(Glyph::new("chevron-right").size(15.).color(look.muted_foreground));
        let accent = look.accent;
        let frame = div()
            .id(SharedString::from(item.id.clone()))
            .role(Role::Row)
            .group("tool-row")
            .border_t_1()
            .border_color(look.border)
            .py(px(11.))
            .cursor_pointer()
            .hover(move |style| style.bg(accent))
            .on_click(select(&item.id));
        if narrow {
            return frame
                .child(
                    row()
                        .child(div().flex_1().min_w_0().pl(px(16.)).pr(px(8.)).child(name))
                        .child(div().flex_none().pl(px(8.)).pr(px(14.)).child(action)),
                )
                .child(
                    div()
                        .flex()
                        .items_start()
                        .pt(px(8.))
                        .child(div().flex_1().min_w_0().pl(px(64.)).pr(px(8.)).child(version))
                        .child(div().flex_none().pl(px(8.)).pr(px(14.)).child(checks)),
                );
        }
        let cell = |share: f32| div().flex_none().w(relative(share)).px(px(8.));
        frame
            .flex()
            .items_center()
            .child(cell(0.36).pl(px(16.)).child(name))
            .child(cell(0.2).child(version))
            .child(cell(0.25).child(checks))
            .child(cell(0.19).pr(px(14.)).child(action))
    }
}
impl Render for ToolList {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let updater = self.updater.read(cx);
        let Some(snapshot) = updater.snapshot(cx) else { return div().into_any_element() };
        let retained = updater.retained(cx);
        let remote = updater.remote();
        let inventory = &snapshot.inventory;
        let query = self.search.read(cx).value().trim().to_owned();
        let (filter, source) = (self.filter, self.source);
        let listed = self.listed.get((store(cx).version, filter, source, query.clone()), || Listed {
            counts: FILTERS.map(|(filter, _)| {
                filter_installations(&inventory.installations, filter, source, &query).len()
            }),
            groups: tool_groups(inventory, filter, source, &query)
                .into_iter()
                .map(|group| {
                    let own = |item| installation_findings(&snapshot.findings, &snapshot.device.id, item);
                    let findings = group.items.iter().map(own).collect();
                    (group, findings)
                })
                .collect(),
        });
        let failed =
            inventory.update_evidence.as_ref().is_some_and(|check| check.status == EvidenceStatus::Failed);
        let empty = listed.groups.iter().all(|(group, _)| group.items.is_empty()).then(|| {
            let hidden = !inventory.installations.is_empty()
                && (source != "all" || !query.is_empty() || filter != InventoryFilter::Updates);
            let (title, text) = if hidden {
                let text = "Change the update filter, source, or search to see other collected global tools.";
                ("No global tools match this filter", text.into())
            } else {
                let state = pc_update_state(inventory);
                (state.title, state.description)
            };
            // Only this PC's list offers a scan here; a paired PC's page has its own button for it.
            let scan = (!remote).then(|| {
                scan_button(ScanTarget::Pc, None, "Scan now", Size::Small, None, cx).into_any_element()
            });
            empty_state(&look, title, text, scan.into_iter().collect())
        });
        let groups: Vec<_> = listed
            .groups
            .iter()
            .map(|group| self.group(&look, group, &snapshot, retained || failed, window, cx))
            .collect();
        div()
            .child(self.summary(&look, &snapshot, retained))
            .child(self.toolbar(&look, &listed.counts, window, cx))
            .children(empty)
            .children(groups)
            .into_any_element()
    }
}

/// "Source coverage & scan evidence", at the end of a PC's page.
pub fn tool_coverage(look: &Look, snapshot: &Arc<MonitoringSnapshot>) -> AnyElement {
    let snapshot = snapshot.clone();
    let label = "Source coverage & scan evidence";
    let body = move |_: &mut Window, cx: &mut App| {
        let look = crate::ui::look(cx);
        let inventory = &snapshot.inventory;
        let locations = inventory.managers.iter().flatten().filter_map(|manager| {
            let root = manager.root.clone().filter(|root| !root.is_empty())?;
            let name =
                if manager.manager.as_str() == "bun" { ToolSource::Bun } else { ToolSource::Npm }.label();
            Some(
                row()
                    .flex_wrap()
                    .gap_x(px(12.))
                    .gap_y(px(4.))
                    .mt(px(12.))
                    .small(&look)
                    .child(rich([run(format!("{name} global location")).strong()]))
                    .child(div().min_w_0().mono(&look).child(root))
                    .child(
                        row()
                            .muted_text(&look)
                            .child("Read ")
                            .child(timestamp(manager.checked_at.as_deref())),
                    ),
            )
        });
        let evidence = [
            Some(("inventory", &inventory.evidence, "Inventory collection")),
            inventory.update_evidence.as_ref().map(|check| ("updates", check, "Global tool upgrade checks")),
        ];
        div()
            .font_size(&look, 14.)
            .text_color(look.foreground)
            .children(locations)
            .children(
                evidence
                    .into_iter()
                    .flatten()
                    .map(|(id, evidence, title)| div().id(id).child(Evidence::new(evidence).title(title))),
            )
            .into_any_element()
    };
    div()
        .mt(px(22.))
        .pt(px(14.))
        .border_t_1()
        .border_color(look.border)
        .child(Details::new("coverage", label, div().child(label), body).small(look).muted_text(look))
        .into_any_element()
}

/// Opens "Installation evidence" for one tool, if the PC still has it.
pub fn open_evidence(updater: &Entity<Updater>, id: &str, window: &mut Window, cx: &mut App) {
    let id = id.to_owned();
    if find(updater, &id, cx).is_none() {
        return;
    }
    let updater = updater.clone();
    layers::drawer(window, cx, |layer, _, cx| {
        cx.new(|cx| {
            cx.observe(&updater, |this: &mut ToolSheet, _, cx| this.refreshed(cx)).detach();
            let mut sheet = ToolSheet { layer, updater, id, prepared: Prepared::default() };
            sheet.refreshed(cx);
            sheet
        })
    });
}
fn find(updater: &Entity<Updater>, id: &str, cx: &App) -> Option<Installation> {
    let snapshot = updater.read(cx).snapshot(cx)?;
    snapshot.inventory.installations.iter().find(|item| item.id == id).cloned()
}
/// The evidence behind one installed tool.
struct ToolSheet {
    layer: LayerId,
    updater: Entity<Updater>,
    id: String,
    prepared: Prepared,
}
impl ToolSheet {
    /// Closes with its tool, and prepares the command of the update it now has.
    fn refreshed(&mut self, cx: &mut Context<Self>) {
        cx.notify();
        let Some(item) = find(&self.updater, &self.id, cx) else {
            let layer = self.layer;
            return cx.defer(move |cx| layers::close(layer, cx));
        };
        let request = preparable(&item, self.updater.read(cx), cx);
        if !self.prepared.ask(request.as_ref()) {
            return;
        }
        let Some(request) = request else { return };
        let this = cx.weak_entity();
        let asked = request.clone();
        tools::command(
            request,
            move |answer, cx| {
                let _ = this.update(cx, |this, cx| {
                    this.prepared.answer(&asked, answer);
                    cx.notify();
                });
            },
            cx,
        );
    }
}
impl Render for ToolSheet {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let updater = self.updater.read(cx);
        let Some((snapshot, item)) = updater.snapshot(cx).zip(find(&self.updater, &self.id, cx)) else {
            return div().into_any_element();
        };
        let checks = snapshot.inventory.update_evidence.as_ref();
        let previous =
            updater.retained(cx) || checks.is_some_and(|check| check.status == EvidenceStatus::Failed);
        let device = &snapshot.device.id;
        let plain = |text: &str| div().child(text.to_owned()).into_any_element();
        let mono = |text: &str| div().mono(&look).child(text.to_owned()).into_any_element();
        let mut facts: Vec<(&'static str, AnyElement)> = vec![
            ("Installation identity", mono(&item.id)),
            ("Installed version", mono(&item.version)),
            ("Available version", mono(&installation_candidate(&item, previous))),
            ("Source", plain(&item.source)),
        ];
        let some = |value: &Option<String>| value.clone().filter(|value| !value.is_empty());
        facts.extend(some(&item.root_id).map(|root| ("Observed installation root identity", mono(&root))));
        facts.extend(item.origin.map(|origin| ("Package origin", plain(origin.as_str()))));
        facts.extend(some(&item.package_id).map(|package| ("Package identity", mono(&package))));
        facts.extend(some(&item.update_checked_at).map(|at| ("Update check time", timestamp(Some(&at)))));
        facts.push(("Scope", plain(item.scope.as_str())));
        facts.push(("Channel", plain(&item.channel)));
        if let Some(update) = installation_update(&snapshot.findings, device, &item) {
            facts.extend(release_facts(update, snapshot.settings.release_cooldown_days.unwrap_or(3)));
        }
        let findings = installation_findings(&snapshot.findings, device, &item);
        let deprecated = findings.iter().find(|finding| finding.kind == FindingKind::Lifecycle);
        facts
            .extend(deprecated.map(|finding| ("Installed version deprecation", plain(&finding.description))));
        let body = div()
            .child(
                row()
                    .gap(px(12.))
                    .child(tool_icon(&look, &item.name, item.vendor, item.package_id.as_deref(), 36.))
                    // The web interface's heading keeps a margin above it here, so it sits a little low.
                    .child(div().min_w_0().mt(px(14.)).font_size(&look, 16.).strong().child(item.name.clone())),
            )
            .children(update_details(&item, &self.updater, &self.prepared, cx))
            .child(details_list(&look, facts))
            .child(div().id("inventory").child(Evidence::new(&snapshot.inventory.evidence)))
            .children(checks.map(|checks| {
                div().id("updates").child(Evidence::new(checks).title("Global tool upgrade checks"))
            }))
            .child(notice(&look, true).text_size(look.font(12.)).line_height(relative(1.7)).child(
                "Background monitoring reads the owner's saved global locations. Inaccessible folders and unverified package origins retain previous evidence without claiming a fresh check.",
            ));
        DrawerFrame::new(self.layer, "Installation evidence", body).into_any_element()
    }
}
