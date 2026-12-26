//! What runs whether or not a window is open: the tray icon, a check of the coordinator every 30
//! seconds, native notifications of finished scans, and update requests from paired PCs.

use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

use futures::{StreamExt, channel::mpsc};
use gpui::{App, Global, SystemNotification};
use ksni::blocking::TrayMethods;
use serde_json::{Value, json};
use versionstead_core::{
    computers::valid_remote_delivery,
    model::{
        AttentionCounts, BatchStatus, GlobalToolUpdateBatch, MonitoringProgress, MonitoringSettings,
        MonitoringSnapshot, NotificationSummary, RemoteUpdateDelivery, RuntimeHost, RuntimeMode,
        SummaryFilter,
    },
};

use super::{Runtime, helper, read_runtime, tools};
use crate::{
    client::{Client, blocking, decode},
    nav,
    pages::update_drawer::updater,
    store::store_entity,
};

const TIMEOUT: Duration = Duration::from_secs(10);
const RETRY: &str = "The action could not be completed. Open Background monitoring to inspect the current connection and retry.";

#[derive(Default)]
struct Background {
    tray: Option<ksni::blocking::Handle<Tray>>,
    runtime: Option<Runtime>,
    polling: bool,
    /// The owner chose Stop monitoring, so it is not started again for them.
    stopped: bool,
    recovered: Option<Instant>,
    /// The process whose summaries `presented` and `receipts` are about.
    pid: u32,
    presented: VecDeque<String>,
    receipts: Vec<String>,
    /// The latest native notification's summary, for a click on it.
    filter: Option<SummaryFilter>,
    /// The batch a paired PC started: only it is stopped by, or reported to, that PC.
    remote: Option<RemoteBatch>,
}
struct RemoteBatch {
    id: String,
    reported: Option<GlobalToolUpdateBatch>,
    reporting: bool,
}
impl Global for Background {}

pub fn init(cx: &mut App) {
    cx.set_global(Background::default());
    let (commands, mut chosen) = mpsc::unbounded();
    let tray = Tray { commands, connected: None, paused: false, attention: None };
    // A desktop without a tray (or one that starts later) still shows the icon once it has a place for it.
    match tray.assume_sni_available(true).spawn() {
        Ok(tray) => cx.global_mut::<Background>().tray = Some(tray),
        Err(_) => {
            eprintln!("Versionstead: this desktop has no tray. Start Versionstead again to show its window.")
        }
    }
    cx.spawn(async move |cx| {
        while let Some(command) = chosen.next().await {
            cx.update(|cx| run(command, cx));
        }
    })
    .detach();
    cx.on_system_notification_response(|response, cx| {
        if response.tag == SUMMARY {
            crate::show_window(cx);
            let filter = cx.global_mut::<Background>().filter.unwrap_or(SummaryFilter::All);
            nav::review(filter, cx);
        }
    });
    cx.spawn(async move |cx| {
        loop {
            cx.update(poll);
            cx.background_executor().timer(Duration::from_secs(30)).await;
        }
    })
    .detach();
    cx.observe(&tools::updates_entity(cx), |_, cx| report(cx)).detach();
    // The tray follows what the window already knows, without waiting for the next check.
    let mut connected = false;
    cx.observe(&store_entity(cx), move |store, cx| {
        if std::mem::replace(&mut connected, store.read(cx).connected()) != connected {
            poll(cx);
        }
    })
    .detach();
    remote_updates(cx);
}

#[derive(Clone, Copy)]
enum Command {
    Review,
    Open,
    Scan,
    Pause(bool),
    Start,
    Restart,
    Stop,
    Quit,
}
fn run(command: Command, cx: &mut App) {
    match command {
        Command::Review => {
            crate::show_window(cx);
            nav::review(SummaryFilter::All, cx);
        }
        Command::Open => crate::show_window(cx),
        Command::Scan => act("POST", "/api/scans", json!({ "target": "all" }), cx),
        Command::Pause(paused) => act("PATCH", "/api/settings", json!({ "paused": paused }), cx),
        Command::Start => start("ensure", cx),
        Command::Restart => start("restart", cx),
        Command::Stop => stop(cx),
        Command::Quit => cx.quit(),
    }
}
fn start(op: &'static str, cx: &mut App) {
    super::start(
        op,
        |result, cx| match result {
            Ok(_) => poll(cx),
            Err(error) => tell(error, cx),
        },
        cx,
    );
}
/// The coordinator is wanted again, wherever that was asked: it recovers from a crash once more.
pub fn wanted(cx: &mut App) {
    if cx.has_global::<Background>() {
        cx.global_mut::<Background>().stopped = false;
    }
}
/// Shown in the window when there is one, or else as a notification.
fn tell(message: String, cx: &mut App) {
    if cx.windows().is_empty() {
        cx.show_system_notification(SystemNotification {
            tag: "versionstead".into(),
            title: "Versionstead".into(),
            body: message.into(),
            actions: Vec::new(),
        });
    } else {
        crate::toast::report_error(message, cx);
    }
}
fn act(method: &'static str, path: &'static str, body: Value, cx: &mut App) {
    let runtime = cx.global::<Background>().runtime.clone();
    let work = blocking(move || {
        runtime.is_some_and(|runtime| runtime.client.send(method, path, Some(&body), None, TIMEOUT).is_ok())
    });
    cx.spawn(async move |cx| {
        let done = work.await == Some(true);
        cx.update(|cx| if done { poll(cx) } else { tell(RETRY.into(), cx) });
    })
    .detach();
}
fn stop(cx: &mut App) {
    let Some(runtime) = cx.global::<Background>().runtime.clone() else { return };
    let resume = if runtime.host == RuntimeHost::BootTask {
        "The systemd user service stays enabled and starts again at your next login, or at boot with lingering."
    } else {
        "Use Start monitoring to resume."
    };
    let question = format!(
        "This stops the coordinator. Closing or quitting the interface normally keeps monitoring running. {resume}"
    );
    crate::with_window(cx, move |window, cx| {
        crate::ui::confirm(
            "Stop background monitoring?",
            question.clone(),
            "Stop monitoring",
            true,
            window,
            cx,
            |answer, _, cx| {
                answer.done(cx);
                cx.global_mut::<Background>().stopped = true;
                act("POST", "/api/shutdown", json!({}), cx);
            },
        );
    });
}

struct Poll {
    runtime: Runtime,
    settings: MonitoringSettings,
    summary: Option<NotificationSummary>,
    /// None from a coordinator that does not count what needs attention.
    attention: Option<AttentionCounts>,
}
fn read_poll() -> Option<Poll> {
    let runtime = read_runtime()?;
    let get = |path| runtime.client.send("GET", path, None, None, TIMEOUT);
    get("/api/status").ok()?;
    let (settings, summary, attention) = match get("/api/monitoring/progress") {
        Ok(reply) => {
            let progress: MonitoringProgress = decode(&reply.body).ok()?;
            (progress.settings, progress.notification_summary, progress.attention)
        }
        Err(error) if error.status == 404 => (None, None, None),
        Err(_) => return None,
    };
    // An older coordinator has these only in the whole snapshot.
    let (settings, summary) = match settings {
        Some(settings) => (settings, summary),
        None => {
            let snapshot: MonitoringSnapshot = decode(&get("/api/monitoring").ok()?.body).ok()?;
            (snapshot.settings, summary.or(snapshot.notification_summary))
        }
    };
    Some(Poll { runtime, settings, summary, attention })
}
/// Reads the coordinator's state for the tray, recovers it after a crash, and shows what a scan found.
fn poll(cx: &mut App) {
    if std::mem::replace(&mut cx.global_mut::<Background>().polling, true) {
        return;
    }
    let work = blocking(read_poll);
    cx.spawn(async move |cx| {
        let found = work.await.flatten();
        cx.update(|cx| {
            let state = cx.global_mut::<Background>();
            state.polling = false;
            state.runtime = found.as_ref().map(|poll| poll.runtime.clone());
            let connected = state.runtime.as_ref().map(|runtime| (runtime.host, runtime.mode));
            let paused = found.as_ref().is_some_and(|poll| poll.settings.paused);
            let attention = found.as_ref().and_then(|poll| attention_text(poll.attention.as_ref()?));
            if let Some(tray) = &state.tray {
                tray.update(|tray| {
                    (tray.connected, tray.paused, tray.attention) = (connected, paused, attention)
                });
            }
            match found {
                Some(found) => notify(found, cx),
                None => recover(cx),
            }
        });
    })
    .detach();
}
/// Starts a crashed coordinator again, at most once a minute. A background host is never replaced, and
/// the helper checks that nothing holds the data folder.
fn recover(cx: &mut App) {
    let state = cx.global_mut::<Background>();
    if state.stopped || state.recovered.is_some_and(|at| at.elapsed() < Duration::from_secs(60)) {
        return;
    }
    let crashed = read_runtime().is_some_and(|runtime| {
        runtime.host == RuntimeHost::Session && runtime.mode == RuntimeMode::Interactive
    });
    if crashed {
        state.recovered = Some(Instant::now());
        super::start(
            "recover",
            |result, cx| match result {
                Ok(true) => poll(cx),
                Ok(false) => {}
                Err(_) => eprintln!("Monitoring stopped unexpectedly and could not restart."),
            },
            cx,
        );
    }
}

const SUMMARY: &str = "versionstead-summary";
fn notify(found: Poll, cx: &mut App) {
    let state = cx.global_mut::<Background>();
    if state.pid != found.runtime.pid {
        state.presented.clear();
        state.receipts.clear();
        state.pid = found.runtime.pid;
    }
    // Quiet hours hold the native notification until they end; the in-app summary is unaffected.
    let summary = found.summary.filter(|summary| {
        found.settings.notify_new_findings
            && summary.quiet != Some(true)
            && !state.presented.contains(&summary.id)
    });
    if let Some(summary) = summary {
        state.presented.push_back(summary.id.clone());
        if state.presented.len() > 200 {
            state.presented.pop_front();
        }
        state.receipts.push(summary.id.clone());
        state.filter = Some(summary.filter);
        cx.show_system_notification(SystemNotification {
            tag: SUMMARY.into(),
            title: summary.title.into(),
            body: summary.body.into(),
            actions: Vec::new(),
        });
    }
    // ponytail: GPUI does not say whether a notification was shown, so a desktop without a notification
    // service still sends the receipt; send it on success once GPUI reports one.
    for id in cx.global::<Background>().receipts.clone() {
        let client = found.runtime.client.clone();
        let body = json!({ "summaryId": id });
        let work = blocking(move || {
            client.send("POST", "/api/notifications/summary/ack", Some(&body), None, TIMEOUT).map(|_| ())
        });
        cx.spawn(async move |cx| {
            // A refused receipt is for a summary that no longer exists; any other failure is sent again.
            let settled = match work.await {
                Some(Ok(())) => true,
                Some(Err(error)) => error.status == 400,
                None => false,
            };
            if settled {
                cx.update(|cx| cx.global_mut::<Background>().receipts.retain(|item| *item != id));
            }
        })
        .detach();
    }
}

/// Waits on the coordinator for update requests from paired PCs, and runs each through Update all.
fn remote_updates(cx: &mut App) {
    let (sender, mut deliveries) = mpsc::unbounded::<(Client, RemoteUpdateDelivery)>();
    std::thread::spawn(move || {
        let mut wait = Duration::from_secs(1);
        // Whether the coordinator knows that this app has no updater.
        let mut reported = false;
        while !sender.is_closed() {
            let next = read_runtime().and_then(|runtime| {
                if !reported {
                    let state = json!({ "state": updater(), "refusal": null });
                    let path = "/api/remote-updates/app";
                    reported = runtime.client.send("POST", path, Some(&state), None, TIMEOUT).is_ok();
                }
                let timeout = Duration::from_secs(20);
                let reply =
                    runtime.client.send("GET", "/api/remote-updates/next", None, None, timeout).ok()?;
                let delivery = if reply.status == 204 {
                    None
                } else {
                    Some(decode(&reply.body).ok().filter(valid_remote_delivery)?)
                };
                Some((runtime.client, delivery))
            });
            match next {
                Some((client, delivery)) => {
                    wait = Duration::from_secs(1);
                    if let Some(delivery) = delivery {
                        let _ = sender.unbounded_send((client, delivery));
                    }
                }
                None => {
                    // A coordinator that restarted no longer has it.
                    reported = false;
                    std::thread::sleep(wait);
                    wait = (wait * 2).min(Duration::from_secs(10));
                }
            }
        }
    });
    cx.spawn(async move |cx| {
        while let Some((client, delivery)) = deliveries.next().await {
            cx.update(|cx| deliver(client, delivery, cx));
        }
    })
    .detach();
}
fn deliver(client: Client, delivery: RemoteUpdateDelivery, cx: &mut App) {
    if let Some(request) = delivery.app {
        let result = json!({
            "requestId": request.request_id,
            "ok": false,
            "message": "This copy of Versionstead cannot update itself. Update it on that PC.",
        });
        let client = client.clone();
        cx.spawn(async move |_| {
            let path = "/api/remote-updates/result";
            blocking(move || client.send("POST", path, Some(&result), None, TIMEOUT).is_ok()).await
        })
        .detach();
    }
    if let Some(request) = delivery.start {
        tools::start_all(
            request.items,
            move |batch, cx| {
                let error = batch.as_ref().err().cloned().unwrap_or_default();
                let result =
                    json!({ "requestId": request.request_id, "ok": batch.is_ok(), "message": error });
                if let Ok(batch) = batch {
                    let remote = RemoteBatch { id: batch.id, reported: None, reporting: false };
                    cx.global_mut::<Background>().remote = Some(remote);
                    cx.show_system_notification(SystemNotification {
                        tag: "versionstead-remote".into(),
                        title: "Versionstead".into(),
                        body: format!("Updates started from {}", request.client_label).into(),
                        actions: Vec::new(),
                    });
                }
                let work = blocking(move || {
                    client.send("POST", "/api/remote-updates/result", Some(&result), None, TIMEOUT).is_ok()
                });
                cx.spawn(async move |cx| {
                    work.await;
                    cx.update(report);
                })
                .detach();
            },
            cx,
        );
    }
    let running = tools::updates(cx).batch.as_ref().map(|batch| batch.id.clone());
    let remote = cx.global::<Background>().remote.as_ref().map(|batch| batch.id.clone());
    if delivery.stop && remote.is_some() && remote == running {
        tools::stop_all(|_, _| {}, cx);
    }
}
/// Sends a remote batch's new state. Until the coordinator has the finished one, it keeps this PC busy for
/// remote requests, so a failed report is sent again.
fn report(cx: &mut App) {
    let Some(batch) = tools::updates(cx).batch.clone() else { return };
    let state = cx.global_mut::<Background>();
    let Some(remote) = &mut state.remote else { return };
    if remote.id != batch.id {
        // A newer batch, started on this PC, ends the reports.
        state.remote = None;
        return;
    }
    if remote.reporting || remote.reported.as_ref() == Some(&batch) {
        return;
    }
    remote.reporting = true;
    let body = json!(batch);
    let work = blocking(move || {
        let client = read_runtime().map(|runtime| runtime.client);
        client.is_some_and(|client| {
            client.send("POST", "/api/remote-updates/progress", Some(&body), None, TIMEOUT).is_ok()
        })
    });
    cx.spawn(async move |cx| {
        let sent = work.await == Some(true);
        cx.background_executor().timer(Duration::from_millis(500)).await;
        cx.update(|cx| {
            let state = cx.global_mut::<Background>();
            let Some(remote) = state.remote.as_mut().filter(|remote| remote.id == batch.id) else { return };
            remote.reporting = false;
            if sent {
                let finished = batch.status == BatchStatus::Finished;
                remote.reported = Some(batch);
                if finished {
                    state.remote = None;
                }
            }
            report(cx);
        });
    })
    .detach();
}

/// "3 to fix · 1 not checked", or None when there is neither: that is not a claim that all is well.
fn attention_text(counts: &AttentionCounts) -> Option<String> {
    let parts = [(counts.fixable, "to fix"), (counts.incomplete, "not checked")];
    let parts = parts.iter().filter(|(count, _)| *count > 0).map(|(count, what)| format!("{count} {what}"));
    Some(parts.collect::<Vec<_>>().join(" · ")).filter(|text| !text.is_empty())
}
fn tooltip(connected: bool, paused: bool, attention: Option<&str>) -> String {
    let state = [paused.then_some("scans paused"), attention];
    let state = match state.into_iter().flatten().collect::<Vec<_>>().join(" · ") {
        _ if !connected => "coordinator disconnected".into(),
        state if state.is_empty() => "monitoring".into(),
        state => state,
    };
    format!("Versionstead — {state}")
}

struct Tray {
    commands: mpsc::UnboundedSender<Command>,
    connected: Option<(RuntimeHost, RuntimeMode)>,
    paused: bool,
    /// What needs attention, in words.
    attention: Option<String>,
}
impl Tray {
    fn send(&self, command: Command) {
        let _ = self.commands.unbounded_send(command);
    }
}
impl ksni::Tray for Tray {
    fn id(&self) -> String {
        "dev.versionstead.gpui".into()
    }
    fn title(&self) -> String {
        "Versionstead".into()
    }
    fn icon_pixmap(&self) -> Vec<ksni::Icon> {
        vec![ksni::Icon { width: 32, height: 32, data: icon_pixels() }]
    }
    fn tool_tip(&self) -> ksni::ToolTip {
        let title = tooltip(self.connected.is_some(), self.paused, self.attention.as_deref());
        ksni::ToolTip { title, ..Default::default() }
    }
    fn activate(&mut self, _: i32, _: i32) {
        self.send(Command::Open);
    }
    fn menu(&self) -> Vec<ksni::MenuItem<Self>> {
        use ksni::menu::{MenuItem, StandardItem};
        let item = |label: &str, enabled: bool, command: Command| -> MenuItem<Self> {
            let activate = Box::new(move |tray: &mut Self| tray.send(command));
            StandardItem { label: label.into(), enabled, activate, ..Default::default() }.into()
        };
        let connected = self.connected.is_some();
        let own = self.connected == Some((RuntimeHost::Session, RuntimeMode::Interactive));
        let pause = if self.paused { "Resume scans" } else { "Pause scans" };
        // Some trays show no tooltip, so the menu says it too.
        let mut items: Vec<_> =
            self.attention.iter().map(|attention| item(attention, true, Command::Review)).collect();
        items.extend([
            item("Open Versionstead", true, Command::Open),
            item("Scan now", connected, Command::Scan),
            item(pause, connected, Command::Pause(!self.paused)),
            MenuItem::Separator,
            item("Start monitoring", !connected, Command::Start),
            item("Restart monitoring", own, Command::Restart),
            item("Stop monitoring", connected, Command::Stop),
            item("Quit Versionstead UI", true, Command::Quit),
        ]);
        items
    }
}
/// The Electron application's tray mark: a white V on a blue rounded square, as ARGB in network order.
fn icon_pixels() -> Vec<u8> {
    let corner = |at: i32| if at < 9 { 9 - at } else { (at - 22).max(0) };
    let mut pixels = vec![0; 32 * 32 * 4];
    for y in 3..29 {
        for x in 3..29 {
            if corner(x).pow(2) + corner(y).pow(2) > 36 {
                continue;
            }
            let slope = (y - 9) as f32 * 0.5;
            let near = |edge: f32| (x as f32 - edge).abs() < 2.;
            let letter = (9..=23).contains(&y) && (near(9. + slope) || near(23. - slope));
            let color = if letter { [255; 4] } else { [255, 48, 104, 245] };
            let start = ((y * 32 + x) * 4) as usize;
            pixels[start..start + 4].copy_from_slice(&color);
        }
    }
    pixels
}

/// Stops the helper, and with it a running project command or installer, before the application ends.
pub fn shutdown(cx: &mut App) {
    if let Some(tray) = cx.global_mut::<Background>().tray.take() {
        tray.shutdown();
    }
    helper::shutdown(cx);
}

#[cfg(test)]
mod tests {
    use super::{attention_text, icon_pixels, tooltip};
    use versionstead_core::model::AttentionCounts;

    #[test]
    fn the_tray_says_what_needs_attention() {
        let text = |fixable, incomplete| attention_text(&AttentionCounts { fixable, incomplete });
        assert_eq!(text(3, 1).as_deref(), Some("3 to fix · 1 not checked"));
        assert_eq!([text(0, 2).as_deref(), text(0, 0).as_deref()], [Some("2 not checked"), None]);
        assert_eq!(tooltip(true, true, Some("3 to fix")), "Versionstead — scans paused · 3 to fix");
        assert_eq!(tooltip(true, false, None), "Versionstead — monitoring");
        assert_eq!(tooltip(false, true, None), "Versionstead — coordinator disconnected");
    }
    #[test]
    fn draws_the_mark() {
        let pixels = icon_pixels();
        let at = |x: usize, y: usize| &pixels[(y * 32 + x) * 4..][..4];
        assert_eq!(at(3, 3), [0; 4]);
        assert_eq!(at(16, 5), [255, 48, 104, 245]);
        assert_eq!(at(16, 23), [255; 4]);
    }
}
