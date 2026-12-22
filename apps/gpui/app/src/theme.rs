//! The look in force: the chosen palette's colours and the type scale, resolved once and read by every
//! element through `look(cx)`. Page code uses these tokens, never its own colours.

use std::{cell::Cell, process::Command, sync::OnceLock};

use gpui::{
    AnyElement, App, Bounds, Element, ElementId, Global, GlobalElementId, Hsla, InspectorElementId,
    IntoElement, LayoutId, Pixels, Rgba, SharedString, Window, WindowAppearance,
};
use versionstead_core::{
    appearance::{Color, Mode, Tokens},
    text::Tone,
};

use crate::prefs::Prefs;

thread_local! {
    static ZOOM: Cell<f32> = const { Cell::new(1.) };
    static SCOPE: Cell<Option<Look>> = const { Cell::new(None) };
}
/// A CSS pixel under the window's zoom. Use this one, not `gpui::px`, for every size.
pub fn px(value: f32) -> Pixels {
    gpui::px(value * ZOOM.get())
}
pub fn zoom() -> f32 {
    ZOOM.get()
}

pub fn hsla(color: Color) -> Hsla {
    let color = color.clamp();
    Rgba { r: color.r, g: color.g, b: color.b, a: color.a }.into()
}
/// `color-mix(in srgb, a share, b)`.
pub fn mix(a: Hsla, share: f32, b: Hsla) -> Hsla {
    let (a, b): (Rgba, Rgba) = (a.into(), b.into());
    let color = |value: Rgba| Color { r: value.r, g: value.g, b: value.b, a: value.a };
    hsla(color(a).mix(share, color(b)))
}

macro_rules! look {
    ($($token:ident),+ $(,)?) => {
        /// Colours carry the names of `Tokens` in the core crate, which maps them to the CSS variables.
        #[derive(Clone, Copy)]
        pub struct Look {
            $(pub $token: Hsla,)+
            pub dark: bool,
            pub compact: bool,
            pub reduced_motion: bool,
            pub word_wrap: bool,
            /// `--interface-scale`
            pub scale: f32,
            pub mono_scale: f32,
            /// The interface scale inside a finding's details.
            pub evidence_scale: f32,
            /// The table font size when it does not follow the interface.
            pub table_font: Option<f32>,
            pub panel_ms: u32,
            /// How opaque dialogs and menus are, 0–1.
            pub glass: f32,
            /// The widest a page's content grows.
            pub content_width: Option<f32>,
            pub sans: &'static str,
            pub mono: &'static str,
        }
        fn colors(tokens: &Tokens, base: Look) -> Look {
            Look { $($token: hsla(tokens.$token),)+ ..base }
        }
        const EMPTY: Look = Look {
            $($token: Hsla { h: 0., s: 0., l: 0., a: 1. },)+
            dark: true, compact: false, reduced_motion: false, word_wrap: true, scale: 1., mono_scale: 1.,
            evidence_scale: 1., table_font: None, panel_ms: 0, glass: 0.8, content_width: Some(1200.),
            sans: "", mono: "",
        };
    };
}
look!(
    background,
    foreground,
    card,
    popover,
    muted,
    muted_foreground,
    muted_glass,
    border,
    input,
    control_border,
    ring,
    primary,
    primary_foreground,
    primary_soft,
    accent,
    sidebar,
    destructive,
    success,
    warning,
    warning_soft,
    info,
    link,
    code_background,
    code_foreground,
);
impl Global for Look {}

impl Look {
    /// A font size in CSS pixels at the default interface size.
    pub fn font(&self, size: f32) -> Pixels {
        px(size * self.scale)
    }
    /// Text and icon colour for a tone.
    pub fn tone(&self, tone: Tone) -> Hsla {
        match tone {
            Tone::Neutral => self.muted_foreground,
            Tone::Success => self.success,
            Tone::Info => self.info,
            Tone::Warning => self.warning,
            Tone::Error => self.destructive,
        }
    }
}

pub fn look(cx: &App) -> Look {
    SCOPE.get().unwrap_or_else(|| *cx.global::<Look>())
}

/// How much the interface size setting scales a control's own measures, wherever it is drawn.
pub fn control_scale(cx: &App) -> f32 {
    cx.global::<Look>().scale
}
/// Whether a dialog's or drawer's contents are being drawn, rather than the page's.
pub fn in_panel() -> bool {
    SCOPE.get().is_some()
}

/// Draws an element and everything in it with another look, as a scoped CSS variable does.
pub fn scoped(look: Look, child: impl IntoElement) -> Scoped {
    Scoped { look, child: child.into_any_element() }
}
pub struct Scoped {
    look: Look,
    child: AnyElement,
}
impl Scoped {
    fn within<R>(&mut self, draw: impl FnOnce(&mut AnyElement) -> R) -> R {
        let outer = SCOPE.replace(Some(self.look));
        let result = draw(&mut self.child);
        SCOPE.set(outer);
        result
    }
}
impl Element for Scoped {
    type RequestLayoutState = ();
    type PrepaintState = ();
    fn id(&self) -> Option<ElementId> {
        None
    }
    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }
    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        (self.within(|child| child.request_layout(window, cx)), ())
    }
    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        self.within(|child| child.prepaint(window, cx));
    }
    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut (),
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        self.within(|child| child.paint(window, cx));
    }
}

/// Resolves the look from the preferences and the system appearance, and redraws every window.
pub fn apply(system_dark: bool, zoom: f32, cx: &mut App) {
    ZOOM.set(zoom);
    let prefs = cx.global::<Prefs>();
    let mode = prefs.theme.resolve(system_dark);
    let appearance = prefs.appearance.clone();
    let tokens =
        versionstead_core::appearance::resolve_tokens(&prefs.halves, &prefs.themes(), &appearance, mode);
    let next = colors(
        &tokens,
        Look {
            dark: mode == Mode::Dark,
            compact: prefs.compact,
            reduced_motion: prefs.reduced_motion,
            word_wrap: appearance.word_wrap,
            scale: appearance.interface_scale(),
            mono_scale: appearance.monospace_scale(),
            evidence_scale: appearance.evidence_scale(),
            table_font: (appearance.table_font_size != 0).then_some(appearance.table_font_size as f32),
            panel_ms: if prefs.reduced_motion { 0 } else { appearance.panel_animation_ms },
            glass: appearance.glass_opacity as f32 / 100.,
            content_width: appearance.content_width_px(),
            sans: installed(appearance.interface_font, system_sans()),
            mono: installed(appearance.monospace_font, system_mono()),
            ..EMPTY
        },
    );
    cx.set_global(next);
    let theme = gpui_component::Theme::global_mut(cx);
    theme.mode = if next.dark { gpui_component::ThemeMode::Dark } else { gpui_component::ThemeMode::Light };
    theme.font_family = SharedString::new_static(next.sans);
    theme.mono_font_family = SharedString::new_static(next.mono);
    theme.focus_ring = false;
    theme.colors.background = next.background;
    theme.colors.foreground = next.foreground;
    theme.colors.muted_foreground = next.muted_foreground;
    theme.colors.caret = next.foreground;
    theme.colors.selection = next.primary.opacity(0.35);
    theme.colors.border = next.border;
    theme.colors.popover = next.popover;
    theme.colors.popover_foreground = next.foreground;
    theme.colors.accent = next.accent;
    theme.colors.accent_foreground = next.foreground;
    theme.colors.scrollbar = Hsla::transparent_black();
    theme.colors.scrollbar_thumb = next.muted_foreground.opacity(0.45);
    theme.colors.scrollbar_thumb_hover = next.muted_foreground.opacity(0.7);
    cx.refresh_windows();
}

pub fn is_dark(appearance: WindowAppearance) -> bool {
    matches!(appearance, WindowAppearance::Dark | WindowAppearance::VibrantDark)
}

/// The family fontconfig gives for a generic name, as Chromium's `system-ui` does.
fn matched(name: &str, fallback: &'static str) -> &'static str {
    let output = Command::new("fc-match").args(["-f", "%{family[0]}", name]).output();
    let family =
        output.ok().filter(|out| out.status.success()).and_then(|out| String::from_utf8(out.stdout).ok());
    family.filter(|family| !family.is_empty() && family.len() < 100).map_or(fallback, |family| family.leak())
}
fn system_sans() -> &'static str {
    static FONT: OnceLock<&str> = OnceLock::new();
    FONT.get_or_init(|| matched("system-ui", ".SystemUIFont"))
}
fn system_mono() -> &'static str {
    static FONT: OnceLock<&str> = OnceLock::new();
    FONT.get_or_init(|| matched("monospace", "DejaVu Sans Mono"))
}
/// A chosen font falls back to the system one when it is not installed, as the CSS font list does.
fn installed(choice: &'static str, system: &'static str) -> &'static str {
    if choice == "System default" || !matched(choice, "").eq_ignore_ascii_case(choice) {
        system
    } else {
        choice
    }
}
