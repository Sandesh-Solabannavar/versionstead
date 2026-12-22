//! Update everything (`update-everything.ts`): what it would do on each PC, and one PC's run.

use serde::{Deserialize, Serialize};

use crate::{
    model::{
        AppUpdateState, BatchStatus, GlobalToolUpdateBatch, Installation, MonitoringSnapshot,
        RemoteUpdateStatus, RunStatus, literals,
    },
    text::plural,
    upgrade::update_all_entries,
    versions::update_kind,
    view::pc_update_hold,
};

/// The one skip reason that needs nothing from the owner.
pub const UP_TO_DATE: &str = "Up to date";
pub const NO_INSTALLER: &str =
    "No installer for this PC was found in the latest release. Download it from the release page.";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AppPlan {
    /// The running version.
    pub from: Option<String>,
    /// The release it moves to, unless there is none to install.
    pub to: Option<String>,
    pub note: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PcPlan {
    pub id: String,
    pub label: String,
    pub local: bool,
    pub tools: Vec<Installation>,
    /// Updates with a warning, or held by the owner.
    pub left_out: usize,
    pub app: AppPlan,
    /// Why nothing runs on this PC.
    pub skipped: Option<String>,
}
// ponytail: no "ready" stage and no restart of this PC, as this app has no updater and so its own plan
// never updates Versionstead; add both once it has one.
literals!(PcStage {
    Waiting = "waiting", Tools = "tools", Downloading = "downloading", Restarting = "restarting",
    Done = "done", Failed = "failed",
});
impl PcStage {
    pub fn text(self) -> &'static str {
        match self {
            Self::Waiting => "Waiting",
            Self::Tools => "Updating tools",
            Self::Downloading => "Downloading Versionstead",
            Self::Restarting => "Restarting",
            Self::Done => "Updated",
            Self::Failed => "Failed",
        }
    }
    pub fn running(self) -> bool {
        !matches!(self, Self::Done | Self::Failed)
    }
}

/// What the plan of one PC is made from.
pub struct Evidence<'a> {
    pub id: &'a str,
    pub label: &'a str,
    pub local: bool,
    pub hold: Option<String>,
    pub snapshot: Option<&'a MonitoringSnapshot>,
    pub status: Option<&'a RemoteUpdateStatus>,
    pub latest_version: Option<&'a str>,
    pub now: i64,
}
/// What Update everything would do on one PC: the tools that need no question, and Versionstead itself.
pub fn plan_pc(pc: Evidence) -> PcPlan {
    let Evidence { id, label, local, hold, snapshot, status, latest_version, now } = pc;
    let app = status.and_then(|status| status.app.as_ref());
    let from = app.map(|app| app.version.clone());
    let plan = |tools, left_out, to, note, skipped| PcPlan {
        id: id.into(),
        label: label.into(),
        local,
        tools,
        left_out,
        app: AppPlan { from: from.clone(), to, note },
        skipped,
    };
    if hold.is_some() {
        return plan(Vec::new(), 0, None, None, hold);
    }
    let scan_hold = match snapshot {
        None => Some("Finish a successful PC scan"),
        some => pc_update_hold(true, some),
    };
    let entries = snapshot
        .filter(|_| scan_hold.is_none())
        .map(|snapshot| update_all_entries(snapshot, now))
        .unwrap_or_default();
    let listed = entries.len();
    let tools: Vec<_> = entries
        .into_iter()
        .filter(|entry| entry.held.is_none() && entry.warnings.is_empty())
        .map(|entry| entry.item)
        .collect();
    let left_out = listed - tools.len();
    let newer = update_kind(from.as_deref(), latest_version).is_some();
    let unsupported = app
        .and_then(|app| app.update.as_ref())
        .is_some_and(|update| update.state == AppUpdateState::Unsupported);
    let note = if app.is_none() {
        Some(format!("Update Versionstead on {label} once to update it from here."))
    } else {
        (newer && unsupported).then(|| format!("Versionstead on {label} is updated by hand."))
    };
    let to = latest_version.filter(|_| newer && note.is_none()).map(str::to_owned);
    // Only a PC whose tools and Versionstead were both checked is called up to date.
    let skipped = (tools.is_empty() && to.is_none()).then(|| {
        note.clone().unwrap_or_else(|| {
            let idle = match latest_version {
                None => "Check for Versionstead updates",
                _ if left_out > 0 => "Its updates need a look first",
                _ => UP_TO_DATE,
            };
            scan_hold.unwrap_or(idle).into()
        })
    });
    plan(tools, left_out, to, note, skipped)
}

/// How a run reaches its PC.
pub trait PcDeps {
    fn read(&mut self) -> impl Future<Output = Result<RemoteUpdateStatus, String>>;
    fn start_tools(&mut self, items: &[Installation]) -> impl Future<Output = Result<(), String>>;
    fn start_app(&mut self) -> impl Future<Output = Result<(), String>>;
    fn sleep(&mut self, ms: u64) -> impl Future<Output = ()>;
    fn now(&self) -> i64;
    fn on_stage(&mut self, stage: PcStage);
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct PcResult {
    /// `None` on success.
    pub failure: Option<String>,
    /// The tools that succeeded, which a retry must not send again: the PC refuses a whole request in
    /// which one version has moved on.
    pub updated: Vec<String>,
}

const POLL_MS: u64 = 2000;
const SILENCE_MS: i64 = 10 * 60_000;

struct Run<'a, D> {
    plan: &'a PcPlan,
    deps: &'a mut D,
    stage: Option<PcStage>,
}
impl<D: PcDeps> Run<'_, D> {
    fn show(&mut self, next: PcStage) {
        if self.stage != Some(next) {
            self.stage = Some(next);
            self.deps.on_stage(next);
        }
    }
    /// Reads the PC until `check` answers; fails with `silence` once nothing has changed for ten minutes.
    async fn watch<T>(
        &mut self,
        silence: String,
        check: impl Fn(&mut Self, Option<&RemoteUpdateStatus>) -> Result<Option<T>, String>,
    ) -> Result<T, String> {
        let mut last = None;
        let mut changed_at = self.deps.now();
        loop {
            // A PC that is restarting does not answer; that is a failure only once it lasts.
            let status = self.deps.read().await.ok();
            if let Some(answer) = check(self, status.as_ref())? {
                return Ok(answer);
            }
            if status.is_some() && status != last {
                last = status;
                changed_at = self.deps.now();
            } else if self.deps.now() - changed_at >= SILENCE_MS {
                return Err(silence);
            }
            self.deps.sleep(POLL_MS).await;
        }
    }
    async fn tools(&mut self) -> Result<GlobalToolUpdateBatch, String> {
        self.show(PcStage::Tools);
        self.deps.start_tools(&self.plan.tools).await?;
        self.watch(format!("{} stopped answering.", self.plan.label), |_, status| {
            let batch = status.and_then(|status| status.batch.as_ref());
            Ok(batch.filter(|batch| batch.status == BatchStatus::Finished).cloned())
        })
        .await
    }
    /// A newer reported version is the only proof that the app update worked.
    async fn app(&mut self) -> Result<(), String> {
        self.show(PcStage::Downloading);
        self.deps.start_app().await?;
        let silence = format!("{} did not come back within 10 minutes.", self.plan.label);
        self.watch(silence, |this, status| this.app_updated(status)).await
    }
    /// An answer once the app update has worked, none while it is under way; the error is why it did not.
    fn app_updated(&mut self, status: Option<&RemoteUpdateStatus>) -> Result<Option<()>, String> {
        let Some(status) = status else {
            self.show(PcStage::Restarting);
            return Ok(None);
        };
        let version = status.app.as_ref().map(|app| app.version.as_str());
        if update_kind(self.plan.app.from.as_deref(), version).is_some() {
            return Ok(Some(()));
        }
        // None until the PC's desktop app has reported since it took the request.
        let Some(update) = status.app.as_ref().and_then(|app| app.update.as_ref()) else { return Ok(None) };
        if let Some(refusal) = &update.refusal {
            return Err(refusal.clone());
        }
        match &update.state {
            AppUpdateState::Error { message } => return Err(message.clone()),
            AppUpdateState::Current => return Err(NO_INSTALLER.into()),
            AppUpdateState::Idle | AppUpdateState::Unsupported => {
                return Err("Versionstead did not finish installing.".into());
            }
            AppUpdateState::Downloaded { .. } | AppUpdateState::Installing { .. } => {
                self.show(PcStage::Restarting);
            }
            AppUpdateState::Checking | AppUpdateState::Downloading { .. } => self.show(PcStage::Downloading),
        }
        Ok(None)
    }
    async fn steps(&mut self, updated: &mut Vec<String>, failures: &mut Vec<String>) -> Result<(), String> {
        if !self.plan.tools.is_empty() {
            let batch = self.tools().await?;
            let succeeded = batch.items.iter().filter(|item| item.status == RunStatus::Succeeded);
            updated.extend(succeeded.map(|item| item.installation_id.clone()));
            if batch.stopped {
                return Err("The tool updates were stopped.".into());
            }
            let failed = batch.items.len() - updated.len();
            if failed > 0 {
                failures.push(format!("{} could not be updated.", plural(failed, "tool")));
            }
        }
        if self.plan.app.to.is_some() { self.app().await } else { Ok(()) }
    }
}
/// Runs one PC's plan: its tools, then Versionstead.
pub async fn update_pc(plan: &PcPlan, deps: &mut impl PcDeps) -> PcResult {
    let (mut updated, mut failures) = (Vec::new(), Vec::new());
    let mut run = Run { plan, deps, stage: None };
    if let Err(error) = run.steps(&mut updated, &mut failures).await {
        failures.push(error);
    }
    let failure = (!failures.is_empty()).then(|| failures.join(" "));
    run.show(if failure.is_some() { PcStage::Failed } else { PcStage::Done });
    PcResult { failure, updated }
}
