//! Themes and appearance preferences: `appearance.ts`, `theme-palettes.ts` and the colour variables
//! of `index.css`, resolved to sRGB.

use std::{borrow::Cow, sync::LazyLock};

use serde::{Serialize, Serializer, ser::SerializeMap};
use serde_json::{Map, Value, json};

use crate::model::literals;

/// Gamma-encoded sRGB with straight alpha, each 0–1. Mixing keeps out-of-gamut components, as CSS
/// does; `clamp` cuts them to what a screen shows.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Color {
    pub r: f32,
    pub g: f32,
    pub b: f32,
    pub a: f32,
}
impl Color {
    pub const BLACK: Self = Self::rgb(0., 0., 0.);
    pub const WHITE: Self = Self::rgb(1., 1., 1.);

    pub const fn rgb(r: f32, g: f32, b: f32) -> Self {
        Self { r, g, b, a: 1. }
    }
    pub const fn hex(rgb: u32) -> Self {
        let [_, r, g, b] = rgb.to_be_bytes();
        Self::rgb(r as f32 / 255., g as f32 / 255., b as f32 / 255.)
    }
    /// `#rrggbb` or literal `oklch(l c h)`: the two forms a theme may hold.
    pub fn parse(value: &str) -> Option<Self> {
        if value.encode_utf16().count() > 100 {
            return None;
        }
        if let Some(digits) = value.strip_prefix('#') {
            let valid = digits.len() == 6 && digits.bytes().all(|b| b.is_ascii_hexdigit());
            return valid.then(|| u32::from_str_radix(digits, 16).ok().map(Self::hex)).flatten();
        }
        let (name, rest) = value.split_at_checked(6)?;
        if !name.eq_ignore_ascii_case("oklch(") {
            return None;
        }
        let parts: Vec<&str> = rest.strip_suffix(')')?.split_whitespace().collect();
        let [l, c, h] = parts[..] else { return None };
        let number = |text: &str| {
            text.bytes().all(|b| b.is_ascii_digit() || b == b'.').then(|| text.parse::<f64>().ok()).flatten()
        };
        let hue = number(h.strip_prefix('-').unwrap_or(h))?;
        let (l, c) = (number(l).filter(|l| *l <= 1.)?, number(c).filter(|c| *c <= 0.5)?);
        let hue = if h.starts_with('-') { -hue } else { hue }.to_radians();
        Some(Self::from_oklab([l, c * hue.cos(), c * hue.sin()], 1.))
    }
    fn from_oklab([l, a, b]: [f64; 3], alpha: f32) -> Self {
        let [l, m, s] = [
            l + 0.3963377774 * a + 0.2158037573 * b,
            l - 0.1055613458 * a - 0.0638541728 * b,
            l - 0.0894841775 * a - 1.291485548 * b,
        ]
        .map(|v| v.powi(3));
        let [r, g, b] = [
            4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
        ]
        .map(|v: f64| {
            let size = v.abs();
            let encoded = if size <= 0.0031308 { 12.92 * size } else { 1.055 * size.powf(1. / 2.4) - 0.055 };
            encoded.copysign(v) as f32
        });
        Self { r, g, b, a: alpha }
    }
    fn to_oklab(self) -> [f64; 3] {
        let [r, g, b] = [self.r, self.g, self.b].map(|v| {
            let size = f64::from(v.abs());
            let linear = if size <= 0.04045 { size / 12.92 } else { ((size + 0.055) / 1.055).powf(2.4) };
            linear.copysign(f64::from(v))
        });
        let [l, m, s] = [
            0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b,
            0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b,
            0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b,
        ]
        .map(f64::cbrt);
        [
            0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
            1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
            0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
        ]
    }
    /// `color-mix(in srgb, self share, other)`: gamma-encoded components, premultiplied by alpha.
    pub fn mix(self, share: f32, other: Self) -> Self {
        let a = self.a * share + other.a * (1. - share);
        let part = |x: f32, y: f32| {
            if a == 0. { 0. } else { (x * self.a * share + y * other.a * (1. - share)) / a }
        };
        Self { r: part(self.r, other.r), g: part(self.g, other.g), b: part(self.b, other.b), a }
    }
    /// `color-mix(in oklab, self share, other)` of two opaque colours.
    pub fn mix_oklab(self, share: f32, other: Self) -> Self {
        let (x, y, share) = (self.to_oklab(), other.to_oklab(), f64::from(share));
        Self::from_oklab(std::array::from_fn(|i| x[i] * share + y[i] * (1. - share)), 1.)
    }
    /// The colour at `share` of its opacity: `color-mix(in srgb, self share, transparent)`, or `bg-x/N`.
    pub fn alpha(self, share: f32) -> Self {
        Self { a: self.a * share, ..self }
    }
    /// The opaque colour of `self` painted over `base`.
    pub fn over(self, base: Self) -> Self {
        Self { a: 1., ..self }.mix(self.a, base)
    }
    pub fn clamp(self) -> Self {
        let [r, g, b, a] = [self.r, self.g, self.b, self.a].map(|v| v.clamp(0., 1.));
        Self { r, g, b, a }
    }
    pub fn to_rgba8(self) -> [u8; 4] {
        [self.r, self.g, self.b, self.a].map(|v| (v.clamp(0., 1.) * 255.).round() as u8)
    }
    /// `#rrggbb`, with `aa` after it only for a translucent colour.
    pub fn to_hex(self) -> String {
        let [r, g, b, a] = self.to_rgba8();
        if a == 255 { format!("#{r:02x}{g:02x}{b:02x}") } else { format!("#{r:02x}{g:02x}{b:02x}{a:02x}") }
    }
}
impl Serialize for Color {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_hex())
    }
}

literals!(Mode { Light = "light", Dark = "dark" });
literals!(Theme { System = "system", Light = "light", Dark = "dark" });
impl Theme {
    pub fn resolve(self, system_dark: bool) -> Mode {
        match self {
            Self::Light => Mode::Light,
            Self::Dark => Mode::Dark,
            Self::System => [Mode::Light, Mode::Dark][usize::from(system_dark)],
        }
    }
}
literals!(ColorRole {
    Canvas = "canvas", Sidebar = "sidebar", SidebarForeground = "sidebarForeground",
    SidebarMutedForeground = "sidebarMutedForeground", Surface = "surface",
    SurfaceRaised = "surfaceRaised", SurfaceOverlay = "surfaceOverlay", Text = "text",
    TextMuted = "textMuted", Border = "border", Input = "input", Focus = "focus", Accent = "accent",
    AccentForeground = "accentForeground", AccentSurface = "accentSurface",
    AccentSurfaceForeground = "accentSurfaceForeground", SidebarRowHover = "sidebarRowHover",
    SidebarRowActive = "sidebarRowActive", WarningForeground = "warningForeground",
    WarningSurface = "warningSurface", ErrorForeground = "errorForeground",
    ErrorSurface = "errorSurface", UpdateForeground = "updateForeground",
    UpdateSurface = "updateSurface", CodeBackground = "codeBackground",
    CodeForeground = "codeForeground",
});
const ROLES: usize = ColorRole::ALL.len();
/// The roles the theme editor shows before "All palette colors" is on.
pub const BASIC_ROLES: [ColorRole; 8] = {
    use ColorRole::*;
    [Canvas, Sidebar, Surface, Text, TextMuted, Border, Accent, AccentForeground]
};
impl ColorRole {
    /// "Sidebar Row Hover".
    pub fn label(self) -> String {
        let mut label = String::new();
        for char in self.as_str().chars() {
            if char.is_ascii_uppercase() {
                label.push(' ');
            }
            label.push(if label.is_empty() { char.to_ascii_uppercase() } else { char });
        }
        label
    }
}

/// One half of a theme: a literal colour, as it was written, for each role.
#[derive(Clone, Debug, PartialEq)]
pub struct ThemeColors([Cow<'static, str>; ROLES]);
impl ThemeColors {
    pub fn text(&self, role: ColorRole) -> &str {
        &self.0[role as usize]
    }
    pub fn color(&self, role: ColorRole) -> Color {
        // Every value was validated or is built in, so the grey the web editor falls back to never shows.
        Color::parse(self.text(role)).unwrap_or(Color::hex(0x808080))
    }
    pub fn set(&mut self, role: ColorRole, color: Color) {
        self.0[role as usize] = Color { a: 1., ..color }.to_hex().into();
    }
}
impl Serialize for ThemeColors {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(Some(ROLES))?;
        for role in ColorRole::ALL {
            map.serialize_entry(role, self.text(*role))?;
        }
        map.end()
    }
}
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ThemeDefinition {
    pub id: String,
    pub label: String,
    pub light: ThemeColors,
    pub dark: ThemeColors,
}
impl ThemeDefinition {
    pub fn half(&self, mode: Mode) -> &ThemeColors {
        match mode {
            Mode::Light => &self.light,
            Mode::Dark => &self.dark,
        }
    }
    pub fn half_mut(&mut self, mode: Mode) -> &mut ThemeColors {
        match mode {
            Mode::Light => &mut self.light,
            Mode::Dark => &mut self.dark,
        }
    }
}
/// The theme IDs chosen for light and for dark.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ThemeHalves {
    pub light: String,
    pub dark: String,
}
impl ThemeHalves {
    pub fn get(&self, mode: Mode) -> &str {
        match mode {
            Mode::Light => &self.light,
            Mode::Dark => &self.dark,
        }
    }
}
/// The default theme first.
pub fn built_in_themes() -> &'static [ThemeDefinition] {
    static THEMES: LazyLock<Vec<ThemeDefinition>> = LazyLock::new(|| {
        let colors = |values: [&'static str; ROLES]| ThemeColors(values.map(Cow::Borrowed));
        BUILT_IN
            .map(|(id, label, light, dark)| ThemeDefinition {
                id: id.into(),
                label: label.into(),
                light: colors(light),
                dark: colors(dark),
            })
            .into()
    });
    &THEMES
}

pub const INTERFACE_FONTS: [&str; 6] =
    ["System default", "Segoe UI", "Arial", "Verdana", "Tahoma", "Georgia"];
pub const MONOSPACE_FONTS: [&str; 6] =
    ["System default", "Consolas", "Cascadia Code", "Courier New", "Menlo", "Monaco"];
pub const MAX_THEME_BYTES: usize = 64 * 1024;
pub const MAX_CUSTOM_THEMES: usize = 50;

literals!(ContentWidth { Comfortable = "comfortable", Wide = "wide", Full = "full" });
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Appearance {
    pub contrast: u32,
    pub glass_opacity: u32,
    pub panel_animation_ms: u32,
    pub content_width: ContentWidth,
    pub interface_font: &'static str,
    pub interface_font_size: u32,
    pub monospace_font: &'static str,
    pub monospace_font_size: u32,
    /// 0 follows the interface font.
    pub table_font_size: u32,
    /// 0 follows the interface font.
    pub evidence_font_size: u32,
    pub word_wrap: bool,
    pub advanced_typography: bool,
}
impl Default for Appearance {
    fn default() -> Self {
        read_appearance(&Value::Null)
    }
}
impl Appearance {
    /// The widest a page's content grows, in pixels.
    pub fn content_width_px(&self) -> Option<f32> {
        match self.content_width {
            ContentWidth::Comfortable => Some(1200.),
            ContentWidth::Wide => Some(1600.),
            ContentWidth::Full => None,
        }
    }
    pub fn interface_scale(&self) -> f32 {
        self.interface_font_size as f32 / 16.
    }
    pub fn monospace_scale(&self) -> f32 {
        self.monospace_font_size as f32 / 13.
    }
    /// The interface scale inside a finding's detail dialog.
    pub fn evidence_scale(&self) -> f32 {
        if self.evidence_font_size == 0 {
            self.interface_scale()
        } else {
            self.evidence_font_size as f32 / 16.
        }
    }
}

pub fn read_theme(value: &Value) -> Theme {
    value.as_str().and_then(Theme::parse).unwrap_or(Theme::System)
}
pub fn read_appearance(value: &Value) -> Appearance {
    let bounded = |key: &str, min: u32, max: u32, fallback: u32| {
        value
            .get(key)
            .and_then(Value::as_f64)
            .filter(|v| v.fract() == 0. && (f64::from(min)..=f64::from(max)).contains(v))
            .map_or(fallback, |v| v as u32)
    };
    let text = |key: &str| value.get(key).and_then(Value::as_str).unwrap_or_default();
    let font = |key: &str, fonts: &[&'static str]| {
        fonts.iter().copied().find(|font| *font == text(key)).unwrap_or("System default")
    };
    Appearance {
        contrast: bounded("contrast", 50, 200, 100),
        glass_opacity: bounded("glassOpacity", 40, 100, 80),
        panel_animation_ms: bounded("panelAnimationMs", 0, 400, 0),
        content_width: ContentWidth::parse(text("contentWidth")).unwrap_or(ContentWidth::Comfortable),
        interface_font: font("interfaceFont", &INTERFACE_FONTS),
        interface_font_size: bounded("interfaceFontSize", 12, 20, 16),
        monospace_font: font("monospaceFont", &MONOSPACE_FONTS),
        monospace_font_size: bounded("monospaceFontSize", 10, 18, 13),
        table_font_size: bounded("tableFontSize", 10, 18, 0),
        evidence_font_size: bounded("evidenceFontSize", 12, 20, 0),
        word_wrap: value.get("wordWrap").and_then(Value::as_bool).unwrap_or(true),
        advanced_typography: value.get("advancedTypography") == Some(&Value::Bool(true)),
    }
}

fn read_colors(value: Option<&Value>, mode: Mode) -> Result<ThemeColors, String> {
    let mode_name = mode.as_str();
    let value = value.and_then(Value::as_object).ok_or_else(|| format!("Missing {mode_name} colors."))?;
    let mut result = built_in_themes()[0].half(mode).clone();
    for role in ColorRole::ALL {
        let Some(color) = value.get(role.as_str()) else { continue };
        // Imported files contain literal colors only, never CSS variables, URLs, or declarations.
        // ponytail: hex/OKLCH theme imports; add other literal formats when a real theme needs them.
        let color = color.as_str().filter(|color| Color::parse(color).is_some()).ok_or_else(|| {
            let role = role.as_str();
            format!("Invalid {mode_name} {role} color. Use #rrggbb or literal oklch(l c h).")
        })?;
        result.0[*role as usize] = color.to_owned().into();
    }
    Ok(result)
}
fn valid_theme_id(id: &str) -> bool {
    (1..=48).contains(&id.len())
        && !id.starts_with('-')
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && built_in_themes().iter().all(|theme| theme.id != id)
}
pub fn parse_theme(value: &Value) -> Result<ThemeDefinition, String> {
    let present = |key: &str| value.get(key).filter(|v| !v.is_null());
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| value["version"].as_f64() == Some(1.) && valid_theme_id(id))
        .ok_or(
            "Use theme format version 1 and a unique ID of up to 48 lowercase letters, numbers, or hyphens.",
        )?;
    let label = present("name")
        .or(value.get("label"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|label| (1..=48).contains(&label.encode_utf16().count()))
        .ok_or("Theme name must contain 1–48 characters.")?;
    let empty = Value::Object(Map::new());
    let half = |mode: Mode| value.get(mode.as_str());
    let paired = [Mode::Light, Mode::Dark].iter().all(|mode| half(*mode).is_some_and(Value::is_object));
    let appearance = read_theme(&value["appearance"]);
    if !paired && appearance == Theme::System {
        return Err("A theme needs light/dark colors or an explicit appearance.".into());
    }
    let colors = |mode: Mode| {
        read_colors(
            if paired {
                half(mode)
            } else if appearance.resolve(false) == mode {
                value.get("colors")
            } else {
                Some(value["variants"].get(mode.as_str()).filter(|v| !v.is_null()).unwrap_or(&empty))
            },
            mode,
        )
    };
    Ok(ThemeDefinition {
        id: id.into(),
        label: label.into(),
        light: colors(Mode::Light)?,
        dark: colors(Mode::Dark)?,
    })
}
pub fn import_theme(text: &str) -> Result<ThemeDefinition, String> {
    if text.len() > MAX_THEME_BYTES {
        return Err("Theme files must be at most 64 KiB.".into());
    }
    parse_theme(&serde_json::from_str(text).map_err(|error| format!("This is not valid JSON: {error}."))?)
}
pub fn serialize_theme(theme: &ThemeDefinition) -> String {
    #[derive(Serialize)]
    struct File<'a> {
        version: u32,
        id: &'a str,
        name: &'a str,
        light: &'a ThemeColors,
        dark: &'a ThemeColors,
    }
    let ThemeDefinition { id, label: name, light, dark } = theme;
    serde_json::to_string_pretty(&File { version: 1, id, name, light, dark }).unwrap_or_default()
}
/// Saved themes; a malformed or repeated entry is dropped and the others stay.
pub fn read_custom_themes(value: &Value) -> Vec<ThemeDefinition> {
    let mut result: Vec<ThemeDefinition> = Vec::new();
    for candidate in value.as_array().into_iter().flatten().take(MAX_CUSTOM_THEMES) {
        if let Ok(theme) = parse_theme(candidate)
            && result.iter().all(|existing| existing.id != theme.id)
        {
            result.push(theme);
        }
    }
    result
}
/// What `read_custom_themes` reads back.
pub fn saved_custom_themes(themes: &[ThemeDefinition]) -> Value {
    themes
        .iter()
        .map(|theme| {
            json!({ "version": 1, "id": theme.id, "label": theme.label, "light": theme.light, "dark": theme.dark })
        })
        .collect()
}
/// A draft for the theme editor: a copy of `source`, else the two palettes in use.
pub fn new_theme(
    id: String,
    source: Option<&ThemeDefinition>,
    halves: &ThemeHalves,
    themes: &[ThemeDefinition],
) -> ThemeDefinition {
    let half = |mode| match source {
        Some(theme) => theme.half(mode).clone(),
        None => resolve_palette(halves, themes, mode).clone(),
    };
    let label = source.map_or("My theme".into(), |theme| {
        // The name's limit counts UTF-16 units; a character is never cut in half.
        let mut units = 0;
        let kept = theme.label.chars().take_while(|char| {
            units += char.len_utf16();
            units <= 40
        });
        format!("{} copy", kept.collect::<String>())
    });
    ThemeDefinition { id, label, light: half(Mode::Light), dark: half(Mode::Dark) }
}

pub fn read_theme_halves(value: &Value, themes: &[ThemeDefinition]) -> ThemeHalves {
    let resolve = |mode: Mode| {
        let saved = value.get(mode.as_str()).and_then(Value::as_str).unwrap_or_default();
        // A built-in theme that was renamed keeps its palette for a choice saved before.
        let renamed = if saved == "t3-chat" { "orchid" } else { saved };
        let known = [saved, renamed].into_iter().find(|id| themes.iter().any(|theme| theme.id == *id));
        known.unwrap_or("default").to_owned()
    };
    ThemeHalves { light: resolve(Mode::Light), dark: resolve(Mode::Dark) }
}
pub fn resolve_palette<'a>(
    halves: &ThemeHalves,
    themes: &'a [ThemeDefinition],
    mode: Mode,
) -> &'a ThemeColors {
    let chosen = themes.iter().find(|theme| theme.id == halves.get(mode));
    chosen.unwrap_or(&built_in_themes()[0]).half(mode)
}

/// Every colour of the interface, named as the Tailwind tokens of `index.css` (`@theme inline`); a
/// comment gives the CSS variable where its name differs.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub background: Color,
    pub foreground: Color,
    /// `--surface`
    pub card: Color,
    pub card_foreground: Color,
    /// `--overlay`
    pub popover: Color,
    pub popover_foreground: Color,
    /// `--surface-raised`: a background, never the muted text.
    pub muted: Color,
    /// `--muted`; also placeholder, muted icon and secondary label text.
    pub muted_foreground: Color,
    /// `--muted-glass`: muted text in a dialog, drawer or select popup, which the dimmed page darkens.
    pub muted_glass: Color,
    pub secondary: Color,
    pub secondary_foreground: Color,
    /// Translucent below 100% contrast.
    pub border: Color,
    pub input: Color,
    /// The boundary of a control: 3:1 on every surface.
    pub control_border: Color,
    pub ring: Color,
    /// `--accent`
    pub primary: Color,
    /// `--accent-text`
    pub primary_foreground: Color,
    /// `--accent-soft`
    pub primary_soft: Color,
    /// `--hover`
    pub accent: Color,
    pub accent_foreground: Color,
    pub sidebar: Color,
    /// `--error`
    pub destructive: Color,
    pub destructive_foreground: Color,
    pub destructive_soft: Color,
    pub success: Color,
    pub success_foreground: Color,
    pub success_soft: Color,
    pub warning: Color,
    pub warning_foreground: Color,
    pub warning_soft: Color,
    pub info: Color,
    pub info_foreground: Color,
    pub info_soft: Color,
    pub link: Color,
    pub code_background: Color,
    pub code_foreground: Color,
}
/// `appearanceVariables` over the `:root` rules of `index.css`, evaluated as Chromium does:
/// `contrast` mixes text in oklab, and every other mix is in gamma-encoded sRGB.
pub fn tokens(palette: &ThemeColors, contrast: u32, mode: Mode) -> Tokens {
    let color = |role| palette.color(role);
    let (target, success) = match mode {
        Mode::Light => (Color::BLACK, Color::hex(0x046c4e)),
        Mode::Dark => (Color::WHITE, Color::hex(0x34d399)),
    };
    let (less, more) = (contrast.min(100) as f32 / 100., contrast.saturating_sub(100) as f32 / 100.);
    let canvas = color(ColorRole::Canvas);
    let text = |role| match contrast {
        100 => color(role),
        _ => color(role).mix_oklab(less, canvas).mix_oklab(1. - more, target),
    };
    let surface = color(ColorRole::Surface).clamp();
    let raised = color(ColorRole::SurfaceRaised).clamp();
    let overlay = color(ColorRole::SurfaceOverlay).clamp();
    let foreground = text(ColorRole::Text);
    let muted = text(ColorRole::TextMuted);
    let border = color(ColorRole::Border).alpha(less).mix(1. - more / 4., color(ColorRole::Text));
    let primary = color(ColorRole::Accent).clamp();
    let error = color(ColorRole::ErrorForeground).clamp();
    let warning = color(ColorRole::WarningForeground).clamp();
    let info = color(ColorRole::UpdateForeground).clamp();
    let muted_glass = muted.mix(0.8, foreground).clamp();
    let control_border = muted.mix(0.9, canvas).clamp();
    let (foreground, muted) = (foreground.clamp(), muted.clamp());
    Tokens {
        background: canvas.clamp(),
        foreground,
        card: surface,
        card_foreground: foreground,
        popover: overlay,
        popover_foreground: foreground,
        muted: raised,
        muted_foreground: muted,
        muted_glass,
        secondary: raised,
        secondary_foreground: foreground,
        border: border.clamp(),
        input: color(ColorRole::Input).clamp(),
        control_border,
        ring: primary,
        primary,
        primary_foreground: color(ColorRole::AccentForeground).clamp(),
        primary_soft: color(ColorRole::AccentSurface).clamp(),
        accent: color(ColorRole::SidebarRowHover).clamp(),
        accent_foreground: foreground,
        sidebar: color(ColorRole::Sidebar).clamp(),
        destructive: error,
        destructive_foreground: error,
        destructive_soft: color(ColorRole::ErrorSurface).clamp(),
        success,
        success_foreground: success,
        success_soft: success.mix(0.1, color(ColorRole::Surface)).clamp(),
        warning,
        warning_foreground: warning,
        warning_soft: color(ColorRole::WarningSurface).clamp(),
        info,
        info_foreground: info,
        info_soft: color(ColorRole::UpdateSurface).clamp(),
        link: info,
        code_background: color(ColorRole::CodeBackground).clamp(),
        code_foreground: color(ColorRole::CodeForeground).clamp(),
    }
}
/// The tokens of the chosen halves for one mode.
pub fn resolve_tokens(
    halves: &ThemeHalves,
    themes: &[ThemeDefinition],
    appearance: &Appearance,
    mode: Mode,
) -> Tokens {
    tokens(resolve_palette(halves, themes, mode), appearance.contrast, mode)
}

/// (id, label, light, dark), each half in `ColorRole` order.
// Palette values adapted from third-party code; see THIRD_PARTY_NOTICES.md.
type BuiltIn = (&'static str, &'static str, [&'static str; ROLES], [&'static str; ROLES]);
const BUILT_IN: [BuiltIn; 6] = [
    (
        "default",
        "Default",
        [
            "#fcfcfc", "#fafafa", "#27272a", "#71717b", "#ffffff", "#fcfcfc", "#ffffff", "#27272a",
            "#71717b", "#e4e4e7", "#d4d4d8", "#1b4ed8", "#1b4ed8", "#ffffff", "#f4f4f5", "#18181b",
            "#fcfcfc", "#ffffff", "#bb4d00", "#fcf4e8", "#c10007", "#fcebec", "#1b4ed8", "#e0e6f7",
            "#ffffff", "#27272a",
        ],
        [
            "#0a0a0a", "#000000", "#f1f3f7", "#a3a3a3", "#111111", "#111111", "#111111", "#f5f5f5",
            "#818181", "#191919", "#1e1e1e", "#346bf1", "#346bf1", "#ffffff", "#141414", "#f5f5f5",
            "#131313", "#1a1b1b", "#ffb900", "#312108", "#ff6467", "#301214", "#51a2ff", "#121b34",
            "#111111", "#f5f5f5",
        ],
    ),
    (
        "orchid",
        "Orchid",
        [
            "oklch(0.982446 0.010114 325.653)",
            "oklch(0.928886 0.031178 322.592)",
            "oklch(0.396296 0.025134 285.196)",
            "oklch(0.494754 0.190937 354.544)",
            "oklch(0.971835 0.012884 321.894)",
            "oklch(0.988235 0.005049 325.615)",
            "oklch(1 0 0)",
            "oklch(0.325698 0.116116 325.037)",
            "oklch(0.494754 0.190937 354.544)",
            "oklch(0.923531 0.021247 328.096)",
            "oklch(0.851713 0.055822 336.6)",
            "oklch(0.591646 0.217985 0.584)",
            "oklch(0.591646 0.217985 0.584)",
            "oklch(1 0 0)",
            "oklch(0.939552 0.024286 321.664)",
            "oklch(0.396296 0.025134 285.196)",
            "oklch(0.978851 0.001321 106.424)",
            "oklch(0.978851 0.001321 106.424)",
            "oklch(0.54612 0.143036 48.949)",
            "oklch(0.962901 0.015297 48.56)",
            "oklch(0.458704 0.169677 3.815)",
            "oklch(0.942787 0.032076 344.963)",
            "oklch(0.494754 0.190937 354.544)",
            "oklch(0.930264 0.036194 341.45)",
            "oklch(0.953855 0.019695 315.668)",
            "oklch(0.445128 0.13005 307.026)",
        ],
        [
            "oklch(0.22813 0.020366 307.469)",
            "oklch(0.185778 0.019368 322.159)",
            "oklch(0.967434 0.001326 286.375)",
            "oklch(0.880303 0.03077 342.696)",
            "oklch(0.267101 0.02016 311.799)",
            "oklch(0.279864 0.021572 309.532)",
            "oklch(0.154761 0.01316 338.901)",
            "oklch(0.980735 0.004092 301.426)",
            "oklch(0.880303 0.03077 342.696)",
            "oklch(0.266943 0.015262 302.425)",
            "oklch(0.266817 0.02897 344.461)",
            "oklch(0.591646 0.217985 0.584)",
            "oklch(0.460685 0.185347 4.099)",
            "oklch(0.901233 0.057189 343.694)",
            "oklch(0.364912 0.050794 308.491)",
            "oklch(0.964695 0.009139 341.803)",
            "oklch(0.23366 0.026081 338.196)",
            "oklch(0.23366 0.026081 338.196)",
            "oklch(0.836861 0.164422 84.429)",
            "oklch(0.321706 0.036256 60.806)",
            "oklch(0.901233 0.057189 343.694)",
            "oklch(0.259022 0.04799 340.062)",
            "oklch(0.901233 0.057189 343.694)",
            "oklch(0.256077 0.063004 342.914)",
            "oklch(0.22813 0.020366 307.469)",
            "oklch(0.848703 0.064239 306.645)",
        ],
    ),
    (
        "grove",
        "Grove",
        [
            "oklch(0.972369 0.005497 157.15)",
            "oklch(0.936464 0.014601 163.554)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.515606 0.011938 318.897)",
            "oklch(0.972369 0.005497 157.15)",
            "oklch(0.949276 0.004496 159.002)",
            "oklch(0.932695 0.003778 160.944)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.540472 0.014944 326.176)",
            "oklch(0.864831 0.01312 167.255)",
            "oklch(0.829746 0.016084 168.234)",
            "oklch(0.523295 0.112292 158.089)",
            "oklch(0.523295 0.112292 158.089)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.909438 0.021521 164.612)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.886676 0.027374 164.983)",
            "oklch(0.85335 0.03597 165.158)",
            "oklch(0.545036 0.155019 45.359)",
            "oklch(0.953175 0.02009 93.379)",
            "oklch(0.509494 0.208583 28.513)",
            "oklch(0.936968 0.014243 26.295)",
            "oklch(0.388012 0.080082 158.768)",
            "oklch(0.900411 0.02384 164.795)",
            "oklch(0.955888 0.004783 158.391)",
            "oklch(0.222003 0.03479 328.979)",
        ],
        [
            "oklch(0.260865 0.02152 162.75)",
            "oklch(0.309925 0.032827 160.944)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.711387 0.007643 175.89)",
            "oklch(0.260865 0.02152 162.75)",
            "oklch(0.363192 0.016572 165.32)",
            "oklch(0.411828 0.014378 166.627)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.666747 0.004239 187.292)",
            "oklch(0.457475 0.044046 160.971)",
            "oklch(0.519849 0.049896 160.863)",
            "oklch(0.796228 0.133058 157.319)",
            "oklch(0.796228 0.133058 157.319)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.437021 0.060312 158.962)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.374959 0.047124 159.686)",
            "oklch(0.41688 0.056069 159.165)",
            "oklch(0.829017 0.171221 81.038)",
            "oklch(0.345524 0.046882 99.736)",
            "oklch(0.704237 0.187511 22.228)",
            "oklch(0.312773 0.02923 32.121)",
            "oklch(0.86276 0.089288 159.704)",
            "oklch(0.448116 0.062637 158.86)",
            "oklch(0.312979 0.018942 164.082)",
            "oklch(0.990339 0.008411 325.64)",
        ],
    ),
    (
        "ocean",
        "Ocean",
        [
            "oklch(0.974199 0.002856 241.597)",
            "oklch(0.939254 0.01193 241.729)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.517366 0.018944 311.433)",
            "oklch(0.974199 0.002856 241.597)",
            "oklch(0.951058 0.002962 258.339)",
            "oklch(0.934442 0.003181 269.1)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.541555 0.017468 323.531)",
            "oklch(0.867646 0.013482 252.362)",
            "oklch(0.832939 0.017389 252.598)",
            "oklch(0.536684 0.120219 247.01)",
            "oklch(0.536684 0.120219 247.01)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.91295 0.018827 241.836)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.890798 0.024681 241.933)",
            "oklch(0.858363 0.033325 242.089)",
            "oklch(0.546927 0.155556 45.359)",
            "oklch(0.954846 0.016009 81.731)",
            "oklch(0.509494 0.208583 28.513)",
            "oklch(0.938747 0.016377 7.186)",
            "oklch(0.397497 0.084999 246.523)",
            "oklch(0.904165 0.021144 241.874)",
            "oklch(0.957684 0.002906 253.68)",
            "oklch(0.222003 0.03479 328.979)",
        ],
        [
            "oklch(0.242641 0.024125 250.573)",
            "oklch(0.290387 0.032043 247.274)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.69099 0.01395 266.424)",
            "oklch(0.242641 0.024125 250.573)",
            "oklch(0.348439 0.019942 253.696)",
            "oklch(0.398517 0.018232 255.72)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.652227 0.01149 273.31)",
            "oklch(0.438653 0.039496 245.44)",
            "oklch(0.500905 0.043574 244.781)",
            "oklch(0.758933 0.105833 241.548)",
            "oklch(0.758933 0.105833 241.548)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.413315 0.051874 243.855)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.353381 0.042285 245.043)",
            "oklch(0.393878 0.048778 244.179)",
            "oklch(0.829017 0.171221 81.038)",
            "oklch(0.329449 0.028712 84.495)",
            "oklch(0.702184 0.189226 22.228)",
            "oklch(0.298933 0.036443 350.094)",
            "oklch(0.840844 0.069217 240.151)",
            "oklch(0.424017 0.053575 243.695)",
            "oklch(0.29661 0.021883 251.968)",
            "oklch(0.990339 0.008411 325.64)",
        ],
    ),
    (
        "ember",
        "Ember",
        [
            "oklch(0.976527 0.002685 60.725)",
            "oklch(0.942267 0.01151 50.785)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.519146 0.019214 343.427)",
            "oklch(0.976527 0.002685 60.725)",
            "oklch(0.953321 0.002701 42.266)",
            "oklch(0.936659 0.002879 29.96)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.543023 0.017316 331.964)",
            "oklch(0.870631 0.013204 39.431)",
            "oklch(0.836213 0.017153 38.661)",
            "oklch(0.552831 0.129438 44.656)",
            "oklch(0.552831 0.129438 44.656)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.916502 0.01832 49.597)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.894819 0.024151 49.073)",
            "oklch(0.863104 0.032855 48.586)",
            "oklch(0.549154 0.156188 45.359)",
            "oklch(0.957148 0.020843 76.702)",
            "oklch(0.509494 0.208583 28.513)",
            "oklch(0.941094 0.019938 19.375)",
            "oklch(0.408647 0.091207 45.037)",
            "oklch(0.907902 0.020621 49.36)",
            "oklch(0.959965 0.002668 47.512)",
            "oklch(0.222003 0.03479 328.979)",
        ],
        [
            "oklch(0.245899 0.019144 42.044)",
            "oklch(0.293349 0.029554 46.882)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.691874 0.012538 24.638)",
            "oklch(0.245899 0.019144 42.044)",
            "oklch(0.351262 0.01565 37.592)",
            "oklch(0.401111 0.014308 34.896)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.654017 0.009505 13.287)",
            "oklch(0.44099 0.040202 48.807)",
            "oklch(0.503003 0.045721 49.44)",
            "oklch(0.762174 0.124117 52.082)",
            "oklch(0.762174 0.124117 52.082)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.416048 0.055354 50.484)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.356163 0.042933 49.385)",
            "oklch(0.396617 0.051353 50.201)",
            "oklch(0.829017 0.171221 81.038)",
            "oklch(0.339137 0.055638 66.911)",
            "oklch(0.702184 0.189226 22.228)",
            "oklch(0.310955 0.059624 24.334)",
            "oklch(0.841456 0.079585 53.521)",
            "oklch(0.426749 0.057547 50.618)",
            "oklch(0.299662 0.017229 39.973)",
            "oklch(0.990339 0.008411 325.64)",
        ],
    ),
    (
        "iris",
        "Iris",
        [
            "oklch(0.976531 0.003855 303.226)",
            "oklch(0.941387 0.014687 300.474)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.518417 0.023683 320.681)",
            "oklch(0.976531 0.003855 303.226)",
            "oklch(0.953326 0.004536 307.676)",
            "oklch(0.936665 0.005041 310.132)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.543042 0.018894 325.652)",
            "oklch(0.869608 0.018226 303.859)",
            "oklch(0.834773 0.023405 303.676)",
            "oklch(0.525348 0.15373 294.176)",
            "oklch(0.525348 0.15373 294.176)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.914882 0.022965 299.986)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.892522 0.030022 299.704)",
            "oklch(0.85971 0.040501 299.36)",
            "oklch(0.549154 0.156188 45.359)",
            "oklch(0.957054 0.016197 69.932)",
            "oklch(0.509494 0.208583 28.513)",
            "oklch(0.941043 0.019582 4.235)",
            "oklch(0.389926 0.10825 294.547)",
            "oklch(0.90602 0.025754 299.867)",
            "oklch(0.95997 0.004338 306.542)",
            "oklch(0.222003 0.03479 328.979)",
        ],
        [
            "oklch(0.225975 0.031062 293.741)",
            "oklch(0.266743 0.044689 294.138)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.668773 0.021522 302.949)",
            "oklch(0.225975 0.031062 293.741)",
            "oklch(0.335291 0.026008 296.394)",
            "oklch(0.386739 0.024023 297.509)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.640465 0.016197 304.171)",
            "oklch(0.40874 0.058536 295.893)",
            "oklch(0.46756 0.065775 296.265)",
            "oklch(0.671712 0.169136 293.929)",
            "oklch(0.671712 0.169136 293.929)",
            "oklch(0.222003 0.03479 328.979)",
            "oklch(0.372436 0.07841 294.204)",
            "oklch(0.990339 0.008411 325.64)",
            "oklch(0.320808 0.062152 294.23)",
            "oklch(0.355677 0.073167 294.217)",
            "oklch(0.829017 0.171221 81.038)",
            "oklch(0.318952 0.033845 51.646)",
            "oklch(0.702184 0.189226 22.228)",
            "oklch(0.291658 0.054707 352.238)",
            "oklch(0.785032 0.108439 296.344)",
            "oklch(0.381668 0.081286 294.195)",
            "oklch(0.281873 0.028308 295.193)",
            "oklch(0.990339 0.008411 325.64)",
        ],
    ),
];
