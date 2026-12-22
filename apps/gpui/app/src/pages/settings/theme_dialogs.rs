//! The Appearance page's dialogs: the theme editor with its colour picker, theme import and removal.

use std::{fs, rc::Rc};

use gpui::{
    AnyElement, App, AppContext, ClipboardItem, Context, Entity, FocusHandle, Focusable, InteractiveElement,
    IntoElement, KeyDownEvent, ParentElement, PathPromptOptions, Render, Role, ScrollHandle, SharedString,
    StatefulInteractiveElement, Styled, Window, div, linear_color_stop, linear_gradient,
    prelude::FluentBuilder, relative,
};
use gpui_component::input::{InputEvent, InputState, Textarea, TextareaState};
use versionstead_core::appearance::{
    BASIC_ROLES, Color, ColorRole, MAX_CUSTOM_THEMES, MAX_THEME_BYTES, Mode, ThemeDefinition,
    built_in_themes, import_theme, serialize_theme,
};

use super::{
    appearance::{choose, labelled_switch, pointer_area},
    appearance_previews::{PreviewColors, wireframe},
};
use crate::{
    layers::{self, LayerId, Place},
    pages::shared::{error_text, field_label},
    prefs::{self, prefs},
    theme::hsla,
    ui::{Button, DialogFrame, Field, Look, LookExt, Place2D, Select, column, look, px, row, scroll_area},
};

type Saved = Rc<dyn Fn(&mut App)>;

/// Keeps a theme and uses it for both modes. An imported one never replaces another.
fn save(theme: ThemeDefinition, imported: bool, cx: &mut App) -> Result<(), String> {
    let custom = &prefs(cx).custom_themes;
    let existing = custom.iter().position(|other| other.id == theme.id);
    if imported && existing.is_some() {
        return Err("This theme ID already exists. Edit it or change the imported ID.".into());
    }
    if existing.is_none() && custom.len() >= MAX_CUSTOM_THEMES {
        return Err("The custom theme limit is 50.".into());
    }
    let id = theme.id.clone();
    prefs::update(cx, |prefs| match existing {
        Some(index) => prefs.custom_themes[index] = theme,
        None => prefs.custom_themes.push(theme),
    });
    choose(&id, &[Mode::Light, Mode::Dark], cx);
    Ok(())
}

struct Editor {
    layer: LayerId,
    draft: ThemeDefinition,
    name: Entity<InputState>,
    mode: Mode,
    /// Whether every palette colour is shown, not only the basic ones.
    all: bool,
    error: Option<SharedString>,
    copied: bool,
    scroll: ScrollHandle,
    saved: Saved,
}
/// Edits a copy of a theme; `saved` runs once it is kept.
pub fn edit(theme: ThemeDefinition, saved: impl Fn(&mut App) + 'static, window: &mut Window, cx: &mut App) {
    layers::dialog(window, cx, |layer, window, cx| {
        cx.new(|cx| {
            let label = theme.label.clone();
            let name = cx.new(|cx| {
                // As long as a saved name may be, counted as the web interface counts it.
                InputState::new(window, cx)
                    .default_value(label)
                    .validate(|text, _| text.encode_utf16().count() <= 48)
            });
            name.update(cx, |name, cx| name.focus(window, cx));
            cx.subscribe(&name, |this: &mut Editor, name, event, cx| match event {
                InputEvent::Change => this.draft.label = name.read(cx).value().to_string(),
                InputEvent::PressEnter { .. } => this.save(cx),
                _ => {}
            })
            .detach();
            Editor {
                layer,
                draft: theme,
                name,
                mode: Mode::Light,
                all: false,
                error: None,
                copied: false,
                scroll: ScrollHandle::new(),
                saved: Rc::new(saved),
            }
        })
    });
}
impl Editor {
    fn save(&mut self, cx: &mut Context<Self>) {
        // Read back as a file would be, so nothing is kept that could not be loaded again.
        let result = import_theme(&serialize_theme(&self.draft)).and_then(|theme| save(theme, false, cx));
        match result {
            Ok(()) => {
                (self.saved)(cx);
                layers::close(self.layer, cx);
            }
            Err(error) => {
                self.error = Some(error.into());
                cx.notify();
            }
        }
    }
    fn color_field(&self, look: &Look, role: ColorRole, cx: &mut Context<Self>) -> impl IntoElement {
        let (mode, name) = (self.mode, role.label());
        let color = Color { a: 1., ..self.draft.half(mode).color(role) };
        let editor = cx.entity();
        let set = move |color, cx: &mut App| {
            editor.update(cx, |this, cx| {
                this.draft.half_mut(mode).set(role, color);
                cx.notify();
            });
        };
        row()
            .justify_between()
            .gap(px(8.))
            .font_size(look, 12.)
            .muted_text(look)
            .child(div().min_w_0().child(name.clone()))
            .child(ColorButton {
                name: format!("{} {name}", mode.as_str()).into(),
                color,
                change: Rc::new(set),
            })
    }
}
impl Render for Editor {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let layer = self.layer;
        let (mode_changed, base_chosen) = (cx.entity(), cx.entity());
        let themes = built_in_themes().iter().map(|theme| (theme.id.clone(), theme.label.clone()));
        let tools = row()
            .flex_wrap()
            .gap(px(10.))
            .child(Select::new(
                "mode",
                "Edit appearance",
                self.mode,
                [(Mode::Light, "Light colors"), (Mode::Dark, "Dark colors")],
                move |mode, _, cx| {
                    mode_changed.update(cx, |this, cx| {
                        this.mode = *mode;
                        cx.notify();
                    });
                },
            ))
            .child(Select::new(
                "base",
                "Start from palette",
                String::new(),
                [(String::new(), "Start from palette".to_owned())].into_iter().chain(themes),
                move |id, _, cx| {
                    let Some(base) = built_in_themes().iter().find(|theme| theme.id == *id) else { return };
                    base_chosen.update(cx, |this, cx| {
                        this.draft.light = base.light.clone();
                        this.draft.dark = base.dark.clone();
                        cx.notify();
                    });
                },
            ));
        let roles = if self.all { ColorRole::ALL } else { &BASIC_ROLES };
        let fields: Vec<_> =
            roles.iter().map(|role| self.color_field(&look, *role, cx).into_any_element()).collect();
        let editor = cx.entity();
        let body = column()
            .gap(px(14.))
            .font_size(&look, 13.)
            .child(field_label(&look, "Theme name", Field::new(&self.name, "Theme name")))
            .child(tools)
            .child(wireframe(&look, 150., vec![PreviewColors::new(self.draft.half(self.mode))]))
            .child(
                scroll_area("colors", &self.scroll).max_h(px(260.)).child(
                    // Another mode's fields are other fields, so an open picker never changes its half.
                    div()
                        .id(if self.mode == Mode::Light { "light" } else { "dark" })
                        .grid()
                        .grid_cols(2)
                        .gap_x(px(16.))
                        .gap_y(px(8.))
                        .children(fields),
                ),
            )
            .child(labelled_switch(
                &look,
                "All palette colors",
                "All palette colors",
                self.all,
                move |all, cx| {
                    editor.update(cx, |this, cx| {
                        this.all = all;
                        cx.notify();
                    });
                },
            ))
            .children(self.error.clone().map(|error| error_text(&look, error)))
            .child(
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(
                        Button::new("save")
                            .primary()
                            .label("Save theme")
                            .on_press(cx.listener(|this, _, _, cx| this.save(cx))),
                    )
                    .child(
                        Button::new("cancel").label("Cancel").on_click(move |_, cx| layers::close(layer, cx)),
                    )
                    .child(Button::new("copy").label("Copy theme JSON").on_press(cx.listener(
                        |this, _, _, cx| {
                            cx.write_to_clipboard(ClipboardItem::new_string(serialize_theme(&this.draft)));
                            this.copied = true;
                            cx.notify();
                        },
                    )))
                    .when(self.copied, |this| {
                        this.child(div().id("copied").role(Role::Status).child("Copied."))
                    }),
            );
        DialogFrame::new(layer, "Edit theme", body)
    }
}

struct Import {
    layer: LayerId,
    file: FocusHandle,
    file_name: Option<SharedString>,
    text: Entity<TextareaState>,
    error: Option<SharedString>,
    saved: Saved,
}
/// Adds a theme from a file or from pasted text.
pub fn import(saved: impl Fn(&mut App) + 'static, window: &mut Window, cx: &mut App) {
    layers::dialog(window, cx, |layer, window, cx| {
        cx.new(|cx| {
            let text = cx.new(|cx| TextareaState::new(window, cx).rows(10));
            cx.observe(&text, |_, _, cx| cx.notify()).detach();
            let file = cx.focus_handle().tab_stop(true);
            window.focus(&file, cx);
            Import { layer, file, file_name: None, text, error: None, saved: Rc::new(saved) }
        })
    });
}
impl Import {
    fn choose_file(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let chosen = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: None,
        });
        cx.spawn_in(window, async move |this, cx| {
            let chosen = chosen.await;
            let _ = this.update_in(cx, |this, window, cx| {
                let path = match chosen {
                    Ok(Ok(Some(paths))) => paths.into_iter().next(),
                    Ok(Ok(None)) | Err(_) => return,
                    Ok(Err(_)) => {
                        let error = "The file picker could not be opened. Paste the theme JSON instead.";
                        this.error = Some(error.into());
                        return cx.notify();
                    }
                };
                let Some(path) = path else { return };
                this.file_name = path.file_name().map(|name| name.to_string_lossy().into_owned().into());
                let read = fs::metadata(&path).and_then(|file| {
                    // Checked before it is read: any file can be chosen here.
                    let small = file.is_file() && file.len() <= MAX_THEME_BYTES as u64;
                    small.then(|| fs::read(&path)).transpose()
                });
                match read {
                    Ok(Some(bytes)) => {
                        let text = String::from_utf8_lossy(&bytes).into_owned();
                        this.text.update(cx, |field, cx| field.set_value(text, window, cx));
                        this.error = None;
                    }
                    Ok(None) => this.error = Some("Theme files must be at most 64 KiB.".into()),
                    Err(_) => this.error = Some("Could not read the theme file.".into()),
                }
                cx.notify();
            });
        })
        .detach();
    }
    fn add(&mut self, cx: &mut Context<Self>) {
        match import_theme(&self.text.read(cx).value()).and_then(|theme| save(theme, true, cx)) {
            Ok(()) => {
                (self.saved)(cx);
                layers::close(self.layer, cx);
            }
            Err(error) => {
                self.error = Some(error.into());
                cx.notify();
            }
        }
    }
}
impl Render for Import {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let layer = self.layer;
        let file = row()
            .id("file")
            .role(Role::Button)
            .aria_label("Choose theme file")
            .track_focus(&self.file)
            .h(px(32.))
            .gap(px(4.))
            .px(px(9.))
            .rounded(px(8.))
            .border_1()
            .border_color(look.control_border)
            .bg(look.card)
            .text_color(look.foreground)
            .small(&look)
            .cursor_pointer()
            .focus_visible(|style| style.ring(&look))
            .on_click(cx.listener(|this, _, window, cx| this.choose_file(window, cx)))
            .child("Choose File")
            .child(
                div().min_w_0().truncate().child(self.file_name.clone().unwrap_or("No file chosen".into())),
            );
        let typing = self.text.focus_handle(cx).is_focused(window);
        let text = div()
            .h(px(202.))
            .overflow_hidden()
            .rounded(px(8.))
            .border_1()
            .border_color(look.control_border)
            .bg(look.background)
            .text_color(look.foreground)
            .when(typing, |this| this.ring(&look))
            .child(
                Textarea::new(&self.text)
                    .appearance(false)
                    .bordered(false)
                    .aria_label("Theme JSON")
                    .font_family(look.mono)
                    .text_size(px(12. * look.mono_scale))
                    .line_height(relative(1.5))
                    // Inside the border. The text area sets its own text in by 10px.
                    .h(px(200.)),
            );
        let empty = self.text.read(cx).value().trim().is_empty();
        let body = column()
            .gap(px(14.))
            .font_size(&look, 13.)
            .child(
                div()
                    .muted_text(&look)
                    .child("Import a Versionstead theme JSON file. Colors stay on this device."),
            )
            .child(field_label(&look, "Choose theme file", file))
            .child(field_label(&look, "Or paste theme JSON", text))
            .children(self.error.clone().map(|error| error_text(&look, error)))
            .child(
                row()
                    .gap(px(8.))
                    .child(
                        Button::new("add")
                            .primary()
                            .label("Add theme")
                            .disabled(empty)
                            .on_press(cx.listener(|this, _, _, cx| this.add(cx))),
                    )
                    .child(
                        Button::new("cancel").label("Cancel").on_click(move |_, cx| layers::close(layer, cx)),
                    ),
            );
        DialogFrame::new(layer, "Add theme", body)
    }
}

struct Remove {
    layer: LayerId,
    theme: ThemeDefinition,
}
/// Asks before a custom theme is removed; a mode that used it goes back to the default one.
pub fn remove(theme: ThemeDefinition, window: &mut Window, cx: &mut App) {
    layers::dialog(window, cx, |layer, _, cx| cx.new(|_| Remove { layer, theme }));
}
impl Render for Remove {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let layer = self.layer;
        let id = self.theme.id.clone();
        let body = div()
            .child(
                div().pt(px(12.)).text_size(look.font(12.)).line_height(relative(1.7)).child(
                    "Selected light or dark modes will be removed. Saved scan evidence stays available.",
                ),
            )
            .child(
                row()
                    .gap(px(8.))
                    .child(Button::new("remove").danger().label("Remove theme").on_click(move |_, cx| {
                        // A half that names a theme no longer there falls back to the default.
                        prefs::update(cx, |prefs| prefs.custom_themes.retain(|theme| theme.id != id));
                        layers::close(layer, cx);
                    }))
                    .child(
                        Button::new("cancel").label("Cancel").on_click(move |_, cx| layers::close(layer, cx)),
                    ),
            );
        DialogFrame::new(layer, format!("Remove {}?", self.theme.label), body)
    }
}

type ColorChange = Rc<dyn Fn(Color, &mut App)>;

/// A colour in a frame, as a browser draws its colour field. It opens the picker.
#[derive(IntoElement)]
struct ColorButton {
    name: SharedString,
    color: Color,
    change: ColorChange,
}
impl gpui::RenderOnce for ColorButton {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let Self { name, color, change } = self;
        let place = window.use_keyed_state(name.clone(), cx, |_, _| Place2D::default()).read(cx).clone();
        row()
            .id(name.clone())
            .role(Role::Button)
            .aria_label(name)
            .aria_value(color.to_hex())
            .relative()
            .flex_none()
            .justify_center()
            .w(px(40.))
            .h(px(32.))
            .rounded(px(6.))
            .border_1()
            .border_color(look.control_border)
            .bg(look.background)
            .cursor_pointer()
            .focusable()
            .tab_index(0)
            .focus_visible(|style| style.ring(&look))
            .child(place.track())
            .child(
                div()
                    .w(px(30.))
                    .h(px(18.))
                    .border_1()
                    .border_color(hsla(Color::hex(0x777777)))
                    .bg(hsla(color)),
            )
            .on_click(move |_, window, cx| {
                let (place, change) = (Place::Menu { button: place.get(), end: true }, change.clone());
                layers::open(place, window, cx, |layer, window, cx| {
                    Picker::new(layer, color, change, window, cx)
                });
            })
    }
}

/// Hue, saturation and value, each 0 to 1.
fn to_hsv(color: Color) -> [f32; 3] {
    let Color { r, g, b, .. } = color;
    let (high, low) = (r.max(g).max(b), r.min(g).min(b));
    let range = high - low;
    let hue = match range {
        0. => 0.,
        _ if high == r => ((g - b) / range).rem_euclid(6.),
        _ if high == g => (b - r) / range + 2.,
        _ => (r - g) / range + 4.,
    };
    [hue / 6., if high == 0. { 0. } else { range / high }, high]
}
fn from_hsv([hue, saturation, value]: [f32; 3]) -> Color {
    let part = |shift: f32| {
        let along = (shift + hue * 6.).rem_euclid(6.);
        value - value * saturation * along.min(4. - along).clamp(0., 1.)
    };
    Color::rgb(part(5.), part(3.), part(1.))
}

/// Saturation and value in a square, hue below it, and the colour as text.
struct Picker {
    layer: LayerId,
    /// Kept beside the colour, which has no hue once it is grey.
    hsv: [f32; 3],
    text: Entity<InputState>,
    change: ColorChange,
}
impl Picker {
    fn new(
        layer: LayerId,
        color: Color,
        change: ColorChange,
        window: &mut Window,
        cx: &mut App,
    ) -> Entity<Self> {
        cx.new(|cx| {
            let text = cx.new(|cx| InputState::new(window, cx).default_value(color.to_hex()));
            text.update(cx, |text, cx| text.focus(window, cx));
            cx.subscribe(&text, |this: &mut Self, text, event, cx| {
                if !matches!(event, InputEvent::Change) {
                    return;
                }
                let typed = Color::parse(text.read(cx).value().trim()).filter(|color| color.a == 1.);
                // Also sent for the text the pointer sets, which is this colour already.
                if let Some(color) = typed
                    && color.to_hex() != from_hsv(this.hsv).to_hex()
                {
                    this.hsv = to_hsv(color);
                    (this.change)(color, cx);
                    cx.notify();
                }
            })
            .detach();
            Self { layer, hsv: to_hsv(color), text, change }
        })
    }
    fn set(&mut self, hsv: [f32; 3], window: &mut Window, cx: &mut Context<Self>) {
        self.hsv = hsv.map(|part| part.clamp(0., 1.));
        let color = from_hsv(self.hsv);
        self.text.update(cx, |text, cx| text.set_value(color.to_hex(), window, cx));
        (self.change)(color, cx);
        cx.notify();
    }
    /// Arrows move by a hundredth of the way, with Shift by a tenth.
    fn key(&mut self, square: bool, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let step = if event.keystroke.modifiers.shift { 0.1 } else { 0.01 };
        let [hue, saturation, value] = self.hsv;
        let next = match (event.keystroke.key.as_str(), square) {
            ("left", true) => [hue, saturation - step, value],
            ("right", true) => [hue, saturation + step, value],
            ("up", true) => [hue, saturation, value + step],
            ("down", true) => [hue, saturation, value - step],
            ("left" | "down", false) => [hue - step, saturation, value],
            ("right" | "up", false) => [hue + step, saturation, value],
            _ => return,
        };
        cx.stop_propagation();
        self.set(next, window, cx);
    }
}
impl Render for Picker {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let [hue, saturation, value] = self.hsv;
        let knob = |color: Color, left: f32, top: f32| {
            div()
                .absolute()
                .left(relative(left))
                .top(relative(top))
                .ml(px(-7.))
                .mt(px(-7.))
                .size(px(14.))
                .rounded_full()
                .border_2()
                .border_color(gpui::white())
                .bg(hsla(color))
                .shadow_xs()
                .css_blur()
        };
        let shade = |angle, from: gpui::Hsla, to: gpui::Hsla| {
            let shade = linear_gradient(angle, linear_color_stop(from, 0.), linear_color_stop(to, 1.));
            div().absolute().inset_0().rounded(px(4.)).bg(shade)
        };
        let pick = cx.entity();
        let square = pointer_area("square", window, cx, move |at, window, cx| {
            pick.update(cx, |this, cx| this.set([this.hsv[0], at.x, 1. - at.y], window, cx));
        });
        let pick = cx.entity();
        let strip = pointer_area("hue", window, cx, move |at, window, cx| {
            // The far end is red again; stopping short of it keeps the knob where it was put.
            pick.update(cx, |this, cx| this.set([at.x.min(0.999), this.hsv[1], this.hsv[2]], window, cx));
        });
        let pure = |hue: f32| hsla(from_hsv([hue, 1., 1.]));
        let rainbow: Vec<AnyElement> = (0..6)
            .map(|sixth| {
                let (from, to) = (pure(sixth as f32 / 6.), pure((sixth + 1) as f32 / 6.));
                let shade = linear_gradient(90., linear_color_stop(from, 0.), linear_color_stop(to, 1.));
                div()
                    .flex_1()
                    .h_full()
                    .bg(shade)
                    .when(sixth == 0, |this| this.rounded_l(px(6.)))
                    .when(sixth == 5, |this| this.rounded_r(px(6.)))
                    .into_any_element()
            })
            .collect();
        column()
            // Before the field, which keeps Enter to itself.
            .capture_key_down(cx.listener(|this, event: &KeyDownEvent, _, cx| {
                if event.keystroke.key == "enter" {
                    cx.stop_propagation();
                    layers::close(this.layer, cx);
                }
            }))
            .w(px(232.))
            .p(px(12.))
            .gap(px(12.))
            .rounded(px(9.))
            .border_1()
            .border_color(look.border)
            .bg(look.card)
            .shadow_lg()
            .css_blur()
            .child(
                square
                    .role(Role::Slider)
                    .aria_label("Saturation and brightness")
                    .aria_value(format!("{:.0}%, {:.0}%", saturation * 100., value * 100.))
                    .focusable()
                    .tab_index(0)
                    .focus_visible(|style| style.ring(&look))
                    .on_key_down(cx.listener(|this, event, window, cx| this.key(true, event, window, cx)))
                    .h(px(140.))
                    .rounded(px(4.))
                    .bg(pure(hue))
                    .child(shade(90., gpui::white(), gpui::white().opacity(0.)))
                    .child(shade(180., gpui::black().opacity(0.), gpui::black()))
                    .child(knob(from_hsv(self.hsv), saturation, 1. - value)),
            )
            .child(
                strip
                    .role(Role::Slider)
                    .aria_label("Hue")
                    .aria_numeric_value((hue * 360.).round().into())
                    .aria_min_numeric_value(0.)
                    .aria_max_numeric_value(360.)
                    .focusable()
                    .tab_index(0)
                    .focus_visible(|style| style.ring(&look))
                    .on_key_down(cx.listener(|this, event, window, cx| this.key(false, event, window, cx)))
                    .flex()
                    .h(px(12.))
                    .rounded_full()
                    .children(rainbow)
                    .child(knob(from_hsv([hue, 1., 1.]), hue, 0.5)),
            )
            .child(Field::new(&self.text, "Color as hexadecimal").mono())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_colour_survives_the_picker() {
        for hex in [0x000000, 0xffffff, 0x808080, 0x346bf1, 0xff6467, 0x34d399, 0xfbbf24, 0xff00ff] {
            let color = Color::hex(hex);
            assert_eq!(from_hsv(to_hsv(color)).to_hex(), color.to_hex());
        }
    }
}
