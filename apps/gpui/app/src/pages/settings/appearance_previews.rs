//! The pictures on the Appearance page: a theme's window in small, its two orbs, and how panels move.

use std::{cell::RefCell, collections::HashMap, sync::Arc, time::Duration};

use gpui::{
    Animation, AnimationExt, AnyElement, App, Bounds, BoxShadow, ContentMask, Corners, Div,
    InteractiveElement, IntoElement, ParentElement, Pixels, RenderImage, RenderOnce, Role,
    StatefulInteractiveElement, Styled, Window, canvas, div, img, point, prelude::FluentBuilder, quad,
    relative, size,
};
use versionstead_core::appearance::{Color, ColorRole, Mode, ThemeColors};

use crate::{
    theme::hsla,
    ui::{Look, LookExt, column, look, narrow, px, row},
};

/// The colours a preview shows.
#[derive(Clone, Copy)]
pub struct PreviewColors {
    canvas: Color,
    sidebar: Color,
    surface: Color,
    accent_surface: Color,
    message: Color,
    pub accent: Color,
    pub action: Color,
}
impl PreviewColors {
    pub fn new(colors: &ThemeColors) -> Self {
        let color = |role| colors.color(role);
        Self {
            canvas: color(ColorRole::Canvas),
            sidebar: color(ColorRole::Sidebar),
            surface: color(ColorRole::Surface),
            accent_surface: color(ColorRole::AccentSurface),
            message: color(ColorRole::SurfaceRaised),
            accent: color(ColorRole::Accent),
            action: color(ColorRole::Accent),
        }
    }
}

/// A theme's window in small: sidebar, package rows, scan progress and evidence. Two palettes share the
/// frame, the light one in its left half.
pub fn wireframe(look: &Look, height: f32, panes: Vec<PreviewColors>) -> Div {
    div().w_full().h(px(height)).rounded(px(8.)).border_1().border_color(look.border.opacity(0.6)).child(
        canvas(
            |_, _, _| {},
            move |bounds, _, window, _| {
                let half = size(bounds.size.width / 2. - px(1.), bounds.size.height);
                for (index, colors) in panes.iter().enumerate() {
                    let clip = match (panes.len(), index) {
                        (1, _) => bounds,
                        (_, 0) => Bounds::new(bounds.origin, half),
                        _ => Bounds::new(point(bounds.right() - half.width, bounds.top()), half),
                    };
                    window.with_content_mask(Some(ContentMask { bounds: clip }), |window| {
                        paint_window(bounds, colors, window);
                    });
                }
            },
        )
        .size_full(),
    )
}
/// The outlines and the lines that stand for text.
const LINE: Color = Color { a: 0.25, ..Color::hex(0x7f7f7f) };

/// A box within another, by shares of its size.
fn within(outer: Bounds<Pixels>, left: f32, top: f32, width: f32, height: f32) -> Bounds<Pixels> {
    let origin = point(outer.size.width * left, outer.size.height * top);
    Bounds::new(outer.origin + origin, size(outer.size.width * width, outer.size.height * height))
}
fn fill(bounds: Bounds<Pixels>, radius: f32, color: Color, outlined: bool, window: &mut Window) {
    let radius = px(radius).min(bounds.size.height / 2.).min(bounds.size.width / 2.);
    let border = px(if outlined { 1. } else { 0. });
    window.paint_quad(quad(bounds, radius, hsla(color), border, hsla(LINE), Default::default()));
}
fn paint_window(frame: Bounds<Pixels>, colors: &PreviewColors, window: &mut Window) {
    // Inside the frame's 8px corners and 1px border.
    fill(frame, 7., colors.canvas, false, window);
    let sidebar = within(frame, 0., 0., 0.22, 1.);
    let corners = Corners { top_left: px(7.), bottom_left: px(7.), ..Default::default() };
    window.paint_quad(quad(sidebar, corners, hsla(colors.sidebar), px(0.), hsla(LINE), Default::default()));
    let edge = point(sidebar.right() - px(1.), sidebar.top());
    fill(Bounds::new(edge, size(px(1.), sidebar.size.height)), 0., LINE, false, window);

    fill(within(frame, 0.03, 0.08, 0.16, 0.08), 6., colors.surface, true, window);
    fill(within(frame, 0.03, 0.22, 0.16, 0.07), 6., colors.accent_surface, false, window);
    fill(within(frame, 0.03, 0.32, 0.16, 0.07), 6., colors.message.alpha(0.7), false, window);
    fill(within(frame, 0.03, 0.42, 0.16, 0.07), 6., colors.message.alpha(0.5), false, window);
    // Package rows
    fill(within(frame, 0.48, 0.11, 0.24, 0.09), 8., colors.message, false, window);
    fill(within(frame, 0.27, 0.28, 0.34, 0.05), 4., LINE, false, window);
    fill(within(frame, 0.27, 0.38, 0.26, 0.05), 4., LINE, false, window);
    // Scan progress
    let progress = within(frame, 0.26, 0.77, 0.68, 0.15);
    fill(progress, 6., colors.surface, true, window);
    let center = progress.center().y;
    let bar = size((progress.size.width - px(8.)) * 0.34, progress.size.height * 0.26);
    let left = progress.left() + px(4.);
    fill(Bounds::new(point(left, center - bar.height / 2.), bar), 99., LINE.alpha(0.7), false, window);
    let dot = progress.size.height * 0.58;
    let place = point(progress.right() - px(4.) - dot, center - dot / 2.);
    fill(Bounds::new(place, size(dot, dot)), 99., colors.action, false, window);
    // Evidence panel
    let evidence = within(frame, 0.75, 0.08, 0.2, 0.46);
    let shadow = BoxShadow::new(px(0.), px(2.), hsla(Color::BLACK.alpha(0.14))).blur_radius(px(2.5));
    window.paint_drop_shadows(evidence, px(8.).into(), &[shadow]);
    fill(evidence, 8., colors.surface, true, window);
    let states = [Color::hex(0x34d399), colors.action, Color::hex(0xfbbf24)];
    for (index, state) in states.into_iter().enumerate() {
        let item = within(evidence, 0.11, 0.1 + index as f32 * 0.3, 0.78, 0.2);
        let (center, dot) = (item.center().y, item.size.height * 0.26);
        let place = point(item.left(), center - dot / 2.);
        fill(Bounds::new(place, size(dot, dot)), 99., state.alpha(0.55), false, window);
        let text = size(item.size.width * 0.52, item.size.height * 0.3);
        let place = point(item.left() + dot + px(4.), center - text.height / 2.);
        fill(Bounds::new(place, text), 4., LINE, false, window);
    }
}

/// One half of a theme as a 56px ball: its canvas, lit by its accent and tinted by its action colour.
pub fn orb(look: &Look, colors: PreviewColors, mode: Mode) -> Div {
    let (ring, drop) = match mode {
        Mode::Dark => (Color::WHITE.alpha(0.14), 0.18),
        Mode::Light => (Color::BLACK.alpha(0.1), 0.08),
    };
    let ring = BoxShadow { inset: true, ..BoxShadow::new(px(0.), px(0.), hsla(ring)).spread_radius(px(1.)) };
    // GPUI's radius is the blur's deviation, half of what CSS calls its radius.
    let drop = BoxShadow::new(px(0.), px(1.), hsla(Color::BLACK.alpha(drop))).blur_radius(px(1.));
    div()
        .flex_none()
        .size(px(56.))
        .rounded_full()
        .border_2()
        .border_color(look.background)
        .shadow(vec![ring, drop])
        .child(img(orb_image(colors, mode)).size_full().rounded_full())
}
/// Inside the ball's 2px border.
const ORB: usize = 52;

/// Whether it is the dark one, and its colours.
type Orb = (bool, [[u8; 4]; 3]);
thread_local! {
    /// Drawn once for each set of colours: a picture stays on the graphics card as long as the window.
    static ORBS: RefCell<HashMap<Orb, Arc<RenderImage>>> = RefCell::default();
}
fn orb_image(colors: PreviewColors, mode: Mode) -> Arc<RenderImage> {
    let key =
        (mode == Mode::Dark, [colors.canvas, colors.accent, colors.action].map(|color| color.to_rgba8()));
    ORBS.with_borrow_mut(|orbs| orbs.entry(key).or_insert_with(|| draw_orb(colors, mode)).clone())
}
/// GPUI has neither radial gradients nor a blur, so the ball is computed: two glows over the base, in a
/// circle enlarged by a tenth, blurred by 3px of its own size.
fn draw_orb(colors: PreviewColors, mode: Mode) -> Arc<RenderImage> {
    const SCALE: f32 = 1.1;
    const MARGIN: usize = 10;
    const SIDE: usize = ORB + 2 * MARGIN;
    let (target, accent_at, accent_middle, action_at) = match mode {
        Mode::Light => (Color::WHITE, (0.72, 0.22), 0.72, (0.18, 0.82)),
        Mode::Dark => (Color::hex(0x09090b), (0.28, 0.78), 0.62, (0.82, 0.18)),
    };
    let base = colors.canvas.mix_oklab(0.8, target);
    // How far a point is from a glow's centre, as a share of the way to the farthest corner.
    let reach = |x: f32, y: f32, at: (f32, f32)| {
        let far = at.0.max(1. - at.0).hypot(at.1.max(1. - at.1));
        (x - at.0).hypot(y - at.1) / far
    };
    let middle = SIDE as f32 / 2.;
    let radius = ORB as f32 / 2. * SCALE;
    let mut pixels = vec![[0_f32; 4]; SIDE * SIDE];
    for (index, pixel) in pixels.iter_mut().enumerate() {
        let x = (index % SIDE) as f32 + 0.5 - middle;
        let y = (index / SIDE) as f32 + 0.5 - middle;
        let (u, v) = (x / radius / 2. + 0.5, y / radius / 2. + 0.5);
        let near = reach(u, v, accent_at);
        let glow = if near < 0.28 {
            1. - near / 0.28 * (1. - accent_middle)
        } else {
            accent_middle * (1. - (near - 0.28) / 0.3).max(0.)
        };
        let tint = 0.45 * (1. - reach(u, v, action_at) / 0.55).max(0.);
        let color = colors.accent.alpha(glow).over(colors.action.alpha(tint).over(base));
        let cover = (radius - x.hypot(y) + 0.5).clamp(0., 1.);
        *pixel = [color.b * cover, color.g * cover, color.r * cover, cover];
    }
    let weights: Vec<f32> =
        (0..=MARGIN).map(|step| (-(step as f32 / (3. * SCALE)).powi(2) / 2.).exp()).collect();
    let total = weights[0] + 2. * weights[1..].iter().sum::<f32>();
    for stride in [1, SIDE] {
        let sharp = pixels.clone();
        for (index, pixel) in pixels.iter_mut().enumerate() {
            let place = if stride == 1 { index % SIDE } else { index / SIDE };
            *pixel = std::array::from_fn(|part| {
                let mut sum = sharp[index][part] * weights[0];
                for (step, weight) in weights.iter().enumerate().skip(1) {
                    if place >= step {
                        sum += sharp[index - step * stride][part] * weight;
                    }
                    if place + step < SIDE {
                        sum += sharp[index + step * stride][part] * weight;
                    }
                }
                sum / total
            });
        }
    }
    let picture = image::RgbaImage::from_fn(ORB as u32, ORB as u32, |x, y| {
        let [b, g, r, a] = pixels[(y as usize + MARGIN) * SIDE + x as usize + MARGIN];
        // GPUI takes blue first.
        image::Rgba([b / a, g / a, r / a, a].map(|part| (part * 255.).round() as u8))
    });
    Arc::new(RenderImage::new(vec![image::Frame::new(picture)]))
}

/// The window's panels opening and closing at the chosen speed; a press replays it.
#[derive(IntoElement)]
pub struct PanelPreview {
    pub ms: u32,
}
impl RenderOnce for PanelPreview {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        // Each press is counted: an odd count is closed, and a new count starts the animation again.
        let presses = window.use_keyed_state("panel-presses", cx, |_, _| 0_usize);
        let count = *presses.read(cx);
        let open = count.is_multiple_of(2);
        let narrow = narrow(window, 900.);
        let frame = row()
            .id("panel-preview")
            .role(Role::Button)
            .aria_label("Replay panel animation preview")
            .min_w_0()
            .w(px(if narrow { 80. } else { 112. }))
            .h(px(40.))
            .p(px(4.))
            .rounded(px(8.))
            .border_1()
            .border_color(look.border)
            .bg(look.background)
            .overflow_hidden()
            .cursor_pointer()
            .focusable()
            .tab_index(0)
            .focus_visible(|style| style.ring(&look))
            .on_click(move |_, _, cx| {
                presses.update(cx, |count, cx| {
                    *count += 1;
                    cx.notify();
                });
            });
        if count == 0 || self.ms == 0 {
            return frame.child(panels(&look, if open { 1. } else { 0. })).into_any_element();
        }
        let move_panels = Animation::new(Duration::from_millis(self.ms.into()))
            .with_easing(|time| 1. - (1. - time).powi(3));
        frame
            .child(div().size_full().with_animation(("panels", count), move_panels, move |this, time| {
                this.child(panels(&look, if open { time } else { 1. - time }))
            }))
            .into_any_element()
    }
}
/// The sidebar, a page and two panels, `open` from 0 to 1.
fn panels(look: &Look, open: f32) -> AnyElement {
    let side = |width: f32| div().flex_none().h_full().w(px(width * open)).rounded(px(6.));
    let text = |width: f32, share: f32| {
        div().h(px(2.)).w(relative(width)).rounded_full().bg(look.muted_foreground.opacity(share))
    };
    let foot = row()
        .flex_none()
        .h(px(8. * open))
        .px(px(8.))
        .overflow_hidden()
        .bg(look.foreground.opacity(0.05))
        .when(open > 0., |this| this.border_t_1().border_color(look.border.opacity(0.7)))
        .child(div().h(px(1.)).w(relative(2. / 3.)).bg(look.muted_foreground.opacity(0.25)));
    row()
        .size_full()
        // The sidebar has the frame's own colour.
        .child(side(16.))
        .child(
            column()
                .flex_1()
                .min_w_0()
                .h_full()
                .px(px(4.))
                .child(
                    column()
                        .flex_1()
                        .min_h_0()
                        .gap(px(4.))
                        .pt(px(4.))
                        .child(text(1., 0.25))
                        .child(text(0.8, 0.2))
                        .child(text(0.6, 0.15)),
                )
                .child(foot),
        )
        .child(side(20.).bg(look.muted))
        .into_any_element()
}
