//! The interface's components, drawn from the look's tokens. Sizes are CSS pixels through `px`.

mod composite;
mod controls;
mod marks;
mod overlay;
mod scrollbar;
mod spaced;
mod split;
mod table;

pub use composite::*;
pub use controls::*;
pub use marks::*;
pub use overlay::*;
pub use scrollbar::scrolls;
pub use split::*;
pub use table::*;

use gpui::{
    AnyElement, App, AssetSource, BoxShadow, Div, Entity, FontWeight, Hsla, InteractiveElement, IntoElement,
    ParentElement, RenderOnce, SharedString, StyleRefinement, Styled, Svg, Transformation, Window, div, img,
    point, relative, svg,
};

pub use crate::theme::{Look, look, mix, px};

pub struct Assets;
impl AssetSource for Assets {
    fn load(&self, path: &str) -> anyhow::Result<Option<std::borrow::Cow<'static, [u8]>>> {
        let found = crate::assets::FILES.binary_search_by_key(&path, |(name, _)| name);
        Ok(found.ok().map(|index| crate::assets::FILES[index].1.into()))
    }
    fn list(&self, _: &str) -> anyhow::Result<Vec<SharedString>> {
        Ok(Vec::new())
    }
}

/// The type scale and text roles, on every element that takes styles.
pub trait LookExt: Styled {
    /// A CSS font size that follows the interface size, with the page's 1.5 line height.
    fn font_size(self, look: &Look, size: f32) -> Self {
        self.text_size(look.font(size)).line_height(relative(1.5))
    }
    /// 400 is the default; the web interface uses 500, 600 and 700.
    fn medium(self) -> Self {
        self.font_weight(FontWeight::MEDIUM)
    }
    fn strong(self) -> Self {
        self.font_weight(FontWeight::SEMIBOLD)
    }
    /// `.muted`
    fn muted_text(self, look: &Look) -> Self {
        self.text_color(look.muted_foreground)
    }
    /// `.small`: 11px.
    fn small(self, look: &Look) -> Self {
        self.font_size(look, 11.)
    }
    /// `.mono`: 11px in the monospace font.
    fn mono(self, look: &Look) -> Self {
        self.font_family(look.mono).text_size(px(11. * look.mono_scale)).line_height(relative(1.5))
    }
    /// GPUI spreads a shadow's blur twice as far as CSS does for the same number.
    fn css_blur(mut self) -> Self {
        for shadow in self.style().box_shadow.iter_mut().flatten() {
            shadow.blur_radius /= 2.;
        }
        self
    }
    /// The accent ring a control shows for keyboard focus.
    fn ring(self, look: &Look) -> Self {
        let layer = |color, spread| BoxShadow {
            color,
            offset: point(px(0.), px(0.)),
            blur_radius: px(0.),
            spread_radius: px(spread),
            inset: false,
        };
        self.shadow(vec![layer(look.ring, 3.), layer(look.background, 1.)])
    }
}
impl<T: Styled> LookExt for T {}
pub trait SteadyHover: InteractiveElement {
    /// For what highlights under the pointer only in its other state. GPUI tracks the pointer only while an
    /// element has a hover style, so without one it would still look hovered after changing state.
    fn steady_hover(self) -> Self {
        self.hover(|style| style)
    }
}
impl<T: InteractiveElement> SteadyHover for T {}

/// An icon by its name in `assets/icons`, in the surrounding text's colour.
#[derive(IntoElement)]
pub struct Glyph {
    name: SharedString,
    size: f32,
    color: Option<Hsla>,
    spin: bool,
    turn: f32,
    style: StyleRefinement,
}
impl Glyph {
    pub fn new(name: impl Into<SharedString>) -> Self {
        Self {
            name: name.into(),
            size: 16.,
            color: None,
            spin: false,
            turn: 0.,
            style: StyleRefinement::default(),
        }
    }
    pub fn size(mut self, size: f32) -> Self {
        self.size = size;
        self
    }
    pub fn color(mut self, color: Hsla) -> Self {
        self.color = Some(color);
        self
    }
    /// Turns while `on`, unless motion is reduced.
    pub fn spin(mut self, on: bool) -> Self {
        self.spin = on;
        self
    }
    /// Rotated by this part of a full turn.
    pub fn turned(mut self, turn: f32) -> Self {
        self.turn = turn;
        self
    }
}
impl Styled for Glyph {
    fn style(&mut self) -> &mut StyleRefinement {
        &mut self.style
    }
}
impl RenderOnce for Glyph {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        use gpui::{Animation, AnimationExt, Refineable, percentage};
        let color = self.color.unwrap_or(window.text_style().color);
        let mut icon: Svg = svg()
            .path(if self.name.contains('/') { self.name } else { format!("icons/{}.svg", self.name).into() })
            .size(px(self.size))
            .flex_none()
            .text_color(color);
        icon.style().refine(&self.style);
        if self.spin && !look(cx).reduced_motion {
            let turn = Animation::new(std::time::Duration::from_secs(1)).repeat().with_max_fps(30.);
            return icon
                .with_animation("spin", turn, |icon, delta| {
                    icon.with_transformation(Transformation::rotate(percentage(delta)))
                })
                .into_any_element();
        }
        if self.turn != 0. {
            icon = icon.with_transformation(Transformation::rotate(percentage(self.turn)));
        }
        icon.into_any_element()
    }
}

/// The application's mark: an accent tile with a check.
pub fn app_logo(look: &Look, size: f32) -> Div {
    let part =
        |path: &'static str, color| svg().absolute().inset_0().size_full().path(path).text_color(color);
    div()
        .relative()
        .flex_none()
        .size(px(size))
        .child(part("brand/logo-tile.svg", look.primary))
        .child(part("brand/logo-check.svg", look.primary_foreground))
}
/// A brand mark in its own colours, from `assets/brand`.
pub fn brand(name: &'static str, size: f32) -> impl IntoElement {
    img(SharedString::from(format!("brand/{name}.svg"))).size(px(size)).flex_none()
}

/// Text with letter spacing.
pub fn spaced(text: impl AsRef<str>, spacing: f32) -> Div {
    div().child(spaced::spaced_text(text.as_ref().to_owned().into(), px(spacing)))
}
/// `.eyebrow`: a small spaced capital label.
pub fn eyebrow(look: &Look, text: &str) -> Div {
    spaced(text.to_uppercase(), 1.).font_size(look, 10.).strong().muted_text(look)
}
/// A page's title, `h1`.
pub fn title(look: &Look, text: &str) -> Div {
    spaced(text, -0.75).text_size(look.font(24.)).line_height(relative(1.3)).strong()
}

/// A row of items centred on one line.
pub fn row() -> Div {
    div().flex().items_center()
}
pub fn column() -> Div {
    div().flex().flex_col()
}
/// Pushes what follows in a row to its end.
pub fn spacer() -> Div {
    div().flex_1()
}
/// `.status-dot`: 6px.
pub fn status_dot(color: Hsla) -> Div {
    div().flex_none().size(px(6.)).rounded_full().bg(color)
}
/// Several runs of text on one wrapping line: `strong` runs are semibold.
pub fn inline(parts: impl IntoIterator<Item = AnyElement>) -> Div {
    div().flex().flex_wrap().items_baseline().children(parts)
}

/// Keeps a value a view derives from what it was derived from, so a redraw does not derive it again.
pub struct Memo<K, V>(Option<(K, std::rc::Rc<V>)>);
impl<K, V> Default for Memo<K, V> {
    fn default() -> Self {
        Self(None)
    }
}
impl<K: PartialEq, V> Memo<K, V> {
    pub fn get(&mut self, key: K, derive: impl FnOnce() -> V) -> std::rc::Rc<V> {
        if let Some((held, value)) = &self.0
            && *held == key
        {
            return value.clone();
        }
        let value = std::rc::Rc::new(derive());
        self.0 = Some((key, value.clone()));
        value
    }
}

/// A web link opened in the browser. Only addresses on the allowlist open.
pub fn open_external(url: &str, cx: &App) {
    if let Some(url) = versionstead_core::sources::external_application_url(url) {
        cx.open_url(&url);
    }
}

pub fn view<T: 'static + gpui::Render>(entity: &Entity<T>) -> AnyElement {
    entity.clone().into_any_element()
}
