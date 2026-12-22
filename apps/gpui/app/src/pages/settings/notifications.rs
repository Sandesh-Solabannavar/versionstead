//! "Notifications": which findings interrupt the owner, and when.

use gpui::{
    AppContext, Context, Entity, FocusHandle, InteractiveElement, IntoElement, KeyDownEvent, ParentElement,
    Render, Role, SharedString, StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder,
};
use serde_json::json;
use versionstead_core::model::{NotificationScope, is_hour_minute};

use super::{
    controls::{SettingGroup, SettingRow},
    save_setting, unavailable,
};
use crate::{
    nav::Route,
    store::{action, store, store_entity},
    theme::look,
    ui::{Glyph, LookExt, MenuItem, Place2D, Select, Switch, open_menu, px, row},
};

const SCOPES: [(NotificationScope, &str); 3] = [
    (NotificationScope::All, "All updates and advisories"),
    (NotificationScope::Advisories, "Advisories only"),
    (NotificationScope::HighAdvisories, "High, critical and unrated advisories"),
];

pub struct Section {
    start: Entity<TimeField>,
    end: Entity<TimeField>,
    digest: Entity<TimeField>,
}
impl Section {
    pub fn new(_: &Route, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store_entity(cx), |_, _, cx| cx.notify()).detach();
        let mut field = |label, leave| cx.new(|cx| TimeField::new(label, leave, window, cx));
        Self {
            start: field("Quiet hours start", |start, cx| save_quiet(Some(start), None, cx)),
            end: field("Quiet hours end", |end, cx| save_quiet(None, Some(end), cx)),
            digest: field("Daily digest time", |value, cx| {
                save_setting("digestAt", json!(value), cx);
                true
            }),
        }
    }
}
/// Saves one end of the quiet hours; the two must differ.
fn save_quiet(start: Option<&str>, end: Option<&str>, cx: &mut gpui::App) -> bool {
    let saved = store(cx).snapshot.as_ref().and_then(|snapshot| snapshot.settings.quiet_hours.clone());
    let Some(saved) = saved else { return false };
    let (start, end) = (start.unwrap_or(&saved.start), end.unwrap_or(&saved.end));
    if start == end {
        return false;
    }
    save_setting("quietHours", json!({ "start": start, "end": end }), cx);
    true
}

impl Render for Section {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(snapshot) = store(cx).snapshot.clone() else { return div() };
        let settings = &snapshot.settings;
        let quiet = settings.quiet_hours.as_ref();
        let digest = settings.digest_at.as_deref();
        // A time field is read-only, not disabled, while it saves, so Tab from one into the next keeps focus.
        let mut show = |field: &Entity<TimeField>, value: &str, key: &str| {
            let connected = store(cx).connected();
            let saving = store(cx).is_pending(&action::setting(key));
            field.update(cx, |field, _| field.show(value, !connected, saving));
        };
        if let Some(quiet) = quiet {
            show(&self.start, &quiet.start, "quietHours");
            show(&self.end, &quiet.end, "quietHours");
        }
        if let Some(digest) = digest {
            show(&self.digest, digest, "digestAt");
        }
        let look = look(cx);
        let waits = |field: &str| unavailable(&action::setting(field), cx);
        let digest_or_default = digest.unwrap_or("18:00").to_owned();
        div()
            .child(
                SettingGroup::new("What")
                    .child(
                        SettingRow::new(
                            "Notify about new findings",
                            "One count summary after scans settle. Unchanged findings stay quiet; updates and advisories remain separate.",
                        )
                        .child(
                            Switch::new(
                                "new-findings",
                                "Notify about new findings",
                                settings.notify_new_findings,
                                |on, _, cx| save_setting("notifyNewFindings", json!(on), cx),
                            )
                            .disabled(waits("notifyNewFindings")),
                        ),
                    )
                    .child(
                        SettingRow::new(
                            "Notify about",
                            "Which new findings produce a notification; this applies only while Notify about new findings is on. Every finding stays in Needs attention either way. High, critical and unrated includes advisories with no severity rating, since a missing rating is not evidence of safety.",
                        )
                        .child(
                            Select::new(
                                "scope",
                                "Notify about",
                                settings.notification_scope.unwrap_or(NotificationScope::All),
                                SCOPES,
                                |scope, _, cx| save_setting("notificationScope", json!(scope), cx),
                            )
                            .disabled(waits("notificationScope")),
                        ),
                    )
                    .child(
                        SettingRow::new(
                            "Notify about watch-only projects",
                            "Watch-only projects stay in Needs attention; turn this on to be notified about their new findings too. This applies only while Notify about new findings is on.",
                        )
                        .child(
                            Switch::new(
                                "watch-only",
                                "Notify about watch-only projects",
                                settings.notify_watch_only.unwrap_or(false),
                                |on, _, cx| save_setting("notifyWatchOnly", json!(on), cx),
                            )
                            .disabled(waits("notifyWatchOnly")),
                        ),
                    ),
            )
            .child(
                SettingGroup::new("When")
                    .child(
                        SettingRow::new(
                            "Quiet hours",
                            "Native notifications wait until quiet hours end; summaries inside Versionstead still appear. The window may cross midnight, and its start and end must differ.",
                        )
                        .when(quiet.is_some(), |this| {
                            this.child(self.start.clone())
                                .child(div().small(&look).muted_text(&look).child("to"))
                                .child(self.end.clone())
                        })
                        .child(
                            Switch::new("quiet", "Quiet hours", quiet.is_some(), |on, _, cx| {
                                let hours = on.then(|| json!({ "start": "22:00", "end": "07:00" }));
                                save_setting("quietHours", json!(hours), cx);
                            })
                            .disabled(waits("quietHours")),
                        ),
                    )
                    .child(
                        SettingRow::new(
                            "Notification delivery",
                            "After each scan cycle, or one daily digest of everything new since the last one.",
                        )
                        .when(digest.is_some(), |this| this.child(self.digest.clone()))
                        .child(
                            Select::new(
                                "delivery",
                                "Notification delivery",
                                digest.is_some(),
                                [(false, "After each scan cycle"), (true, "Daily digest")],
                                move |daily, _, cx| {
                                    let time = daily.then_some(&digest_or_default);
                                    save_setting("digestAt", json!(time), cx);
                                },
                            )
                            .disabled(waits("digestAt")),
                        ),
                    ),
            )
    }
}

/// A time of day in an hour, a minute and a half of the day, as Chromium's time input has it. It is saved
/// when focus leaves it, and shows the saved time again when what it holds cannot be saved.
struct TimeField {
    label: &'static str,
    saved: String,
    hour: Option<u8>,
    minute: Option<u8>,
    afternoon: Option<bool>,
    /// A digit that may start a two-digit number, and the part it was typed in.
    typed: Option<(usize, u8)>,
    disabled: bool,
    readonly: bool,
    frame: FocusHandle,
    parts: [FocusHandle; 3],
    picker: Place2D,
    /// Whether the new time could be sent.
    leave: fn(&str, &mut gpui::App) -> bool,
}
impl TimeField {
    fn new(
        label: &'static str,
        leave: fn(&str, &mut gpui::App) -> bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let frame = cx.focus_handle();
        cx.on_focus_out(&frame, window, |this, _, _, cx| this.save(cx)).detach();
        Self {
            label,
            saved: String::new(),
            hour: None,
            minute: None,
            afternoon: None,
            typed: None,
            disabled: false,
            readonly: false,
            frame,
            parts: std::array::from_fn(|_| cx.focus_handle().tab_stop(true)),
            picker: Place2D::default(),
            leave,
        }
    }
    fn show(&mut self, saved: &str, disabled: bool, readonly: bool) {
        (self.disabled, self.readonly) = (disabled, readonly);
        if self.saved != saved {
            self.saved = saved.into();
            self.fill(&self.saved.clone());
        }
    }
    fn fill(&mut self, time: &str) {
        self.typed = None;
        (self.hour, self.minute, self.afternoon) = (None, None, None);
        if !is_hour_minute(time) {
            return;
        }
        let (hour, minute) = (time[..2].parse::<u8>().unwrap_or(0), time[3..].parse().ok());
        (self.hour, self.minute, self.afternoon) = (Some((hour + 11) % 12 + 1), minute, Some(hour > 11));
    }
    /// The time as it is saved; nothing while a part is empty.
    fn value(&self) -> Option<String> {
        let hour = self.hour? % 12 + if self.afternoon? { 12 } else { 0 };
        Some(format!("{hour:02}:{:02}", self.minute?))
    }
    fn save(&mut self, cx: &mut Context<Self>) {
        if self.value().as_ref() == Some(&self.saved) {
            return;
        }
        // A value that cannot be saved is not left showing as if it were.
        if !self.value().is_some_and(|value| (self.leave)(&value, cx)) {
            self.fill(&self.saved.clone());
        }
        cx.notify();
    }
    /// Moves a part by one, around its ends.
    fn step(&mut self, part: usize, up: bool) {
        let turn = |value: Option<u8>, first: u8, last: u8| match (value, up) {
            (None, true) => first,
            (None, false) => last,
            (Some(value), true) => {
                if value == last {
                    first
                } else {
                    value + 1
                }
            }
            (Some(value), false) => {
                if value == first {
                    last
                } else {
                    value - 1
                }
            }
        };
        match part {
            0 => self.hour = Some(turn(self.hour, 1, 12)),
            1 => self.minute = Some(turn(self.minute, 0, 59)),
            _ => self.afternoon = Some(!self.afternoon.unwrap_or(up)),
        }
    }
    /// Types a digit into the hour or the minute. Returns whether the part is complete.
    fn digit(&mut self, part: usize, digit: u8) -> bool {
        let (first, last) = if part == 0 { (1, 12) } else { (0, 59) };
        let pair = self.typed.take().filter(|(of, _)| *of == part).map(|(_, tens)| tens * 10 + digit);
        let whole = pair.filter(|value| (first..=last).contains(value));
        let value = whole.unwrap_or(digit);
        let complete = whole.is_some() || digit * 10 > last;
        if !complete {
            self.typed = Some((part, digit));
        }
        let value = Some(value).filter(|value| *value >= first);
        if part == 0 {
            self.hour = value
        } else {
            self.minute = value
        }
        complete
    }
    fn key(&mut self, part: usize, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let held = event.keystroke.modifiers;
        if held.control || held.alt || held.platform {
            return;
        }
        let go = |part: usize, window: &mut Window, cx: &mut Context<Self>| {
            if let Some(part) = self.parts.get(part) {
                window.focus(part, cx);
            }
        };
        let key = event.keystroke.key.as_str();
        match key {
            "left" => go(part.wrapping_sub(1), window, cx),
            "right" => go(part + 1, window, cx),
            // Tab, Enter and Escape keep their usual job.
            "tab" | "enter" | "escape" => return,
            _ if self.readonly => {}
            "up" | "down" => {
                self.typed = None;
                self.step(part, key == "up");
            }
            "backspace" | "delete" => {
                self.typed = None;
                match part {
                    0 => self.hour = None,
                    1 => self.minute = None,
                    _ => self.afternoon = None,
                }
            }
            "a" | "p" if part == 2 => self.afternoon = Some(key == "p"),
            _ => match key.parse::<u8>() {
                Ok(digit) if part < 2 && digit < 10 => {
                    if self.digit(part, digit) {
                        window.focus(&self.parts[part + 1], cx);
                    }
                }
                _ => return,
            },
        }
        cx.stop_propagation();
        cx.notify();
    }
    /// ponytail: half hours in a menu, not Chromium's three columns; the parts take any other minute.
    fn pick(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let this = cx.weak_entity();
        let now = self.value();
        let times = (0..48).map(|half| {
            let (hour, minute) = (half / 2, half % 2 * 30);
            let value = format!("{hour:02}:{minute:02}");
            let (this, checked) = (this.clone(), now.as_ref() == Some(&value));
            let label =
                format!("{:02}:{minute:02} {}", (hour + 11) % 12 + 1, if hour > 11 { "PM" } else { "AM" });
            MenuItem::new(label, move |_, cx| {
                let _ = this.update(cx, |this, cx| {
                    this.fill(&value);
                    this.save(cx);
                });
            })
            .checked(checked)
        });
        open_menu(times.collect(), self.picker.get(), true, window, cx);
    }
}
impl Render for TimeField {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let active = self.frame.contains_focused(window, cx);
        let two = |value: Option<u8>| value.map_or("--".into(), |value| format!("{value:02}"));
        let half = self.afternoon.map_or("--", |afternoon| if afternoon { "PM" } else { "AM" });
        let texts = [two(self.hour), two(self.minute), half.to_owned()];
        let names = ["Hours", "Minutes", "AM/PM"];
        let mut parts = texts.into_iter().enumerate().map(|(index, text)| {
            let focus = &self.parts[index];
            div()
                .id(names[index])
                .role(Role::SpinButton)
                .aria_label(format!("{} {}", names[index], self.label))
                .aria_value(SharedString::from(text.clone()))
                .px(px(0.5))
                .rounded(px(2.))
                .when(focus.is_focused(window), |this| {
                    this.bg(look.primary).text_color(look.primary_foreground)
                })
                .when(!self.disabled, |this| {
                    this.track_focus(focus).on_key_down(
                        cx.listener(move |this, event, window, cx| this.key(index, event, window, cx)),
                    )
                })
                .child(text)
                .into_any_element()
        });
        let (hour, minute, half) = (parts.next(), parts.next(), parts.next());
        row()
            .id(self.label)
            .role(Role::Group)
            .aria_label(self.label)
            .track_focus(&self.frame)
            .relative()
            .flex_none()
            .w(px(112.))
            .h(px(32.))
            .px(px(9.))
            .rounded(px(8.))
            .border_1()
            .border_color(if active { look.ring } else { look.control_border })
            .bg(look.card)
            .text_color(look.foreground)
            .text_size(look.font(11.))
            .when(active, |this| {
                this.shadow(vec![gpui::BoxShadow {
                    color: look.ring,
                    offset: gpui::point(px(0.), px(0.)),
                    blur_radius: px(0.),
                    spread_radius: px(1.),
                    inset: false,
                }])
            })
            .when(self.disabled, |this| this.opacity(0.6))
            .child(self.picker.track())
            .children(hour)
            .child(":")
            .children(minute)
            .child(div().w(px(3.)))
            .children(half)
            .child(div().flex_1())
            .child(
                div()
                    .id("picker")
                    .role(Role::Button)
                    .aria_label("Show time picker")
                    .p(px(2.))
                    .child(Glyph::new("clock").size(11.).color(look.foreground))
                    .when(!self.disabled && !self.readonly, |this| {
                        this.cursor_pointer()
                            .on_click(cx.listener(|this, _, window, cx| this.pick(window, cx)))
                    }),
            )
    }
}

#[cfg(test)]
mod tests {
    use gpui::TestAppContext;

    use super::TimeField;

    #[gpui::test]
    fn a_time_is_typed_in_parts(cx: &mut TestAppContext) {
        cx.update(|cx| {
            gpui_component::init(cx);
            cx.set_global(crate::prefs::Prefs::load("/nonexistent/preferences.json".into()));
            crate::theme::apply(true, 1., cx);
        });
        let (field, cx) = cx.add_window_view(|window, cx| TimeField::new("Time", |_, _| true, window, cx));
        field.update(cx, |field, _| {
            field.show("22:00", false, false);
            assert_eq!((field.hour, field.minute, field.afternoon), (Some(10), Some(0), Some(true)));
            // "1" may start 10 to 12; "5" cannot follow it, so it starts again.
            assert!(!field.digit(0, 1));
            assert!(field.digit(0, 2));
            assert_eq!(field.value().as_deref(), Some("12:00"));
            assert!(!field.digit(0, 1));
            assert!(field.digit(0, 5));
            assert!(!field.digit(1, 4) && field.digit(1, 5));
            assert_eq!(field.value().as_deref(), Some("17:45"));
            field.step(0, false);
            field.step(2, true);
            assert_eq!(field.value().as_deref(), Some("04:45"));
            // An hour of nothing but 0 is not one yet.
            assert!(!field.digit(0, 0));
            assert_eq!(field.value(), None);
            field.show("00:30", false, false);
            assert_eq!(field.value().as_deref(), Some("00:30"));
        });
    }
}
