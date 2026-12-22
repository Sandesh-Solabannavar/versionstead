//! What the coordinator last said, and the actions sent to it: the web interface's monitoring and
//! application providers. One entity for the whole app; views read it with `store(cx)`.

use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

use futures::StreamExt;
use gpui::{App, AppContext, Context, Entity, Global, Task};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use versionstead_core::model::{
    AppUpdateStatus, ApplicationSnapshot, ComputerSnapshot, EvidenceStatus, MonitoringProgress,
    MonitoringSnapshot, NotificationSummary, ProviderKind, SshTarget,
};

use crate::{
    client::{Client, Event, EventStream, Reply, RequestError, Response, blocking, decode},
    toast::{self, Toast},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Connection {
    Connecting,
    Connected,
    Disconnected,
    /// The coordinator refused this app's token; the desktop app reads the runtime file again.
    Unauthorized,
}

/// Keys for the actions that controls disable themselves for, shared by every place that starts one.
pub mod action {
    pub const ADD_PROJECT: &str = "project:add";
    pub const CANCEL_SCAN: &str = "scan:cancel";
    pub const SHARING: &str = "sharing";
    pub const INVITATION: &str = "invitation";
    pub const UPDATE: &str = "update";
    pub fn remove_project(id: &str) -> String {
        format!("project:remove:{id}")
    }
    pub fn project_mode(id: &str) -> String {
        format!("project:mode:{id}")
    }
    /// `target` is "all", "failed", "pc" or "project"; a project's scan also names the project.
    pub fn scan(target: &str, project: Option<&str>) -> String {
        project.map_or_else(|| format!("scan:{target}"), |id| format!("scan:{target}:{id}"))
    }
    pub fn finding_rule(id: &str) -> String {
        format!("finding-rule:{id}")
    }
    pub fn setting(field: &str) -> String {
        format!("setting:{field}")
    }
    pub fn preference(field: &str) -> String {
        format!("preference:{field}")
    }
    pub fn provider(kind: super::ProviderKind) -> String {
        format!("provider:{}", kind.as_str())
    }
    pub fn client(id: &str) -> String {
        format!("client:{id}")
    }
    pub fn environment(id: &str) -> String {
        format!("environment:{id}")
    }
}

/// What one paired PC last sent, with the digest it was read under.
#[derive(Clone)]
pub struct Evidence {
    pub digest: String,
    pub snapshot: Arc<MonitoringSnapshot>,
}

type Done<T> = Box<dyn FnOnce(Option<T>, &mut App)>;
type Failed = Box<dyn FnOnce(String, &mut App)>;
/// A change to send. `T` is what the coordinator answers; a wrong answer is a failure.
pub struct Change<T = Value> {
    method: &'static str,
    path: String,
    body: Value,
    message: String,
    key: Option<String>,
    failed: Option<Failed>,
    done: Option<Done<T>>,
}
impl<T: DeserializeOwned + Send + 'static> Change<T> {
    /// `message` is the success toast. The method is POST unless changed.
    pub fn new(path: impl Into<String>, body: Value, message: impl Into<String>) -> Self {
        let (path, message) = (path.into(), message.into());
        Self { method: "POST", path, body, message, key: None, failed: None, done: None }
    }
    pub fn method(mut self, method: &'static str) -> Self {
        self.method = method;
        self
    }
    /// Pending under this key instead of the path.
    pub fn key(mut self, key: impl Into<String>) -> Self {
        self.key = Some(key.into());
        self
    }
    /// Receives the failure message for the caller to show in place, instead of a toast.
    pub fn on_error(mut self, failed: impl FnOnce(String, &mut App) + 'static) -> Self {
        self.failed = Some(Box::new(failed));
        self
    }
    /// Runs once the change and its read-back have finished; `None` when it failed.
    pub fn then(mut self, done: impl FnOnce(Option<T>, &mut App) + 'static) -> Self {
        self.done = Some(Box::new(done));
        self
    }
    pub fn send(self, cx: &mut App) {
        // A removed project's running command has to stop first, while it can still be found.
        let removed =
            (self.method == "DELETE").then(|| self.path.strip_prefix("/api/projects/").map(str::to_owned));
        let send =
            |change: Self, cx: &mut App| store_entity(cx).update(cx, |store, cx| store.mutate(change, cx));
        match removed.flatten() {
            Some(project) if crate::desktop::helper::running(cx) => {
                crate::desktop::actions::stop_project(&project, move |cx| send(self, cx), cx);
            }
            _ => send(self, cx),
        }
    }
}

pub struct Store {
    pub client: Option<Client>,
    pub connection: Connection,
    /// The displayed snapshot, always carrying the live scan and notification progress.
    pub snapshot: Option<Arc<MonitoringSnapshot>>,
    pub application: Option<Arc<ApplicationSnapshot>>,
    pub computer_evidence: HashMap<String, Evidence>,
    /// The digest of each PC's evidence that could not be read.
    pub unreadable_evidence: HashMap<String, String>,
    /// Why the coordinator cannot be read; a failed action reports itself.
    pub connection_error: Option<String>,
    pub refreshing: bool,
    pub discovering: bool,
    /// Grows with every change to what is stored, for views that keep what they derive from it.
    pub version: u64,
    pending: Vec<String>,
    /// No window: polling pauses.
    visible: bool,
    etag: Option<String>,
    progress: Option<Vec<u8>>,
    /// An older coordinator has no progress endpoint; an explicit refresh probes again.
    legacy: bool,
    /// The newest read; an older one's result is dropped.
    read: u64,
    reading: bool,
    read_again: bool,
    application_etag: Option<String>,
    application_read: u64,
    application_reading: bool,
    application_again: bool,
    /// Why the last read of `application` failed.
    pub application_error: Option<String>,
    /// The digest last asked for each PC; only its newest request may store what it receives.
    asked: HashMap<String, String>,
    events: Option<(EventStream, Task<()>)>,
    events_live: bool,
    events_failed: u32,
    last_poll: Instant,
    last_application_poll: Instant,
    unreadable_since: Option<Instant>,
    _clock: Task<()>,
}

struct AppStore(Entity<Store>);
impl Global for AppStore {}

pub fn init(cx: &mut App) {
    let store = cx.new(|cx| Store {
        client: None,
        connection: Connection::Connecting,
        snapshot: None,
        application: None,
        computer_evidence: HashMap::new(),
        unreadable_evidence: HashMap::new(),
        connection_error: None,
        refreshing: false,
        discovering: false,
        version: 0,
        pending: Vec::new(),
        visible: false,
        etag: None,
        progress: None,
        legacy: false,
        read: 0,
        reading: false,
        read_again: false,
        application_etag: None,
        application_read: 0,
        application_reading: false,
        application_again: false,
        application_error: None,
        asked: HashMap::new(),
        events: None,
        events_live: false,
        events_failed: 0,
        last_poll: Instant::now(),
        last_application_poll: Instant::now(),
        unreadable_since: None,
        _clock: cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                if this.update(cx, Store::tick).is_err() {
                    break;
                }
            }
        }),
    });
    cx.set_global(AppStore(store));
}
pub fn store_entity(cx: &App) -> Entity<Store> {
    cx.global::<AppStore>().0.clone()
}
pub fn store(cx: &App) -> &Store {
    cx.global::<AppStore>().0.read(cx)
}

impl Store {
    pub fn connected(&self) -> bool {
        self.connection == Connection::Connected
    }
    pub fn is_pending(&self, key: &str) -> bool {
        self.pending.iter().any(|item| item == key)
    }
    pub fn scanning(&self) -> bool {
        self.snapshot.as_ref().is_some_and(|snapshot| {
            snapshot.scan_progress.as_ref().is_some_and(|p| p.active.is_some() || !p.queued.is_empty())
                || snapshot.inventory.evidence.status == EvidenceStatus::Scanning
                || snapshot.projects.iter().any(|p| p.evidence.status == EvidenceStatus::Scanning)
        })
    }
    fn changed(&mut self, cx: &mut Context<Self>) {
        self.version += 1;
        cx.notify();
    }

    /// Reads from another coordinator process, or from none when it cannot be found.
    pub fn connect(&mut self, client: Option<Client>, error: Option<String>, cx: &mut Context<Self>) {
        if self.client != client {
            self.client = client;
            self.stop_events();
            (self.etag, self.progress, self.application_etag, self.legacy) = (None, None, None, false);
        }
        if self.client.is_none() {
            self.connection = Connection::Disconnected;
            self.connection_error = Some(error.unwrap_or("The coordinator could not be reached.".into()));
            self.changed(cx);
        } else {
            self.reload(true, cx);
        }
    }
    /// No coordinator answers any more.
    pub fn lost(&mut self, cx: &mut Context<Self>) {
        if self.connection != Connection::Disconnected {
            self.connection = Connection::Disconnected;
            self.connection_error.get_or_insert("The coordinator could not be reached.".into());
            self.changed(cx);
        }
    }
    /// Polling pauses while there is no window; it reads at once when one opens.
    pub fn set_visible(&mut self, visible: bool, cx: &mut Context<Self>) {
        if self.visible == visible {
            return;
        }
        self.visible = visible;
        if visible {
            self.reload(false, cx);
        } else {
            self.stop_events();
        }
    }

    fn tick(&mut self, cx: &mut Context<Self>) {
        if !self.visible {
            return;
        }
        if !self.connected() {
            // A coordinator started again has another port and token, so its runtime file is read again.
            if self.last_poll.elapsed() >= Duration::from_secs(5) {
                self.last_poll = Instant::now();
                crate::desktop::reconnect(cx);
            }
            return;
        }
        let scanning = self.scanning();
        // Push events carry changes at once; polls are then only a safety net.
        let every = match (scanning, self.events_live) {
            (true, true) | (false, false) => 5,
            (true, false) => 1,
            (false, true) => 30,
        };
        if self.last_poll.elapsed() >= Duration::from_secs(every) {
            self.reload(false, cx);
        }
        let every = if self.events_live { 30 } else { 5 };
        if self.connected() && self.last_application_poll.elapsed() >= Duration::from_secs(every) {
            self.refresh_application(cx);
        }
        if self.unreadable_since.is_some_and(|since| since.elapsed() >= Duration::from_secs(30)) {
            self.forget_unreadable(cx);
        }
        if scanning {
            // The elapsed time of a running scan counts seconds.
            cx.notify();
        }
    }

    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        if self.client.is_none() || self.connection == Connection::Unauthorized {
            crate::desktop::reconnect(cx);
        }
        self.reload(true, cx);
    }

    /// Polls read live progress and fetch the large snapshot only when its revision changes.
    fn reload(&mut self, force: bool, cx: &mut Context<Self>) {
        self.last_poll = Instant::now();
        let Some(client) = self.client.clone() else {
            self.refreshing = false;
            return;
        };
        if !force && self.reading {
            // One follow-up read, so an event that arrives during a read is never dropped.
            self.read_again = true;
            return;
        }
        self.read += 1;
        self.reading = true;
        self.read_again = false;
        if force {
            self.legacy = false;
            self.refreshing = true;
            cx.notify();
        }
        let (read, legacy) = (self.read, self.legacy);
        let (known, last) =
            (self.snapshot.is_some().then(|| self.etag.clone()).flatten(), self.progress.clone());
        let work = blocking(move || read_monitoring(&client, known, last, legacy, force));
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                if this.read != read {
                    return;
                }
                this.reading = false;
                if force {
                    this.refreshing = false;
                }
                this.finish_reload(
                    result.unwrap_or_else(|| {
                        Err(RequestError::new(0, "The coordinator could not be reached."))
                    }),
                    force,
                    cx,
                );
                if this.read_again {
                    this.reload(false, cx);
                }
            });
        })
        .detach();
    }
    fn finish_reload(&mut self, result: Reply<Read>, force: bool, cx: &mut Context<Self>) {
        let was = self.connection;
        match result {
            Ok(next) => {
                self.legacy = next.legacy;
                let mut changed = false;
                if let Some((snapshot, etag)) = next.snapshot {
                    self.snapshot = Some(Arc::new(*snapshot));
                    self.etag = etag;
                    changed = true;
                }
                if let Some((text, progress)) = next.progress {
                    self.progress = Some(text);
                    self.progress_changed(progress);
                    changed = true;
                } else if changed && let Some(progress) = &self.progress {
                    // The revision leaves out the live fields, so progress supplies them again.
                    if let Ok(progress) = decode(progress) {
                        self.progress_changed(progress);
                    }
                }
                self.connection = Connection::Connected;
                self.connection_error = None;
                if was != Connection::Connected {
                    self.refresh_application(cx);
                    self.forget_unreadable(cx);
                }
                if self.visible && self.events.is_none() {
                    self.start_events(cx);
                }
                if changed || was != Connection::Connected {
                    self.changed(cx);
                    if let Some(snapshot) = self.snapshot.clone()
                        && let Some(summary) = &snapshot.notification_summary
                        && snapshot.settings.notify_new_findings
                    {
                        show_summary(summary, cx);
                    }
                } else if force {
                    cx.notify();
                }
            }
            Err(error) => {
                let unauthorized = error.status == 401;
                self.connection =
                    if unauthorized { Connection::Unauthorized } else { Connection::Disconnected };
                self.connection_error = Some(error.message);
                self.stop_events();
                if was != self.connection {
                    // The coordinator may have been restarted on another port with another token.
                    crate::desktop::reconnect(cx);
                }
                self.changed(cx);
            }
        }
    }
    fn progress_changed(&mut self, progress: MonitoringProgress) {
        if let Some(snapshot) = &mut self.snapshot {
            let snapshot = Arc::make_mut(snapshot);
            snapshot.scan_progress = Some(progress.scan_progress);
            snapshot.notification_summary = progress.notification_summary;
            snapshot.notification_next_at = progress.notification_next_at;
        }
    }

    fn start_events(&mut self, cx: &mut Context<Self>) {
        let Some(client) = &self.client else { return };
        let (stream, mut events) = client.events();
        let task = cx.spawn(async move |this, cx| {
            while let Some(event) = events.next().await {
                let updated = this.update(cx, |this, cx| {
                    if event == Event::Ready {
                        (this.events_live, this.events_failed) = (true, 0);
                    }
                    if event != Event::Application {
                        this.reload(false, cx);
                    }
                    if matches!(event, Event::Ready | Event::Application) {
                        this.refresh_application(cx);
                    }
                });
                if updated.is_err() {
                    return;
                }
            }
            // A stream the coordinator never accepted is an older build's; one that worked reconnects.
            let Ok(delay) = this.update(cx, |this, _| {
                let worked = std::mem::take(&mut this.events_live) || this.events_failed > 0;
                this.events_failed += 1;
                worked.then(|| Duration::from_secs((2 << (this.events_failed - 1).min(4)).min(30)))
            }) else {
                return;
            };
            let Some(delay) = delay else { return };
            cx.background_executor().timer(delay).await;
            let _ = this.update(cx, |this, cx| {
                this.events = None;
                if this.visible && this.connected() {
                    this.start_events(cx);
                }
            });
        });
        self.events = Some((stream, task));
    }
    fn stop_events(&mut self) {
        (self.events, self.events_live, self.events_failed) = (None, false, 0);
    }

    pub fn refresh_application(&mut self, cx: &mut Context<Self>) {
        self.last_application_poll = Instant::now();
        let Some(client) = self.client.clone() else { return };
        if self.application_reading {
            self.application_again = true;
            return;
        }
        self.application_reading = true;
        self.application_again = false;
        self.application_read += 1;
        let (read, etag) = (self.application_read, self.application_etag.clone());
        let work = blocking(move || {
            let reply =
                client.send("GET", "/api/application", None, etag.as_deref(), Duration::from_secs(15))?;
            Ok(if reply.status == 304 {
                None
            } else {
                Some((decode::<ApplicationSnapshot>(&reply.body)?, reply.etag))
            })
        });
        cx.spawn(async move |this, cx| {
            let result: Option<Reply<_>> = work.await;
            let _ = this.update(cx, |this, cx| {
                this.application_reading = false;
                // A change made meanwhile has newer state; an older reply must not replace it.
                if this.application_read == read {
                    match result {
                        Some(Ok(next)) => {
                            this.application_error = None;
                            if let Some((snapshot, etag)) = next {
                                this.application_etag = etag;
                                this.set_application(snapshot, cx);
                            }
                        }
                        Some(Err(error)) => this.application_failed(error.message, cx),
                        None => {}
                    }
                }
                if this.application_again {
                    this.refresh_application(cx);
                }
            });
        })
        .detach();
    }
    fn application_failed(&mut self, message: String, cx: &mut Context<Self>) {
        if self.application_error.as_ref() != Some(&message) {
            toast::add(
                Toast::error("Settings could not refresh")
                    .id("application-error")
                    .description(message.clone()),
                cx,
            );
            self.application_error = Some(message);
            cx.notify();
        }
    }
    fn invalidate_application(&mut self) {
        self.application_read += 1;
        self.application_etag = None;
    }
    fn set_application(&mut self, snapshot: ApplicationSnapshot, cx: &mut Context<Self>) {
        self.application = Some(Arc::new(snapshot));
        self.read_evidence(cx);
        self.changed(cx);
    }

    /// The polled read carries each PC's evidence digest, not the evidence: read it when it is new.
    fn read_evidence(&mut self, cx: &mut Context<Self>) {
        let (Some(client), Some(application), true) = (&self.client, &self.application, self.connected())
        else {
            return;
        };
        for computer in &application.computers {
            let (id, Some(digest)) = (&computer.id, &computer.snapshot_digest) else { continue };
            if self.computer_evidence.get(id).is_some_and(|held| held.digest == *digest)
                || self.unreadable_evidence.get(id) == Some(digest)
                || self.asked.get(id) == Some(digest)
            {
                continue;
            }
            self.asked.insert(id.clone(), digest.clone());
            let (client, id, digest) = (client.clone(), id.clone(), digest.clone());
            let path = format!("/api/application/computers/{id}/snapshot");
            let work = blocking(move || {
                client.request::<ComputerSnapshot>("GET", &path, None, Duration::from_secs(30))
            });
            cx.spawn(async move |this, cx| {
                let result = work.await;
                let _ = this.update(cx, |this, cx| {
                    if this.asked.get(&id) != Some(&digest) {
                        return;
                    }
                    this.asked.remove(&id);
                    match result {
                        Some(Ok(ComputerSnapshot {
                            snapshot_digest: Some(digest),
                            snapshot: Some(snapshot),
                            ..
                        })) => {
                            this.computer_evidence
                                .insert(id, Evidence { digest, snapshot: Arc::new(snapshot) });
                        }
                        _ => {
                            this.unreadable_evidence.insert(id, digest);
                            this.unreadable_since = Some(Instant::now());
                        }
                    }
                    this.changed(cx);
                });
            })
            .detach();
        }
    }
    fn forget_unreadable(&mut self, cx: &mut Context<Self>) {
        self.unreadable_since = None;
        if !self.unreadable_evidence.is_empty() {
            self.unreadable_evidence.clear();
            self.read_evidence(cx);
            self.changed(cx);
        }
    }
    /// Reads a PC's evidence again after its read failed.
    pub fn retry_evidence(&mut self, id: &str, cx: &mut Context<Self>) {
        self.unreadable_evidence.remove(id);
        self.read_evidence(cx);
        self.changed(cx);
    }

    fn mutate<T: DeserializeOwned + Send + 'static>(&mut self, change: Change<T>, cx: &mut Context<Self>) {
        self.mutate_with(change, |_, _, _| {}, cx);
    }
    fn mutate_with<T: DeserializeOwned + Send + 'static>(
        &mut self,
        change: Change<T>,
        finish: impl FnOnce(&mut Self, Option<&T>, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let Change { method, path, body, message, key, failed, done } = change;
        // The key stays pending through the read-back, so its control waits for the fresh state.
        let key = key.unwrap_or_else(|| path.clone());
        self.pending.push(key.clone());
        cx.notify();
        let client = self.client.clone();
        let work = blocking(move || {
            let client =
                client.ok_or_else(|| RequestError::new(0, "The coordinator could not be reached."))?;
            client.request::<T>(method, &path, Some(&body), Duration::from_secs(30))
        });
        cx.spawn(async move |this, cx| {
            let result =
                work.await.unwrap_or_else(|| Err(RequestError::new(0, "The action could not be completed.")));
            if result.is_ok() {
                cx.update(|cx| toast::add(Toast::success(message).id("action-feedback"), cx));
                // Read back before the control is released.
                let Some(read) = this.update(cx, |this, cx| (this.reload(true, cx), this.read).1).ok() else {
                    return;
                };
                while this.read_with(cx, |this, _| this.read == read && this.reading).unwrap_or(false) {
                    cx.background_executor().timer(Duration::from_millis(15)).await;
                }
            }
            let value = match result {
                Ok(value) => Some(value),
                Err(error) => {
                    let unauthorized = error.status == 401;
                    if unauthorized {
                        let _ = this.update(cx, |this, cx| {
                            this.connection = Connection::Unauthorized;
                            crate::desktop::reconnect(cx);
                        });
                    }
                    // Shown once: in the caller's own dialog when it asks, else as a toast.
                    cx.update(|cx| match failed {
                        Some(failed) => failed(error.message, cx),
                        None if unauthorized => {}
                        None => toast::report_error(error.message, cx),
                    });
                    None
                }
            };
            let _ = this.update(cx, |this, cx| {
                if let Some(index) = this.pending.iter().position(|item| *item == key) {
                    this.pending.remove(index);
                }
                finish(this, value.as_ref(), cx);
                cx.notify();
            });
            if let Some(done) = done {
                cx.update(|cx| done(value, cx));
            }
        })
        .detach();
    }

    /// A change under `/api/application/`, whose answer is the new application snapshot.
    pub fn change_application(&mut self, mut change: Change<ApplicationSnapshot>, cx: &mut Context<Self>) {
        self.invalidate_application();
        if change.path == "update"
            && let Some(application) = &mut self.application
        {
            let update = &mut Arc::make_mut(application).update;
            (update.status, update.error) = (AppUpdateStatus::Checking, None);
            self.changed(cx);
        }
        if change.key.is_none() {
            change.key = Some(format!("/api/application/{}", change.path));
        }
        change.path = format!("/api/application/{}", change.path);
        let finish = |this: &mut Self, value: Option<&ApplicationSnapshot>, cx: &mut Context<Self>| {
            this.invalidate_application();
            match value {
                Some(value) => this.set_application(value.clone(), cx),
                None => this.refresh_application(cx),
            }
        };
        self.mutate_with(change, finish, cx);
    }

    /// Detects the source control tools and accounts again.
    pub fn discover(&mut self, cx: &mut Context<Self>) {
        let Some(client) = self.client.clone().filter(|_| !self.discovering) else { return };
        self.discovering = true;
        cx.notify();
        let work = blocking(move || {
            client.request::<ApplicationSnapshot>(
                "POST",
                "/api/application/discover",
                Some(&json!({})),
                Duration::from_secs(30),
            )
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                this.discovering = false;
                match result {
                    Some(Ok(snapshot)) => {
                        this.invalidate_application();
                        this.application_error = None;
                        this.set_application(snapshot, cx);
                        toast::add(
                            Toast::success("Source control status refreshed.").id("action-feedback"),
                            cx,
                        );
                    }
                    Some(Err(error)) => this.application_failed(error.message, cx),
                    None => {}
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Pairs with another PC. The failure message goes to the form that asked.
    pub fn connect_computer(
        &mut self,
        invitation: String,
        ssh: Option<SshTarget>,
        done: impl FnOnce(Result<(), String>, &mut App) + 'static,
        cx: &mut Context<Self>,
    ) {
        let mut body = json!({ "invitation": invitation });
        if let Some(ssh) = ssh {
            body["ssh"] = json!(ssh);
        }
        self.request(
            "POST",
            "/api/application/computers",
            Some(body),
            Duration::from_secs(45),
            move |result: Reply<ApplicationSnapshot>, cx| match result {
                Ok(snapshot) => {
                    store_entity(cx).update(cx, |this, cx| {
                        this.invalidate_application();
                        this.application_error = None;
                        this.set_application(snapshot, cx);
                    });
                    toast::add(Toast::success("Remote environment connected.").id("action-feedback"), cx);
                    done(Ok(()), cx);
                }
                Err(error) => done(Err(error.message), cx),
            },
            cx,
        );
    }

    /// One request outside the shared state, such as a list a dialog shows.
    pub fn request<T: DeserializeOwned + Send + 'static>(
        &self,
        method: &'static str,
        path: impl Into<String>,
        body: Option<Value>,
        timeout: Duration,
        done: impl FnOnce(Reply<T>, &mut App) + 'static,
        cx: &mut App,
    ) {
        let (client, path) = (self.client.clone(), path.into());
        let work = blocking(move || {
            let client =
                client.ok_or_else(|| RequestError::new(0, "The coordinator could not be reached."))?;
            client.request::<T>(method, &path, body.as_ref(), timeout)
        });
        cx.spawn(async move |cx| {
            let result = work.await;
            cx.update(|cx| {
                done(
                    result
                        .unwrap_or_else(|| Err(RequestError::new(0, "The request could not be completed."))),
                    cx,
                );
            });
        })
        .detach();
    }
}

/// Sends an application change (`path` is relative to `/api/application/`).
pub fn change_application(change: Change<ApplicationSnapshot>, cx: &mut App) {
    store_entity(cx).update(cx, |store, cx| store.change_application(change, cx));
}

struct Read {
    snapshot: Option<(Box<MonitoringSnapshot>, Option<String>)>,
    progress: Option<(Vec<u8>, MonitoringProgress)>,
    legacy: bool,
}
/// One poll, off the main thread. Unchanged progress text and an unchanged revision return nothing.
fn read_monitoring(
    client: &Client,
    known: Option<String>,
    last: Option<Vec<u8>>,
    mut legacy: bool,
    force: bool,
) -> Reply<Read> {
    let timeout = Duration::from_secs(10);
    let mut progress = None;
    let mut revision = None;
    if !legacy {
        match client.send("GET", "/api/monitoring/progress", None, None, timeout) {
            Ok(Response { body, .. }) => {
                let next: MonitoringProgress = decode(&body)?;
                revision = Some(next.revision.clone());
                if last.as_ref() != Some(&body) {
                    progress = Some((body, next));
                }
            }
            Err(error) if error.status == 404 => legacy = true,
            Err(error) => return Err(error),
        }
    }
    // An older coordinator without progress or an ETag is read unconditionally.
    let etag = known.filter(|_| revision.is_some());
    let snapshot = if !force && etag.is_some() && etag == revision {
        None
    } else {
        let reply = client.send("GET", "/api/monitoring", None, etag.as_deref(), timeout)?;
        if reply.status == 304 { None } else { Some((Box::new(decode(&reply.body)?), reply.etag)) }
    };
    Ok(Read { snapshot, progress, legacy })
}

/// Shows a settled scan batch once on this device, however it arrives.
pub fn show_summary(summary: &NotificationSummary, cx: &mut App) {
    if crate::prefs::prefs(cx).shown_summaries.contains(&summary.id) {
        return;
    }
    crate::prefs::remember_summary(summary.id.clone(), cx);
    let (id, filter) = (format!("summary-{}", summary.id), summary.filter);
    let title = summary.title.clone();
    let toast = if summary.new_advisory_count > 0. { Toast::warning(title) } else { Toast::info(title) };
    toast::add(
        toast.id(id.clone()).description(summary.body.clone()).timeout(Duration::from_secs(12)).action(
            "Review",
            move |cx| {
                toast::close(&id, cx);
                crate::nav::review(filter, cx);
            },
        ),
        cx,
    );
}
