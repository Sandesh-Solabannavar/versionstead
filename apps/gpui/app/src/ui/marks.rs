//! The marks beside a tool's or a project's name. Decorative: the name always stands beside them.

use std::sync::Arc;

use gpui::{
    AnyElement, Div, FontWeight, Hsla, Image, ImageFormat, IntoElement, ParentElement, Pixels, SharedString,
    Styled, StyledImage, div, img, prelude::FluentBuilder, rgb, svg,
};
use versionstead_core::{
    model::{ProjectIcon, VendorTool},
    view::project_identity,
};

use super::{Glyph, Look, brand, mix, px};
use crate::assets::TOOL_MARKS;

/// The eighteen colours a project's badge can have, by name.
pub fn project_color(name: &str) -> Option<Hsla> {
    Some(
        rgb(match name {
            "slate" => 0x64748b,
            "red" => 0xef4444,
            "orange" => 0xf97316,
            "amber" => 0xf59e0b,
            "yellow" => 0xeab308,
            "lime" => 0x84cc16,
            "green" => 0x22c55e,
            "emerald" => 0x10b981,
            "teal" => 0x14b8a6,
            "cyan" => 0x06b6d4,
            "sky" => 0x0ea5e9,
            "blue" => 0x3b82f6,
            "indigo" => 0x6366f1,
            "violet" => 0x8b5cf6,
            "purple" => 0xa855f7,
            "fuchsia" => 0xd946ef,
            "pink" => 0xec4899,
            "rose" => 0xf43f5e,
            _ => return None,
        })
        .into(),
    )
}
/// A tile whose letters lean toward the text colour, so each colour stays readable on its own tint.
fn tinted(look: &Look, color: Option<Hsla>, size: f32) -> Div {
    let color = color.unwrap_or(look.foreground);
    tile(size)
        .overflow_hidden()
        .text_size(px(12.))
        .font_weight(FontWeight::BOLD)
        .text_color(mix(color, 0.45, look.foreground))
        .bg(mix(color, 0.12, look.card))
}
fn tile(size: f32) -> Div {
    div().flex().flex_none().items_center().justify_center().size(px(size)).rounded(tile_radius(size))
}
fn tile_radius(size: f32) -> Pixels {
    px(if size > 32. {
        9.
    } else if size > 24. {
        8.
    } else {
        6.
    })
}

/// A project's icon: the one its owner chose, or its initials.
pub fn project_badge(look: &Look, name: &str, icon: Option<&ProjectIcon>, size: f32) -> Div {
    match icon {
        None => {
            let (letters, color) = project_identity(name);
            tinted(look, project_color(color), size).child(letters)
        }
        Some(ProjectIcon::Monogram { text, color }) => {
            tinted(look, project_color(color), size).child(text.clone())
        }
        Some(ProjectIcon::Emoji { emoji }) => tinted(look, None, size).child(emoji.clone()),
        Some(ProjectIcon::Lucide { name, color }) => {
            let color = project_color(color).unwrap_or(look.foreground);
            tinted(look, Some(color), size).child(Glyph::new(name.clone()).size(17.).color(mix(
                color,
                0.45,
                look.foreground,
            )))
        }
        Some(ProjectIcon::Image { data }) => tinted(look, None, size).children(stored_image(data, size)),
    }
}
/// A stored 48-pixel PNG. GPUI keeps the decoded picture under the bytes' own hash.
fn stored_image(data: &str, size: f32) -> Option<AnyElement> {
    let bytes = versionstead_core::web::atob(data.split_once(',')?.1)?;
    let image = Arc::new(Image::from_bytes(ImageFormat::Png, bytes));
    // GPUI does not clip a picture to its parent's corners.
    let picture = img(image).size_full().rounded(tile_radius(size));
    Some(picture.object_fit(gpui::ObjectFit::Contain).into_any_element())
}

/// A tool's own mark, or its initials.
pub fn tool_icon(
    look: &Look,
    name: &str,
    vendor: Option<VendorTool>,
    package: Option<&str>,
    size: f32,
) -> AnyElement {
    let picture = if size > 32. { 20. } else { 16. };
    let framed =
        || tile(size).border_1().border_color(look.border).bg(look.background).text_color(look.foreground);
    let vendor = vendor.or(match package {
        Some("@anthropic-ai/claude-code") => Some(VendorTool::Claude),
        Some("@openai/codex") => Some(VendorTool::Codex),
        _ => None,
    });
    let mono = |path: SharedString, color: Hsla| svg().path(path).size(px(picture)).text_color(color);
    if let Some(vendor) = vendor {
        return match vendor {
            VendorTool::Claude => framed().child(brand("claude", picture)),
            VendorTool::Codex => framed().child(mono("brand/openai.svg".into(), look.foreground)),
            VendorTool::Antigravity => framed().child(mono("brand/antigravity.svg".into(), look.foreground)),
        }
        .into_any_element();
    }
    if let Some((_, color, path)) =
        package.and_then(|package| TOOL_MARKS.iter().find(|(packages, ..)| packages.contains(&package)))
    {
        return framed().child(mono((*path).into(), mark_fill(look, color))).into_any_element();
    }
    // A scope says who published it, not what it is.
    let name = match name.split_once('/') {
        Some((scope, rest)) if scope.starts_with('@') && !rest.is_empty() => rest,
        _ => name,
    };
    let (letters, color) = project_identity(name);
    tinted(look, project_color(color), size)
        .when(size > 24., |this| this.border_1().border_color(look.border))
        .child(letters)
        .into_any_element()
}
/// The brand colour, or the text colour in a theme whose tile would hide it (under 3:1).
fn mark_fill(look: &Look, color: &str) -> Hsla {
    let value = u32::from_str_radix(color.trim_start_matches('#'), 16).unwrap_or(0);
    // A little inside the default backgrounds, so the tinted built-in themes are covered too.
    let tile = if look.dark { 0x1e1e1e } else { 0xf4f4f4 };
    let (a, b) = (luminance(value), luminance(tile));
    if (a.max(b) + 0.05) / (a.min(b) + 0.05) >= 3. { rgb(value).into() } else { look.foreground }
}
fn luminance(color: u32) -> f32 {
    let channel = |shift: u32| {
        let value = (color >> shift & 0xff) as f32 / 255.;
        if value <= 0.04045 { value / 12.92 } else { ((value + 0.055) / 1.055).powf(2.4) }
    };
    0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0)
}
