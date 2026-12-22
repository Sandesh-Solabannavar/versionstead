//! Buttons, badges, switches, fields and other single controls.

use std::rc::Rc;

use gpui::{
    AnyElement, App, Canvas, ClickEvent, Div, ElementId, Entity, FocusHandle, Hsla, InteractiveElement,
    IntoElement, ParentElement, PathBuilder, Refineable, RenderOnce, Role, SharedString,
    StatefulInteractiveElement, StyleRefinement, Styled, Window, canvas, div, point, prelude::FluentBuilder,
    relative,
};
use gpui_component::input::{Input, InputState};
use versionstead_core::text::Tone;

use crate::theme::control_scale;

use super::{Glyph, Look, LookExt, look, mix, px, row, tooltip};

pub type Click = Rc<dyn Fn(&ClickEvent, &mut Window, &mut App)>;

#[derive(Clone, Copy, PartialEq, Eq, Default)]
pub enum Variant {
    /// Outlined, the web interface's default.
    #[default]
    Default,
    Primary,
    Ghost,
    Danger,
}
#[derive(Clone, Copy, PartialEq, Eq, Default)]
pub enum Size {
    /// 32px high, 13px text.
    #[default]
    Default,
    /// 28px high, 12px text.
    Small,
    /// `Small` with less padding.
    Compact,
}

#[derive(IntoElement)]
pub struct Button {
    id: ElementId,
    label: Option<SharedString>,
    icon: Option<SharedString>,
    icon_size: f32,
    trailing: Option<SharedString>,
    spin: bool,
    aria: Option<SharedString>,
    tooltip: Option<SharedString>,
    variant: Variant,
    size: Size,
    disabled: bool,
    inactive: bool,
    pressed: Option<bool>,
    expanded: Option<bool>,
    muted: bool,
    accent: bool,
    child: Option<AnyElement>,
    focus: Option<FocusHandle>,
    click: Option<Click>,
    style: StyleRefinement,
}
impl Button {
    pub fn new(id: impl Into<ElementId>) -> Self {
        Self {
            id: id.into(),
            label: None,
            icon: None,
            icon_size: 16.,
            trailing: None,
            spin: false,
            aria: None,
            tooltip: None,
            variant: Variant::Default,
            size: Size::Default,
            disabled: false,
            inactive: false,
            pressed: None,
            expanded: None,
            muted: false,
            accent: false,
            child: None,
            focus: None,
            click: None,
            style: StyleRefinement::default(),
        }
    }
    pub fn label(mut self, label: impl Into<SharedString>) -> Self {
        self.label = Some(label.into());
        self
    }
    /// A lucide icon before the label; alone it makes a square button.
    pub fn icon(mut self, name: impl Into<SharedString>) -> Self {
        self.icon = Some(name.into());
        self
    }
    pub fn icon_size(mut self, size: f32) -> Self {
        self.icon_size = size;
        self
    }
    pub fn trailing(mut self, name: impl Into<SharedString>) -> Self {
        self.trailing = Some(name.into());
        self
    }
    pub fn spin(mut self, on: bool) -> Self {
        self.spin = on;
        self
    }
    /// The name a screen reader hears when it is not the label.
    pub fn aria_label(mut self, label: impl Into<SharedString>) -> Self {
        self.aria = Some(label.into());
        self
    }
    pub fn tooltip(mut self, text: impl Into<SharedString>) -> Self {
        self.tooltip = Some(text.into());
        self
    }
    pub fn variant(mut self, variant: Variant) -> Self {
        self.variant = variant;
        self
    }
    pub fn primary(self) -> Self {
        self.variant(Variant::Primary)
    }
    pub fn ghost(self) -> Self {
        self.variant(Variant::Ghost)
    }
    pub fn danger(self) -> Self {
        self.variant(Variant::Danger)
    }
    pub fn size(mut self, size: Size) -> Self {
        self.size = size;
        self
    }
    pub fn small(self) -> Self {
        self.size(Size::Small)
    }
    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }
    /// Looks disabled and does nothing, but keeps focus, so its tooltip can say why.
    pub fn inactive(mut self, inactive: bool) -> Self {
        self.inactive = inactive;
        self
    }
    /// A toggle's state; a pressed one in a tab strip is filled.
    pub fn pressed(mut self, pressed: bool) -> Self {
        self.pressed = Some(pressed);
        self
    }
    pub fn expanded(mut self, expanded: bool) -> Self {
        self.expanded = Some(expanded);
        self
    }
    /// Muted text, for quiet icon buttons.
    pub fn muted(mut self) -> Self {
        self.muted = true;
        self
    }
    /// The accent colour for text, for a quiet button with news.
    pub fn accent(mut self) -> Self {
        self.accent = true;
        self
    }
    /// Anything in place of the label.
    pub fn content(mut self, child: impl IntoElement) -> Self {
        self.child = Some(child.into_any_element());
        self
    }
    /// For code that moves focus to this button.
    pub fn track_focus(mut self, focus: &FocusHandle) -> Self {
        self.focus = Some(focus.clone());
        self
    }
    pub fn on_click(mut self, click: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        self.click = Some(Rc::new(move |_, window, cx| click(window, cx)));
        self
    }
    /// With `cx.listener`, whose closure also takes the event.
    pub fn on_press(mut self, click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static) -> Self {
        self.click = Some(Rc::new(click));
        self
    }
}
impl Styled for Button {
    fn style(&mut self) -> &mut StyleRefinement {
        &mut self.style
    }
}
impl RenderOnce for Button {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let (border, background, text, hover) = match self.variant {
            Variant::Default => (
                look.input,
                if look.dark { look.input.opacity(0.32) } else { look.popover },
                look.foreground,
                look.accent.opacity(0.5),
            ),
            Variant::Primary => {
                (look.primary, look.primary, look.primary_foreground, look.primary.opacity(0.9))
            }
            Variant::Ghost => {
                (Hsla::transparent_black(), Hsla::transparent_black(), look.foreground, look.accent)
            }
            Variant::Danger => {
                (look.destructive, look.destructive, Hsla::white(), look.destructive.opacity(0.9))
            }
        };
        // A pressed button looks the same under the pointer.
        let pressed = mix(look.foreground, 0.09, look.card);
        let (background, hover) =
            if self.pressed == Some(true) { (pressed, pressed) } else { (background, hover) };
        let text = match self {
            Self { accent: true, .. } => look.primary,
            Self { muted: true, .. } => look.muted_foreground,
            _ => text,
        };
        // The web fades a disabled button as one picture. GPUI fades each layer, which dims the text twice,
        // so a filled button takes the colours the picture would have.
        let filled = self.disabled && matches!(self.variant, Variant::Primary | Variant::Danger);
        let faded = |color: Hsla| if filled { mix(color, 0.6, look.background) } else { color };
        let (border, background, text) = (faded(border), faded(background), faded(text));
        let square = self.label.is_none() && self.child.is_none() && self.trailing.is_none();
        let (height, padding, gap, font) = match self.size {
            Size::Default => (32., 12., 8., 13.),
            Size::Small => (28., 10., 6., 12.),
            Size::Compact => (28., 8., 4., 12.),
        };
        let scale = control_scale(cx);
        let (height, padding, gap, icon_size) =
            (height * scale, padding * scale, gap * scale, self.icon_size * scale);
        let (disabled, inactive) = (self.disabled, self.inactive);
        let name = self.aria.or_else(|| self.label.clone());
        let mut button = div()
            .id(self.id)
            .role(Role::Button)
            .when_some(name, |this, name| this.aria_label(name))
            .when_some(self.pressed, |this, pressed| this.aria_selected(pressed))
            .when_some(self.expanded, |this, expanded| this.aria_expanded(expanded))
            .relative()
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .gap(px(gap))
            .h(px(height))
            .map(|this| if square { this.w(px(height)) } else { this.px(px(padding)) })
            .rounded(px(8.))
            .border_1()
            .border_color(border)
            .bg(background)
            .text_color(text)
            .font_size(&look, font)
            .medium()
            .whitespace_nowrap()
            .when(matches!(self.variant, Variant::Default | Variant::Primary), |this| {
                this.shadow_xs().css_blur()
            })
            .map(|this| {
                if disabled {
                    this.when(!filled, |this| this.opacity(0.6))
                } else {
                    match &self.focus {
                        // A tracked handle brings its own tab stop, in place of the element's.
                        Some(focus) => this.track_focus(&focus.clone().tab_stop(true)),
                        None => this.focusable(),
                    }
                    .tab_index(0)
                    .map(|this| {
                        if inactive { this.opacity(0.6).cursor_not_allowed() } else { this.cursor_pointer() }
                    })
                    .hover(move |style| style.bg(hover))
                    .focus_visible(|style| style.ring(&look))
                }
            })
            .children(self.icon.map(|icon| Glyph::new(icon).size(icon_size).color(text).spin(self.spin)))
            .children(self.child)
            .children(self.label)
            .children(self.trailing.map(|icon| Glyph::new(icon).size(icon_size).color(text)))
            .when_some(self.tooltip, |this, text| {
                this.when(inactive, |this| this.aria_description(text.clone())).tooltip(tooltip(text))
            })
            .when_some(self.click.filter(|_| !disabled), |this, click| {
                this.on_click(move |event, window, cx| {
                    cx.stop_propagation();
                    if !inactive {
                        click(event, window, cx);
                    }
                })
            });
        button.style().refine(&self.style);
        button
    }
}

/// `.text-link`: underlined text that acts as a link or a quiet button. 11px unless restyled.
#[derive(IntoElement)]
pub struct TextLink {
    id: ElementId,
    label: SharedString,
    trailing: Option<SharedString>,
    aria: Option<SharedString>,
    click: Click,
    style: StyleRefinement,
}
impl TextLink {
    pub fn new(
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        click: impl Fn(&mut Window, &mut App) + 'static,
    ) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            trailing: None,
            aria: None,
            click: Rc::new(move |_, window, cx| click(window, cx)),
            style: StyleRefinement::default(),
        }
    }
    /// Opens an allowlisted web address in the browser.
    pub fn external(
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        url: impl Into<String>,
    ) -> Self {
        let url = url.into();
        Self::new(id, label, move |_, cx| super::open_external(&url, cx))
    }
    pub fn trailing(mut self, icon: impl Into<SharedString>) -> Self {
        self.trailing = Some(icon.into());
        self
    }
    pub fn aria_label(mut self, label: impl Into<SharedString>) -> Self {
        self.aria = Some(label.into());
        self
    }
}
impl Styled for TextLink {
    fn style(&mut self) -> &mut StyleRefinement {
        &mut self.style
    }
}
impl RenderOnce for TextLink {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let click = self.click;
        let mut link = div()
            .id(self.id)
            .role(Role::Link)
            .aria_label(self.aria.unwrap_or_else(|| self.label.clone()))
            .flex()
            .flex_none()
            .items_center()
            .gap(px(6.))
            .focusable()
            .tab_index(0)
            .cursor_pointer()
            .text_color(look.link)
            .small(&look)
            .medium()
            .rounded(px(2.))
            .focus_visible(|style| style.ring(&look))
            // Drawn below the text, at the web interface's 4px offset.
            .child(div().border_b_1().border_color(look.link).child(self.label))
            .children(self.trailing.map(|icon| Glyph::new(icon).size(13.).color(look.link)))
            .on_click(move |event, window, cx| {
                cx.stop_propagation();
                click(event, window, cx);
            });
        link.style().refine(&self.style);
        link
    }
}

/// A small label. Neutral ones keep a border, because the fill is too close to the cards they sit on.
pub fn badge(look: &Look, tone: Tone, text: impl Into<SharedString>) -> Div {
    badge_frame(look, tone).child(text.into())
}
/// A badge's box, for one that also holds an icon.
pub fn badge_frame(look: &Look, tone: Tone) -> Div {
    let tint = if look.dark { 0.16 } else { 0.08 };
    let color = look.tone(tone);
    let base = row()
        .flex_none()
        .justify_center()
        .gap(px(4.))
        .min_h(px(20. * look.scale))
        .px(px(6. * look.scale))
        .rounded(px(4.))
        .border_1()
        .text_size(look.font(12.))
        .line_height(relative(4. / 3.))
        .medium()
        .whitespace_nowrap();
    match tone {
        Tone::Neutral => base.border_color(look.input).bg(look.background).text_color(look.foreground),
        // Opaque: a translucent warning tint drops orange text below 4.5:1 on the lighter surfaces.
        Tone::Warning => base.border_color(Hsla::transparent_black()).bg(look.warning_soft).text_color(color),
        _ => base.border_color(Hsla::transparent_black()).bg(color.opacity(tint)).text_color(color),
    }
}

/// A key's cap.
pub fn kbd(look: &Look, text: impl Into<SharedString>) -> Div {
    row()
        .flex_none()
        .justify_center()
        .h(px(20.))
        .min_w(px(20.))
        .px(px(6.))
        .rounded(px(4.))
        .border_1()
        .border_color(look.border)
        .bg(look.muted.opacity(0.6))
        .font_family(look.mono)
        .text_size(px(11.))
        .line_height(relative(1.))
        .medium()
        .text_color(look.muted_foreground)
        .child(text.into())
}

pub fn skeleton_box(look: &Look, id: impl Into<ElementId>, shape: impl FnOnce(Div) -> Div) -> AnyElement {
    use gpui::{Animation, AnimationExt};
    let block = shape(div().rounded(px(4.)).bg(look.muted_foreground.opacity(0.15)));
    if look.reduced_motion {
        return block.opacity(0.65).into_any_element();
    }
    let pulse = Animation::new(std::time::Duration::from_millis(1800)).repeat().with_max_fps(20.);
    block
        .with_animation(id, pulse, |this, delta| {
            this.opacity(0.45 + 0.4 * (1. - (delta * std::f32::consts::TAU).cos()) / 2.)
        })
        .into_any_element()
}

type Toggle = Rc<dyn Fn(bool, &mut Window, &mut App)>;
#[derive(IntoElement)]
pub struct Switch {
    id: ElementId,
    label: SharedString,
    checked: bool,
    disabled: bool,
    focus: Option<FocusHandle>,
    change: Toggle,
}
impl Switch {
    /// `label` is what a screen reader hears.
    pub fn new(
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        checked: bool,
        change: impl Fn(bool, &mut Window, &mut App) + 'static,
    ) -> Self {
        let (id, label, change) = (id.into(), label.into(), Rc::new(change));
        Self { id, label, checked, disabled: false, focus: None, change }
    }
    /// For code that moves focus to this switch.
    pub fn track_focus(mut self, focus: &FocusHandle) -> Self {
        self.focus = Some(focus.clone());
        self
    }
    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }
}
impl RenderOnce for Switch {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let color = if self.checked { look.primary } else { look.control_border };
        let (change, checked) = (self.change, self.checked);
        div()
            .id(self.id)
            .role(Role::Switch)
            .aria_label(self.label)
            .aria_toggled(if checked { gpui::Toggled::True } else { gpui::Toggled::False })
            .flex()
            .flex_none()
            .w(px(30.))
            .h(px(18.))
            .p(px(2.))
            .rounded_full()
            .border_1()
            .border_color(color)
            .bg(color)
            .child(div().size(px(12.)).rounded_full().bg(look.card).when(checked, |this| this.ml(px(12.))))
            .map(|this| {
                if self.disabled {
                    this.opacity(0.45)
                } else {
                    match &self.focus {
                        // A tracked handle brings its own tab stop, in place of the element's.
                        Some(focus) => this.track_focus(&focus.clone().tab_stop(true)),
                        None => this.focusable(),
                    }
                    .tab_index(0)
                    .cursor_pointer()
                    .focus_visible(|style| style.ring(&look))
                    .on_click(move |_, window, cx| change(!checked, window, cx))
                }
            })
    }
}

/// A native-looking checkbox: 16px unless `size` says otherwise.
#[derive(IntoElement)]
pub struct Checkbox {
    id: ElementId,
    label: SharedString,
    checked: bool,
    mixed: bool,
    disabled: bool,
    size: f32,
    focus: Option<FocusHandle>,
    change: Toggle,
}
impl Checkbox {
    pub fn new(
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        checked: bool,
        change: impl Fn(bool, &mut Window, &mut App) + 'static,
    ) -> Self {
        let (id, label, change) = (id.into(), label.into(), Rc::new(change));
        Self { id, label, checked, mixed: false, disabled: false, size: 16., focus: None, change }
    }
    /// Some of what it stands for is chosen.
    pub fn mixed(mut self, mixed: bool) -> Self {
        self.mixed = mixed;
        self
    }
    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }
    /// For code that moves focus to this checkbox.
    pub fn track_focus(mut self, focus: &FocusHandle) -> Self {
        self.focus = Some(focus.clone());
        self
    }
    pub fn size(mut self, size: f32) -> Self {
        self.size = size;
        self
    }
}
impl RenderOnce for Checkbox {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let (change, checked) = (self.change, self.checked);
        let on = checked || self.mixed;
        let (border, fill) = match (on, look.dark) {
            (true, _) => (look.primary, look.primary),
            (false, true) => (gpui::rgb(0x858585).into(), gpui::rgb(0x3b3b3b).into()),
            (false, false) => (gpui::rgb(0x767676).into(), Hsla::white()),
        };
        row()
            .id(self.id)
            .role(Role::CheckBox)
            .aria_label(self.label)
            .aria_toggled(match (self.mixed, checked) {
                (true, _) => gpui::Toggled::Mixed,
                (_, true) => gpui::Toggled::True,
                _ => gpui::Toggled::False,
            })
            .flex_none()
            .justify_center()
            .size(px(self.size))
            .rounded(px(2.5))
            .border_1()
            .border_color(border)
            .bg(fill)
            .when(on, |this| {
                let icon = if self.mixed { "minus-heavy" } else { "check-heavy" };
                this.child(Glyph::new(icon).size(self.size - 4.).color(look.primary_foreground))
            })
            .map(|this| {
                if self.disabled {
                    this.opacity(0.5)
                } else {
                    match &self.focus {
                        // A tracked handle brings its own tab stop, in place of the element's.
                        Some(focus) => this.track_focus(&focus.clone().tab_stop(true)),
                        None => this.focusable(),
                    }
                    .tab_index(0)
                    .cursor_pointer()
                    .focus_visible(|style| style.ring(&look))
                    .on_click(move |_, window, cx| {
                        cx.stop_propagation();
                        change(!checked, window, cx);
                    })
                }
            })
    }
}

/// A one-line text field around an input's state. A search field has a magnifier inside it.
#[derive(IntoElement)]
pub struct Field {
    state: Entity<InputState>,
    label: SharedString,
    search: bool,
    disabled: bool,
    readonly: bool,
    mono: bool,
    font: f32,
    trailing: Option<AnyElement>,
    style: StyleRefinement,
}
impl Field {
    /// `label` is what a screen reader hears.
    pub fn new(state: &Entity<InputState>, label: impl Into<SharedString>) -> Self {
        Self {
            state: state.clone(),
            label: label.into(),
            search: false,
            disabled: false,
            readonly: false,
            mono: false,
            font: 11.,
            trailing: None,
            style: StyleRefinement::default(),
        }
    }
    pub fn search(mut self) -> Self {
        self.search = true;
        self
    }
    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }
    pub fn readonly(mut self) -> Self {
        self.readonly = true;
        self
    }
    pub fn mono(mut self) -> Self {
        self.mono = true;
        self
    }
    /// 11px in the web interface, unless a place sets its own.
    pub fn font(mut self, font: f32) -> Self {
        self.font = font;
        self
    }
    /// Shown at the end of the field, such as a key hint.
    pub fn trailing(mut self, element: impl IntoElement) -> Self {
        self.trailing = Some(element.into_any_element());
        self
    }
}
impl Styled for Field {
    fn style(&mut self) -> &mut StyleRefinement {
        &mut self.style
    }
}
impl RenderOnce for Field {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        use gpui::Focusable;
        let look = look(cx);
        let focused = !self.disabled && self.state.focus_handle(cx).is_focused(window);
        // The input halves its own text while disabled, so the frame fades by itself.
        let border =
            if self.disabled { mix(look.control_border, 0.6, look.card) } else { look.control_border };
        let mut field = row()
            .w_full()
            .min_w_0()
            .h(px(32. * look.scale))
            .gap(px(if self.search { 6. } else { 8. }))
            .px(px(9.))
            .rounded(px(8.))
            .border_1()
            .border_color(border)
            .bg(look.card)
            .text_color(look.foreground)
            .font_size(&look, self.font)
            .when(focused, |this| {
                this.shadow(vec![gpui::BoxShadow {
                    color: look.ring,
                    offset: gpui::point(px(0.), px(0.)),
                    blur_radius: px(0.),
                    spread_radius: px(2.),
                    inset: false,
                }])
            })
            .when(self.search, |this| this.child(Glyph::new("search").size(14.).color(look.muted_foreground)))
            .child(
                Input::new(&self.state)
                    .appearance(false)
                    .bordered(false)
                    .focus_bordered(false)
                    .disabled(self.disabled)
                    .readonly(self.readonly)
                    .aria_label(self.label)
                    .h_full()
                    .p_0()
                    .text_size(look.font(self.font))
                    .when(self.mono, |this| this.font_family(look.mono)),
            )
            .children(self.trailing);
        field.style().refine(&self.style);
        field
    }
}

/// `.tabs`: a strip of buttons where one is pressed. Each has a label and an optional count.
pub fn tab_strip(look: &Look) -> Div {
    row().flex_none().gap(px(3.)).p(px(4.)).rounded(px(8.)).bg(look.muted)
}
/// One button of a tab strip.
pub fn tab(
    look: &Look,
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    count: Option<usize>,
    pressed: bool,
    click: impl Fn(&mut Window, &mut App) + 'static,
) -> Button {
    let label = label.into();
    let name = count.map_or_else(|| label.clone(), |count| format!("{label} {count}").into());
    let (look, text) = (*look, look.foreground);
    Button::new(id)
        .ghost()
        .small()
        .pressed(pressed)
        .aria_label(name)
        .content(
            row()
                .gap(px(6.))
                .text_color(text)
                .child(label)
                .children(count.map(|count| badge(&look, Tone::Neutral, count.to_string()))),
        )
        .on_click(click)
}

/// Chromium's `<details>` triangle; the one in a font sits differently in each.
fn disclosure(open: bool) -> Canvas<()> {
    canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            let corners = match open {
                true => [(0., 0.07), (0.5, 0.93), (1., 0.07)],
                false => [(0., 0.), (0.86, 0.5), (0., 1.)],
            };
            let at =
                |(x, y): (f32, f32)| bounds.origin + point(bounds.size.width * x, bounds.size.height * y);
            let mut path = PathBuilder::fill();
            path.add_polygon(&corners.map(at), true);
            if let Ok(path) = path.build() {
                window.paint_path(path, window.text_style().color);
            }
        },
    )
}

/// A line of text that hides behind a triangle, like HTML's `<details>`. It keeps its own state.
#[derive(IntoElement)]
pub struct Details {
    id: ElementId,
    summary: AnyElement,
    label: SharedString,
    marker: bool,
    body: Option<Box<dyn FnOnce(&mut Window, &mut App) -> AnyElement>>,
    style: StyleRefinement,
}
impl Details {
    /// `label` is what a screen reader hears; `body` is built only while open.
    pub fn new(
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        summary: impl IntoElement,
        body: impl FnOnce(&mut Window, &mut App) -> AnyElement + 'static,
    ) -> Self {
        Self {
            id: id.into(),
            summary: summary.into_any_element(),
            label: label.into(),
            marker: true,
            body: Some(Box::new(body)),
            style: StyleRefinement::default(),
        }
    }
}
impl Styled for Details {
    fn style(&mut self) -> &mut StyleRefinement {
        &mut self.style
    }
}
impl RenderOnce for Details {
    fn render(mut self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let state = window.use_keyed_state(self.id.clone(), cx, |_, _| false);
        let open = *state.read(cx);
        let body = self.body.take().filter(|_| open).map(|body| body(window, cx));
        let size = self.style.text.font_size.unwrap_or(window.text_style().font_size);
        let em = size.to_pixels(window.rem_size());
        let mut details = div()
            .child(
                row()
                    .id(self.id)
                    .role(Role::Button)
                    .aria_label(self.label)
                    .aria_expanded(open)
                    .gap(em * 0.4)
                    .rounded(px(2.))
                    .focusable()
                    .tab_index(0)
                    .cursor_pointer()
                    .focus_visible(|style| style.ring(&look))
                    .when(self.marker, |this| this.child(disclosure(open).flex_none().size(em * 0.66)))
                    .child(self.summary)
                    .on_click(move |_, _, cx| {
                        state.update(cx, |open, cx| {
                            *open = !*open;
                            cx.notify();
                        });
                    }),
            )
            .children(body);
        details.style().refine(&self.style);
        details
    }
}
