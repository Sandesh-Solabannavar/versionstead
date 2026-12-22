//! "General": this application's version, its release checks and how it starts.

use gpui::{Context, IntoElement, ParentElement, Render, Styled, Window, div};
use serde_json::json;
use versionstead_core::{
    model::{AppUpdateStatus, ApplicationSnapshot},
    view::host_label,
};

use super::{
    controls::{SettingGroup, SettingRow},
    save_preference, unavailable,
};
use crate::{
    desktop::login,
    nav::{self, Route},
    store::{Change, action, change_application, store, store_entity},
    theme::look,
    toast::report_error,
    ui::{Button, LookExt, Switch, TextLink, inline, px},
};

pub struct Section {
    /// Read back from the system, which is what the switch shows.
    open_at_login: bool,
}
impl Section {
    pub fn new(_: &Route, _: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
        Self { open_at_login: login::enabled() }
    }
}
impl Render for Section {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let store = store(cx);
        let (Some(snapshot), Some(application)) = (&store.snapshot, &store.application) else {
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
