//! Versionstead's own release: what is running, the one next step, and what the release changed.

use gpui::{
    AnyElement, App, AppContext, Context, InteractiveElement, IntoElement, ParentElement, Render, Role,
    StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder, relative,
};
use serde_json::json;
use versionstead_core::{
    everything::NO_INSTALLER,
    model::{AppUpdateState, AppUpdateStatus},
    release::{NoteBlock, NoteText, NoteTextKind, release_summary},
    view::{
        app_update_progress, app_update_ready_note, shows_app_updater, update_headline, update_instructions,
    },
};

use super::{
    everything::{self, everything},
    shared::error_text,
};
use crate::{
    layers::{self, LayerId},
    store::{Change, action, change_application, store, store_entity},
    ui::{
        Button, DrawerFrame, Glyph, Look, LookExt, TextLink, app_logo, column, look, open_external, px, rich,
        row, run, timestamp,
    },
};

const START_FAILED: &str =
    "Versionstead could not start the update. Try again, or download it from the release page.";

/// Where the in-app updater stands.
// ponytail: this port has no updater, so the drawer shows the steps for updating by hand; return its state
// here, and call it from `UpdateDrawer::step`, once there is one.
pub fn updater() -> AppUpdateState {
    AppUpdateState::Unsupported
}

struct UpdateDrawer {
    layer: LayerId,
    refusal: Option<&'static str>,
}
fn check(cx: &mut App) {
    let change = Change::new("update", json!({}), "Versionstead release check finished.");
    change_application(change.key(action::UPDATE), cx);
}
/// Opens the drawer about Versionstead's own releases, and checks for one if none was checked yet.
pub fn open(window: &mut Window, cx: &mut App) {
    layers::drawer(window, cx, |layer, _, cx| {
        cx.new(|cx| {
            cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
            let everything = everything(cx);
            cx.observe(&everything, |_, _, cx| cx.notify()).detach();
            everything.update(cx, |this, cx| this.opened(layer, cx));
            cx.on_release(move |_, cx| everything.update(cx, |this, cx| this.closed(layer, cx))).detach();
            UpdateDrawer { layer, refusal: None }
        })
    });
    let application = store(cx).application.as_ref();
    if application.is_some_and(|application| application.update.status == AppUpdateStatus::Idle) {
        check(cx);
    }
}
impl UpdateDrawer {
    /// The in-app updater's one next step.
    fn step(&self, look: &Look, state: &AppUpdateState, cx: &mut Context<Self>) -> AnyElement {
        let quiet = |text: String| div().font_size(look, 12.).muted_text(look).child(text);
        let button = |icon: &'static str, label: &'static str, cx: &mut Context<Self>| {
            row().child(Button::new("step").primary().flex_1().icon(icon).label(label).on_press(cx.listener(
                |this, _, _, cx| {
                    this.refusal = Some(START_FAILED);
                    cx.notify();
                },
            )))
        };
        let step = column().gap(px(8.)).mt(px(18.));
        let step = match state {
            AppUpdateState::Downloading { version, percent, transferred, total } => {
                let progress = app_update_progress(*percent, *transferred, *total);
                step.child(
                    row()
                        .justify_between()
                        .gap(px(12.))
                        .child(rich([run("Downloading").strong()]))
                        .child(div().font_size(look, 12.).muted_text(look).child(progress.clone())),
                )
                .child(
                    div()
                        .id("download")
                        .role(Role::ProgressIndicator)
                        .aria_label(format!("Downloading {version}"))
                        .aria_value(progress)
                        .h(px(6.))
                        .rounded(px(3.))
                        .overflow_hidden()
                        .bg(look.border)
                        .child(
                            div()
                                .h_full()
                                .rounded(px(3.))
                                .w(relative(f32::from(*percent) / 100.))
                                .bg(look.primary),
                        ),
                )
                .child(quiet("You can keep working or close this panel.".into()))
            }
            AppUpdateState::Downloaded { version } => step
                .child(button("rotate-ccw", "Restart to install", cx))
                .child(quiet(app_update_ready_note(version))),
            AppUpdateState::Installing { .. } => {
                step.child(quiet("Versionstead closes and opens again when it is done.".into()))
            }
            AppUpdateState::Error { .. } | AppUpdateState::Current => {
                let message = match state {
                    AppUpdateState::Error { message } => message.clone(),
                    _ => NO_INSTALLER.into(),
                };
                step.child(error_text(look, message)).child(button("rotate-ccw", "Try again", cx))
            }
            _ => step
                .child(button("download", "Download update", cx))
                .child(quiet("Versionstead keeps running until you choose to restart.".into())),
        };
        step.children(self.refusal.map(|refusal| div().id("refusal").child(error_text(look, refusal))))
            .into_any_element()
    }
}
impl Render for UpdateDrawer {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let everything = everything::panel(window, cx);
        let store = store(cx);
        let update = store.application.as_ref().map(|application| application.update.clone());
        let runtime = store.snapshot.as_ref().map(|snapshot| &snapshot.runtime);
        let packaged = runtime.is_some_and(|runtime| runtime.packaged == Some(true));
        let platform = runtime.map(|runtime| runtime.platform.clone()).unwrap_or_default();
        let status = update.as_ref().map(|update| update.status);
        let checking = status == Some(AppUpdateStatus::Checking);
        let blocked = checking || store.is_pending(action::UPDATE) || !store.connected();
        let available = status == Some(AppUpdateStatus::Available);
        let updater = updater();
        let manual = available && updater == AppUpdateState::Unsupported;
        let app = Some(&updater).filter(|state| shows_app_updater(Some(state), available));
        let headline = update_headline(update.as_ref(), app, packaged);
        let step = app.map(|state| self.step(&look, state, cx));
        let some = |value: Option<&String>| value.filter(|value| !value.is_empty()).cloned();
        let latest = some(update.as_ref().and_then(|update| update.latest_version.as_ref()));
        let url = some(update.as_ref().and_then(|update| update.release_url.as_ref()));
        let error = some(update.as_ref().and_then(|update| update.error.as_ref()));
        let notes = some(update.as_ref().and_then(|update| update.notes.as_ref()));
        let checked = update.as_ref().and_then(|update| update.checked_at.clone());
        let body = div()
            .child(
                row().gap(px(12.)).child(app_logo(&look, 44.)).child(
                    div()
                        .id("headline")
                        .role(Role::Status)
                        .aria_label(format!("{}. {}", headline.title, headline.detail))
                        .flex_1()
                        .min_w_0()
                        .child(
                            div()
                                .text_size(look.font(17.))
                                .line_height(relative(1.3))
                                .strong()
                                .child(headline.title.clone()),
                        )
                        .child(
                            row()
                                .gap(px(5.))
                                .mt(px(2.))
                                .font_size(&look, 13.)
                                .muted_text(&look)
                                .when(headline.verified, |this| {
                                    this.child(Glyph::new("check").size(15.).color(look.success))
                                })
                                .child(headline.detail.clone()),
                        ),
                ),
            )
            .children(error.map(|error| div().mt(px(18.)).child(error_text(&look, error))))
            .children(step)
            .children(latest.clone().filter(|_| manual).map(|latest| {
                column()
                    .gap(px(8.))
                    .mt(px(18.))
                    .children(url.clone().filter(|_| packaged).map(|url| {
                        row().child(
                            Button::new("release")
                                .primary()
                                .flex_1()
                                .label("Open release page")
                                .trailing("external-link")
                                .on_click(move |_, cx| open_external(&url, cx)),
                        )
                    }))
                    .child(
                        div()
                            .font_size(&look, 12.)
                            .muted_text(&look)
                            .child(update_instructions(packaged, &latest, &platform)),
                    )
            }))
            .children(everything)
            .children(notes.zip(latest).map(|(notes, latest)| {
                let current = update.as_ref().is_some_and(|update| update.current_version == latest);
                let title =
                    if current { "In this version".into() } else { format!("What’s new in {latest}") };
                release_notes(&look, title, &notes, url, manual && packaged)
            }));
        let footer = row()
            .flex_1()
            .justify_between()
            .gap(px(12.))
            .child(match checked {
                Some(at) => {
                    row().small(&look).muted_text(&look).child("Checked ").child(timestamp(Some(&at)))
                }
                None => div().small(&look).muted_text(&look).child("Not checked yet"),
            })
            .child(
                Button::new("check")
                    .ghost()
                    .icon("refresh-cw")
                    .spin(checking)
                    .label("Check for updates")
                    .disabled(blocked)
                    .on_click(|_, cx| check(cx)),
            );
        DrawerFrame::new(self.layer, "Versionstead updates", body).footer(Some(footer.into_any_element()))
    }
}

fn note_line(look: &Look, parts: &[NoteText]) -> gpui::StyledText {
    rich(parts.iter().map(|part| match part.kind {
        NoteTextKind::Strong => run(part.text.clone()).strong(),
        NoteTextKind::Code => run(part.text.clone()).mono(look),
        NoteTextKind::Text => run(part.text.clone()),
    }))
}
fn note_heading(look: &Look, text: impl IntoElement) -> gpui::Div {
    div().mt(px(14.)).mb(px(4.)).font_size(look, 12.).strong().muted_text(look).child(text)
}
fn note_list(look: &Look, items: &[Vec<NoteText>]) -> gpui::Div {
    column().gap(px(4.)).children(items.iter().map(|item| {
        div()
            .flex()
            // GPUI rounds a line of text down to whole pixels.
            .min_h(look.font(19.5))
            .child(div().flex_none().w(px(18.)).pl(px(2.)).child("•"))
            .child(div().flex_1().min_w_0().child(note_line(look, item)))
    }))
}
fn note_block(look: &Look, block: &NoteBlock) -> gpui::Div {
    match block {
        NoteBlock::Heading { text } => note_heading(look, note_line(look, text)),
        NoteBlock::List { items } => note_list(look, items),
        NoteBlock::Paragraph { text } => div().mt(px(8.)).child(note_line(look, text)),
    }
}
fn release_notes(
    look: &Look,
    title: String,
    markdown: &str,
    url: Option<String>,
    install: bool,
) -> gpui::Div {
    let summary = release_summary(markdown);
    div()
        .mt(px(22.))
        .pt(px(18.))
        .border_t_1()
        .border_color(look.border)
        .font_size(look, 13.)
        .child(div().font_size(look, 14.).strong().child(title))
        .children(summary.written.iter().map(|block| note_block(look, block)))
        .children(
            summary.groups.iter().map(|group| {
                div().child(note_heading(look, group.title)).child(note_list(look, &group.items))
            }),
        )
        .when(summary.groups.is_empty() && summary.written.is_empty(), |this| {
            let text = "This release lists no changes to how the app works.";
            this.child(div().mt(px(8.)).muted_text(look).child(text))
        })
        .when(install, |this| this.children(summary.install.iter().map(|block| note_block(look, block))))
        .children(url.map(|url| {
            row().mt(px(14.)).child(
                TextLink::external("notes", "Full release notes", url)
                    .trailing("external-link")
                    .font_size(look, 13.),
            )
        }))
}
