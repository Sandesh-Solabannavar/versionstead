//! Update everything in the updates drawer: every PC, what it will do, and how it went. The run is held
//! outside the drawer, so it outlives the drawer, page changes and the window.
// ponytail: a run lives in this application, and quitting it forgets the run while PCs that started finish
// on their own; move it to the coordinator if a run must survive that.

use std::{collections::HashMap, time::Duration};

use futures::{channel::oneshot, future::join_all};
use gpui::{
    AnyElement, App, AppContext, AsyncApp, Context, Entity, Global, InteractiveElement, IntoElement,
    ParentElement, Role, SharedString, StatefulInteractiveElement, Styled, Task, Window, div,
    prelude::FluentBuilder,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use versionstead_core::{
    computers::remote_update_hold,
    everything::{Evidence, PcDeps, PcPlan, PcStage, UP_TO_DATE, plan_pc, update_pc},
    model::{Installation, RemoteApp, RemoteAppUpdate, RemoteUpdateStatus},
    text::{Tone, now_ms, plural},
    view::pc_update_hold,
};

use super::{
    shared::error_text,
    tool_updates::update_request,
    update_drawer::{self, updater},
};
use crate::{
    client::{Reply, RequestError},
    desktop::tools,
    layers::{self, LayerId},
    store::{Change, change_application, store, store_entity},
    ui::{Button, Look, LookExt, badge, column, look, px, row},
};

/// One PC in the panel; `stage` is none until it takes part in a run.
#[derive(Clone)]
struct Row {
    plan: PcPlan,
    stage: Option<PcStage>,
    failure: Option<String>,
    /// The tools that updated in this run.
    updated: Vec<String>,
}
impl Row {
    fn running(&self) -> bool {
        self.stage.is_some_and(PcStage::running)
    }
    fn name(&self) -> &str {
        if self.plan.local { "This PC" } else { &self.plan.label }
    }
}

#[derive(Default)]
pub struct Everything {
    /// What each paired PC last said about its updates, or why it could not be asked.
    statuses: HashMap<String, Result<RemoteUpdateStatus, String>>,
    run: Option<Vec<Row>>,
    /// The open drawer.
    drawer: Option<LayerId>,
    /// The paired PCs being asked for their status.
    polled: Vec<String>,
    poll: Option<Task<()>>,
}
struct AppEverything(Entity<Everything>);
impl Global for AppEverything {}

pub fn init(cx: &mut App) {
    let everything = cx.new(|cx| {
        cx.observe(&store_entity(cx), |this: &mut Everything, _, cx| this.refreshed(cx)).detach();
        Everything::default()
    });
    cx.set_global(AppEverything(everything));
}
pub fn everything(cx: &App) -> Entity<Everything> {
    cx.global::<AppEverything>().0.clone()
}

async fn send<T: DeserializeOwned + Send + 'static>(
    method: &'static str,
    path: String,
    body: Option<Value>,
    cx: &AsyncApp,
) -> Reply<T> {
    let (sender, reply) = oneshot::channel();
    cx.update(|cx| {
        store_entity(cx).update(cx, |store, cx| {
            let done = move |reply, _: &mut App| drop(sender.send(reply));
            let timeout = Duration::from_secs(if body.is_some() { 30 } else { 15 });
            store.request(method, path, body, timeout, done, cx);
        });
    });
    reply.await.unwrap_or_else(|_| Err(RequestError::new(0, "")))
}
/// Only the coordinator's own words are shown, never a connection's error.
fn reason(error: RequestError, fallback: &str) -> String {
    if error.status == 0 { fallback.into() } else { error.message }
}
const START_FAILED: &str = "The update could not start.";

/// How a run reaches one PC: a paired one through the coordinator, this one through its own helper.
struct Deps {
    everything: Entity<Everything>,
    /// The paired PC's ID, empty for this PC.
    id: String,
    cx: AsyncApp,
}
impl Deps {
    fn path(&self, suffix: &str) -> String {
        format!("/api/application/computers/{}/updates{suffix}", self.id)
    }
    async fn post(&self, suffix: &str, body: Value) -> Result<(), String> {
        let reply = send::<Value>("POST", self.path(suffix), Some(body), &self.cx).await;
        reply.map(|_| ()).map_err(|error| reason(error, START_FAILED))
    }
}
impl PcDeps for Deps {
    async fn read(&mut self) -> Result<RemoteUpdateStatus, String> {
        if self.id.is_empty() {
            return Ok(self.cx.update(|cx| local_status(cx)));
        }
        let status = send("GET", self.path(""), None, &self.cx).await;
        status.map_err(|error| reason(error, "Its update status could not be read"))
    }
    async fn start_tools(&mut self, items: &[Installation]) -> Result<(), String> {
        let items: Vec<_> = items.iter().filter_map(update_request).collect();
        if !self.id.is_empty() {
            return self.post("", json!({ "items": items })).await;
        }
        let (sender, started) = oneshot::channel();
        self.cx.update(|cx| tools::start_all(items, move |batch, _| drop(sender.send(batch)), cx));
        match started.await {
            Ok(Err(error)) if !error.is_empty() => Err(error),
            Ok(Ok(_)) => Ok(()),
            _ => Err(START_FAILED.into()),
        }
    }
    async fn start_app(&mut self) -> Result<(), String> {
        self.post("/app", json!({})).await
    }
    async fn sleep(&mut self, ms: u64) {
        self.cx.background_executor().timer(Duration::from_millis(ms)).await;
    }
    fn now(&self) -> i64 {
        now_ms()
    }
    fn on_stage(&mut self, stage: PcStage) {
        let Self { everything, id, cx } = self;
        everything.update(cx, |this, cx| this.change(id, |row| row.stage = Some(stage), cx));
    }
}
/// This PC, in the shape a paired PC answers in.
fn local_status(cx: &App) -> RemoteUpdateStatus {
    let version =
        store(cx).application.as_ref().map(|application| application.update.current_version.clone());
    RemoteUpdateStatus {
        allowed: true,
        app_running: true,
        batch: tools::updates(cx).batch.clone(),
        app: Some(RemoteApp {
            version: version.unwrap_or_default(),
            update: Some(RemoteAppUpdate { state: updater(), refusal: None }),
        }),
    }
}

impl Everything {
    fn active(&self) -> bool {
        self.run.iter().flatten().any(Row::running)
    }
    fn change(&mut self, id: &str, change: impl FnOnce(&mut Row), cx: &mut Context<Self>) {
        if let Some(row) = self.run.iter_mut().flatten().find(|row| row.plan.id == id) {
            change(row);
            cx.notify();
        }
    }
    pub fn opened(&mut self, layer: LayerId, cx: &mut Context<Self>) {
        self.drawer = Some(layer);
        self.refreshed(cx);
    }
    /// The drawer closed: results that were seen make way for the next plan.
    pub fn closed(&mut self, layer: LayerId, cx: &mut Context<Self>) {
        // A drawer that slides out may already have been followed by another one.
        if self.drawer != Some(layer) {
            return;
        }
        self.drawer = None;
        if !self.active() {
            self.run = None;
        }
        self.refreshed(cx);
    }
    /// Asks the paired PCs that can answer, again every 10 seconds, while the drawer shows their plans.
    fn refreshed(&mut self, cx: &mut Context<Self>) {
        let shown = self.drawer.is_some() && !self.active();
        let ids: Vec<_> = store(cx)
            .application
            .iter()
            .flat_map(|application| &application.computers)
            .filter(|computer| shown && computer.enabled != Some(false))
            .filter(|computer| computer.error.as_ref().is_none_or(String::is_empty))
            .map(|computer| computer.id.clone())
            .collect();
        if ids == self.polled {
            return;
        }
        self.polled.clone_from(&ids);
        self.poll = (!ids.is_empty()).then(|| {
            cx.spawn(async move |this, cx| {
                loop {
                    join_all(ids.iter().map(async |id| {
                        let Some(everything) = this.upgrade() else { return };
                        let mut deps = Deps { everything, id: id.clone(), cx: cx.clone() };
                        let status = deps.read().await;
                        deps.everything.update(&mut deps.cx, |this, cx| {
                            this.statuses.insert(id.clone(), status);
                            cx.notify();
                        });
                    }))
                    .await;
                    cx.background_executor().timer(Duration::from_secs(10)).await;
                }
            })
        });
    }
    fn plans(&self, cx: &App) -> Vec<PcPlan> {
        let store = store(cx);
        let Some(application) = &store.application else { return Vec::new() };
        let snapshot = store.snapshot.as_deref();
        let own = snapshot.map(|snapshot| snapshot.device.label.as_str());
        let latest_version = application.update.latest_version.as_deref();
        let local = plan_pc(Evidence {
            id: "",
            label: own.unwrap_or("this PC"),
            local: true,
            hold: pc_update_hold(store.connected(), None).map(Into::into),
            snapshot,
            status: Some(&local_status(cx)),
            latest_version,
            now: now_ms(),
        });
        let paired = application.computers.iter().map(|computer| {
            let (status, error) = match self.statuses.get(&computer.id) {
                Some(Ok(status)) => (Some(status), None),
                Some(Err(error)) => (None, Some(error.clone())),
                None => (None, None),
            };
            let hold = error.or_else(|| remote_update_hold(computer, status, None, own));
            // A PC that dropped off keeps its last status, and then the hold is about reaching it.
            let reachable =
                computer.enabled != Some(false) && computer.error.as_ref().is_none_or(String::is_empty);
            let refused = reachable && status.is_some_and(|status| !status.allowed);
            plan_pc(Evidence {
                id: &computer.id,
                label: &computer.label,
                local: false,
                hold: if refused { hold.map(|hold| format!("Needs permission: {hold}")) } else { hold },
                snapshot: store.computer_evidence.get(&computer.id).map(|evidence| &*evidence.snapshot),
                status,
                latest_version,
                now: now_ms(),
            })
        });
        std::iter::once(local).chain(paired).collect()
    }
    /// None without a paired PC: this PC alone has its own controls.
    fn rows(&self, cx: &App) -> Option<Vec<Row>> {
        store(cx).application.as_ref().filter(|application| !application.computers.is_empty())?;
        Some(self.run.clone().unwrap_or_else(|| {
            let row = |plan| Row { plan, stage: None, failure: None, updated: Vec::new() };
            self.plans(cx).into_iter().map(row).collect()
        }))
    }

    fn start(&mut self, cx: &mut Context<Self>) {
        let mut rows = self.rows(cx).unwrap_or_default();
        for row in &mut rows {
            row.stage = row.plan.skipped.is_none().then_some(PcStage::Waiting);
        }
        self.launch(rows, cx);
    }
    fn retry(&mut self, cx: &mut Context<Self>) {
        let mut plans: HashMap<_, _> =
            self.plans(cx).into_iter().map(|plan| (plan.id.clone(), plan)).collect();
        let mut rows = self.run.clone().unwrap_or_default();
        for row in rows.iter_mut().filter(|row| row.failure.is_some()) {
            let Some(mut plan) = plans.remove(&row.plan.id) else { continue };
            // Its evidence can still list a tool this run has already updated.
            plan.tools.retain(|tool| !row.updated.contains(&tool.id));
            // It finished after all, or it cannot run now: then it stays failed, with today's reason.
            (row.stage, row.failure) = match &plan.skipped {
                None => (Some(PcStage::Waiting), None),
                Some(reason) if reason == UP_TO_DATE => (Some(PcStage::Done), None),
                reason => (Some(PcStage::Failed), reason.clone()),
            };
            row.plan = plan;
        }
        self.launch(rows, cx);
    }
    /// Runs every row that is waiting; the others keep the result they have.
    fn launch(&mut self, rows: Vec<Row>, cx: &mut Context<Self>) {
        let waiting = rows.iter().filter(|row| row.stage == Some(PcStage::Waiting));
        let runs: Vec<_> = waiting
            .map(|row| {
                let plan = row.plan.clone();
                let mut deps = Deps { everything: cx.entity(), id: plan.id.clone(), cx: cx.to_async() };
                async move {
                    let result = update_pc(&plan, &mut deps).await;
                    let Deps { everything, id, mut cx } = deps;
                    everything.update(&mut cx, |this, cx| {
                        let changed = |row: &mut Row| {
                            row.failure = result.failure;
                            row.updated.extend(result.updated);
                        };
                        this.change(&id, changed, cx);
                    });
                    if !plan.local {
                        // The coordinator reads every PC again within 30 seconds, so a failed refresh loses
                        // nothing.
                        let body = json!({ "id": id });
                        let refresh = Change::new("computers/refresh", body, "Paired evidence refreshed.");
                        cx.update(|cx| change_application(refresh.on_error(|_, _| {}), cx));
                    }
                }
            })
            .collect();
        self.run = Some(rows);
        self.refreshed(cx);
        cx.notify();
        cx.spawn(async move |this, cx| {
            join_all(runs).await;
            let _ = this.update(cx, |this, cx| {
                this.refreshed(cx);
                // A closed window stays closed: its next drawer shows the results.
                if this.drawer.is_none_or(|layer| !layers::is_open(layer, cx)) {
                    cx.defer(|cx| crate::with_open_window(cx, update_drawer::open));
                }
            });
        })
        .detach();
    }
}

fn plan_text(plan: &PcPlan) -> String {
    let tools = (!plan.tools.is_empty()).then(|| plural(plan.tools.len(), "tool"));
    let from = plan.app.from.as_deref().unwrap_or_default();
    let app = plan.app.to.as_ref().map(|to| format!("Versionstead {from} → {to}"));
    tools.into_iter().chain(app).collect::<Vec<_>>().join(" · ")
}
fn pc_row(look: &Look, row: &Row, first: bool, window: &mut Window, cx: &mut App) -> AnyElement {
    let Row { plan, stage, failure, .. } = row;
    let name = row.name();
    let quiet = |text: String| div().font_size(look, 12.).muted_text(look).child(text);
    let open = window.use_keyed_state(SharedString::from(format!("tools-{}", plan.id)), cx, |_, _| false);
    let expanded = *open.read(cx);
    let summary = plan.skipped.clone().unwrap_or_else(|| plan_text(plan));
    // A planned update names it below, as "from → to".
    let version = plan.app.from.as_ref().filter(|_| plan.app.to.is_none());
    let review = |left_out: usize| {
        let what = if left_out == 1 { "it" } else { "them" };
        let place = if plan.local { "This PC" } else { "that PC’s page" };
        format!("{} left out: review {what} on {place}.", plural(left_out, "tool"))
    };
    div()
        .py(px(8.))
        .when(!first, |this| this.border_t_1().border_color(look.border))
        .child(
            head()
                .child(div().flex_1().min_w_0().strong().child(name.to_owned()))
                .children(version.map(|version| quiet(format!("Version {version}"))))
                .children(stage.map(|stage| {
                    let badge = |tone| badge(look, tone, stage.text());
                    match stage {
                        PcStage::Failed => badge(Tone::Error),
                        PcStage::Done => badge(Tone::Success),
                        // `secondary`: filled, with no border.
                        _ => badge(Tone::Neutral).border_color(gpui::transparent_black()).bg(look.muted),
                    }
                }))
                .when(!plan.tools.is_empty(), |this| {
                    this.child(
                        Button::new(SharedString::from(format!("show-{}", plan.id)))
                            .ghost()
                            .icon("chevron-down")
                            .aria_label(format!("Tools to update on {name}"))
                            .expanded(expanded)
                            .on_click(move |_, cx| {
                                open.update(cx, |open, cx| {
                                    *open = !*open;
                                    cx.notify();
                                });
                            }),
                    )
                }),
        )
        .child(quiet(summary))
        .when(plan.left_out > 0, |this| this.child(quiet(review(plan.left_out))))
        .children(plan.app.note.clone().filter(|_| plan.app.note != plan.skipped).map(quiet))
        .children(failure.clone().map(|failure| error_text(look, failure)))
        .when(expanded, |this| {
            this.children(plan.tools.iter().map(|tool| {
                let to = tool.available_version.as_deref().unwrap_or_default();
                quiet(format!("{} {} → {to}", tool.name, tool.version))
            }))
        })
        .into_any_element()
}
fn head() -> gpui::Div {
    row().justify_between().gap(px(8.)).min_h(px(28.))
}

/// The panel, for an owner with paired PCs.
pub fn panel(window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let look = look(cx);
    let entity = everything(cx);
    let this = entity.read(cx);
    let rows = this.rows(cx)?;
    let (started, active) = (this.run.is_some(), this.active());
    let ready = rows.iter().filter(|row| row.plan.skipped.is_none()).count();
    let failed = rows.iter().any(|row| row.failure.is_some());
    let progress: Vec<_> = rows
        .iter()
        .filter(|_| started)
        .filter_map(|row| Some(format!("{}: {}", row.name(), row.stage?.text())))
        .collect();
    let list: Vec<_> =
        rows.iter().enumerate().map(|(index, row)| pc_row(&look, row, index == 0, window, cx)).collect();
    let act = move |act: fn(&mut Everything, &mut Context<Everything>)| {
        let entity = entity.clone();
        move |_: &mut Window, cx: &mut App| entity.update(cx, act)
    };
    Some(
        column()
            .gap(px(8.))
            .mt(px(22.))
            .pt(px(18.))
            .border_t_1()
            .border_color(look.border)
            .font_size(&look, 13.)
            .child(div().font_size(&look, 14.).strong().child("Update everything"))
            .child(
                div()
                    .id("everything-progress")
                    .role(Role::Status)
                    .aria_label(progress.join(". "))
                    .child(div().children(list)),
            )
            .when(!started, |this| {
                this.child(
                    Button::new("update-everything")
                        .primary()
                        .label(format!("Update {}", plural(ready, "PC")))
                        .disabled(ready == 0)
                        .on_click(act(Everything::start)),
                )
            })
            .when(started && failed && !active, |this| {
                this.child(
                    Button::new("retry-failed")
                        .primary()
                        .icon("rotate-ccw")
                        .label("Retry failed")
                        .on_click(act(Everything::retry)),
                )
            })
            .into_any_element(),
    )
}
