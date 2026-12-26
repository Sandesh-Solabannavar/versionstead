//! "Keybindings": the workspace's shortcuts, which this device keeps.

use gpui::{
    AppContext, Context, FocusHandle, InteractiveElement, IntoElement, KeyDownEvent, ParentElement, Render,
    Role, SharedString, StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder, relative,
};
use versionstead_core::keys::{
    Bindings, Command, binding_conflict, command_modifiers, format_shortcut, recordable,
};

use super::controls::{SettingGroup, SettingRow, dialog_text};
use crate::{
    layers::{self, LayerId},
    nav::Route,
    prefs::{self, prefs},
    shell::chord,
    theme::look,
    ui::{Button, DialogFrame, LookExt, confirm, px, row},
};

const MAC: bool = cfg!(target_os = "macos");

pub struct Section;
impl Section {
    pub fn new(_: &Route, _: &mut Window, _: &mut Context<Self>) -> Self {
        Self
    }
}
impl Render for Section {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let bindings = &prefs(cx).bindings;
        let rows = Command::ALL.iter().map(|&command| {
            let (label, chord) = (command.label(), bindings.get(command));
            let shown = if chord.is_empty() { "Disabled".into() } else { format_shortcut(chord, MAC) };
            SettingRow::new(label, format!("Default: {}", format_shortcut(command.default_binding(), MAC)))
                .child(
                    Button::new(SharedString::from(format!("change-{}", command.as_str())))
                        // The name holds the text the button shows, so it is also said by speech control.
                        .aria_label(format!("Change shortcut for {label}, currently {shown}"))
                        .content(
                            div()
                                .font_family(look.mono)
                                .text_size(look.font(13.))
                                .line_height(relative(1.43))
                                .child(shown),
                        )
                        .on_click(move |window, cx| record(command, window, cx)),
                )
                .child(
                    Button::new(SharedString::from(format!("disable-{}", command.as_str())))
                        .ghost()
                        .label("Disable")
                        .aria_label(format!("Disable shortcut for {label}"))
                        .disabled(chord.is_empty())
                        .on_click(move |_, cx| prefs::update(cx, |prefs| prefs.bindings.set(command, ""))),
                )
        });
        div()
            .child(SettingGroup::new("Workspace shortcuts").children(rows))
            .child(div().mt(px(28.)).flex().child(
                Button::new("reset").label("Reset all shortcuts").on_click(|window, cx| {
                    confirm(
                        "Reset all shortcuts?",
                        "Every workspace shortcut returns to its default on this device, including any you disabled. Shortcuts saved on project commands are not changed.",
                        "Reset shortcuts",
                        false,
                        window,
                        cx,
                        |answer, _, cx| {
                            prefs::update(cx, |prefs| prefs.bindings = Bindings::default());
                            answer.done(cx);
                        },
                    );
                }),
            ))
            .child(div().muted_text(&look).child(format!(
                "Shortcuts are saved on this device and ignored while typing in a field or using a dialog. The command palette shortcut also works in a field when it uses {}.",
                command_modifiers(MAC)
            )))
    }
}

/// Waits for the new shortcut of one command.
struct Recorder {
    layer: LayerId,
    command: Command,
    focus: FocusHandle,
    error: Option<String>,
}
fn record(command: Command, window: &mut Window, cx: &mut gpui::App) {
    layers::dialog(window, cx, |layer, window, cx| {
        let focus = cx.focus_handle().tab_stop(true);
        window.focus(&focus, cx);
        cx.new(|_| Recorder { layer, command, focus, error: None })
    });
}
impl Recorder {
    fn key(&mut self, event: &KeyDownEvent, cx: &mut Context<Self>) {
        // Tab and Escape keep their usual job, so the field never traps keyboard focus.
        if matches!(event.keystroke.key.as_str(), "tab" | "escape") {
            return;
        }
        cx.stop_propagation();
        let Some(chord) = chord(&event.keystroke) else { return };
        if let Some(other) = binding_conflict(&prefs(cx).bindings, self.command, &chord) {
            self.error = Some(format!("Already used by {other}. Disable or change that shortcut first."));
        } else if !recordable(&chord) {
            self.error = Some(
                "This key is not supported. Use a letter, number, punctuation key, or function key, or hold a modifier with an arrow key.".into(),
            );
        } else {
            let command = self.command;
            prefs::update(cx, |prefs| prefs.bindings.set(command, chord));
            layers::close(self.layer, cx);
        }
        cx.notify();
    }
}
impl Render for Recorder {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let focused = self.focus.is_focused(window);
        let ring = |color, spread: f32| gpui::BoxShadow {
            color,
            offset: gpui::point(px(0.), px(0.)),
            blur_radius: px(0.),
            spread_radius: px(spread),
            inset: false,
        };
        let body = div()
            .child(dialog_text(
                &look,
                "Focus the field and press the new shortcut. Escape cancels; Tab leaves the field.",
            ))
            .child(
                row()
                    .id("shortcut")
                    .role(Role::TextInput)
                    .aria_label("Press a shortcut")
                    .track_focus(&self.focus)
                    .on_key_down(cx.listener(|this, event, _, cx| this.key(event, cx)))
                    .h(px(32.))
                    .px(px(9.))
                    .rounded(px(8.))
                    .border_1()
                    .border_color(if focused { look.ring } else { look.control_border })
                    .when(focused, |this| this.shadow(vec![ring(look.ring, 1.)]))
                    .bg(look.card)
                    .text_size(look.font(11.))
                    .child("Press keys…"),
            )
            .children(self.error.clone().map(|error| {
                dialog_text(&look, error).id("shortcut-error").role(Role::Alert).text_color(look.destructive)
            }));
        DialogFrame::new(self.layer, format!("Shortcut: {}", self.command.label()), body)
    }
}
