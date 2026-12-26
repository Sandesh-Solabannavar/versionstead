//! "Connections": who may read this PC's evidence, and the other PCs this one reads.

use std::time::Duration;

use gpui::{
    AnyElement, App, AppContext, ClipboardItem, Context, Div, ElementId, Entity, FocusHandle, Focusable,
    InteractiveElement, IntoElement, MouseButton, ParentElement, Render, Role, SharedString,
    StatefulInteractiveElement, Styled, WeakEntity, Window, deferred, div, prelude::FluentBuilder,
};
use gpui_component::input::{Escape, InputEvent, InputState, MoveDown, MoveUp};
use serde_json::json;
use versionstead_core::{
    computers::{
        ConnectionTone, PairingInvitation, computer_status, is_tailscale_peer_address,
        parse_pairing_invitation, remote_pairing_fields,
    },
    model::{
        ApplicationSnapshot, ConnectedComputer, Invitation, RuntimeHost, RuntimeMode, Sharing, SshHostList,
        SshTarget,
    },
    sources::credential_storage_message,
    text::{now_ms, time_ms},
    view::{background_summary, boot_host_badge, firewall_name},
};

use super::{
    controls::{SettingGroup, SettingRow, dialog_text, group_box},
    unavailable,
};
use crate::{
    client::Reply,
    layers::{self, LayerId, Place},
    nav::{self, Route},
    pages::shared::connection_failure,
    store::{Change, action, change_application, store, store_entity},
    theme::look,
    ui::{
        Button, Details, DialogFrame, Field, Glyph, Look, LookExt, MenuButton, MenuItem, Select, SteadyHover,
        Switch, column, fail_into, inline, mix, open_confirm, px, row, timestamp,
    },
};

/// The connection dialogs fade the page more than others do.
const FADED: Place = Place::Faded { width: 500., radius: 10. };

pub struct Section {
    /// The question on screen about one paired client. It goes when the client does.
    asking: Option<(LayerId, String)>,
}
impl Section {
    pub fn new(_: &Route, _: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store_entity(cx), |this: &mut Self, _, cx| {
            if let Some((layer, id)) = &this.asking
                && store(cx)
                    .application
                    .as_ref()
                    .is_some_and(|app| app.sharing.clients.iter().all(|c| c.id != *id))
            {
                layers::close(*layer, cx);
                this.asking = None;
            }
            cx.notify();
        })
        .detach();
        Self { asking: None }
    }

    /// This PC: how others reach it.
    fn machine(&self, look: &Look, app: &ApplicationSnapshot, cx: &mut Context<Self>) -> SettingGroup {
        let Some(snapshot) = store(cx).snapshot.clone() else { return SettingGroup::new("") };
        let (runtime, sharing) = (&snapshot.runtime, &app.sharing);
        let online = store(cx).connected();
        let discovering = store(cx).discovering;
        let locked = unavailable(action::SHARING, cx) || !app.credential_storage_available;
        let no_link = unavailable(action::INVITATION, cx);
        let origin = sharing.enabled.then(|| format!("https://{}:{}", sharing.address, sharing.port));
        let title = row()
            .id("this-machine")
            .role(Role::Heading)
            .aria_label(snapshot.device.label.clone())
            .gap(px(8.))
            .child(Glyph::new("monitor").size(16.).color(look.muted_foreground))
            .child(snapshot.device.label.clone());
        let section = cx.weak_entity();
        let cannot_invite = no_link || !shares(sharing);
        let menu = more_actions("machine-actions", "More actions for this machine", move |_, _| {
            let section = section.clone();
            vec![
                MenuItem::new("Refresh connections", |_, cx| discover(cx)).disabled(!online || discovering),
                MenuItem::new("Create pairing link", move |window, cx| invite(section.clone(), window, cx))
                    .disabled(cannot_invite),
                MenuItem::new("Configure network access", |window, cx| Network::open(None, window, cx))
                    .disabled(locked),
            ]
        });
        let access = sharing.error.clone().unwrap_or_else(|| match &origin {
            Some(origin) => format!("{origin} · Paired devices only."),
            None => "Limited to this machine.".into(),
        });
        let access = match &sharing.notice {
            Some(notice) => format!("{access} {notice}"),
            None => access,
        };
        let access = div().id("network-access").role(Role::Status).aria_label(access.clone()).child(access);
        let section = cx.weak_entity();
        let network = SettingRow::new("Network access", access)
            .when(origin.is_some(), |this| {
                this.child(
                    Button::new("pair-device")
                        .ghost()
                        .label("Pair device")
                        .disabled(no_link)
                        .on_click(move |window, cx| invite(section.clone(), window, cx)),
                )
            })
            .child(
                Switch::new("share", "Enable network access", sharing.enabled, |_, window, cx| {
                    Network::open(None, window, cx);
                })
                .disabled(locked),
            );
        let tailscale = app.tailscale.as_ref();
        // An address no live interface has is left over from before Tailscale stopped.
        let tailnet = tailscale
            .filter(|state| state.running)
            .and_then(|state| state.ip.clone())
            .filter(|ip| app.network_addresses.contains(ip))
            .or_else(|| app.network_addresses.iter().find(|ip| is_tailscale_peer_address(ip)).cloned());
        let text = |value: Option<&String>| value.filter(|text| !text.is_empty()).cloned();
        let about = match (&tailnet, text(tailscale.and_then(|state| state.dns_name.as_ref()))) {
            (Some(ip), Some(name)) => {
                format!("Connected as {name} ({ip}). Encrypted pairing stays on your tailnet.")
            }
            (Some(ip), None) => {
                format!("Encrypted pairing through {ip}. Both PCs must be on your tailnet.")
            }
            (None, _) => text(tailscale.and_then(|state| state.error.as_ref())).unwrap_or_else(|| {
                let first =
                    if app.tools.tailscale.available { "Sign in to Tailscale" } else { "Start Tailscale" };
                format!("{first} to connect your PCs across networks.")
            }),
        };
        let tailscale = match tailnet {
            Some(ip) => Button::new("tailscale")
                .ghost()
                .label(if sharing.enabled && sharing.address == ip { "Configure" } else { "Set up" })
                .disabled(locked)
                .on_click(move |window, cx| Network::open(Some(ip.clone()), window, cx)),
            None => Button::new("tailscale")
                .ghost()
                .icon("refresh-cw")
                .icon_size(14.)
                .muted()
                .spin(discovering)
                .w(px(36.))
                .h(px(36.))
                .aria_label("Refresh network connections")
                .disabled(!online || discovering)
                .on_click(|_, cx| discover(cx)),
        };
        let host = match (runtime.host, runtime.mode) {
            (RuntimeHost::BootTask, _) => boot_host_badge(&runtime.platform),
            (_, RuntimeMode::Background) => "Background host",
            _ => "Owner session",
        };
        SettingGroup::titled(title)
            .mt(px(32.))
            .action(menu)
            .child(roomy(network))
            .child(roomy(SettingRow::new("Tailscale network", about).child(tailscale)))
            .child(roomy(
                SettingRow::new("Background monitoring", background_summary(runtime))
                    .child(div().small(look).muted_text(look).child(host)),
            ))
    }

    /// The PCs that may read this one, behind a line that counts them.
    fn clients(&self, look: &Look, sharing: &Sharing, cx: &mut Context<Self>) -> impl IntoElement {
        let section = cx.weak_entity();
        let links = SettingRow::new(
            "Pairing links",
            "Create a single-use link for another PC. A new link replaces the previous unused link.",
        )
        .child(
            Button::new("create-link")
                .label("Create pairing link")
                .disabled(unavailable(action::INVITATION, cx) || !shares(sharing))
                .on_click(move |window, cx| invite(section.clone(), window, cx)),
        );
        let clients = sharing.clients.iter().map(|client| {
            let allowed = client.can_update == Some(true);
            let waits = unavailable(&action::client(&client.id), cx);
            let about = inline([
                div().child("Paired ").into_any_element(),
                timestamp(Some(&client.created_at)),
                div()
                    .child(if allowed { " · Can start updates" } else { " · Cannot start updates" })
                    .into_any_element(),
            ]);
            let allow = (client.id.clone(), client.label.clone());
            let revoke = allow.clone();
            let setting = SettingRow::new(client.label.clone(), about).unsearchable().child(
                row()
                    .child(
                        Switch::new(
                            SharedString::from(format!("allow-{}", client.id)),
                            format!("Allow updates from {}", client.label),
                            allowed,
                            cx.processor(move |this, on: bool, window, cx| {
                                let (id, label) = allow.clone();
                                if on {
                                    this.ask_updates(id, &label, window, cx)
                                } else {
                                    change_application(set_updates(&id, false), cx)
                                }
                            }),
                        )
                        .disabled(waits),
                    )
                    .child(
                        Button::new(SharedString::from(format!("revoke-{}", client.id)))
                            .ghost()
                            .label("Revoke access")
                            .disabled(waits)
                            .on_press(cx.listener(move |this, _, window, cx| {
                                let (id, label) = revoke.clone();
                                this.ask_revoke(id, &label, window, cx);
                            })),
                    ),
            );
            roomy(setting).into_any_element()
        });
        let rows: Vec<AnyElement> = std::iter::once(roomy(links).into_any_element()).chain(clients).collect();
        let count = format!("{} paired · One-time links", sharing.clients.len());
        let summary = row()
            .py(px(10.))
            .child("Authorized clients")
            .child(div().ml(px(11.5)).small(look).child(count.clone()));
        let body = group_box(look, rows).mx(px(-16.)).text_color(look.foreground);
        Details::new("authorized-clients", format!("Authorized clients: {count}"), summary, move |_, _| {
            body.into_any_element()
        })
        .mt(px(22.))
        .px(px(16.))
        .font_size(look, 13.)
        .muted_text(look)
    }

    fn ask_updates(&mut self, id: String, label: &str, window: &mut Window, cx: &mut Context<Self>) {
        let client = id.clone();
        let about = format!(
            "{label} will be able to install verified updates of this PC's npm and Bun global tools, and to update and restart Versionstead on this PC."
        );
        let layer = open_confirm(
            "Allow updates?",
            about,
            "Allow updates",
            false,
            window,
            cx,
            move |answer, _, cx| {
                let failed = answer.clone();
                let change = set_updates(&client, true).on_error(move |error, cx| failed.fail(error, cx));
                let change = change.then(move |result, cx| {
                    if result.is_some() {
                        answer.done(cx)
                    }
                });
                change_application(change, cx);
            },
        );
        self.asking = Some((layer, id));
    }
    fn ask_revoke(&mut self, id: String, label: &str, window: &mut Window, cx: &mut Context<Self>) {
        let client = id.clone();
        let layer = open_confirm(
            format!("Revoke access for {label}?"),
            "That PC can no longer read this PC's evidence or request scans. Create a new pairing link to let it connect again.",
            "Revoke access",
            true,
            window,
            cx,
            move |answer, _, cx| {
                let failed = answer.clone();
                let change = Change::<ApplicationSnapshot>::new(
                    "computers/revoke",
                    json!({ "id": client }),
                    "Client access revoked.",
                )
                .key(action::client(&client))
                .on_error(move |error, cx| failed.fail(error, cx))
                .then(move |result, cx| {
                    if result.is_some() {
                        answer.done(cx)
                    }
                });
                change_application(change, cx);
            },
        );
        self.asking = Some((layer, id));
    }
}

impl Render for Section {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let Some(app) = store(cx).application.clone() else { return div() };
        let locked = !store(cx).connected() || !app.credential_storage_available;
        let environments: Vec<AnyElement> = if app.computers.is_empty() {
            vec![no_environments(&look).into_any_element()]
        } else {
            app.computers.iter().map(|computer| environment(&look, computer, cx).into_any_element()).collect()
        };
        div()
            .pb(px(32.))
            // Network access, pairing and saved environments each keep a protected credential.
            .children(credential_storage_message(&app).map(|note| {
                let note =
                    format!("{note} Network access, Tailscale setup, and Add environment stay off here.");
                div()
                    .id("storage-note")
                    .role(Role::Status)
                    .aria_label(note.clone())
                    .mx(px(16.))
                    .mt(px(12.))
                    .font_size(&look, 12.)
                    .muted_text(&look)
                    .child(note)
            }))
            .child(self.machine(&look, &app, cx))
            .when(app.sharing.enabled || !app.sharing.clients.is_empty(), |this| {
                this.child(self.clients(&look, &app.sharing, cx))
            })
            .child(
                SettingGroup::new("Environments")
                    .mt(px(32.))
                    .action(
                        Button::new("add-environment")
                            .ghost()
                            .icon("plus")
                            .label("Add environment")
                            .disabled(locked)
                            .on_click(AddEnvironment::open),
                    )
                    .children(environments),
            )
    }
}

/// These rows are lower than other sections' ones.
fn roomy(setting: SettingRow) -> SettingRow {
    setting.min_h(px(68.)).py(px(14.))
}
/// `.utility-button`: a quiet, larger overflow button.
fn more_actions(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    items: impl Fn(&mut Window, &mut App) -> Vec<MenuItem> + 'static,
) -> MenuButton {
    let label = label.into();
    let button =
        |id| Button::new(id).ghost().icon("ellipsis").muted().w(px(36.)).h(px(36.)).aria_label(label);
    MenuButton::new(id, button, items)
}
/// Whether another PC could use a pairing link now.
fn shares(sharing: &Sharing) -> bool {
    sharing.enabled && sharing.error.as_ref().is_none_or(String::is_empty)
}
fn discover(cx: &mut App) {
    store_entity(cx).update(cx, |store, cx| store.discover(cx));
}
fn set_updates(id: &str, allowed: bool) -> Change<ApplicationSnapshot> {
    let notice = if allowed { "Updates allowed." } else { "Updates no longer allowed." };
    Change::new("clients/updates", json!({ "id": id, "allowed": allowed }), notice)
        .method("PATCH")
        .key(action::client(id))
}

/// A paired PC this one reads, with the state of its connection.
fn environment(look: &Look, computer: &ConnectedComputer, cx: &App) -> impl IntoElement {
    // Every action on this environment waits for the one running on it, and no other.
    let waits = unavailable(&action::environment(&computer.id), cx);
    let enabled = computer.enabled != Some(false);
    let status = computer_status(computer);
    let dot = match status.tone {
        ConnectionTone::Connected => look.success,
        ConnectionTone::Warning => look.warning,
        ConnectionTone::Idle => look.muted_foreground,
    };
    let place = match &computer.ssh {
        Some(ssh) => format!("SSH · {}", ssh.host),
        None => computer.origin.clone(),
    };
    let act = |path: &'static str, notice: &'static str| {
        let id = computer.id.clone();
        move |_: &mut Window, cx: &mut App| {
            let change = Change::new(path, json!({ "id": id }), notice).key(action::environment(&id));
            change_application(change, cx);
        }
    };
    let refresh = act("computers/refresh", "Environment evidence refreshed.");
    let scan = act("computers/scan", "Read-only scan requested.");
    let (id, toggled, removed) = (computer.id.clone(), computer.id.clone(), computer.id.clone());
    let menu = more_actions(
        SharedString::from(format!("actions-{}", computer.id)),
        format!("More actions for {}", computer.label),
        move |_, _| {
            let (refresh, scan, removed) = (refresh.clone(), scan.clone(), removed.clone());
            vec![
                MenuItem::new("Refresh evidence", refresh).disabled(waits || !enabled),
                MenuItem::new("Scan selected sources", scan).disabled(waits || !enabled),
                MenuItem::new("Remove environment", move |window, cx| remove(&removed, window, cx))
                    .danger()
                    .disabled(waits),
            ]
        },
    );
    let line = |text: AnyElement| div().mt(px(4.)).font_size(look, 12.).muted_text(look).child(text);
    let received = computer.checked_at.as_ref().map(|at| {
        let parts = [div().child("Last received ").into_any_element(), timestamp(Some(at))];
        line(inline(parts).into_any_element()).ml(px(40.))
    });
    let failure = enabled.then(|| connection_failure(look, computer, "", cx)).flatten();
    div()
        .px(px(16.))
        .py(px(15.))
        .child(
            row()
                .gap(px(12.))
                .child(
                    row()
                        .relative()
                        .flex_none()
                        .justify_center()
                        .size(px(28.))
                        .child(Glyph::new("monitor").size(17.).color(look.muted_foreground))
                        .child(div().absolute().left_0().top_0().size(px(7.)).rounded_full().bg(dot)),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .child(
                            row().child(
                                div()
                                    .id(SharedString::from(format!("open-{}", computer.id)))
                                    .role(Role::Link)
                                    .aria_label(computer.label.clone())
                                    .min_w_0()
                                    .font_size(look, 13.)
                                    .strong()
                                    .rounded(px(2.))
                                    .focusable()
                                    .tab_index(0)
                                    .cursor_pointer()
                                    .focus_visible(|style| style.ring(look))
                                    .child(computer.label.clone())
                                    .on_click(move |_, _, cx| nav::go(Route::Computer(id.clone()), cx)),
                            ),
                        )
                        .child(line(format!("{place} · {}", status.label).into_any_element())),
                )
                .child(
                    Switch::new(
                        SharedString::from(format!("enable-{}", computer.id)),
                        format!("Enable {}", computer.label),
                        enabled,
                        move |on, _, cx| {
                            let notice = if on {
                                "Environment enabled."
                            } else {
                                "Environment disabled. Saved evidence is retained."
                            };
                            let body = json!({ "id": toggled, "enabled": on });
                            let change = Change::new("computers/enabled", body, notice).method("PATCH");
                            change_application(change.key(action::environment(&toggled)), cx);
                        },
                    )
                    .disabled(waits),
                )
                .child(menu),
        )
        .children(failure.map(|failure| failure.mt(px(10.)).ml(px(40.))))
        .children(received)
}
fn remove(id: &str, window: &mut Window, cx: &mut App) {
    let id = id.to_owned();
    open_confirm(
        "Remove environment?",
        "Saved evidence and this connection will be removed. If the PC is offline, revoke this client's access there as well.",
        "Remove environment",
        true,
        window,
        cx,
        move |answer, _, cx| {
            let failed = answer.clone();
            let notice = "Environment removed. Revoke access on the other PC if it was offline.";
            let change = Change::new("computers/remove", json!({ "id": id }), notice)
                .key(action::environment(&id))
                .on_error(move |error, cx| failed.fail(error, cx))
                .then(move |result, cx| {
                    if result.is_some() {
                        answer.done(cx)
                    }
                });
            change_application(change, cx);
        },
    );
}
fn no_environments(look: &Look) -> impl IntoElement {
    column()
        .items_center()
        .justify_center()
        .min_h(px(254.))
        .px(px(20.))
        .py(px(32.))
        .text_center()
        .child(
            row()
                .justify_center()
                .w(px(38.))
                .h(px(36.))
                .mb(px(48.))
                .rounded(px(10.))
                .border_1()
                .border_color(look.border)
                .child(Glyph::new("chevrons-left-right-ellipsis").size(20.).color(look.foreground)),
        )
        .child(div().font_size(look, 18.).strong().mb(px(4.)).child("No saved remote environments"))
        .child(
            div()
                .text_size(look.font(13.))
                .line_height(gpui::relative(1.6))
                .muted_text(look)
                .child(div().child("Click “Add environment” to pair another"))
                .child(div().child("PC over your local network, Tailscale, or SSH.")),
        )
}

/// `.field-label`: a field below its name.
fn labelled(look: &Look, label: &'static str, field: impl IntoElement) -> Div {
    div().mb(px(14.)).child(name(look, label).mb(px(6.))).child(field)
}
fn name(look: &Look, label: &'static str) -> Div {
    div().font_size(look, 12.).text_color(look.muted_glass).child(label)
}
/// `.connection-form-error`
fn form_error(look: &Look, id: &'static str, error: impl Into<SharedString>) -> impl IntoElement {
    let error = error.into();
    div()
        .id(id)
        .role(Role::Alert)
        .aria_label(error.clone())
        .my(px(12.))
        .px(px(12.))
        .py(px(10.))
        .rounded(px(6.))
        .border_1()
        .border_color(look.destructive.opacity(0.3))
        .bg(look.destructive.opacity(0.05))
        .text_color(look.destructive)
        .font_size(look, 12.)
        .child(error)
}

/// Turns network access on or off, and sets where it listens.
struct Network {
    layer: LayerId,
    /// Empty until one is chosen: the saved address, or else the first there is.
    address: String,
    port: Entity<InputState>,
    choice: FocusHandle,
    /// Why the last change failed.
    error: Option<String>,
}
impl Network {
    /// `address` is offered in place of the saved one.
    fn open(address: Option<String>, window: &mut Window, cx: &mut App) {
        let Some(app) = store(cx).application.clone() else { return };
        layers::open(FADED, window, cx, |layer, window, cx| {
            cx.new(|cx| {
                let port =
                    cx.new(|cx| InputState::new(window, cx).default_value(app.sharing.port.to_string()));
                port.update(cx, |port, cx| port.set_validator(|text, _| digits(text), cx));
                cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
                cx.subscribe(&port, |this: &mut Self, _, event, cx| {
                    if matches!(event, InputEvent::PressEnter { .. }) {
                        this.enable(cx);
                    }
                })
                .detach();
                let choice = cx.focus_handle();
                window.focus(&choice, cx);
                let address = address.unwrap_or(app.sharing.address.clone());
                Self { layer, address, port, choice, error: None }
            })
        });
    }
    fn chosen(&self, app: &ApplicationSnapshot) -> String {
        let saved = [&self.address, &app.sharing.address].into_iter().find(|address| !address.is_empty());
        saved.or(app.network_addresses.first()).cloned().unwrap_or_default()
    }
    /// Arrow keys count the port up and down, as in a number field.
    fn step(&mut self, by: i64, window: &mut Window, cx: &mut Context<Self>) {
        let port = self.port.read(cx).value().parse::<i64>().unwrap_or_default();
        let port = (port + by).clamp(1024, 65535).to_string();
        self.port.update(cx, |state, cx| state.set_value(port, window, cx));
    }
    fn enable(&mut self, cx: &mut Context<Self>) {
        let Some(app) = store(cx).application.clone() else { return };
        let address = self.chosen(&app);
        if address.is_empty() || unavailable(action::SHARING, cx) {
            return;
        }
        let Some(port) =
            self.port.read(cx).value().parse::<u32>().ok().filter(|port| (1024..=65535).contains(port))
        else {
            self.error = Some("Enter a port from 1024 to 65535.".into());
            return cx.notify();
        };
        let body = json!({ "enabled": true, "address": address, "port": port });
        self.send(body, "Network access enabled.", cx);
    }
    fn send(&mut self, body: serde_json::Value, notice: &'static str, cx: &mut Context<Self>) {
        self.error = None;
        let layer = self.layer;
        layers::set_dismissible(layer, false, cx);
        let change = Change::new("sharing", body, notice)
            .method("PATCH")
            .key(action::SHARING)
            .on_error(fail_into(&cx.weak_entity(), |this: &mut Self, error| this.error = Some(error)))
            .then(move |result, cx| {
                layers::set_dismissible(layer, true, cx);
                if result.is_some() {
                    layers::close(layer, cx);
                }
            });
        change_application(change, cx);
        cx.notify();
    }
}
impl Render for Network {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let layer = self.layer;
        let (Some(app), Some(snapshot)) = (store(cx).application.clone(), store(cx).snapshot.clone()) else {
            return div().into_any_element();
        };
        let sharing = &app.sharing;
        let waits = unavailable(action::SHARING, cx);
        let chosen = self.chosen(&app);
        let mut addresses = app.network_addresses.clone();
        if !sharing.address.is_empty() && !addresses.contains(&sharing.address) {
            addresses.push(sharing.address.clone());
        }
        let options = addresses.into_iter().map(|address| {
            let note = if is_tailscale_peer_address(&address) { " · Tailscale" } else { "" };
            let label = format!("{address}{note}");
            (address, label)
        });
        let address = Select::new("sharing-address", "Sharing network address", chosen.clone(), options, {
            let this = cx.weak_entity();
            move |address, _, cx| {
                let _ = this.update(cx, |this, cx| {
                    this.address.clone_from(address);
                    cx.notify();
                });
            }
        });
        let firewall = firewall_name(&snapshot.runtime.platform);
        let saved = sharing.error.clone().filter(|error| !error.is_empty());
        // A failed change is usually also the saved sharing error: say it once.
        let error = self.error.clone().filter(|error| saved.as_ref() != Some(error));
        let save = match (store(cx).is_pending(action::SHARING), sharing.enabled) {
            (true, _) => "Applying…",
            (false, true) => "Save",
            (false, false) => "Enable",
        };
        let body = div()
            .font_size(&look, 13.)
            .child(
                div()
                    .flex()
                    .gap(px(12.))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(name(&look, "Network address").mb(px(14.)))
                            .child(address.w_full().track_focus(&self.choice).disabled(waits)),
                    )
                    .child(
                        labelled(&look, "Port", Field::new(&self.port, "Sharing port").disabled(waits))
                            .flex_none()
                            .w(px(160.))
                            .capture_action(cx.listener(|this, _: &MoveUp, window, cx| {
                                cx.stop_propagation();
                                this.step(1, window, cx);
                            }))
                            .capture_action(cx.listener(|this, _: &MoveDown, window, cx| {
                                cx.stop_propagation();
                                this.step(-1, window, cx);
                            })),
                    ),
            )
            .child(div().small(&look).text_color(look.muted_glass).child(format!(
                "Allow the chosen port for trusted LAN or tailnet peers in {firewall}. A pairing link is still required."
            )))
            .when(chosen.is_empty(), |this| {
                let text =
                    "No LAN or Tailscale IPv4 address was detected. Connect to your network and refresh.";
                this.child(form_error(&look, "no-address", text))
            })
            .children(saved.map(|error| form_error(&look, "sharing-error", error)))
            .children(error.map(|error| form_error(&look, "network-error", error)))
            .child(
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .when(sharing.enabled || !sharing.clients.is_empty(), |this| {
                        this.child(
                            Button::new("disable")
                                .danger()
                                .label("Disable network access")
                                .disabled(waits)
                                .on_press(cx.listener(|this, _, _, cx| {
                                    let notice = "Network access disabled. Pairing records are retained.";
                                    this.send(json!({ "enabled": false }), notice, cx);
                                })),
                        )
                    })
                    .child(
                        Button::new("cancel")
                            .label("Cancel")
                            .disabled(waits)
                            .on_click(move |_, cx| layers::close(layer, cx)),
                    )
                    .child(
                        Button::new("save")
                            .primary()
                            .label(save)
                            .disabled(waits || chosen.is_empty())
                            .on_press(cx.listener(|this, _, _, cx| this.enable(cx))),
                    ),
            );
        let title = if sharing.enabled { "Configure network access" } else { "Enable network access?" };
        DialogFrame::new(layer, title, body)
            .description("Let paired devices read this PC's evidence and request scans of its selected sources. Paired PCs you allow can also start verified updates.")
            .into_any_element()
    }
}

/// Asks for a pairing link and shows it, unless the section has gone by then.
fn invite(section: WeakEntity<Section>, window: &mut Window, cx: &mut App) {
    let window = window.window_handle();
    new_link()
        .then(move |link, cx| {
            let Some(link) = link.filter(|_| section.upgrade().is_some()) else { return };
            cx.defer(move |cx| {
                // The window may have closed meanwhile.
                let _ = window.update(cx, |_, window, cx| PairDevice::open(&link, window, cx));
            });
        })
        .send(cx);
}
fn new_link() -> Change<Invitation> {
    Change::new("/api/application/invitation", json!({}), "Pairing link created.").key(action::INVITATION)
}

/// A single-use pairing link, with the time it has left.
struct PairDevice {
    layer: LayerId,
    pairing: PairingInvitation,
    expires_at: i64,
    link: Entity<InputState>,
    host: Entity<InputState>,
    code: Entity<InputState>,
    copied: bool,
    /// Why the last link could not be made.
    error: Option<String>,
}
impl PairDevice {
    fn open(link: &Invitation, window: &mut Window, cx: &mut App) {
        let (pairing, expires_at) = match read(link) {
            Ok(read) => read,
            Err(error) => return crate::toast::report_error(error, cx),
        };
        layers::open(FADED, window, cx, |layer, window, cx| {
            cx.new(|cx| {
                let mut field = |value: &str, masked: bool, cx: &mut Context<Self>| {
                    let field = cx
                        .new(|cx| InputState::new(window, cx).masked(masked).default_value(value.to_owned()));
                    // Ready to copy by hand.
                    cx.subscribe_in(&field, window, |_, field, event, window, cx| {
                        if matches!(event, InputEvent::Focus) {
                            field.update(cx, |field, cx| field.select_all(window, cx));
                        }
                    })
                    .detach();
                    field
                };
                let link = field(&pairing.url, false, cx);
                let host = field(&pairing.host, false, cx);
                let code = field(&pairing.pairing_code, true, cx);
                link.update(cx, |link, cx| link.focus(window, cx));
                cx.observe(&store_entity(cx), move |_, _, cx| {
                    if store(cx).application.as_ref().is_some_and(|app| !app.sharing.enabled) {
                        layers::close(layer, cx);
                    }
                    cx.notify();
                })
                .detach();
                cx.spawn(async move |this, cx| {
                    loop {
                        cx.background_executor().timer(Duration::from_secs(1)).await;
                        if this.update(cx, |_, cx| cx.notify()).is_err() {
                            break;
                        }
                    }
                })
                .detach();
                Self { layer, pairing, expires_at, link, host, code, copied: false, error: None }
            })
        });
    }
    fn renew(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.error = None;
        let (layer, this, window) = (self.layer, cx.weak_entity(), window.window_handle());
        layers::set_dismissible(layer, false, cx);
        new_link()
            .on_error(fail_into(&this, |this, error| this.error = Some(error)))
            .then(move |link, cx| {
                layers::set_dismissible(layer, true, cx);
                let Some(link) = link else { return };
                cx.defer(move |cx| {
                    let _ = window
                        .update(cx, |_, window, cx| this.update(cx, |this, cx| this.show(&link, window, cx)));
                });
            })
            .send(cx);
        cx.notify();
    }
    fn show(&mut self, link: &Invitation, window: &mut Window, cx: &mut Context<Self>) {
        match read(link) {
            Ok((pairing, expires_at)) => {
                for (field, value) in [
                    (&self.link, &pairing.url),
                    (&self.host, &pairing.host),
                    (&self.code, &pairing.pairing_code),
                ] {
                    field.update(cx, |field, cx| field.set_value(value.clone(), window, cx));
                }
                (self.pairing, self.expires_at, self.copied) = (pairing, expires_at, false);
            }
            Err(error) => self.error = Some(error),
        }
        cx.notify();
    }
    fn copy(&mut self, text: String, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(text));
        self.copied = true;
        cx.notify();
    }
}
fn read(link: &Invitation) -> Result<(PairingInvitation, i64), String> {
    Ok((parse_pairing_invitation(&link.invitation)?, time_ms(&link.expires_at).unwrap_or_default()))
}
impl Render for PairDevice {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let left = (self.expires_at - now_ms()).max(0) as u64;
        let left = left.div_ceil(1000);
        let expired = left == 0;
        let muted = |text: String| dialog_text(&look, text).text_color(look.muted_glass);
        let validity = if expired {
            "This link has expired. Create a new link.".into()
        } else {
            format!("Expires in {}:{:02}. Single use.", left / 60, left % 60)
        };
        let (url, code) = (self.pairing.url.clone(), self.pairing.pairing_code.clone());
        let copy_code = Button::new("copy-code")
            .label("Copy pairing code")
            .disabled(expired)
            .on_press(cx.listener(move |this, _, _, cx| this.copy(code.clone(), cx)));
        let manual = column()
            .items_start()
            .mt(px(12.))
            // The space below belongs to the closed line only.
            .mb(px(-12.))
            .child(labelled(&look, "Host", Field::new(&self.host, "Host").readonly()).w_full())
            .child(
                labelled(&look, "Pairing code", Field::new(&self.code, "Pairing code").readonly()).w_full(),
            )
            .child(copy_code);
        let body =
            div()
                .font_size(&look, 13.)
                .child(labelled(&look, "Pairing link", Field::new(&self.link, "Pairing link").readonly()))
                .child(
                    row()
                        .gap(px(8.))
                        .child(
                            Button::new("copy-link")
                                .icon("copy")
                                .label("Copy link")
                                .disabled(expired)
                                .on_press(cx.listener(move |this, _, _, cx| this.copy(url.clone(), cx))),
                        )
                        .child(
                            Button::new("new-link")
                                .ghost()
                                .label("Create new link")
                                .disabled(expired || unavailable(action::INVITATION, cx))
                                .on_press(cx.listener(|this, _, window, cx| this.renew(window, cx))),
                        ),
                )
                .children(self.error.clone().map(|error| form_error(&look, "invite-error", error)))
                // It changes every second, so only the expiry is announced.
                .child(muted(validity).id("validity").when(expired, |this| {
                    this.role(Role::Status).aria_label("The pairing link has expired.")
                }))
                .child(
                    Details::new(
                        "pairing-manual",
                        "Enter host and code separately",
                        "Enter host and code separately",
                        move |_, _| manual.into_any_element(),
                    )
                    .mt(px(16.))
                    .pt(px(12.))
                    .pb(px(12.))
                    .border_t_1()
                    .border_color(look.border)
                    .font_size(&look, 12.)
                    .text_color(look.muted_glass),
                )
                .when(self.copied, |this| {
                    this.child(muted("Copied.".into()).id("copied").role(Role::Status).aria_label("Copied."))
                });
        DialogFrame::new(self.layer, "Pair another device", body).description(
            "Paste this link into Add Environment on the other PC. It grants evidence reads and selected-source scans.",
        )
    }
}

fn digits(text: &str) -> bool {
    text.len() <= 5 && text.bytes().all(|byte| byte.is_ascii_digit())
}
/// The SSH target the form names. The host may carry a user and a port, as `user@host:port`.
fn ssh_target(host: &str, username: &str, port: &str) -> Option<SshTarget> {
    let named = |text: &str, first: fn(u8) -> bool, longest: usize| {
        let rest = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-');
        (1..=longest).contains(&text.len()) && first(text.as_bytes()[0]) && text.bytes().all(rest)
    };
    let user_start = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
    let host = host.trim();
    let (typed_user, host) = host.split_once('@').map_or((None, host), |(user, host)| (Some(user), host));
    let (host, typed_port) = host.split_once(':').map_or((host, None), |(host, port)| (host, Some(port)));
    let (username, port) = (username.trim(), port.trim());
    // Both must be right where they are written, even when the field below replaces them.
    let user_given = typed_user.is_none_or(|user| named(user, user_start, usize::MAX));
    let port_given =
        typed_port.is_none_or(|port| !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()));
    let username = if username.is_empty() { typed_user } else { Some(username) };
    let port = if port.is_empty() { typed_port } else { Some(port) };
    let number = port.map(|port| port.parse().ok().filter(|port| (1..=65535).contains(port)));
    let valid = user_given
        && port_given
        && named(host, |byte| byte.is_ascii_alphanumeric(), 253)
        && username.is_none_or(|user| named(user, user_start, 100))
        && number != Some(None);
    valid.then(|| SshTarget { host: host.into(), username: username.map(Into::into), port: number.flatten() })
}

/// Pairs with another PC, by its link alone or through SSH first.
struct AddEnvironment {
    layer: LayerId,
    ssh: bool,
    host: Entity<InputState>,
    code: Entity<InputState>,
    ssh_host: Entity<InputState>,
    username: Entity<InputState>,
    port: Entity<InputState>,
    /// The SSH step is done: its pairing link is next.
    target: Option<SshTarget>,
    /// The hosts this PC's SSH configuration names.
    saved: Option<SshHostList>,
    /// The saved hosts are listed below the field, perhaps with one of them marked.
    listed: bool,
    marked: Option<usize>,
    error: Option<String>,
    pending: bool,
}
impl AddEnvironment {
    fn open(window: &mut Window, cx: &mut App) {
        let place = Place::Faded { width: 768., radius: 16. };
        layers::open(place, window, cx, |layer, window, cx| cx.new(|cx| Self::new(layer, window, cx)));
    }
    fn new(layer: LayerId, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut field = |placeholder: &'static str, longest: usize, cx: &mut Context<Self>| {
            let field = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
            field.update(cx, |field, cx| field.set_validator(move |text, _| text.len() <= longest, cx));
            cx.subscribe_in(&field, window, |this: &mut Self, _, event, window, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    match this.marked.filter(|_| this.listed) {
                        Some(index) => this.pick(index, window, cx),
                        None => this.submit(window, cx),
                    }
                }
            })
            .detach();
            field
        };
        let host = field("100.100.10.20:4389", 4096, cx);
        let code = field("PAIRCODE", 2048, cx);
        let ssh_host = field("Search hosts or type devbox", 4096, cx);
        let username = field("root", 4096, cx);
        let port = field("22", 5, cx);
        code.update(cx, |code, cx| code.set_masked(true, window, cx));
        cx.subscribe_in(&host, window, |this, host, event, window, cx| {
            if !matches!(event, InputEvent::Change) {
                return;
            }
            this.error = None;
            // A whole pairing link fills both fields.
            if let Ok(parsed) = parse_pairing_invitation(&host.read(cx).value()) {
                host.update(cx, |host, cx| host.set_value(parsed.host, window, cx));
                this.code.update(cx, |code, cx| code.set_value(parsed.pairing_code, window, cx));
            }
            cx.notify();
        })
        .detach();
        cx.subscribe(&code, |this, _, event, cx| {
            if matches!(event, InputEvent::Change) {
                this.error = None;
                cx.notify();
            }
        })
        .detach();
        cx.subscribe_in(&ssh_host, window, |this, field, event, window, cx| {
            match event {
                InputEvent::Change => (this.listed, this.marked) = (true, None),
                // Not when another window took the focus.
                InputEvent::Blur if !field.focus_handle(cx).is_focused(window) => this.listed = false,
                _ => return,
            }
            cx.notify();
        })
        .detach();
        cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
        host.update(cx, |host, cx| host.focus(window, cx));
        Self {
            layer,
            ssh: false,
            host,
            code,
            ssh_host,
            username,
            port,
            target: None,
            saved: None,
            listed: false,
            marked: None,
            error: None,
            pending: false,
        }
    }
    fn choose(&mut self, ssh: bool, cx: &mut Context<Self>) {
        let read = ssh && !self.ssh;
        (self.ssh, self.error) = (ssh, None);
        if read {
            let form = cx.weak_entity();
            let done = move |result: Reply<SshHostList>, cx: &mut App| {
                // The form may have closed, or gone back to a plain link.
                let _ = form.update(cx, |this, cx| {
                    match result {
                        Ok(saved) => this.saved = Some(saved),
                        Err(error) if this.ssh => this.error = Some(error.message),
                        Err(_) => {}
                    }
                    cx.notify();
                });
            };
            store_entity(cx).update(cx, |store, cx| {
                store.request("GET", "/api/application/ssh-hosts", None, Duration::from_secs(10), done, cx);
            });
        }
        cx.notify();
    }
    /// The saved hosts that hold what is typed.
    fn hosts(&self, cx: &App) -> Vec<SshTarget> {
        let typed = self.ssh_host.read(cx).value().trim().to_lowercase();
        let saved = self.saved.iter().flat_map(|list| &list.hosts);
        saved.filter(|item| item.host.to_lowercase().contains(&typed)).cloned().collect()
    }
    /// Marks the next or previous host. One step past either end is the field itself.
    fn step(&mut self, down: bool, cx: &mut Context<Self>) {
        let count = self.hosts(cx).len();
        self.marked = match (self.listed, self.marked, down) {
            (false, ..) => None,
            (_, None, true) => (count > 0).then_some(0),
            (_, None, false) => count.checked_sub(1),
            (_, Some(index), true) => Some(index + 1).filter(|index| *index < count),
            (_, Some(index), false) => index.checked_sub(1),
        };
        self.listed = true;
        cx.notify();
    }
    fn pick(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(item) = self.hosts(cx).into_iter().nth(index) else { return };
        let port = item.port.map(|port| port.to_string()).unwrap_or_default();
        let values = [
            (&self.ssh_host, item.host),
            (&self.username, item.username.unwrap_or_default()),
            (&self.port, port),
        ];
        for (field, value) in values {
            field.update(cx, |field, cx| field.set_value(value, window, cx));
        }
        // Setting the field lists its matches again.
        cx.defer_in(window, |this, _, cx| {
            (this.listed, this.marked) = (false, None);
            cx.notify();
        });
    }
    fn ready(&self, cx: &App) -> bool {
        let no_ssh = self.ssh && self.saved.as_ref().is_some_and(|list| !list.available);
        !self.pending && !no_ssh && store(cx).connected()
    }
    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.ready(cx) {
            return;
        }
        cx.notify();
        self.error = None;
        let text = |field: &Entity<InputState>| field.read(cx).value();
        if self.ssh && self.target.is_none() {
            self.target = ssh_target(&text(&self.ssh_host), &text(&self.username), &text(&self.port));
            match self.target {
                // The field that had focus is gone.
                Some(_) => self.host.update(cx, |host, cx| host.focus(window, cx)),
                None => {
                    self.error = Some("Enter a valid SSH host, username, and port from 1 to 65535.".into());
                }
            }
            return;
        }
        let invitation = match remote_pairing_fields(&text(&self.host), &text(&self.code)) {
            Ok(invitation) => invitation,
            Err(error) => return self.error = Some(error),
        };
        self.pending = true;
        let (layer, this) = (self.layer, cx.weak_entity());
        layers::set_dismissible(layer, false, cx);
        let done = move |result: Result<(), String>, cx: &mut App| match result {
            Ok(()) => layers::close(layer, cx),
            Err(error) => {
                layers::set_dismissible(layer, true, cx);
                fail_into(&this, |this, error| (this.pending, this.error) = (false, Some(error)))(error, cx);
            }
        };
        let target = self.target.clone().filter(|_| self.ssh);
        store_entity(cx).update(cx, |store, cx| store.connect_computer(invitation, target, done, cx));
    }

    fn mode(
        &self,
        look: &Look,
        ssh: bool,
        icon: &'static str,
        title: &'static str,
        about: &'static str,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        let selected = self.ssh == ssh;
        let hover = look.accent;
        let primary = look.primary;
        let mark = if selected { primary } else { look.muted_glass };
        div()
            .id(title)
            .role(Role::Button)
            .aria_label(format!("{title}: {about}"))
            .aria_selected(selected)
            .flex_1()
            .min_w_0()
            .min_h(px(96.))
            .flex()
            .items_start()
            .gap(px(12.))
            .p(px(16.))
            .rounded(px(9.))
            .border_1()
            .border_color(if selected { primary.opacity(0.5) } else { look.border })
            .map(|this| match (selected, self.pending) {
                (true, _) => this.bg(mix(primary, 0.05, look.background)).steady_hover(),
                (false, true) => this.steady_hover(),
                (false, false) => this.hover(move |style| style.bg(hover)),
            })
            .when(self.pending, |this| this.opacity(0.6))
            .when(!self.pending, |this| {
                this.focusable()
                    .tab_index(0)
                    .cursor_pointer()
                    .focus_visible(|style| style.ring(look))
                    .on_click(cx.listener(move |this, _, _, cx| this.choose(ssh, cx)))
            })
            .child(
                row()
                    .flex_none()
                    .justify_center()
                    .size(px(32.))
                    .rounded(px(6.))
                    .border_1()
                    .border_color(if selected { primary.opacity(0.3) } else { look.border })
                    .when(selected, |this| this.bg(primary.opacity(0.1)))
                    .child(Glyph::new(icon).size(16.).color(mark)),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(div().font_size(look, 13.).strong().mb(px(5.)).child(title))
                    .child(div().font_size(look, 12.).text_color(look.muted_glass).child(about)),
            )
            .into_any_element()
    }

    /// The saved hosts, below the field they fill.
    fn list(&self, look: &Look, cx: &mut Context<Self>) -> impl IntoElement {
        let hosts = self.hosts(cx);
        let empty = hosts.is_empty();
        let hover = look.accent;
        let items = hosts.into_iter().enumerate().map(|(index, item)| {
            let user = item.username.as_ref().map(|user| format!("{user}@")).unwrap_or_default();
            let port = item.port.map(|port| format!(":{port}")).unwrap_or_default();
            row()
                .id(("ssh-host", index))
                .role(Role::ListBoxOption)
                .aria_label(item.host.clone())
                .aria_selected(self.marked == Some(index))
                .justify_between()
                .gap(px(14.))
                .min_h(px(32.))
                .px(px(10.))
                .py(px(6.))
                .rounded(px(5.))
                .cursor_pointer()
                .hover(move |style| style.bg(hover))
                .when(self.marked == Some(index), |this| this.bg(hover))
                .child(div().strong().child(item.host.clone()))
                .child(div().text_color(look.muted_glass).child(format!("{user}{}{port}", item.host)))
                // Before the click takes focus from the field, which closes the list.
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _, window, cx| {
                        cx.stop_propagation();
                        window.prevent_default();
                        this.pick(index, window, cx);
                    }),
                )
        });
        div()
            .id("ssh-hosts")
            .role(Role::ListBox)
            .aria_label("Saved SSH hosts")
            .occlude()
            .absolute()
            .top(px(36.))
            .left_0()
            .w_full()
            .max_h(px(240.))
            .overflow_y_scroll()
            .p(px(4.))
            .rounded(px(9.))
            .border_1()
            .border_color(look.border)
            .bg(look.card)
            .shadow_lg()
            .css_blur()
            .font_size(look, 12.)
            .children(items)
            .when(empty, |this| {
                let text = "No matching saved hosts. You can type a hostname.";
                this.child(div().p(px(10.)).font_size(look, 13.).child(text))
            })
    }

    fn ssh_step(&self, look: &Look, cx: &mut Context<Self>) -> Div {
        let list = self.listed.then(|| deferred(self.list(look, cx)).with_priority(1));
        let host = div()
            .relative()
            .capture_action(cx.listener(|this, _: &MoveDown, _, cx| {
                cx.stop_propagation();
                this.step(true, cx);
            }))
            .capture_action(cx.listener(|this, _: &MoveUp, _, cx| {
                cx.stop_propagation();
                this.step(false, cx);
            }))
            .capture_action(cx.listener(|this, _: &Escape, _, cx| {
                if this.listed {
                    cx.stop_propagation();
                    this.listed = false;
                    cx.notify();
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|this, _, _, cx| {
                    this.listed = !this.pending;
                    cx.notify();
                }),
            )
            .child(Field::new(&self.ssh_host, "SSH host or alias").disabled(self.pending))
            .children(list);
        let error = self.saved.as_ref().and_then(|list| list.error.clone());
        column()
            .gap(px(14.))
            .child(div().child(name(look, "SSH host or alias").mb(px(14.))).child(host))
            .child(
                div()
                    .flex()
                    .gap(px(12.))
                    .child(
                        labelled(
                            look,
                            "Username",
                            Field::new(&self.username, "Username").disabled(self.pending),
                        )
                        .flex_1()
                        .min_w_0(),
                    )
                    .child(
                        labelled(look, "Port", Field::new(&self.port, "Port").disabled(self.pending))
                            .flex_none()
                            .w(px(112.)),
                    ),
            )
            .children(error.filter(|error| !error.is_empty()).map(|error| {
                div()
                    .id("ssh-hosts-error")
                    .role(Role::Status)
                    .aria_label(error.clone())
                    .small(look)
                    .text_color(look.muted_glass)
                    .child(error)
            }))
    }
    fn link_step(&self, look: &Look, cx: &mut Context<Self>) -> Div {
        let target = self.target.as_ref().filter(|_| self.ssh);
        let small = |text: SharedString| div().small(look).text_color(look.muted_glass).child(text);
        column()
            .gap(px(14.))
            .children(target.map(|target| {
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(
                        Button::new("ssh-details")
                            .ghost()
                            .icon("arrow-left")
                            .label("SSH details")
                            .disabled(self.pending)
                            .on_press(cx.listener(|this, _, window, cx| {
                                this.target = None;
                                this.ssh_host.update(cx, |host, cx| host.focus(window, cx));
                                cx.notify();
                            })),
                    )
                    .child(small(
                        format!("{} · Verify the running monitor with its pairing link.", target.host).into(),
                    ))
            }))
            .child(
                div()
                    .flex()
                    .gap(px(12.))
                    .child(
                        labelled(look, "Host", Field::new(&self.host, "Host").disabled(self.pending))
                            .flex_1()
                            .min_w_0(),
                    )
                    .child(
                        labelled(
                            look,
                            "Pairing code",
                            Field::new(&self.code, "Pairing code").disabled(self.pending),
                        )
                        .flex_none()
                        .w(px(160.)),
                    ),
            )
            .child(small("Paste a full pairing URL into Host to fill both fields automatically.".into()))
    }
}
impl Render for AddEnvironment {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let remote = self.mode(
            &look,
            false,
            "chevrons-left-right-ellipsis",
            "Remote link",
            "Enter a backend host and pairing code.",
            cx,
        );
        let ssh = self.mode(
            &look,
            true,
            "terminal",
            "SSH",
            "Use local SSH config, agent, and tunnels for the backend.",
            cx,
        );
        let step = if self.ssh && self.target.is_none() {
            self.ssh_step(&look, cx)
        } else {
            self.link_step(&look, cx)
        };
        let body = div()
            .font_size(&look, 13.)
            .child(div().flex().gap(px(12.)).mb(px(20.)).child(remote).child(ssh))
            .child(step)
            .children(self.error.clone().map(|error| form_error(&look, "environment-error", error)))
            .child(
                // Padding, for the space above it adds to the message's own.
                div().pt(px(16.)).child(
                    Button::new("submit")
                        .icon(if self.pending { "refresh-cw" } else { "plus" })
                        .spin(self.pending)
                        .label(if self.pending { "Adding…" } else { "Add environment" })
                        .w_full()
                        .disabled(!self.ready(cx))
                        .on_press(cx.listener(|this, _, window, cx| this.submit(window, cx))),
                ),
            );
        div().flex().flex_col().min_h_0().max_h(window.viewport_size().height * 0.8).child(
            DialogFrame::new(self.layer, "Add Environment", body)
                .description("Pair another environment to this client.")
                .roomy(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::ssh_target;

    #[test]
    fn ssh_targets_take_a_user_and_port_from_either_place() {
        let read = |host, user, port| {
            ssh_target(host, user, port).map(|target| (target.host, target.username, target.port))
        };
        assert_eq!(read(" devbox ", "", ""), Some(("devbox".into(), None, None)));
        assert_eq!(read("me@devbox:2222", "", ""), Some(("devbox".into(), Some("me".into()), Some(2222))));
        assert_eq!(
            read("me@devbox:2222", "root", "22"),
            Some(("devbox".into(), Some("root".into()), Some(22)))
        );
        for host in ["", "-oProxyCommand=x", "a b", "me@", "@devbox", "devbox:", "devbox:x", "a@b@c", "::1"] {
            assert_eq!(read(host, "", ""), None, "{host}");
        }
        assert_eq!(read("devbox", "-l", ""), None);
        assert_eq!(read("devbox", "", "0"), None);
        assert_eq!(read("devbox:70000", "", ""), None);
    }
}
