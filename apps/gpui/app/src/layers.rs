//! What opens over the page: dialogs, drawers and menus, newest on top. The top one traps focus; when it
//! closes, focus returns to what opened it.

use std::time::Duration;

use gpui::{
    Animation, AnimationExt, AnyElement, AnyView, App, AppContext, Bounds, Context, Entity, FocusHandle,
    Focusable, Global, InteractiveElement, IntoElement, KeyDownEvent, MouseButton, ParentElement, Pixels,
    Render, Styled, Window, anchored, div, ease_in_out, point, prelude::FluentBuilder,
};
use gpui_component::FocusTrapElement;

use crate::theme::{look, px, scoped};

/// The titlebar's height; a drawer starts below it, so the window can still be moved and closed.
pub const TITLEBAR: f32 = 40.;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct LayerId(u64);

#[derive(Clone, Copy)]
pub enum Place {
    /// A modal dialog this wide, centred over a dimmed page.
    Dialog(f32),
    /// A dialog over a page faded into its own background, as the connection dialogs are.
    Faded { width: f32, radius: f32 },
    /// The command palette: like a dialog, from this distance below the top.
    Top { width: f32, top: f32 },
    /// A panel along the right edge.
    Drawer,
    /// Below (or above) its button, from the button's right edge or its left.
    Menu { button: Bounds<Pixels>, end: bool },
}

struct Layer {
    id: LayerId,
    place: Place,
    view: AnyView,
    focus: FocusHandle,
    restore: Option<FocusHandle>,
    dismissible: bool,
    /// It has been drawn once, and its first control has had its chance at focus.
    drawn: bool,
}
pub struct Layers {
    stack: Vec<Layer>,
    next: u64,
    /// Where focus goes back to on the next frame, when a layer has closed.
    restore: Option<FocusHandle>,
    /// A closed drawer, still sliding out.
    leaving: Option<(LayerId, AnyView)>,
    /// The page's content region, which takes focus when the opener is gone.
    pub content: FocusHandle,
}
struct AppLayers(Entity<Layers>);
impl Global for AppLayers {}

pub fn init(cx: &mut App) {
    let layers = cx.new(|cx| Layers {
        stack: Vec::new(),
        next: 0,
        restore: None,
        leaving: None,
        content: cx.focus_handle(),
    });
    cx.set_global(AppLayers(layers));
}
pub fn layers(cx: &App) -> Entity<Layers> {
    cx.global::<AppLayers>().0.clone()
}
/// Whether a dialog, drawer or menu is open, which holds back the workspace's shortcuts.
pub fn any_open(cx: &App) -> bool {
    !layers(cx).read(cx).stack.is_empty()
}
/// The layer on top of the others.
pub fn top(cx: &App) -> Option<LayerId> {
    layers(cx).read(cx).stack.last().map(|layer| layer.id)
}

/// Opens a layer. `build` gets its ID, for the close button, and may move focus to its first field.
pub fn open<V: Render>(
    place: Place,
    window: &mut Window,
    cx: &mut App,
    build: impl FnOnce(LayerId, &mut Window, &mut App) -> Entity<V>,
) -> LayerId {
    let layers = layers(cx);
    let focus = cx.focus_handle();
    let restore = window.focused(cx);
    let id = layers.update(cx, |this, _| {
        this.next += 1;
        LayerId(this.next)
    });
    window.focus(&focus, cx);
    let view = build(id, window, cx).into();
    layers.update(cx, |this, cx| {
        // What a menu opens returns focus to the menu's button: the menu itself is gone by then. Taking a
        // menu's pending restore also keeps it from pulling focus out of this layer on the next frame.
        let pending = this.restore.take();
        let restore = match this.stack.last() {
            Some(top) if matches!(top.place, Place::Menu { .. }) => top.restore.clone(),
            _ => pending.or(restore),
        };
        this.stack.push(Layer { id, place, view, focus, restore, dismissible: true, drawn: false });
        cx.notify();
    });
    id
}
/// Opens a dialog of the usual width.
pub fn dialog<V: Render>(
    window: &mut Window,
    cx: &mut App,
    build: impl FnOnce(LayerId, &mut Window, &mut App) -> Entity<V>,
) -> LayerId {
    open(Place::Dialog(500.), window, cx, build)
}
pub fn drawer<V: Render>(
    window: &mut Window,
    cx: &mut App,
    build: impl FnOnce(LayerId, &mut Window, &mut App) -> Entity<V>,
) -> LayerId {
    open(Place::Drawer, window, cx, build)
}
/// Closes a layer and gives focus back. One that has closed already is left alone.
pub fn close(id: LayerId, cx: &mut App) {
    layers(cx).update(cx, |this, cx| {
        let Some(index) = this.stack.iter().position(|layer| layer.id == id) else { return };
        let top = index + 1 == this.stack.len();
        let layer = this.stack.remove(index);
        if top {
            this.restore = layer.restore.or_else(|| Some(this.content.clone()));
        }
        let slide = look(cx).panel_ms;
        if slide > 0 && matches!(layer.place, Place::Drawer) {
            this.leaving = Some((id, layer.view));
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(Duration::from_millis(slide.into())).await;
                let _ = this.update(cx, |this, cx| {
                    this.leaving.take_if(|(leaving, _)| *leaving == id);
                    cx.notify();
                });
            })
            .detach();
        }
        cx.notify();
    });
}
/// Whether Escape, a click outside and the close button close it: not while its action runs.
pub fn set_dismissible(id: LayerId, dismissible: bool, cx: &mut App) {
    layers(cx).update(cx, |this, cx| {
        if let Some(layer) = this.stack.iter_mut().find(|layer| layer.id == id)
            && layer.dismissible != dismissible
        {
            layer.dismissible = dismissible;
            cx.notify();
        }
    });
}
/// Whether it is still up; one that slides out is not.
pub fn is_open(id: LayerId, cx: &App) -> bool {
    layers(cx).read(cx).stack.iter().any(|layer| layer.id == id)
}
pub fn is_dismissible(id: LayerId, cx: &App) -> bool {
    layers(cx).read(cx).stack.iter().find(|layer| layer.id == id).is_none_or(|layer| layer.dismissible)
}
/// What a layer's content tracks on its scrolling part instead of the layer's box, so that keys reach it.
pub fn focus(id: LayerId, cx: &App) -> Option<FocusHandle> {
    layers(cx).read(cx).stack.iter().find(|layer| layer.id == id).map(|layer| layer.focus.clone())
}
/// Leaves nothing open, as moving to another page does.
pub fn close_all(cx: &mut App) {
    layers(cx).update(cx, |this, cx| {
        if !this.stack.is_empty() {
            this.stack.clear();
            this.restore = Some(this.content.clone());
            cx.notify();
        }
    });
}

/// A drawer over its dimmed page, fading as it moves its last 32px in or out.
fn slide(dim: gpui::Div, panel: impl IntoElement, id: LayerId, opens: bool, ms: u32) -> AnyElement {
    let panel = div().relative().h_full().child(panel);
    if ms == 0 {
        return dim.child(panel).into_any_element();
    }
    let time = || Animation::new(Duration::from_millis(ms.into())).with_easing(ease_in_out);
    let shown = move |time: f32| if opens { time } else { 1. - time };
    let name = if opens { "drawer-in" } else { "drawer-out" };
    let panel =
        panel.with_animation((name, id.0), time(), move |this, time| this.left(px(32. * (1. - shown(time)))));
    let name = if opens { "dim-in" } else { "dim-out" };
    dim.child(panel)
        .with_animation((name, id.0), time(), move |this, time| this.opacity(shown(time)))
        .into_any_element()
}

impl Focusable for Layers {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.content.clone()
    }
}
impl Render for Layers {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if let Some(focus) = self.restore.take() {
            window.defer(cx, move |window, cx| {
                // Something the closing layer's action focused keeps focus.
                window.focus(&focus, cx);
            });
        }
        // A button that its own action disables drops its focus. The layer takes it, or no key would reach it.
        if let Some(layer) = self.stack.last_mut() {
            let focus = layer.focus.clone();
            // As in the browser, a dialog that focused no field of its own starts on its first control.
            let first = !std::mem::replace(&mut layer.drawn, true)
                && !matches!(layer.place, Place::Drawer | Place::Menu { .. });
            window.defer(cx, move |window, cx| {
                if !focus.contains_focused(window, cx) {
                    window.focus(&focus, cx);
                }
                if first
                    && focus.is_focused(window)
                    && let Ok(tab) = cx.build_action("root::Tab", None)
                {
                    window.dispatch_action(tab, cx);
                }
            });
        }
        let look = look(cx);
        let view = window.viewport_size();
        // A drawer keeps its details' own font size and, like a dialog, its glass's darker muted text.
        let mut glass = look;
        glass.muted_foreground = look.muted_glass;
        // The web blurs the dimmed page behind its glass; GPUI cannot, and sharp text would show through the
        // panel's own. So this is the colour the blur settles on: the page's background, dimmed.
        let surface =
            look.background.blend(gpui::black().opacity(0.4)).blend(look.popover.opacity(look.glass));
        let drawer = |panel: gpui::Div| {
            // Shadow blurs here are half the CSS ones: GPUI spreads them twice as far.
            let shadow = gpui::BoxShadow::new(px(-12.), px(0.), gpui::black().opacity(0.13));
            panel
                .h_full()
                .w(px(420.).min(view.width - px(20.)))
                .border_l_1()
                .border_color(look.border)
                .bg(surface)
                .shadow(vec![shadow.blur_radius(px(20.))])
        };
        let mut details = glass;
        details.scale = look.evidence_scale;
        let leaving = self.leaving.as_ref().map(|(id, view)| {
            let dim = div().absolute().inset_0().bg(gpui::black().opacity(0.4)).pt(px(TITLEBAR));
            let panel = drawer(div().flex().flex_col().text_color(look.foreground));
            slide(
                dim.flex().justify_end(),
                panel.child(scoped(details, view.clone())),
                *id,
                false,
                look.panel_ms,
            )
        });
        div().absolute().inset_0().children(leaving).children(self.stack.iter().map(|layer| {
            let (id, dismissible) = (layer.id, layer.dismissible);
            let dismiss = move |cx: &mut App| {
                if dismissible {
                    close(id, cx);
                }
            };
            let panel = div()
                .occlude()
                .on_key_down(move |event: &KeyDownEvent, _, cx| {
                    if event.keystroke.key == "escape" && !event.keystroke.modifiers.modified() {
                        cx.stop_propagation();
                        dismiss(cx);
                    }
                })
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .flex()
                .flex_col()
                .text_color(look.foreground);
            let backdrop = div()
                .absolute()
                .inset_0()
                .occlude()
                .map(|this| match layer.place {
                    Place::Menu { .. } => this,
                    // More than the web's 55%, whose blur leaves nothing sharp to read.
                    Place::Faded { .. } => this.bg(look.background.opacity(0.88)),
                    _ => this.bg(gpui::black().opacity(0.4)),
                })
                .on_mouse_down(MouseButton::Left, move |_, _, cx| dismiss(cx))
                .on_mouse_down(MouseButton::Right, move |_, _, cx| dismiss(cx));
            let trap = ("layer", id.0);
            let child = layer.view.clone();
            let framed = |panel: gpui::Div| {
                panel.rounded(px(10.)).border_1().border_color(look.border).bg(surface).shadow(vec![
                    gpui::BoxShadow::new(px(0.), px(16.), gpui::black().opacity(0.2)).blur_radius(px(30.)),
                ])
            };
            let radius = match layer.place {
                Place::Faded { radius, .. } => Some(radius),
                _ => None,
            };
            match layer.place {
                Place::Dialog(width) | Place::Faded { width, .. } => backdrop
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        framed(panel)
                            .when_some(radius, |this, radius| this.rounded(px(radius)))
                            .w(px(width).min(view.width - px(32.)))
                            .max_h(view.height - px(40.))
                            .child(scoped(glass, child))
                            .focus_trap(trap, &layer.focus),
                    )
                    .into_any_element(),
                Place::Top { width, top } => backdrop
                    .flex()
                    .items_start()
                    .justify_center()
                    .pt(px(top))
                    .child(
                        framed(panel)
                            .w(px(width).min(view.width - px(32.)))
                            .max_h(view.height - px(40.))
                            .child(scoped(glass, child))
                            .focus_trap(trap, &layer.focus),
                    )
                    .into_any_element(),
                Place::Drawer => {
                    let panel = drawer(panel).child(scoped(details, child)).focus_trap(trap, &layer.focus);
                    slide(backdrop.pt(px(TITLEBAR)).flex().justify_end(), panel, id, true, look.panel_ms)
                }
                Place::Menu { button, end } => backdrop
                    .child(
                        anchored()
                            .anchor(if end { gpui::Anchor::TopRight } else { gpui::Anchor::TopLeft })
                            .attach(
                                button,
                                if end { gpui::Anchor::BottomRight } else { gpui::Anchor::BottomLeft },
                            )
                            .offset(point(px(0.), px(4.)))
                            .child(panel.child(child).focus_trap(trap, &layer.focus)),
                    )
                    .into_any_element(),
            }
        }))
    }
}
