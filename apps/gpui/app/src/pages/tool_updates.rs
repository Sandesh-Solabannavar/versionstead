//! Update now and Update all for a PC's global tools: this one's, run by this application, or a paired
//! one's, run by that PC's own application through the coordinators.

use std::{collections::HashSet, sync::Arc, time::Duration};

use gpui::{
    AnyElement, App, AppContext, Context, Entity, FocusHandle, InteractiveElement, IntoElement,
    ParentElement, Render, Role, SharedString, StatefulInteractiveElement, Styled, Task, Window, div,
    prelude::FluentBuilder, relative,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use versionstead_core::{
    computers::{LatestEvidence, latest_evidence, remote_update_hold},
    model::{
        BatchStatus, ConnectedComputer, GlobalToolUpdateBatch, GlobalToolUpdateRequest, GlobalToolUpdateRun,
        InstallOrigin, Installation, Manager, MonitoringSnapshot, RemoteUpdateStatus, RunStatus,
        UpdateStatus, batch_active,
    },
    release::{UpdateWarning, update_warnings},
    text::{now_ms, plural},
    upgrade::{
        UpdateAllEntry, batch_summary, global_upgrade_command, initial_selection, updatable_installations,
        update_all_entries, update_all_groups,
    },
    versions::{UpdateKind, update_badge},
    view::{can_update_installation, installation_update, pc_update_hold, update_kind_badges},
};

use super::shared::{error_text, form_actions};
use crate::{
    client::Reply,
    desktop::tools,
    layers::{self, LayerId},
    store::{store, store_entity},
    ui::{
        Button, Checkbox, CommandBlock, DialogFrame, Glyph, Look, LookExt, Size, badges, column, copy_text,
        look, open_confirm, panel, px, rich, row, run, scan_meter,
    },
};

/// The updates of the PC whose page is open: what runs, and what holds them back.
pub struct Updater {
    /// The paired PC's ID; `None` is this PC.
    computer: Option<String>,
    /// The paired PC's updates address, while its environment is on.
    path: Option<String>,
    /// What the paired PC last said about its updates.
    status: Option<RemoteUpdateStatus>,
    /// The update whose start has not been answered yet.
    starting: Option<Installation>,
    error: Option<String>,
    /// The error is a status read's refusal, which the next successful read clears.
    polled: bool,
    /// The open "Update anyway" question, and the update it is about.
    asked: Option<(LayerId, Installation)>,
    /// The finished Update all whose panel was dismissed.
    dismissed: Option<String>,
    poll: Task<()>,
}
impl Updater {
    pub fn new(computer: Option<String>, cx: &mut App) -> Entity<Self> {
        cx.new(|cx| {
            cx.observe(&store_entity(cx), |this: &mut Self, _, cx| this.refreshed(cx)).detach();
            if computer.is_none() {
                cx.observe(&tools::updates_entity(cx), |_, _, cx| cx.notify()).detach();
            }
            let mut this = Self {
                computer,
                path: None,
                status: None,
                starting: None,
                error: None,
                polled: false,
                asked: None,
                dismissed: None,
                poll: Task::ready(()),
            };
            this.refreshed(cx);
            this
        })
    }
    pub fn remote(&self) -> bool {
        self.computer.is_some()
    }
    fn paired<'a>(&self, cx: &'a App) -> Option<&'a ConnectedComputer> {
        let id = self.computer.as_ref()?;
        store(cx).application.as_ref()?.computers.iter().find(|computer| computer.id == *id)
    }
    /// What the coordinator last said about this PC, or what the paired one last sent.
    pub fn snapshot(&self, cx: &App) -> Option<Arc<MonitoringSnapshot>> {
        let store = store(cx);
        match &self.computer {
            None => store.snapshot.clone(),
            Some(id) => store.computer_evidence.get(id).map(|evidence| evidence.snapshot.clone()),
        }
    }
    /// The paired PC cannot be read now, so its results are earlier ones.
    pub fn retained(&self, cx: &App) -> bool {
        self.paired(cx).is_some_and(|computer| {
            computer.enabled == Some(false)
                || computer.error.as_ref().is_some_and(|error| !error.is_empty())
                || latest(computer, cx) == LatestEvidence::Failed
        })
    }
    pub fn batch<'a>(&'a self, cx: &'a App) -> Option<&'a GlobalToolUpdateBatch> {
        if self.remote() { self.status.as_ref()?.batch.as_ref() } else { tools::updates(cx).batch.as_ref() }
    }
    /// A paired PC reports only its Update all.
    pub fn runs<'a>(&self, cx: &'a App) -> &'a [GlobalToolUpdateRun] {
        if self.remote() { &[] } else { &tools::updates(cx).runs }
    }
    /// Why updates, and the commands built from the same results, are held back, as the start of a sentence.
    pub fn blocked(&self, cx: &App) -> Option<String> {
        let store = store(cx);
        let snapshot = self.snapshot(cx);
        if !self.remote() {
            return pc_update_hold(store.connected(), snapshot.as_deref()).map(Into::into);
        }
        let own = store.snapshot.as_ref().map(|snapshot| snapshot.device.label.as_str());
        match self.paired(cx) {
            Some(computer) => remote_update_hold(computer, self.status.as_ref(), snapshot.as_deref(), own),
            None => Some("Reconnect to this PC".into()),
        }
    }
    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }
    /// Reasons to ask before an update runs; none runs it at once. Only the finding for the release that
    /// would be installed counts, so a warning never describes another version.
    fn warnings(&self, item: &Installation, cx: &App) -> Vec<UpdateWarning> {
        let Some(snapshot) = self.snapshot(cx) else { return Vec::new() };
        let cooldown = snapshot.settings.release_cooldown_days.unwrap_or(3);
        update_warnings(
            installation_update(&snapshot.findings, &snapshot.device.id, item),
            cooldown,
            now_ms(),
        )
    }

    fn refreshed(&mut self, cx: &mut Context<Self>) {
        // The question is about one update: if a scan changes or takes it away, nothing is started.
        if let Some((layer, asked)) = &self.asked {
            let snapshot = self.snapshot(cx);
            let current = snapshot
                .iter()
                .flat_map(|snapshot| &snapshot.inventory.installations)
                .find(|item| item.id == asked.id);
            let same = current.is_some_and(|item| {
                item.version == asked.version
                    && item.available_version == asked.available_version
                    && can_update_installation(item, self.remote())
            });
            if !same {
                layers::close(*layer, cx);
                self.asked = None;
            }
        }
        // A disabled environment refuses every read, so it is not polled; its hold says to turn it on.
        let path = self
            .paired(cx)
            .filter(|computer| computer.enabled != Some(false))
            .map(|computer| format!("/api/application/computers/{}/updates", computer.id));
        if self.path != path {
            self.path = path;
            self.watch(cx);
        }
        cx.notify();
    }
    /// Reads the paired PC's update status: now, then often while an Update all runs there.
    fn watch(&mut self, cx: &mut Context<Self>) {
        if self.path.is_none() {
            self.poll = Task::ready(());
            return;
        }
        self.poll = cx.spawn(async move |this, cx| {
            loop {
                let Ok(wait) = this.update(cx, |this, cx| {
                    this.read(|_, _| {}, cx);
                    if batch_active(this.batch(cx)) { 2 } else { 30 }
                }) else {
                    return;
                };
                cx.background_executor().timer(Duration::from_secs(wait)).await;
            }
        });
    }
    fn send<T: DeserializeOwned + Send + 'static>(
        &self,
        method: &'static str,
        path: String,
        body: Option<Value>,
        done: impl FnOnce(&mut Self, Reply<T>, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let this = cx.entity();
        store_entity(cx).update(cx, |store, cx| {
            let timeout = Duration::from_secs(30);
            store.request(
                method,
                path,
                body,
                timeout,
                move |reply, cx| {
                    this.update(cx, |this, cx| done(this, reply, cx));
                },
                cx,
            );
        });
    }
    fn read(&self, then: impl FnOnce(&mut Self, &mut Context<Self>) + 'static, cx: &mut Context<Self>) {
        let Some(path) = self.path.clone() else { return };
        self.send(
            "GET",
            path,
            None,
            |this, reply: Reply<RemoteUpdateStatus>, cx| {
                let active = batch_active(this.batch(cx));
                match reply {
                    Ok(next) => {
                        // A start or stop refusal stays until its cause may have cleared.
                        let changed = this.status.as_ref().is_some_and(|old| {
                            (old.allowed, old.app_running) != (next.allowed, next.app_running)
                        });
                        if this.polled || changed {
                            (this.error, this.polled) = (None, false);
                        }
                        this.status = Some(next);
                    }
                    // The last status stays. A refusal (such as an older paired PC) is shown, or the page would
                    // only ever say to wait for the status.
                    Err(error) if error.status == 400 => {
                        (this.error, this.polled) = (Some(error.message), true)
                    }
                    Err(_) => {}
                }
                if active != batch_active(this.batch(cx)) {
                    this.watch(cx);
                }
                then(this, cx);
                cx.notify();
            },
            cx,
        );
    }
    /// Sends the paired PC an order. Its status is read before `done`, so the started run shows before the
    /// button is released and a second press cannot meet the cooldown.
    fn post(
        &mut self,
        suffix: &str,
        body: Value,
        fallback: &'static str,
        done: impl FnOnce(&mut Self, Result<(), String>, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let Some(path) = &self.path else { return done(self, Err(fallback.into()), cx) };
        self.send(
            "POST",
            format!("{path}{suffix}"),
            Some(body),
            move |this, reply: Reply<Value>, cx| {
                match reply {
                    Ok(_) => this.read(|this, cx| done(this, Ok(()), cx), cx),
                    // The coordinator passes a paired PC's refusal on as a 400 with an owner-safe message.
                    Err(error) => {
                        let message = if error.status == 400 { error.message } else { fallback.into() };
                        done(this, Err(message), cx);
                    }
                }
            },
            cx,
        );
    }

    fn start(&mut self, item: Installation, cx: &mut Context<Self>) {
        if self.starting.as_ref().is_some_and(|running| self.remote() || running.root_id == item.root_id) {
            return;
        }
        let Some(request) = update_request(&item) else { return };
        (self.starting, self.error, self.polled) = (Some(item), None, false);
        cx.notify();
        let finish = |this: &mut Self, result: Result<(), String>, cx: &mut Context<Self>| {
            (this.starting, this.error) = (None, result.err());
            cx.notify();
        };
        if self.remote() {
            let fallback = "Update all could not start. Refresh this PC and retry.";
            return self.post("", json!({ "items": [request] }), fallback, finish, cx);
        }
        let this = cx.entity();
        tools::start(
            request,
            move |result, cx| {
                let result =
                    result.map_err(|error| or(error, "The update could not start. Scan this PC and retry."));
                refresh(cx);
                this.update(cx, |this, cx| finish(this, result, cx));
            },
            cx,
        );
    }
    fn start_all(
        &mut self,
        items: &[&Installation],
        done: impl FnOnce(Result<(), String>, &mut App) + 'static,
        cx: &mut Context<Self>,
    ) {
        let items: Vec<_> = items.iter().filter_map(|item| update_request(item)).collect();
        (self.error, self.polled) = (None, false);
        if self.remote() {
            let fallback = "Update all could not start. Refresh this PC and retry.";
            return self.post("", json!({ "items": items }), fallback, |_, result, cx| done(result, cx), cx);
        }
        tools::start_all(
            items,
            |batch, cx| {
                refresh(cx);
                let fallback = "Update all could not start. Scan this PC and retry.";
                done(batch.map(|_| ()).map_err(|error| or(error, fallback)), cx);
            },
            cx,
        );
    }
    fn stop_all(&mut self, cx: &mut Context<Self>) {
        let failed = |this: &mut Self, result: Result<(), String>, cx: &mut Context<Self>| {
            if let Err(error) = result {
                (this.error, this.polled) = (Some(error), false);
                cx.notify();
            }
        };
        if self.remote() {
            return self.post("/stop", json!({}), "Update all could not be stopped.", failed, cx);
        }
        let this = cx.entity();
        tools::stop_all(
            move |result, cx| {
                let fallback =
                    "Update all could not be stopped. Quit Versionstead UI from the tray to stop it.";
                this.update(cx, |this, cx| failed(this, result.map_err(|_| fallback.into()), cx));
            },
            cx,
        );
    }
    /// Starts an update, after a question when it has a warning.
    fn request(this: &Entity<Self>, item: &Installation, window: &mut Window, cx: &mut App) {
        let warnings = this.read(cx).warnings(item, cx);
        if warnings.is_empty() {
            return this.update(cx, |this, cx| this.start(item.clone(), cx));
        }
        let text = warnings.iter().map(|warning| warning.text.as_str()).collect::<Vec<_>>().join(" ");
        let title =
            format!("Update {} to {}?", item.name, item.available_version.as_deref().unwrap_or_default());
        let (updater, update) = (this.clone(), item.clone());
        let layer = open_confirm(title, text, "Update anyway", false, window, cx, move |answer, _, cx| {
            answer.done(cx);
            updater.update(cx, |this, cx| {
                this.asked = None;
                this.start(update.clone(), cx);
            });
        });
        this.update(cx, |this, _| this.asked = Some((layer, item.clone())));
    }
}
fn or(error: String, fallback: &str) -> String {
    if error.is_empty() { fallback.into() } else { error }
}
fn refresh(cx: &mut App) {
    store_entity(cx).update(cx, |store, cx| store.refresh(cx));
}
/// Where the page stands with the evidence a paired PC last sent.
pub fn latest(computer: &ConnectedComputer, cx: &App) -> LatestEvidence {
    let store = store(cx);
    let held = store.computer_evidence.get(&computer.id).map(|evidence| evidence.digest.as_str());
    latest_evidence(computer, held, store.unreadable_evidence.get(&computer.id).map(String::as_str))
}
pub fn update_request(item: &Installation) -> Option<GlobalToolUpdateRequest> {
    Some(GlobalToolUpdateRequest {
        installation_id: item.id.clone(),
        expected_version: item.version.clone(),
        target_version: item.available_version.clone()?,
    })
}

/// "Update now", or for a system package the system's own command to copy. `None` when neither applies.
pub fn update_button(item: &Installation, updater: &Entity<Updater>, cx: &App) -> Option<Button> {
    let this = updater.read(cx);
    let runs = this.runs(cx);
    let run = runs.iter().find(|run| item.root_id.as_ref() == Some(&run.root_id) && run.name == item.name);
    let batch = this.batch(cx);
    let batched = batch.and_then(|batch| batch.items.iter().find(|entry| entry.installation_id == item.id));
    let active =
        run.is_some_and(|run| run.status.active()) || batched.is_some_and(|entry| entry.status.active());
    if !active && !can_update_installation(item, this.remote()) {
        return None;
    }
    let blocked = this.blocked(cx);
    let button = |id: &'static str| Button::new(id).size(Size::Compact).icon_size(14.);
    // A system package is never updated from here.
    if item.system.is_some() {
        let command = global_upgrade_command(item, item.available_version.as_deref())?;
        return Some(
            button("copy-command")
                .icon("copy")
                .label("Copy command")
                .aria_label(format!("Copy command for {}", item.name))
                .inactive(blocked.is_some())
                .when_some(blocked, |this, blocked| {
                    this.tooltip(format!("{blocked} before copying a command."))
                })
                .on_click(move |_, cx| copy_text(&command, "Command copied.", cx)),
        );
    }
    let updating_all = batch_active(batch);
    let starting = this.starting.as_ref();
    let locked = updating_all
        || starting.is_some_and(|other| other.root_id == item.root_id)
        || runs.iter().any(|run| item.root_id.as_ref() == Some(&run.root_id) && run.status.active());
    let busy = active || starting.is_some_and(|other| other.id == item.id);
    let label = match run {
        _ if busy => "Updating…",
        Some(run) if run.status == RunStatus::Failed => "Retry update",
        _ => "Update now",
    };
    let inactive = blocked.is_some() || locked;
    let tip = if let Some(blocked) = blocked {
        format!("{blocked} before updating.")
    } else if locked && !busy && updating_all {
        "Update all is running.".into()
    } else if locked && !busy {
        "Another update in this global location is running.".into()
    } else if let Some(vendor) = item.vendor {
        format!("Runs \"{}\", which installs the newest release.", vendor.command())
    } else {
        format!(
            "Update {} to {} using {} in its observed global location.",
            item.name,
            item.available_version.as_deref().unwrap_or_default(),
            manager_name(item.manager)
        )
    };
    let (updater, item) = (updater.clone(), item.clone());
    Some(
        button("update-now")
            .icon(if busy { "loader-circle" } else { "download" })
            .spin(busy)
            .label(label)
            .aria_label(format!("{label} {}", item.name))
            .inactive(inactive)
            .tooltip(tip)
            .on_click(move |window, cx| Updater::request(&updater, &item, window, cx)),
    )
}
fn manager_name(manager: Option<Manager>) -> &'static str {
    if manager == Some(Manager::Bun) { "Bun" } else { "npm" }
}

/// The exact update command, prepared for the tool's observed location.
#[derive(Default)]
pub struct Prepared {
    /// The update it was asked for: installation, installed version and candidate.
    key: Option<(String, String, String)>,
    answer: Option<Result<String, String>>,
}
/// Whether the application prepares this tool's command, which it does for a registry package here.
pub fn preparable(item: &Installation, updater: &Updater, cx: &App) -> Option<GlobalToolUpdateRequest> {
    let wanted = item.update_status == UpdateStatus::Available
        && item.origin == Some(InstallOrigin::Registry)
        && !updater.remote()
        && updater.blocked(cx).is_none();
    update_request(item).filter(|_| wanted)
}
impl Prepared {
    /// Notes what is asked for now; `false` when it was asked for already.
    pub fn ask(&mut self, request: Option<&GlobalToolUpdateRequest>) -> bool {
        let key = request.map(|request| {
            (
                request.installation_id.clone(),
                request.expected_version.clone(),
                request.target_version.clone(),
            )
        });
        if self.key == key {
            return false;
        }
        *self = Self { key, answer: None };
        self.key.is_some()
    }
    pub fn answer(&mut self, request: &GlobalToolUpdateRequest, answer: Result<String, String>) {
        if self.key.as_ref().is_some_and(|(id, ..)| *id == request.installation_id) {
            self.answer =
                Some(answer.map_err(|error| or(error, "The update command could not be prepared.")));
        }
    }
}
/// What an evidence drawer says about updating its tool, with the command it would run.
pub fn update_details(
    item: &Installation,
    updater: &Entity<Updater>,
    prepared: &Prepared,
    cx: &App,
) -> Option<AnyElement> {
    let look = look(cx);
    let this = updater.read(cx);
    let quiet = |text: String| div().small(&look).muted_text(&look).child(text);
    if item.vendor.is_some() && item.origin.is_some() {
        let text =
            "This copy was not installed by the vendor's installer. Update it the way you installed it.";
        return Some(quiet(text.into()).my(px(16.)).into_any_element());
    }
    let available = item.update_status == UpdateStatus::Available;
    let version = item.available_version.as_deref().unwrap_or_default();
    let headline = || {
        row()
            .gap(px(8.))
            .small(&look)
            .child(Glyph::new("circle-arrow-up").size(16.))
            .child(format!("Version {version} is available."))
    };
    let (prepared, error) = match &prepared.answer {
        Some(Ok(command)) => (Some(command.clone()), None),
        Some(Err(error)) => (None, Some(error.clone())),
        None => (None, None),
    };
    // Neither command shows while the PC's results are unverified.
    let command = if this.blocked(cx).is_some() {
        None
    } else if item.vendor.is_none() && item.system.is_none() {
        prepared
    } else {
        global_upgrade_command(item, item.available_version.as_deref())
    };
    let command = command.map(|command| {
        // Its state is the command's, so another one starts uncopied.
        CommandBlock::new(SharedString::from(command.clone()), command, "Copy update command")
    });
    let section = |name: &'static str| {
        column().id("tool-update").role(Role::Group).aria_label(name).my(px(16.)).gap(px(12.))
    };
    if let Some(system) = &item.system {
        let checked =
            item.update_checked_at.as_deref().filter(|_| item.update_status != UpdateStatus::Unknown);
        let before = format!(
            "Installed by your system as the Arch package {}, so npm must not update it. {}",
            system.package,
            match checked {
                Some(at) => format!(
                    "Compared with the package lists this PC last synced {}.",
                    versionstead_core::view::relative_time(at, now_ms())
                ),
                None => "Its version was not checked. Packages from the AUR, local builds and held-back packages are updated the way you installed them.".into(),
            }
        );
        let after = " The command updates the whole system, because Arch does not support updating one package alone.";
        return Some(
            section("System package")
                .when(available, |this| this.child(headline()))
                .child(quiet(if available { before + after } else { before }))
                .children(command)
                .into_any_element(),
        );
    }
    if !available || (item.vendor.is_none() && item.origin != Some(InstallOrigin::Registry)) {
        return None;
    }
    let note = match (item.vendor.is_some(), this.remote()) {
        (true, true) => "Versionstead cannot start this update from another PC. Update it on that PC.".into(),
        (true, false) => format!(
            "Updates run only when you launch them. {}'s own updater installs the newest release, which may be newer than the one shown. Quitting Versionstead does not stop it.",
            item.name
        ),
        _ => "Updates run only when you launch them. The package manager uses its normal installation and lifecycle-script settings.".into(),
    };
    Some(
        section(if item.vendor.is_some() { "Update" } else { "Package update" })
            .child(headline())
            .children(update_button(item, updater, cx).map(|button| row().child(button.flex_1())))
            .child(quiet(note))
            .children(command)
            .children(error.map(|error| div().small(&look).child(error_text(&look, error))))
            .into_any_element(),
    )
}

/// "Update all (N)": opens the confirmation for every verified update that can run.
pub fn update_all_button(updater: &Entity<Updater>, cx: &App) -> Option<Button> {
    let this = updater.read(cx);
    let snapshot = this.snapshot(cx)?;
    let count = updatable_installations(&snapshot.inventory.installations).len();
    if count == 0 {
        return None;
    }
    let running = batch_active(this.batch(cx))
        || this.starting.is_some()
        || this.runs(cx).iter().any(|run| run.status.active());
    let reason = match this.blocked(cx) {
        Some(blocked) => Some(format!("{blocked} before updating.")),
        None => running.then(|| "Wait for the running update to finish.".into()),
    };
    let updater = updater.clone();
    Some(
        Button::new("update-all")
            .small()
            .icon("download")
            .icon_size(14.)
            .label(format!("Update all ({count})"))
            .inactive(reason.is_some())
            .tooltip(reason.unwrap_or_else(|| {
                "Review every verified npm and Bun update, then install them one at a time.".into()
            }))
            .on_click(move |window, cx| {
                let entries = update_all_entries(&snapshot, now_ms());
                let updater = updater.clone();
                layers::dialog(window, cx, |layer, window, cx| {
                    let (selected, first) = (initial_selection(&entries), cx.focus_handle());
                    window.focus(&first, cx);
                    cx.new(|_| UpdateAll {
                        layer,
                        updater,
                        entries,
                        selected,
                        first,
                        starting: false,
                        error: None,
                    })
                });
            }),
    )
}

/// Lists every package before anything runs. Releases younger than the cooldown and updates the owner
/// snoozed or ignored start unticked.
struct UpdateAll {
    layer: LayerId,
    updater: Entity<Updater>,
    entries: Vec<UpdateAllEntry>,
    selected: HashSet<String>,
    /// The first package's checkbox, which has focus when the dialog opens.
    first: FocusHandle,
    starting: bool,
    error: Option<String>,
}
impl UpdateAll {
    fn toggle(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.starting {
            return;
        }
        if !self.selected.remove(id) {
            self.selected.insert(id.into());
        }
        cx.notify();
    }
    fn start(&mut self, cx: &mut Context<Self>) {
        (self.starting, self.error) = (true, None);
        cx.notify();
        layers::set_dismissible(self.layer, false, cx);
        let chosen: Vec<_> = self
            .entries
            .iter()
            .map(|entry| &entry.item)
            .filter(|item| self.selected.contains(&item.id))
            .collect();
        let this = cx.entity();
        self.updater.update(cx, |updater, cx| {
            updater.start_all(
                &chosen,
                move |result, cx| {
                    this.update(cx, |this, cx| {
                        layers::set_dismissible(this.layer, true, cx);
                        (this.starting, this.error) = (false, result.err());
                        if this.error.is_none() {
                            layers::close(this.layer, cx);
                        }
                        cx.notify();
                    });
                },
                cx,
            );
        });
    }
    fn choice(
        &self,
        look: &Look,
        entry: &UpdateAllEntry,
        ruled: bool,
        first: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let item = &entry.item;
        let candidate = item.available_version.as_deref().unwrap_or_default();
        let manager = manager_name(item.manager);
        let subtext = |text: String| crate::ui::subtext(look, text).line_height(relative(1.5));
        let kind = update_badge(Some(&item.version), Some(candidate));
        let unknown_age = entry.age_unknown && entry.held.is_none() && !entry.too_new;
        // What the badges and headings around it say to the eye.
        let mut said: Vec<String> = Vec::new();
        said.extend(kind.map(|kind| format!("{} update.", kind.label)));
        said.extend(unknown_age.then(|| "Release age unknown.".into()));
        said.extend(entry.held.clone());
        said.extend(entry.warnings.iter().map(|warning| warning.text.clone()));
        let id = item.id.clone();
        let this = cx.entity();
        let toggled = id.clone();
        let label = format!("{} {} to {candidate} ({manager}). {}", item.name, item.version, said.join(" "));
        row()
            .id(SharedString::from(id.clone()))
            .gap(px(12.))
            .p(px(12.))
            .when(ruled, |this| this.border_t_1().border_color(look.border))
            .when(!self.starting, |this| this.cursor_pointer())
            .on_click(cx.listener(move |this, _, _, cx| this.toggle(&id, cx)))
            .child(
                div().flex_none().ml(px(28.)).child(
                    Checkbox::new(
                        "choose",
                        label.trim_end().to_owned(),
                        self.selected.contains(&item.id),
                        move |_, _, cx| {
                            this.update(cx, |this, cx| this.toggle(&toggled, cx));
                        },
                    )
                    .disabled(self.starting)
                    .map(|this| if first { this.track_focus(&self.first) } else { this }),
                ),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .font_size(look, 13.)
                    .child(
                        row()
                            .flex_wrap()
                            .items_baseline()
                            .gap_x(px(4.))
                            .child(rich([run(item.name.clone()).strong()]))
                            .child(div().mono(look).child(format!("{} → {candidate}", item.version))),
                    )
                    .child(subtext(format!("{manager} global")))
                    .children(entry.held.clone().map(subtext))
                    .children(entry.warnings.iter().map(|warning| subtext(warning.text.clone()))),
            )
            .children(badges(look, &update_kind_badges(Some(&item.version), Some(candidate))))
            .into_any_element()
    }
}
impl Render for UpdateAll {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let layer = self.layer;
        let quiet = |text: SharedString| div().small(&look).muted_text(&look).child(text);
        // `.dialog-body > p`
        let paragraph = |text| quiet(text).mt(px(12.)).text_size(look.font(12.)).line_height(relative(1.7));
        let chosen: Vec<_> =
            self.entries.iter().filter(|entry| self.selected.contains(&entry.item.id)).collect();
        let majors = chosen.iter().filter(|entry| entry.kind == Some(UpdateKind::Major)).count();
        let count = chosen.len();
        // On a paired PC's page the updates run, and the rescan happens, on that PC.
        let target = self.updater.read(cx).snapshot(cx).filter(|_| self.updater.read(cx).remote());
        let rescanned = target.map_or("this PC".into(), |snapshot| snapshot.device.label.clone());
        let groups: Vec<_> = update_all_groups(&self.entries)
            .into_iter()
            .enumerate()
            .map(|(group_index, group)| {
                let rows: Vec<_> = group
                    .items
                    .iter()
                    .enumerate()
                    .map(|(index, entry)| {
                        self.choice(&look, entry, index > 0, index == 0 && group_index == 0, cx)
                    })
                    .collect();
                column()
                    .gap(px(12.))
                    .child(div().mt(px(14.)).font_size(&look, 16.).strong().child(format!(
                        "{} ({})",
                        group.title,
                        group.items.len()
                    )))
                    .children(group.hint.map(|hint| quiet(hint.into())))
                    // ponytail: the dialog scrolls, not each list past 380px; scroll them when one PC has dozens.
                    .child(div().rounded(px(8.)).border_1().border_color(look.border).children(rows))
            })
            .collect();
        let note = "A failed update skips the rest of its global location. Stop takes effect after the current package finishes and starts nothing after it; it does not cancel an install already running. The package managers use their normal installation and lifecycle-script settings.";
        let body = div()
            .children(groups)
            .when(majors > 0, |this| {
                let text = format!("{} can include breaking changes.", plural(majors, "major update"));
                this.child(paragraph(text.into()))
            })
            .child(paragraph(note.into()))
            .children(self.error.clone().map(|error| div().mt(px(12.)).child(error_text(&look, error))))
            .child(
                form_actions()
                    .child(
                        Button::new("cancel")
                            .label("Cancel")
                            .disabled(self.starting)
                            .on_click(move |_, cx| layers::close(layer, cx)),
                    )
                    .child(
                        Button::new("start")
                            .primary()
                            .label(format!("Update {}", plural(count, "package")))
                            .disabled(self.starting || count == 0)
                            .on_press(cx.listener(|this, _, _, cx| this.start(cx))),
                    ),
            );
        DialogFrame::new(layer, format!("Review {}", plural(self.entries.len(), "global tool update")), body)
            .description(format!(
                "Updates run one at a time in each tool's observed global location. Each is verified, and {rescanned} is rescanned at the end."
            ))
    }
}

/// Each package's state while Update all runs, Stop, and the final summary.
pub fn update_all_progress(updater: &Entity<Updater>, cx: &App) -> Option<AnyElement> {
    let look = look(cx);
    let this = updater.read(cx);
    let batch = this.batch(cx).filter(|batch| this.dismissed.as_ref() != Some(&batch.id))?;
    let running = batch.status != BatchStatus::Finished;
    let stopping = batch.status == BatchStatus::Stopping;
    let done = |status| matches!(status, RunStatus::Succeeded | RunStatus::Failed | RunStatus::Skipped);
    let settled = batch.items.iter().filter(|item| done(item.status)).count();
    let mut summary = batch_summary(batch);
    if let Some(item) = batch.items.iter().find(|item| item.status.active()) {
        summary += &format!(" · {} {} → {}", item.name, item.previous_version, item.target_version);
    }
    let (updater, id) = (updater.clone(), batch.id.clone());
    let button = if running {
        Button::new("stop-all")
            .label(if stopping { "Stopping…" } else { "Stop" })
            .aria_label(if stopping { "Stopping…" } else { "Stop Update all after the current package" })
            .inactive(stopping)
            .on_click(move |_, cx| updater.update(cx, |this, cx| this.stop_all(cx)))
    } else {
        Button::new("dismiss-all").ghost().label("Dismiss").on_click(move |window, cx| {
            updater.update(cx, |this, cx| {
                this.dismissed = Some(id.clone());
                cx.notify();
            });
            // The button goes with the panel, so keyboard focus moves into the page.
            let content = layers::layers(cx).read(cx).content.clone();
            window.focus(&content, cx);
        })
    };
    let items = batch.items.iter().map(|item| {
        let status = match item.status {
            RunStatus::Waiting => "Waiting",
            RunStatus::Preparing => "Checking",
            RunStatus::Updating => "Installing",
            RunStatus::Verifying => "Verifying",
            RunStatus::Succeeded => "Updated",
            RunStatus::Failed => "Failed",
            RunStatus::Skipped => "Not started",
        };
        // The runner words a skip "Not started: why"; the status already says so.
        let why = match item.status {
            RunStatus::Failed | RunStatus::Skipped => {
                format!(" — {}", item.message.strip_prefix("Not started: ").unwrap_or(&item.message))
            }
            _ => String::new(),
        };
        let rest = format!(
            " {} → {} ({}): {status}{why}",
            item.previous_version,
            item.target_version,
            manager_name(Some(item.manager))
        );
        div()
            .when(item.status == RunStatus::Failed, |this| this.text_color(look.destructive))
            .child(rich([run(item.name.clone()).strong(), run(rest)]))
    });
    let stop_note = "Stop takes effect after the current package finishes; it does not cancel an install already running.";
    Some(
        panel(&look)
            .id("update-all-progress")
            .role(Role::Group)
            .aria_label("Update all")
            .p(px(17.))
            .mb(px(16.))
            .child(
                row()
                    .justify_between()
                    .gap(px(8.))
                    .mt(px(12.))
                    .child(div().mb(px(11.)).font_size(&look, 12.).strong().child("Update all"))
                    .child(button.size(Size::Compact)),
            )
            .child(
                div()
                    .id("update-all-status")
                    .role(Role::Status)
                    .aria_label(summary.clone())
                    .small(&look)
                    .child(summary),
            )
            .when(running && !stopping, |this| {
                this.child(div().small(&look).muted_text(&look).child(stop_note))
            })
            .when(running, |this| {
                let share = settled as f32 / batch.items.len().max(1) as f32;
                this.child(
                    scan_meter(&look, Some(share), true)
                        .mt(px(11.))
                        .mb(px(8.))
                        .id("update-all-meter")
                        .role(Role::ProgressIndicator)
                        .aria_label("Update all progress")
                        .aria_numeric_value(settled as f64)
                        .aria_max_numeric_value(batch.items.len() as f64),
                )
            })
            .child(column().gap(px(6.)).pl(px(16.)).small(&look).muted_text(&look).children(items))
            .children(
                batch.note.clone().map(|note| div().small(&look).text_color(look.destructive).child(note)),
            )
            .into_any_element(),
    )
}

/// The error, Update all's progress, and the runs above a PC's tools.
pub fn update_state(updater: &Entity<Updater>, cx: &App) -> Vec<AnyElement> {
    let look = look(cx);
    let this = updater.read(cx);
    let mut state = Vec::new();
    state.extend(this.error().map(|error| {
        div().mb(px(16.)).small(&look).child(error_text(&look, error.to_owned())).into_any_element()
    }));
    state.extend(update_all_progress(updater, cx));
    let runs = this.runs(cx);
    if !runs.is_empty() {
        state.push(
            panel(&look)
                .id("update-runs")
                .role(Role::Status)
                .aria_label("Global tool updates")
                .p(px(17.))
                .mb(px(16.))
                .small(&look)
                .children(runs.iter().map(|run| {
                    div()
                        .when(run.status == RunStatus::Failed, |this| this.text_color(look.destructive))
                        .child(run.message.clone())
                }))
                .into_any_element(),
        );
    }
    state
}
