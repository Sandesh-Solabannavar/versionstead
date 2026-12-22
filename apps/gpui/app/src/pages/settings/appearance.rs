//! "Appearance": themes, contrast, motion and type, saved on this device only.

use std::{
    hash::{BuildHasher, Hasher},
    rc::Rc,
};

use gpui::{
    App, Context, InteractiveElement, IntoElement, KeyDownEvent, MouseButton, MouseMoveEvent, MouseUpEvent,
    ParentElement, Pixels, Point, Render, RenderOnce, Role, SharedString, Stateful,
    StatefulInteractiveElement, Styled, Window, canvas, div, point, prelude::FluentBuilder, relative,
};
use versionstead_core::appearance::{
    Appearance, Color, ContentWidth, INTERFACE_FONTS, MAX_CUSTOM_THEMES, MONOSPACE_FONTS, Mode, Theme,
    ThemeDefinition, new_theme, resolve_palette,
};

use super::{
    appearance_previews::{PanelPreview, PreviewColors, orb, wireframe},
    controls::{SettingGroup, SettingRow},
    theme_dialogs,
};
use crate::{
    nav::Route,
    pages::shared::error_text,
    prefs::{self, prefs},
    ui::{
        Button, Glyph, Look, LookExt, Place2D, Select, Switch, column, inline, look, mix, px, row, tooltip,
    },
};

pub struct Section {
    error: Option<SharedString>,
}
impl Section {
    pub fn new(_: &Route, _: &mut Window, _: &mut Context<Self>) -> Self {
        Self { error: None }
    }
    pub fn navigate(&mut self, _: &Route, _: &mut Window, _: &mut Context<Self>) {}

    /// Opens the editor on a copy of `source`, or of the palettes in use.
    fn create(&mut self, source: Option<&ThemeDefinition>, window: &mut Window, cx: &mut Context<Self>) {
        let prefs = prefs(cx);
        if prefs.custom_themes.len() >= MAX_CUSTOM_THEMES {
            self.error = Some("Remove a custom theme before adding another. The limit is 50.".into());
            return cx.notify();
        }
        // The standard library's hasher keys are its source of random numbers.
        let random = || std::hash::RandomState::new().build_hasher().finish();
        let id = format!("custom-{:016x}{:016x}", random(), random());
        let draft = new_theme(id, source, &prefs.halves, &prefs.themes());
        self.edit(draft, window, cx);
    }
    fn edit(&mut self, theme: ThemeDefinition, window: &mut Window, cx: &mut Context<Self>) {
        let saved = self.saved(cx);
        theme_dialogs::edit(theme, saved, window, cx);
    }
    /// What a dialog calls once its theme is saved: the message above the cards no longer holds.
    fn saved(&self, cx: &Context<Self>) -> impl Fn(&mut App) + 'static {
        let this = cx.weak_entity();
        move |cx| {
            let _ = this.update(cx, |this, cx| {
                this.error = None;
                cx.notify();
            });
        }
    }

    fn themes(&self, look: &Look, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        let columns = if narrow(window) { 2 } else { 3 };
        let action = |id: &'static str, icon: &'static str, label: &'static str| {
            Button::new(id).icon(icon).label(label).px(px(8.)).font_size(look, 11.)
        };
        let head = row()
            .justify_between()
            .gap(px(8.))
            .mb(px(12.))
            .child(
                div()
                    .id("themes")
                    .role(Role::Heading)
                    .aria_label("Themes")
                    .mx(px(16.))
                    .medium()
                    .muted_text(look)
                    .child("Themes"),
            )
            .child(
                row()
                    .gap(px(8.))
                    .child(
                        action("create", "paintbrush", "Create theme")
                            .on_press(cx.listener(|this, _, window, cx| this.create(None, window, cx))),
                    )
                    .child(action("import", "plus", "Add theme").on_press(cx.listener(
                        |this, _, window, cx| {
                            let saved = this.saved(cx);
                            theme_dialogs::import(saved, window, cx);
                        },
                    ))),
            );
        let themes = prefs(cx).themes().into_iter();
        let cards: Vec<_> = themes.map(|theme| self.theme_card(look, theme, cx).into_any_element()).collect();
        div()
            .mt(px(28.))
            .child(head)
            .child(div().grid().grid_cols(columns).gap(px(10.)).children(cards))
            .children(self.error.clone().map(|error| div().mt(px(13.)).child(error_text(look, error))))
    }
    fn theme_card(&self, look: &Look, theme: ThemeDefinition, cx: &mut Context<Self>) -> impl IntoElement {
        let prefs = prefs(cx);
        let custom = prefs.custom_themes.iter().any(|other| other.id == theme.id);
        let balls = [Mode::Light, Mode::Dark].map(|mode| {
            let selected = prefs.halves.get(mode) == theme.id;
            let mut colors = PreviewColors::new(theme.half(mode));
            if theme.id == "default" {
                let (accent, action) = match mode {
                    Mode::Light => (0xf4f4f5, 0x4f46e5),
                    Mode::Dark => (0x1c1c1f, 0x8b9cff),
                };
                (colors.accent, colors.action) = (Color::hex(accent), Color::hex(action));
            }
            let id = theme.id.clone();
            row()
                .id(mode.as_str())
                .role(Role::Button)
                .aria_label(format!("Use {} {} mode", theme.label, mode.as_str()))
                .aria_toggled(selected.into())
                .relative()
                .justify_center()
                .size(px(68.))
                .rounded_full()
                .cursor_pointer()
                .focusable()
                .tab_index(0)
                .focus_visible(|style| style.ring(look))
                .tooltip(tooltip(format!("Use for {} mode only", mode.as_str())))
                .on_click(move |_, _, cx| choose(&id, &[mode], cx))
                .child(orb(look, colors, mode))
                .when(selected, |this| {
                    // An element's own border is painted over its children, and the badge covers the ring.
                    let ring =
                        div().absolute().inset_0().rounded_full().border_2().border_color(look.primary);
                    this.child(ring).child(
                        row()
                            .absolute()
                            .bottom(px(2.))
                            .right(px(2.))
                            .justify_center()
                            .size(px(20.))
                            .rounded_full()
                            .border_1()
                            .border_color(look.border)
                            .bg(look.background)
                            .child(Glyph::new(if mode == Mode::Light { "sun" } else { "moon" }).size(12.)),
                    )
                })
        });
        let tool = |id: &'static str, icon: &'static str, tip: &'static str| {
            icon_button(id, icon, format!("{id} {}", theme.label)).tooltip(tip)
        };
        let tools = row()
            .flex_none()
            .gap(px(2.))
            .when(custom, |this| {
                let (edited, removed) = (theme.clone(), theme.clone());
                this.child(
                    tool("Edit", "pencil", "Edit theme").on_press(
                        cx.listener(move |this, _, window, cx| this.edit(edited.clone(), window, cx)),
                    ),
                )
                .child(
                    tool("Remove", "trash-2", "Remove theme")
                        .on_click(move |window, cx| theme_dialogs::remove(removed.clone(), window, cx)),
                )
            })
            .child({
                let source = theme.clone();
                tool("Duplicate", "copy", "Duplicate theme")
                    .on_press(cx.listener(move |this, _, window, cx| this.create(Some(&source), window, cx)))
            });
        let id = theme.id.clone();
        div()
            .id(SharedString::from(theme.id))
            .min_w_0()
            .px(px(12.))
            .pt(px(8.))
            .pb(px(10.))
            .rounded(px(14.))
            .border_1()
            .border_color(look.border)
            .bg(look.card)
            .hover(|style| style.bg(mix(look.accent, 0.4, look.card)))
            .child(row().justify_center().gap(px(10.)).pt(px(4.)).pb(px(10.)).children(balls))
            .child(
                row()
                    .gap(px(6.))
                    .child(
                        div()
                            .id("use")
                            .role(Role::Button)
                            .aria_label(format!("Use {} theme", theme.label))
                            .flex_1()
                            .min_w_0()
                            .py(px(3.))
                            .rounded(px(4.))
                            .strong()
                            .cursor_pointer()
                            .focusable()
                            .tab_index(0)
                            .focus_visible(|style| style.ring(look))
                            .on_click(move |_, _, cx| choose(&id, &[Mode::Light, Mode::Dark], cx))
                            .child(theme.label),
                    )
                    .child(tools),
            )
    }
}
impl Render for Section {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let narrow = narrow(window);
        div()
            .child(div().mt(px(8.)).child(modes(&look, narrow, cx)))
            .child(self.themes(&look, window, cx))
            .child(interface(narrow, cx))
            .child(motion(narrow, window, cx))
            .child(typography(&look, narrow, cx))
            .child(div().mt(px(28.)).small(&look).muted_text(&look).child(format!(
                "Preferences stay on this device. System mode currently uses the {} palette. Typography \
                 previews are examples.",
                if look.dark { "dark" } else { "light" }
            )))
    }
}

/// Uses a theme for these modes.
pub(super) fn choose(id: &str, modes: &[Mode], cx: &mut App) {
    prefs::update(cx, |prefs| {
        for mode in modes {
            match mode {
                Mode::Light => prefs.halves.light = id.into(),
                Mode::Dark => prefs.halves.dark = id.into(),
            }
        }
    });
}
fn change(cx: &mut App, change: impl FnOnce(&mut Appearance)) {
    prefs::update(cx, |prefs| change(&mut prefs.appearance));
}

/// The three cards that choose between the system's mode, light and dark.
fn modes(look: &Look, narrow: bool, cx: &App) -> impl IntoElement {
    let prefs = prefs(cx);
    let themes = prefs.themes();
    let colors = |mode| PreviewColors::new(resolve_palette(&prefs.halves, &themes, mode));
    let cards = [(Theme::System, "System"), (Theme::Light, "Light"), (Theme::Dark, "Dark")];
    div()
        .id("modes")
        .role(Role::Group)
        .aria_label("Appearance modes")
        .grid()
        .grid_cols(3)
        .gap(px(10.))
        .children(cards.map(|(theme, label)| {
            let selected = prefs.theme == theme;
            let panes = match theme {
                Theme::System => vec![colors(Mode::Light), colors(Mode::Dark)],
                Theme::Light => vec![colors(Mode::Light)],
                Theme::Dark => vec![colors(Mode::Dark)],
            };
            let border = if selected { 2. } else { 1. };
            div()
                .id(label)
                .role(Role::Button)
                .aria_label(format!("{label} theme"))
                .aria_toggled(selected.into())
                .min_w_0()
                // The chosen card's second border pixel comes out of its padding.
                .p(px(if narrow { 5. } else { 9. } - border))
                .pb(px(if narrow { 5. } else { 7. } - border))
                .rounded(px(14.))
                .border(px(border))
                .border_color(if selected { look.primary } else { look.border })
                .bg(look.card)
                .text_color(if selected { look.foreground } else { look.muted_foreground })
                .hover(|style| style.bg(mix(look.accent, 0.4, look.card)))
                .cursor_pointer()
                .focusable()
                .tab_index(0)
                .focus_visible(|style| style.ring(look))
                .on_click(move |_, _, cx| prefs::update(cx, |prefs| prefs.theme = theme))
                .child(wireframe(look, if narrow { 80. } else { 112. }, panes))
                .child(row().justify_center().pt(px(6.)).font_size(look, 12.).medium().child(label))
        }))
}

fn interface(narrow: bool, cx: &App) -> impl IntoElement {
    let Appearance { contrast, glass_opacity, content_width, .. } = prefs(cx).appearance;
    let widths = [
        (ContentWidth::Comfortable, "Comfortable"),
        (ContentWidth::Wide, "Wide"),
        (ContentWidth::Full, "Full"),
    ];
    SettingGroup::new("Interface")
        .child(
            setting(narrow, "Contrast", "Adjust the contrast of colors and borders across the interface.")
                .child(control(
                    (contrast != 100)
                        .then(|| reset("contrast", |cx| change(cx, |appearance| appearance.contrast = 100))),
                    Range::new("Contrast", contrast, [50, 200, 5], "%", |value, cx| {
                        change(cx, |appearance| appearance.contrast = value);
                    }),
                )),
        )
        .child(
            setting(
                narrow,
                "Glass opacity",
                "Higher values make menus, dialogs, and evidence panels more solid.",
            )
            .child(control(
                (glass_opacity != 80).then(|| {
                    reset("glass opacity", |cx| change(cx, |appearance| appearance.glass_opacity = 80))
                }),
                Range::new("Glass opacity", glass_opacity, [40, 100, 5], "%", |value, cx| {
                    change(cx, |appearance| appearance.glass_opacity = value);
                }),
            )),
        )
        .child(
            setting(narrow, "Content width", "Set how wide monitoring pages can grow on large screens.")
                .child(control(
                    (content_width != ContentWidth::Comfortable).then(|| {
                        reset("content width", |cx| {
                            change(cx, |appearance| appearance.content_width = ContentWidth::Comfortable);
                        })
                    }),
                    select("Content width", content_width, widths, |appearance, width| {
                        appearance.content_width = width;
                    }),
                )),
        )
        .child(
            setting(narrow, "Compact rows", "Reduce package table spacing to show more evidence at once.")
                .child(Switch::new("compact", "Compact rows", prefs(cx).compact, |on, _, cx| {
                    prefs::update(cx, |prefs| prefs.compact = on);
                })),
        )
}
fn motion(narrow: bool, window: &Window, cx: &App) -> impl IntoElement {
    let still = prefs(cx).reduced_motion;
    let ms = prefs(cx).appearance.panel_animation_ms;
    let small = window.viewport_size().width <= px(900.);
    SettingGroup::new("Motion")
        .child(
            setting(narrow, "Panel animations", "Set how fast evidence panels open and close.").child(
                row()
                    // The preview gives way to the reset button, until there is no room for either.
                    .min_w_0()
                    .when(small, |this| this.flex_wrap())
                    .justify_end()
                    .gap(px(10.))
                    .child(PanelPreview { ms: if still { 0 } else { ms } })
                    .child(control(
                        (ms != 0).then(|| {
                            reset("panel animations", |cx| {
                                change(cx, |appearance| appearance.panel_animation_ms = 0);
                            })
                        }),
                        Range::new("Panel animation duration", ms, [0, 400, 25], " ms", |value, cx| {
                            change(cx, |appearance| appearance.panel_animation_ms = value);
                        }),
                    )),
            ),
        )
        .child(
            setting(
                narrow,
                "Reduce motion",
                "Keep transitions still. Your system reduced-motion preference is also respected.",
            )
            .child(Switch::new("reduce", "Reduce motion", still, |on, _, cx| {
                prefs::update(cx, |prefs| prefs.reduced_motion = on);
            })),
        )
}
fn typography(look: &Look, narrow: bool, cx: &App) -> impl IntoElement {
    let appearance = &prefs(cx).appearance;
    let advanced = appearance.advanced_typography;
    let sizes = |from: u32, to: u32| (from..=to).map(|size| (size, format!("{size} px")));
    let follow = || std::iter::once((0, "Follow interface".to_owned()));
    let fonts = |names: [&'static str; 6]| names.map(|name| (name, name));
    SettingGroup::new("Typography")
        .action(labelled_switch(look, "Advanced", "Advanced typography", advanced, |on, cx| {
            change(cx, |appearance| appearance.advanced_typography = on);
        }))
        .child(
            column()
                .child(
                    setting(
                        narrow,
                        "Interface font",
                        "Navigation, settings, package labels, and evidence summaries.",
                    )
                    .child(
                        row()
                            .min_w_0()
                            .gap(px(10.))
                            .child(
                                select(
                                    "Interface font",
                                    appearance.interface_font,
                                    fonts(INTERFACE_FONTS),
                                    |appearance, font| appearance.interface_font = font,
                                )
                                .w(px(176.))
                                .flex_shrink(1.),
                            )
                            .child(
                                select(
                                    "Interface font size",
                                    appearance.interface_font_size,
                                    sizes(12, 20),
                                    |appearance, size| appearance.interface_font_size = size,
                                )
                                .min_w(px(104.))
                                .w(px(104.)),
                            ),
                    ),
                )
                .child(interface_sample(look, appearance.interface_font_size as f32)),
        )
        .child(
            column()
                .child(
                    setting(
                        narrow,
                        "Monospace font",
                        "Versions, package paths, commands, and collected input fingerprints.",
                    )
                    .child(
                        row()
                            .min_w_0()
                            .gap(px(10.))
                            .child(
                                select(
                                    "Monospace font",
                                    appearance.monospace_font,
                                    fonts(MONOSPACE_FONTS),
                                    |appearance, font| appearance.monospace_font = font,
                                )
                                .w(px(176.))
                                .flex_shrink(1.),
                            )
                            .child(
                                select(
                                    "Monospace font size",
                                    appearance.monospace_font_size,
                                    sizes(10, 18),
                                    |appearance, size| appearance.monospace_font_size = size,
                                )
                                .min_w(px(104.))
                                .w(px(104.)),
                            ),
                    ),
                )
                .child(code_sample(look, appearance.monospace_font_size as f32)),
        )
        .children(advanced.then(|| {
            setting(
                narrow,
                "Package table font size",
                "Override the interface size for installed tools and dependency tables.",
            )
            .child(select(
                "Package table font size",
                appearance.table_font_size,
                follow().chain(sizes(10, 18)),
                |appearance, size| appearance.table_font_size = size,
            ))
        }))
        .children(advanced.then(|| {
            setting(
                narrow,
                "Evidence panel font size",
                "Override the interface size inside package and release detail panels.",
            )
            .child(select(
                "Evidence panel font size",
                appearance.evidence_font_size,
                follow().chain(sizes(12, 20)),
                |appearance, size| appearance.evidence_font_size = size,
            ))
        }))
        .children(advanced.then(|| {
            setting(
                narrow,
                "Reset typography",
                "Restore default font families, sizes, and surface overrides.",
            )
            .child(Button::new("reset-typography").label("Reset typography").on_click(
                |_, cx| {
                    change(cx, |appearance| {
                        let Appearance { contrast, glass_opacity, panel_animation_ms, content_width, .. } =
                            *appearance;
                        let Appearance { word_wrap, advanced_typography, .. } = *appearance;
                        *appearance = Appearance {
                            contrast,
                            glass_opacity,
                            panel_animation_ms,
                            content_width,
                            word_wrap,
                            advanced_typography,
                            ..Appearance::default()
                        };
                    });
                },
            ))
        }))
        .child(
            setting(
                narrow,
                "Word wrap",
                "Wrap long package names, paths, version details, and code previews.",
            )
            .child(Switch::new("wrap", "Word wrap", appearance.word_wrap, |on, _, cx| {
                change(cx, |appearance| appearance.word_wrap = on);
            })),
        )
}

/// Whether a control goes below its text and the themes into two columns.
fn narrow(window: &Window) -> bool {
    window.viewport_size().width <= px(700.)
}
/// A setting's row, waiting for its control.
struct Setting {
    narrow: bool,
    label: &'static str,
    text: &'static str,
}
fn setting(narrow: bool, label: &'static str, text: &'static str) -> Setting {
    Setting { narrow, label, text }
}
impl Setting {
    fn child(self, control: impl IntoElement) -> SettingRow {
        let Self { narrow, label, text } = self;
        if !narrow {
            return SettingRow::new(label, text).child(control);
        }
        SettingRow::new(label, div().child(text).child(row().justify_end().mt(px(12.)).child(control)))
    }
}

/// The box a type sample stands in.
fn sample(look: &Look) -> gpui::Div {
    div()
        .mx(px(16.))
        .mb(px(16.))
        .min_w_0()
        .rounded(px(8.))
        .border_1()
        .border_color(look.border)
        .bg(look.background)
}
fn interface_sample(look: &Look, font: f32) -> impl IntoElement {
    let tag = |text: &'static str| {
        div()
            .px(px(5.))
            .rounded(px(4.))
            .border_1()
            .border_color(look.border)
            .bg(look.primary_soft)
            .child(text)
    };
    let words = |text: &'static str| text.split(' ').map(|word| div().child(word).into_any_element());
    let parts = (words("Review"))
        .chain([tag("react").into_any_element()])
        .chain(words("in"))
        .chain([row().child(tag("package.json")).child(":").into_any_element()])
        .chain(words("a newer version is available."))
        .chain([tag("Read-only scan").text_size(px(font * 0.8)).text_color(look.info).into_any_element()]);
    sample(look)
        .p(px(12.))
        .text_size(px(font))
        // The tags' 1px padding and border fill the rest of the 1.6 line.
        .line_height(relative(1.3))
        .child(
            inline(parts).items_center().gap_x(px(font * 0.278)).gap_y(px(font * 0.3)).min_h(px(font * 1.6)),
        )
}
fn code_sample(look: &Look, font: f32) -> impl IntoElement {
    let code = "{\n  \"dependencies\": {\n    \"react\": \"^19.3.0\",\n    \"@tanstack/react-router\": \"^1.170.41\"\n  }\n}";
    let wrap = look.word_wrap;
    let command = |mark: &'static str, text: &'static str| {
        div()
            .flex()
            .when(!wrap, |this| this.whitespace_nowrap())
            .child(div().flex_none().text_color(look.link).child(mark))
            // One character of the font apart, as a space is.
            .child(div().min_w_0().ml(px(font * 0.6)).child(text))
    };
    sample(look)
        .bg(look.code_background)
        .text_color(look.code_foreground)
        .font_family(look.mono)
        .text_size(px(font))
        .line_height(relative(1.5))
        .child(
            row()
                .justify_between()
                .flex_wrap()
                .gap(px(8.))
                .px(px(12.))
                .py(px(10.))
                .border_b_1()
                .border_color(look.border)
                .text_size(px(font * 0.85))
                .child("package.json")
                .child(div().muted_text(look).child("Version evidence")),
        )
        .child(
            div()
                .id("code")
                .p(px(12.))
                .when(!wrap, |this| this.whitespace_nowrap().overflow_x_scroll())
                .children(code.lines().map(|line| div().child(line))),
        )
        .child(
            div()
                .id("command")
                .mx(px(10.))
                .mb(px(10.))
                .p(px(12.))
                .rounded(px(8.))
                .border_1()
                .border_color(look.border)
                .line_height(relative(1.8))
                .when(!wrap, |this| this.overflow_x_scroll())
                .child(command("›", "pnpm outdated"))
                .child(command("✓", "Scan finished · package files were not changed.")),
        )
}

/// `.appearance-control`: a control after the button that puts it back to its default.
fn control(reset: Option<Button>, element: impl IntoElement) -> impl IntoElement {
    row().flex_none().justify_end().gap(px(10.)).children(reset).child(element)
}
/// Shown only while the setting differs from its default.
fn reset(name: &'static str, click: impl Fn(&mut App) + 'static) -> Button {
    let label = format!("Reset {name}");
    icon_button("reset", "rotate-ccw", label.clone()).tooltip(label).on_click(move |_, cx| click(cx))
}
fn icon_button(id: &'static str, icon: &'static str, label: String) -> Button {
    Button::new(id).ghost().icon(icon).aria_label(label).w(px(42.))
}
fn select<T: Clone + PartialEq + 'static>(
    label: &'static str,
    value: T,
    options: impl IntoIterator<Item = (T, impl Into<SharedString>)>,
    set: impl Fn(&mut Appearance, T) + 'static,
) -> Select<T> {
    Select::new(label, label, value, options, move |value: &T, _, cx| {
        change(cx, |appearance| set(appearance, value.clone()));
    })
}
/// `.appearance-inline-switch`: a switch after its name, which works it too.
pub(super) fn labelled_switch(
    look: &Look,
    text: &'static str,
    label: &'static str,
    on: bool,
    change: impl Fn(bool, &mut App) + 'static,
) -> impl IntoElement {
    let change = Rc::new(change);
    let click = change.clone();
    row()
        .gap(px(8.))
        .font_size(look, 12.)
        .muted_text(look)
        .child(div().id(text).on_click(move |_, _, cx| click(!on, cx)).child(text))
        .child(Switch::new(label, label, on, move |on, _, cx| change(on, cx)))
}

type Slide = Rc<dyn Fn(u32, &mut App)>;
/// A slider in steps, with its value before it.
#[derive(IntoElement)]
struct Range {
    label: &'static str,
    value: u32,
    /// The lowest and the highest value, and the step between two.
    scale: [u32; 3],
    unit: &'static str,
    change: Slide,
}
impl Range {
    fn new(
        label: &'static str,
        value: u32,
        scale: [u32; 3],
        unit: &'static str,
        change: impl Fn(u32, &mut App) + 'static,
    ) -> Self {
        Self { label, value, scale, unit, change: Rc::new(change) }
    }
}
/// The knob's width, and the track's.
const KNOB: f32 = 14.;
const TRACK: f32 = 144.;
/// The step nearest to a place along the track; the knob's middle never leaves it.
fn step_at(along: f32, [min, max, step]: [u32; 3]) -> u32 {
    let share = ((along * TRACK - KNOB / 2.) / (TRACK - KNOB)).clamp(0., 1.);
    min + (share * (max - min) as f32 / step as f32).round() as u32 * step
}
/// Where a key takes a slider, as a browser's own does.
fn step_by_key(key: &str, value: u32, [min, max, step]: [u32; 3]) -> Option<u32> {
    let page = ((max - min) / 10).max(step);
    let next = match key {
        "right" | "up" => value + step,
        "left" | "down" => value.saturating_sub(step),
        "pageup" => value + page,
        "pagedown" => value.saturating_sub(page),
        "home" => min,
        "end" => max,
        _ => return None,
    };
    Some(next.clamp(min, max))
}
impl RenderOnce for Range {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let Self { label, value, scale, unit, change } = self;
        let share = (value - scale[0]) as f32 / (scale[1] - scale[0]) as f32;
        let dragged = change.clone();
        let track = pointer_area(label, window, cx, move |at, _, cx| {
            let next = step_at(at.x, scale);
            // Every new value is saved, so a move within one step must not count.
            if next != value {
                dragged(next, cx);
            }
        });
        let knob = share * (TRACK - KNOB);
        row()
            .gap(px(10.))
            .child(
                div()
                    // "250 ms" takes two lines in it, as on the web.
                    .flex_none()
                    .w(px(54.))
                    .px(px(8.))
                    .py(px(3.))
                    .rounded(px(6.))
                    .bg(look.muted)
                    .text_color(look.foreground)
                    .mono(&look)
                    .strong()
                    .text_center()
                    .child(format!("{value}{unit}")),
            )
            .child(
                track
                    .role(Role::Slider)
                    .aria_label(label)
                    .aria_numeric_value(value.into())
                    .aria_min_numeric_value(scale[0].into())
                    .aria_max_numeric_value(scale[1].into())
                    .aria_numeric_value_step(scale[2].into())
                    .w(px(TRACK))
                    .h(px(20.))
                    .rounded(px(4.))
                    .focusable()
                    .tab_index(0)
                    .focus_visible(|style| style.ring(&look))
                    .on_key_down(move |event: &KeyDownEvent, _, cx| {
                        if event.keystroke.modifiers.modified() {
                            return;
                        }
                        if let Some(next) = step_by_key(&event.keystroke.key, value, scale) {
                            cx.stop_propagation();
                            if next != value {
                                change(next, cx);
                            }
                        }
                    })
                    .child(
                        div()
                            .absolute()
                            .top(px(7.))
                            .h(px(6.))
                            .w_full()
                            .rounded_full()
                            .bg(look.control_border)
                            .child(div().h_full().w(relative(share)).rounded_l(px(3.)).bg(look.primary)),
                    )
                    .child(
                        div()
                            .absolute()
                            .top(px(3.))
                            .left(px(knob))
                            .size(px(KNOB))
                            .rounded_full()
                            .border_2()
                            .border_color(look.primary)
                            .bg(look.card),
                    ),
            )
    }
}

/// An element that reports where the pointer is while it is pressed there and dragged, also outside it:
/// 0 to 1 along each side.
pub(super) fn pointer_area(
    id: &'static str,
    window: &mut Window,
    cx: &mut App,
    moved: impl Fn(Point<f32>, &mut Window, &mut App) + 'static,
) -> Stateful<gpui::Div> {
    let held = window.use_keyed_state((id, 0_usize), cx, |_, _| false);
    let place = window.use_keyed_state((id, 1_usize), cx, |_, _| Place2D::default()).read(cx).clone();
    let track = place.track();
    let moved = Rc::new(move |at: Point<Pixels>, window: &mut Window, cx: &mut App| {
        let bounds = place.get();
        let along = |at: Pixels, from: Pixels, length: Pixels| ((at - from) / length).clamp(0., 1.);
        let x = along(at.x, bounds.left(), bounds.size.width);
        moved(point(x, along(at.y, bounds.top(), bounds.size.height)), window, cx);
    });
    let (pressed, dragged) = (held.clone(), moved.clone());
    let follow = canvas(
        |_, _, _| {},
        move |_, _, window, cx| {
            if !*held.read(cx) {
                return;
            }
            window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
                if phase.capture() && event.pressed_button == Some(MouseButton::Left) {
                    dragged(event.position, window, cx);
                }
            });
            window.on_mouse_event(move |_: &MouseUpEvent, phase, _, cx| {
                if phase.capture() {
                    held.write(cx, false);
                }
            });
        },
    );
    div()
        .id(id)
        .relative()
        .cursor_pointer()
        .on_mouse_down(MouseButton::Left, move |event, window, cx| {
            pressed.write(cx, true);
            moved(event.position, window, cx);
        })
        .child(track)
        .child(follow.absolute())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slider_reaches_both_ends_and_stays_on_its_steps() {
        let contrast = [50, 200, 5];
        assert_eq!(step_at(0., contrast), 50);
        assert_eq!(step_at(1., contrast), 200);
        assert_eq!(step_at(0.5, contrast) % 5, 0);
        assert_eq!(step_by_key("right", 200, contrast), Some(200));
        assert_eq!(step_by_key("left", 50, contrast), Some(50));
        assert_eq!(step_by_key("left", 0, [0, 400, 25]), Some(0));
        assert_eq!(step_by_key("pageup", 100, contrast), Some(115));
        assert_eq!(step_by_key("a", 100, contrast), None);
    }
}
