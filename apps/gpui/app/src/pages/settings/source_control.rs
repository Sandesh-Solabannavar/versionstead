//! "Source control": the accounts repositories are read with, and Git on this computer.

use std::collections::HashSet;

use gpui::{
    AnyElement, AppContext, Context, Div, Entity, InteractiveElement, IntoElement, ParentElement, Render,
    Role, SharedString, StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder, relative,
};
use gpui_component::input::{InputEvent, InputState};
use serde_json::{Value, json};
use versionstead_core::{
    model::{ApplicationSnapshot, MonitoringSnapshot, ProviderConnection, ProviderKind},
    settings::SettingsPath,
    sources::{
        ProviderStatus, credential_storage_location, credential_storage_message, provider_presentation,
    },
    text::{Tone, redacted_placeholder},
};

use super::{
    controls::{SettingGroup, setting_description, setting_name},
    save_preference, unavailable,
};
use crate::{
    layers::{self, LayerId},
    nav::{self, Route},
    pages::add_project,
    store::{Change, action, change_application, store, store_entity},
    theme::look,
    ui::{
        Button, DialogFrame, Field, Glyph, Look, LookExt, Switch, TextLink, badge, brand, confirm,
        evidence_badge, fail_into, inline, px, row, tooltip,
    },
};

const fn name(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::Github => "GitHub",
        ProviderKind::Gitlab => "GitLab",
    }
}

pub struct Section {
    /// The rows whose details are open.
    expanded: HashSet<&'static str>,
    /// The accounts shown in clear.
    revealed: HashSet<String>,
}
impl Section {
    pub fn new(_: &Route, _: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
        Self { expanded: HashSet::new(), revealed: HashSet::new() }
    }

    /// `SourceControlRow`: what an integration is and does, with its details below it.
    fn row(
        &self,
        look: &Look,
        integration: Integration,
        details: impl FnOnce(&Look, &mut Context<Self>) -> Div,
        cx: &mut Context<Self>,
    ) -> Div {
        let Integration { name, icon, status, version, badge: note, description, control } = integration;
        let expanded = self.expanded.contains(name);
        let dot = match status {
            ProviderStatus::Available => look.success,
            ProviderStatus::Attention => look.warning,
            ProviderStatus::Inactive => look.muted_foreground.opacity(0.5),
        };
        let mark = row()
            .relative()
            .flex_none()
            .justify_center()
            .size(px(20.))
            .child(if icon == "github" {
                // Its mark has no colour of its own.
                Glyph::new("brand/github.svg").size(18.).color(look.foreground).into_any_element()
            } else {
                brand(icon, 18.).into_any_element()
            })
            .child(div().absolute().top(px(-4.)).left(px(-4.)).size(px(12.)).rounded_full().bg(look.card))
            .child(div().absolute().top(px(-2.)).left(px(-2.)).size(px(8.)).rounded_full().bg(dot));
        let tone = if status == ProviderStatus::Attention { Tone::Warning } else { Tone::Neutral };
        let hover = look.accent;
        let summary = row()
            .id(SharedString::from(format!("source-{name}")))
            .justify_between()
            .gap(px(16.))
            .px(px(16.))
            .py(px(13.))
            .hover(move |style| style.bg(hover))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(setting_name(
                        look,
                        name.into(),
                        Some(mark.into_any_element()),
                        version.map(Into::into),
                        note.map(|note| badge(look, tone, note).into_any_element()),
                    ))
                    .child(setting_description(look, description)),
            )
            .child(
                row()
                    .flex_none()
                    .gap(px(8.))
                    .child(
                        Button::new(SharedString::from(format!("toggle-{name}")))
                            .ghost()
                            .w(px(32.))
                            .px(px(0.))
                            .content(Glyph::new("chevron-down").turned(if expanded { 0.5 } else { 0. }))
                            .aria_label(format!("Toggle {name} details"))
                            .expanded(expanded)
                            .on_press(cx.listener(move |this, _, _, cx| {
                                if !this.expanded.remove(name) {
                                    this.expanded.insert(name);
                                }
                                cx.notify();
                            })),
                    )
                    .child(control),
            );
        div().child(summary).when(expanded, |this| {
            this.child(details(look, cx).px(px(16.)).pt(px(4.)).pb(px(16.)).font_size(look, 12.))
        })
    }

    /// The account a provider is signed in with, hidden until it is asked for.
    fn account(
        &self,
        look: &Look,
        kind: ProviderKind,
        account: &str,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let revealed = self.revealed.contains(account);
        let text = if revealed { account.to_owned() } else { redacted_placeholder(account) };
        let owner = account.to_owned();
        div()
            .id(SharedString::from(format!("account-{}", kind.as_str())))
            .role(Role::Button)
            .aria_label(format!("Toggle {} account visibility", name(kind)))
            .aria_selected(revealed)
            .relative()
            .min_w_0()
            .rounded(px(4.))
            .focusable()
            .tab_index(0)
            .cursor_pointer()
            .focus_visible(|style| style.ring(look))
            .tooltip(tooltip(if revealed { "Click to hide account" } else { "Click to reveal account" }))
            .font_family(look.mono)
            .text_size(look.font(12.))
            .line_height(relative(1.5))
            .map(|this| if revealed { this.child(text) } else { this.child(blurred(look, text)) })
            .on_click(cx.listener(move |this, _, _, cx| {
                if !this.revealed.remove(&owner) {
                    this.revealed.insert(owner.clone());
                }
                cx.notify();
            }))
    }

    fn provider(
        &self,
        look: &Look,
        provider: &ProviderConnection,
        snapshot: &MonitoringSnapshot,
        application: &ApplicationSnapshot,
        cx: &mut Context<Self>,
    ) -> Div {
        let kind = provider.kind;
        let title = name(kind);
        let tool = match kind {
            ProviderKind::Github => &application.tools.github,
            ProviderKind::Gitlab => &application.tools.gitlab,
        };
        let shown = provider_presentation(provider, tool);
        let connected = provider.account.as_ref().is_some_and(|account| !account.is_empty());
        let failed = provider.error.as_ref().is_some_and(|error| !error.is_empty());
        let waits = unavailable(&action::provider(kind), cx);
        let storage = application.credential_storage_available;
        let description = match &shown.account {
            Some(account) => {
                let parts = [
                    div().child("Authenticated as ").into_any_element(),
                    self.account(look, kind, account, cx).into_any_element(),
                ];
                // A word at a time, so the line wraps as text does.
                inline(parts.into_iter().chain(words(&shown.description))).into_any_element()
            }
            None => div()
                .id(SharedString::from(format!("status-{title}")))
                .when(failed, |this| this.role(Role::Alert))
                .child(shown.description)
                .into_any_element(),
        };
        let signed_in = tool.available && tool.signed_in == Some(true);
        let toggle = Switch::new(
            SharedString::from(format!("enable-{title}")),
            format!("Enable {title} repository scans"),
            connected && provider.enabled,
            move |on, window, cx| {
                if !connected {
                    // The CLI's sign-in is all that is needed; Connect in the details takes a token instead.
                    if signed_in {
                        let notice = format!("{title} connected from your signed-in CLI.");
                        let body = json!({ "kind": kind, "useCli": true });
                        let change = Change::new("providers/connect", body, notice);
                        return change_application(change.key(action::provider(kind)), cx);
                    }
                    return connect(kind, window, cx);
                }
                let notice = format!("{title} scans {}.", if on { "enabled" } else { "paused" });
                let change = Change::new("providers", json!({ "kind": kind, "enabled": on }), notice);
                change_application(change.method("PATCH").key(action::provider(kind)), cx);
            },
        )
        .disabled(waits || (!connected && !storage));
        let selected: Vec<(String, String, String, _)> = snapshot
            .projects
            .iter()
            .filter_map(|project| {
                let repository = project.repository.as_ref().filter(|item| item.provider == kind)?;
                Some((
                    project.id.clone(),
                    project.name.clone(),
                    repository.reference.clone(),
                    project.evidence.status,
                ))
            })
            .collect();
        let note = credential_storage_message(application).map(str::to_owned);
        let (enabled, online) = (provider.enabled, store(cx).connected());
        let integration = Integration {
            name: title,
            icon: kind.as_str(),
            status: shown.status,
            version: tool.version.clone(),
            badge: shown.badge,
            description,
            control: toggle.into_any_element(),
        };
        self.row(
            look,
            integration,
            move |look, _| {
                let count = selected.len();
                let intro = if connected {
                    "Choose the repositories and branches to monitor. Automatic scans follow your Scanning settings."
                } else {
                    "Connect your account, then choose the repositories to monitor. Account access alone never starts a scan."
                };
                let repositories = selected.into_iter().map(|(id, project, reference, status)| {
                    row()
                        .gap(px(12.))
                        .py(px(8.))
                        .border_b_1()
                        .border_color(look.border)
                        .child(div().flex_1().min_w_0().flex().child(TextLink::new(
                            SharedString::from(format!("repository-{id}")),
                            project,
                            |_, cx| nav::go(Route::PROJECTS, cx),
                        )))
                        .child(div().flex_none().font_family(look.mono).child(reference))
                        .child(evidence_badge(look, status))
                });
                let button = |id: &str, label: String| {
                    Button::new(SharedString::from(format!("{id}-{title}"))).small().label(label)
                };
                let reconnect = if connected { "Reconnect".into() } else { format!("Connect {title}") };
                div()
                    .child(
                        row()
                            .justify_between()
                            .gap(px(12.))
                            .child(heading("Selected repositories"))
                            .child(
                                div().small(look).muted_text(look).child(format!("{count} selected")),
                            ),
                    )
                    .child(div().mt(px(8.)).muted_text(look).child(intro))
                    .when(count > 0, |this| this.child(div().mt(px(12.)).children(repositories)))
                    .children(note.map(|note| {
                        div()
                            .id("storage-note")
                            .role(Role::Status)
                            .mt(px(12.))
                            .muted_text(look)
                            .child(note)
                    }))
                    .child(
                        row()
                            .flex_wrap()
                            .gap(px(8.))
                            .mt(px(14.))
                            .child(
                                button("connect", reconnect)
                                    .disabled(waits || !storage)
                                    .on_click(move |window, cx| connect(kind, window, cx)),
                            )
                            .when(connected, |this| {
                                this.child(
                                    button("select", "Select repositories".into())
                                        .disabled(!online || !enabled)
                                        .on_click(move |window, cx| add_project::open_source(kind, window, cx)),
                                )
                                .child(
                                    button("disconnect", "Disconnect".into())
                                        .ghost()
                                        .disabled(waits)
                                        .on_click(move |window, cx| disconnect(kind, window, cx)),
                                )
                            }),
                    )
            },
            cx,
        )
    }

    fn git(&self, look: &Look, application: &ApplicationSnapshot, cx: &mut Context<Self>) -> Div {
        let git = &application.tools.git;
        let enabled = application.preferences.git_enabled;
        let field = "gitEnabled";
        let control =
            Switch::new("enable-git", "Enable Git context", git.available && enabled, move |on, _, cx| {
                save_preference(field, on, "Git context preference saved.", cx);
            })
            .disabled(unavailable(&action::preference(field), cx) || !git.available);
        let integration = Integration {
            name: "Git",
            icon: "git",
            status: if git.available { ProviderStatus::Available } else { ProviderStatus::Attention },
            version: git.version.clone(),
            badge: match (git.available, enabled) {
                (false, _) => Some("Not installed"),
                (true, false) => Some("Disabled"),
                (true, true) => None,
            },
            description: if git.available {
                "Available"
            } else {
                "Not available on this PC. Install Git to include local repository context."
            }
            .into_any_element(),
            control: control.into_any_element(),
        };
        self.row(
            look,
            integration,
            |look, _| {
                div()
                    .child(heading("Local repository context"))
                    .child(div().mt(px(8.)).mb(px(12.)).muted_text(look).child(
                        "Include the branch, commit, and tracked working-tree status when scanning selected folders. Versionstead reads Git metadata without pulling, merging, or changing your files.",
                    ))
                    .child(div().flex().child(TextLink::new("git-projects", "View selected projects", |_, cx| {
                        nav::go(Route::PROJECTS, cx);
                    })))
            },
            cx,
        )
    }
}

/// What a row says about Git or a hosting service.
struct Integration {
    name: &'static str,
    icon: &'static str,
    status: ProviderStatus,
    version: Option<String>,
    badge: Option<&'static str>,
    description: AnyElement,
    control: AnyElement,
}
fn heading(text: &'static str) -> impl IntoElement {
    div().id(text).role(Role::Heading).aria_label(text).strong().child(text)
}
/// GPUI has no blur, so the filler is drawn faintly many times around its place. It is filler, not the
/// account, so nothing can be read from it either way.
fn blurred(look: &Look, text: String) -> Div {
    let steps = [-4_i32, -2, 0, 2, 4];
    let ghosts = steps.iter().flat_map(|x| steps.iter().map(move |y| (*x, *y))).map(|(x, y)| {
        let near = 1. / (1. + (x * x + y * y) as f32 / 8.);
        div()
            .absolute()
            .left(px(x as f32))
            .top(px(y as f32))
            .text_color(look.muted_foreground.opacity(0.13 * near))
            .child(text.clone())
    });
    // The first is transparent and keeps the space.
    let space = div().text_color(gpui::Hsla::transparent_black()).child(text.clone());
    div().relative().whitespace_nowrap().child(space).children(ghosts)
}
/// Text whose words wrap with the links between them.
fn words(text: &str) -> Vec<AnyElement> {
    text.split_inclusive(' ').map(|word| div().child(word.to_owned()).into_any_element()).collect()
}
/// `.source-control-note`
fn note(look: &Look) -> Div {
    div().mx(px(16.)).font_size(look, 12.).muted_text(look)
}

impl Render for Section {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let (Some(snapshot), Some(application)) = (store(cx).snapshot.clone(), store(cx).application.clone())
        else {
            return div();
        };
        let discovering = store(cx).discovering;
        let connected = store(cx).connected();
        let providers: Vec<Div> = application
            .providers
            .iter()
            .map(|provider| self.provider(&look, provider, &snapshot, &application, cx))
            .collect();
        let git = self.git(&look, &application, cx);
        let link = |id: &'static str, label: &'static str, route: Route| {
            TextLink::new(id, label, move |_, cx| nav::go(route.clone(), cx)).into_any_element()
        };
        let mut support = words("Supports github.com and gitlab.com. Selected repositories appear in ");
        support.push(link("projects", "Projects", Route::PROJECTS));
        support.extend(words(
            " with dependency evidence, the scanned ref, and commit. How often they are scanned is set in ",
        ));
        support.push(link("scanning", "Scanning", Route::settings(SettingsPath::Scanning)));
        support.push(div().child(".").into_any_element());
        div()
            .when(snapshot.settings.paused, |this| {
                this.child(
                    note(&look)
                        .id("paused")
                        .role(Role::Status)
                        .mt(px(12.))
                        .child("Scheduled scans are paused in Scanning. Manual scans remain available."),
                )
            })
            .child(SettingGroup::new("Accounts").mt(px(32.)).children(providers))
            .child(
                SettingGroup::new("On this PC")
                    .mt(px(32.))
                    .action(
                        Button::new("rescan-tools")
                            .ghost()
                            .icon("refresh-cw")
                            .icon_size(14.)
                            .spin(discovering)
                            .aria_label("Refresh source control tools")
                            .tooltip("Rescan Git and hosting integrations")
                            .disabled(!connected || discovering)
                            .on_click(|_, cx| store_entity(cx).update(cx, |store, cx| store.discover(cx))),
                    )
                    .child(git),
            )
            .child(note(&look).mt(px(32.)).child(inline(support)))
            .child(
                note(&look)
                    .mt(px(12.))
                    .child("Not supported yet: Jujutsu, Azure DevOps, Bitbucket, Forgejo and Gitea."),
            )
    }
}

fn disconnect(kind: ProviderKind, window: &mut Window, cx: &mut gpui::App) {
    let name = name(kind);
    confirm(
        format!("Disconnect {name}?"),
        "Versionstead forgets the saved credential. Selected repositories keep their evidence but are not scanned until you reconnect. Revoke the token with the provider to fully end access.",
        "Disconnect",
        true,
        window,
        cx,
        move |answer, _, cx| {
            let body = json!({ "kind": kind, "enabled": false, "disconnect": true });
            let notice = format!("{name} disconnected. Previous repository evidence is retained.");
            let failed = answer.clone();
            let change = Change::<ApplicationSnapshot>::new("providers", body, notice)
                .method("PATCH")
                .key(action::provider(kind))
                .on_error(move |error, cx| failed.fail(error, cx))
                .then(move |result, cx| {
                    if result.is_some() {
                        answer.done(cx);
                    }
                });
            change_application(change, cx);
        },
    );
}

/// Asks for a provider's read-only token, or takes the account its command-line tool is signed in with.
struct Connect {
    layer: LayerId,
    kind: ProviderKind,
    token: Entity<InputState>,
    /// Why the last attempt failed.
    error: Option<String>,
}
fn connect(kind: ProviderKind, window: &mut Window, cx: &mut gpui::App) {
    layers::dialog(window, cx, |layer, window, cx| {
        cx.new(|cx| {
            let token = cx.new(|cx| InputState::new(window, cx).masked(true));
            token.update(cx, |token, cx| {
                token.set_validator(|text, _| text.encode_utf16().count() <= 4096, cx);
                token.focus(window, cx);
            });
            cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
            cx.observe(&token, |_, _, cx| cx.notify()).detach();
            cx.subscribe(&token, |this: &mut Connect, _, event, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.use_token(cx);
                }
            })
            .detach();
            Connect { layer, kind, token, error: None }
        })
    });
}
impl Connect {
    fn ready(&self, cx: &gpui::App) -> bool {
        let store = store(cx);
        let storage = store.application.as_ref().is_some_and(|item| item.credential_storage_available);
        storage && !store.is_pending(&action::provider(self.kind))
    }
    fn use_token(&mut self, cx: &mut Context<Self>) {
        let token = self.token.read(cx).value();
        if token.trim().is_empty() || !self.ready(cx) {
            return;
        }
        let notice = format!("{} connected. Select repositories to start monitoring.", name(self.kind));
        self.send(json!({ "kind": self.kind, "token": token.as_str() }), notice, cx);
    }
    fn send(&mut self, body: Value, notice: String, cx: &mut Context<Self>) {
        self.error = None;
        let layer = self.layer;
        // Closing mid-request would lose the message, so the dialog stays until the request settles.
        layers::set_dismissible(layer, false, cx);
        let change = Change::<ApplicationSnapshot>::new("providers/connect", body, notice)
            .key(action::provider(self.kind))
            .on_error(fail_into(&cx.weak_entity(), |this, error| this.error = Some(error)))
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
impl Render for Connect {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let kind = self.kind;
        let ready = self.ready(cx);
        let store = store(cx);
        let application = store.application.as_ref();
        let runtime = store.snapshot.as_ref().map(|snapshot| &snapshot.runtime);
        let (tool, cli, about) = match kind {
            ProviderKind::Github => (
                application.map(|item| &item.tools.github),
                "gh",
                "Use a fine-grained token with read access to Contents and Metadata for the repositories you want to scan. For private repository listing, use a token with access to those repositories.",
            ),
            ProviderKind::Gitlab => (
                application.map(|item| &item.tools.gitlab),
                "glab",
                "Use a GitLab token with read_api access for your selected projects. Versionstead reads repository files and never pushes changes.",
            ),
        };
        let cli_ready = ready && tool.is_some_and(|tool| tool.available);
        let location = credential_storage_location(runtime.map_or("", |runtime| &runtime.platform));
        let storage = application.and_then(|item| credential_storage_message(item)).map(str::to_owned);
        let has_token = !self.token.read(cx).value().trim().is_empty();
        let body = div()
            .font_size(&look, 13.)
            .child(about)
            .child(
                div()
                    .mb(px(14.))
                    .font_size(&look, 12.)
                    .text_color(look.muted_glass)
                    .child("Read-only access token")
                    .child(div().mt(px(6.)).child(Field::new(&self.token, "Read-only access token"))),
            )
            .child(
                div()
                    .small(&look)
                    .text_color(look.muted_glass)
                    .child(format!("{location} Tokens never appear in saved preferences.")),
            )
            .child(
                row()
                    .flex_wrap()
                    .child(
                        Button::new("connect")
                            .primary()
                            .label("Connect")
                            .disabled(!ready || !has_token)
                            .on_press(cx.listener(|this, _, _, cx| this.use_token(cx))),
                    )
                    .child(
                        Button::new("connect-cli")
                            .label(format!("Use signed-in {cli} CLI"))
                            .disabled(!cli_ready)
                            .on_press(cx.listener(move |this, _, _, cx| {
                                let notice = format!("{} connected from your signed-in CLI.", name(kind));
                                this.send(json!({ "kind": kind, "useCli": true }), notice, cx);
                            })),
                    ),
            )
            .children(storage.map(|note| div().id("storage").role(Role::Alert).child(note)))
            .children(self.error.clone().map(|error| {
                div().id("connect-error").role(Role::Alert).text_color(look.destructive).child(error)
            }));
        DialogFrame::new(self.layer, format!("Connect {}", name(kind)), body)
    }
}
