//! Updates of this PC's global tools: one at a time, or all in a batch. Pages read `updates(cx)`.

use std::time::Duration;

use gpui::{App, AppContext, Context, Entity, Global};
use serde::Deserialize;
use serde_json::json;
use versionstead_core::model::{
    GlobalToolUpdateBatch, GlobalToolUpdateRequest, GlobalToolUpdateRun, batch_active,
};

use super::helper;

#[derive(Default)]
pub struct Updates {
    /// The latest run of each package, oldest first.
    pub runs: Vec<GlobalToolUpdateRun>,
    /// The latest Update all, kept until the next one starts.
    pub batch: Option<GlobalToolUpdateBatch>,
    polling: bool,
}
struct AppUpdates(Entity<Updates>);
impl Global for AppUpdates {}

pub fn init(cx: &mut App) {
    let updates = cx.new(|_| Updates::default());
    cx.set_global(AppUpdates(updates));
}
pub fn updates_entity(cx: &App) -> Entity<Updates> {
    cx.global::<AppUpdates>().0.clone()
}
pub fn updates(cx: &App) -> &Updates {
    cx.global::<AppUpdates>().0.read(cx)
}

#[derive(Deserialize)]
struct Status {
    runs: Vec<GlobalToolUpdateRun>,
    batch: Option<GlobalToolUpdateBatch>,
}
impl Updates {
    pub fn active(&self) -> bool {
        batch_active(self.batch.as_ref()) || self.runs.iter().any(|run| run.status.active())
    }
    /// A helper started later knows only its own runs, so the ones already shown stay.
    fn keep(&mut self, run: GlobalToolUpdateRun) {
        self.runs.retain(|old| (&old.root_id, &old.name) != (&run.root_id, &run.name));
        self.runs.push(run);
        let extra = self.runs.len().saturating_sub(20);
        self.runs.drain(..extra);
    }
    fn poll(&mut self, cx: &mut Context<Self>) {
        if std::mem::replace(&mut self.polling, true) {
            return;
        }
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(500)).await;
            let _ = this.update(cx, |_, cx| {
                let this = cx.entity();
                helper::call(
                    "tool-status",
                    json!(null),
                    move |status: Result<Status, String>, cx| {
                        this.update(cx, |this, cx| this.received(status, cx));
                    },
                    cx,
                );
            });
        })
        .detach();
    }
    fn received(&mut self, status: Result<Status, String>, cx: &mut Context<Self>) {
        self.polling = false;
        match status {
            Ok(status) => {
                status.runs.into_iter().for_each(|run| self.keep(run));
                if status.batch.is_some() {
                    self.batch = status.batch;
                }
            }
            // The helper has gone, and with it whatever ran.
            Err(error) => {
                let stopped = |message: &mut String| *message = error.clone();
                for run in self.runs.iter_mut().filter(|run| run.status.active()) {
                    run.status = versionstead_core::model::RunStatus::Failed;
                    stopped(&mut run.message);
                }
                if let Some(batch) = self.batch.as_mut().filter(|batch| batch_active(Some(batch))) {
                    batch.status = versionstead_core::model::BatchStatus::Finished;
                    batch.note = Some(error.clone());
                }
            }
        }
        if self.active() {
            self.poll(cx);
        }
        cx.notify();
    }
}

/// Starts one update. The helper checks it against the coordinator's current evidence first.
pub fn start(
    request: GlobalToolUpdateRequest,
    done: impl FnOnce(Result<(), String>, &mut App) + 'static,
    cx: &mut App,
) {
    let updates = updates_entity(cx);
    helper::call(
        "tool-start",
        json!(request),
        move |run: Result<GlobalToolUpdateRun, String>, cx| {
            let result = run.map(|run| {
                updates.update(cx, |this, cx| {
                    this.keep(run);
                    this.poll(cx);
                    cx.notify();
                });
            });
            done(result, cx);
        },
        cx,
    );
}
/// The exact command an update would run, for review before it starts.
pub fn command(
    request: GlobalToolUpdateRequest,
    done: impl FnOnce(Result<String, String>, &mut App) + 'static,
    cx: &mut App,
) {
    helper::call("tool-command", json!(request), done, cx);
}
pub fn start_all(
    items: Vec<GlobalToolUpdateRequest>,
    done: impl FnOnce(Result<GlobalToolUpdateBatch, String>, &mut App) + 'static,
    cx: &mut App,
) {
    let updates = updates_entity(cx);
    helper::call(
        "tool-all",
        json!({ "items": items }),
        move |batch: Result<GlobalToolUpdateBatch, String>, cx| {
            if let Ok(batch) = &batch {
                updates.update(cx, |this, cx| {
                    this.batch = Some(batch.clone());
                    this.poll(cx);
                    cx.notify();
                });
            }
            done(batch, cx);
        },
        cx,
    );
}
/// Finishes the package being installed, then starts nothing more.
pub fn stop_all(done: impl FnOnce(Result<(), String>, &mut App) + 'static, cx: &mut App) {
    let updates = updates_entity(cx);
    helper::call(
        "tool-stop",
        json!(null),
        move |batch: Result<Option<GlobalToolUpdateBatch>, String>, cx| {
            let result = batch.map(|batch| {
                updates.update(cx, |this, cx| {
                    this.batch = batch.or(this.batch.take());
                    cx.notify();
                });
            });
            done(result, cx);
        },
        cx,
    );
}
