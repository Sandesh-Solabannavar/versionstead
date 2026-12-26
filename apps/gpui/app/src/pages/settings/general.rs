//! "General": this application's version, its release checks and how it starts.

use std::time::Duration;

use gpui::{
    AppContext, Context, InteractiveElement, IntoElement, ParentElement, Render, Role, SharedString,
    StatefulInteractiveElement, Styled, Window, div,
};
use serde_json::json;
use versionstead_core::{
    diagnostics::{database_text, diagnostics_report, file_size},
    model::{AppUpdateStatus, ApplicationSnapshot, Diagnostics, SnapshotRuntime},
    view::host_label,
};

use super::{
    controls::{SettingGroup, SettingRow},
    save_preference, unavailable,
};
use crate::{
    client::Reply,
    desktop::{helper, login},
    layers::{self, LayerId},
    nav::{self, Route},
    store::{Change, action, change_application, store, store_entity},
    theme::look,
    toast::report_error,
    ui::{Button, DrawerFrame, LookExt, Switch, TextLink, copy_text, inline, px, row, timestamp},
};

/// "Open source notices": the file every release carries.
struct Notices(LayerId);
impl Render for Notices {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let text = include_str!("../../../../../../THIRD_PARTY_NOTICES.md");
        DrawerFrame::new(self.0, "Open source notices", div().font_size(&look(cx), 14.).child(text))
    }
}

pub struct Section {
    /// Read back from the system, which is what the switch shows.
    open_at_login: bool,
    /// What the last run of the checks found.
    diagnostics: Option<Diagnostics>,
    checking: bool,
}
impl Section {
    pub fn new(_: &Route, _: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
        Self { open_at_login: login::enabled(), diagnostics: None, checking: false }
    }
    fn check(&mut self, cx: &mut Context<Self>) {
        self.checking = true;
        let view = cx.weak_entity();
        let done = move |result: Reply<Diagnostics>, cx: &mut gpui::App| {
            let result = result.map_err(|error| report_error(error.message, cx)).ok();
            let _ = view.update(cx, |this, cx| {
                this.checking = false;
                if result.is_some() {
                    this.diagnostics = result;
                }
                cx.notify();
            });
        };
        store_entity(cx).update(cx, |store, cx| {
            store.request("GET", "/api/diagnostics", None, Duration::from_secs(30), done, cx);
        });
        cx.notify();
    }
    fn render_diagnostics(
        &self,
        runtime: &SnapshotRuntime,
        version: &str,
        cx: &mut Context<Self>,
    ) -> SettingGroup {
        let result = self.diagnostics.as_ref();
        let found = result.map(|result| {
            let log = match result.log_bytes {
                None => "No log could be read.".into(),
                Some(bytes) => format!("The log holds {}.", file_size(bytes)),
            };
            format!("{} {log}", database_text(&result.database))
        });
        let about =
            div()
                .child("Checks the files Versionstead keeps its data in. It changes and sends nothing.")
                .children(result.zip(found).map(|(result, found)| {
                    // Named by its time, so a check that finds the same is announced again.
                    let id = SharedString::from(format!("found-{}", result.checked_at));
                    div().id(id).role(Role::Status).child(found)
                }))
                // Outside the status: this counts up, and would be read out each minute.
                .children(result.map(|result| {
                    row().child("Checked ").child(timestamp(Some(&result.checked_at))).child(".")
                }));
        let copy = result.map(|result| {
            let report = diagnostics_report(result, runtime, version, true);
            Button::new("copy-report").ghost().label("Copy report").on_click(move |_, cx| {
                copy_text(&report, "Report copied. It holds no paths or names.", cx);
            })
        });
        SettingGroup::new("Diagnostics")
            .child(
                SettingRow::new("Database and log", about).child(
                    row().gap(px(7.)).children(copy).child(
                        Button::new("run-checks")
                            .label(if self.checking { "Checking…" } else { "Run checks" })
                            .disabled(self.checking || !store(cx).connected())
                            .on_press(cx.listener(|this, _, _, cx| this.check(cx))),
                    ),
                ),
            )
            .child(
                SettingRow::new(
                    "Logs folder",
                    "Logs record starts, stops and errors, without access codes or full paths.",
                )
                .child(Button::new("open-logs").label("Open logs folder").on_click(
                    |_, cx| {
                        let done = |result: Result<(), String>, cx: &mut gpui::App| {
                            if result.is_err() {
                                report_error("The logs folder could not be opened.", cx);
                            }
                        };
                        helper::call("open-logs", json!({}), done, cx);
                    },
                )),
            )
    }
}
impl Render for Section {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let store = store(cx);
        let (Some(snapshot), Some(application)) = (store.snapshot.clone(), store.application.clone()) else {
            return div();
        };
        let update = &application.update;
        let label = match update.status {
            AppUpdateStatus::Current => "Up to date".into(),
            AppUpdateStatus::Available => {
                format!("v{} available", update.latest_version.as_deref().unwrap_or_default())
            }
            AppUpdateStatus::Checking => "Checking…".into(),
            AppUpdateStatus::Unpublished => "No published release".into(),
            AppUpdateStatus::Failed => "Check failed".into(),
            AppUpdateStatus::Idle => "Check for updates".to_owned(),
        };
        let origin = application.local_origin.as_deref().unwrap_or("Local coordinator");
        let checks = "automaticAppUpdateChecks";
        let host = host_label(snapshot.runtime.host, &snapshot.runtime.platform);
        let this = cx.weak_entity();
        div()
            .child(
                SettingGroup::new("App")
                    .child(
                        SettingRow::new("Version", format!("{} · {origin}", update.current_version)).child(
                            Button::new("check-release")
                                .ghost()
                                .label(label)
                                .disabled(
                                    unavailable(action::UPDATE, cx) || update.status == AppUpdateStatus::Checking,
                                )
                                .on_click(|_, cx| {
                                    let notice = "Versionstead release check finished.";
                                    let change = Change::<ApplicationSnapshot>::new("update", json!({}), notice);
                                    change_application(change.key(action::UPDATE), cx);
                                }),
                        ),
                    )
                    .child(
                        SettingRow::new(
                            "Check for Versionstead releases",
                            "Check GitHub for a stable application release once a day. Release checking does not install software.",
                        )
                        .child(
                            Switch::new(
                                checks,
                                "Check for Versionstead releases",
                                application.preferences.automatic_app_update_checks,
                                |on, _, cx| save_preference(checks, on, "Release check preference saved.", cx),
                            )
                            .disabled(unavailable(&action::preference(checks), cx)),
                        ),
                    )
                    .child(
                        SettingRow::new(
                            "Open source notices",
                            "Licenses for the code and icons Versionstead adapted from other projects.",
                        )
                        .child(Button::new("notices").ghost().label("View notices").on_click(|window, cx| {
                            layers::drawer(window, cx, |layer, _, cx| cx.new(|_| Notices(layer)));
                        })),
                    ),
            )
            .child(
                SettingGroup::new("Desktop app").child(
                    SettingRow::new(
                        "Open Versionstead at login",
                        "Start the tray app hidden when you sign in. The switch shows what the operating system has registered for this app and checkout.",
                    )
                    .child(Switch::new(
                        "login",
                        "Open Versionstead at login",
                        self.open_at_login,
                        move |on, _, cx| match login::set(on) {
                            Ok(open) => {
                                let _ = this.update(cx, |this, cx| {
                                    this.open_at_login = open;
                                    cx.notify();
                                });
                            }
                            Err(error) => report_error(error, cx),
                        },
                    )),
                ),
            )
            .child(self.render_diagnostics(&snapshot.runtime, &update.current_version, cx))
            .child(
                inline([
                    div().child(format!("Host: {host}. ")).into_any_element(),
                    TextLink::new(
                        "service",
                        "View background setup, scan history, and service health",
                        |_, cx| nav::go(Route::Service, cx),
                    )
                    .into_any_element(),
                    div().child(".").into_any_element(),
                ])
                .mt(px(28.))
                .muted_text(&look),
            )
    }
}
