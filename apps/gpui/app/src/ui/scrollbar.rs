//! The browser's scrollbar: a column beside the content that is there while it overflows, with an arrow
//! at each end and a thumb to drag.

use std::{cell::Cell, rc::Rc};

use gpui::{
    App, Bounds, CursorStyle, DispatchPhase, Div, Element, ElementId, GlobalElementId, Hitbox,
    HitboxBehavior, InspectorElementId, IntoElement, LayoutId, MouseButton, MouseDownEvent, MouseMoveEvent,
    MouseUpEvent, ParentElement, PathBuilder, Pixels, Position, RenderOnce, ScrollHandle, Stateful,
    StatefulInteractiveElement, Style, Styled, Window, fill, point, px, rgb, size,
};

use super::look;

/// Like the browser's, it keeps its size when the page zooms.
const WIDTH: Pixels = px(15.);
const END: Pixels = px(18.);
const THUMB: Pixels = px(9.);

/// Makes an element a scrolling column with a scrollbar.
pub fn scrolls(element: Stateful<Div>, scroll: &ScrollHandle) -> Stateful<Div> {
    let shown = scroll.max_offset().y > px(0.);
    element
        .track_scroll(scroll)
        .overflow_y_scroll()
        .scrollbar_width(if shown { WIDTH } else { px(0.) })
        .child(Scrollbar { scroll: scroll.clone(), shown })
}

#[derive(IntoElement)]
struct Scrollbar {
    scroll: ScrollHandle,
    shown: bool,
}
impl RenderOnce for Scrollbar {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        // Where the pointer took hold of the thumb, and the offset it had then.
        let drag = window.use_keyed_state("scrollbar", cx, |_, _| Rc::new(Cell::new(None))).read(cx).clone();
        Bar { scroll: self.scroll, shown: self.shown, drag }
    }
}

struct Bar {
    scroll: ScrollHandle,
    shown: bool,
    drag: Rc<Cell<Option<(Pixels, Pixels)>>>,
}
/// The thumb's top and height within the bar, for a view this high over content that overflows by `most`.
fn thumb(view: Pixels, most: Pixels, scrolled: Pixels) -> (Pixels, Pixels) {
    let track = view - END * 2.;
    let height = (track * (view / (view + most))).max(px(18.)).min(track.max(px(0.)));
    (END + (track - height) * (scrolled / most).clamp(0., 1.), height)
}
fn move_to(scroll: &ScrollHandle, scrolled: Pixels, window: &mut Window) {
    let scrolled = scrolled.clamp(px(0.), scroll.max_offset().y);
    scroll.set_offset(point(scroll.offset().x, -scrolled));
    window.refresh();
}

impl Element for Bar {
    type RequestLayoutState = ();
    type PrepaintState = Option<Hitbox>;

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
        // It takes no part in the content's size: it draws along the scrolling element's own edge.
        let style = Style { position: Position::Absolute, ..Style::default() };
        (window.request_layout(style, [], cx), ())
    }
    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        _: &mut App,
    ) -> Option<Hitbox> {
        if (self.scroll.max_offset().y > px(0.)) != self.shown {
            // The content outgrew the view, or fits again: the next frame has room for the bar, or none.
            window.on_next_frame(|window, _| window.refresh());
        }
        let view = self.scroll.bounds();
        let bar = Bounds::new(point(view.right() - WIDTH, view.top()), size(WIDTH, view.size.height));
        self.shown.then(|| window.insert_hitbox(bar, HitboxBehavior::BlockMouseExceptScroll))
    }
    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut (),
        hitbox: &mut Option<Hitbox>,
        window: &mut Window,
        cx: &mut App,
    ) {
        let Some(hitbox) = hitbox.take() else { return };
        let (bar, scroll, dark) = (hitbox.bounds, self.scroll.clone(), look(cx).dark);
        let most = scroll.max_offset().y;
        if most <= px(0.) {
            return;
        }
        let (top, height) = thumb(bar.size.height, most, -scroll.offset().y);
        let grip = Bounds::new(point(bar.left() + px(3.), bar.top() + top), size(THUMB, height));
        let held =
            self.drag.get().is_some() || grip.contains(&window.mouse_position()) && hitbox.is_hovered(window);
        let (track, resting, hovered) =
            if dark { (0x2c2c2c, 0x9f9f9f, 0xd1d1d1) } else { (0xfcfcfc, 0x8b8b8b, 0x636363) };
        window.paint_quad(fill(bar, rgb(track)));
        window.paint_quad(fill(grip, rgb(if held { hovered } else { resting })).corner_radii(THUMB / 2.));
        for (tip, base) in [(px(6.), px(11.)), (bar.size.height - px(6.), bar.size.height - px(11.))] {
            let mut arrow = PathBuilder::fill();
            arrow.move_to(bar.origin + point(px(7.5), tip));
            arrow.line_to(bar.origin + point(px(12.), base));
            arrow.line_to(bar.origin + point(px(3.), base));
            arrow.close();
            if let Ok(arrow) = arrow.build() {
                window.paint_path(arrow, rgb(resting));
            }
        }
        window.set_cursor_style(CursorStyle::Arrow, &hitbox);

        let (drag, moved) = (self.drag.clone(), scroll.clone());
        window.on_mouse_event(move |event: &MouseDownEvent, phase, window, cx| {
            if phase != DispatchPhase::Bubble
                || event.button != MouseButton::Left
                || !hitbox.is_hovered(window)
            {
                return;
            }
            cx.stop_propagation();
            let (at, scrolled, page) = (event.position.y, -scroll.offset().y, bar.size.height * 0.875);
            if grip.contains(&point(grip.left(), at)) {
                drag.set(Some((at, scrolled)));
                window.refresh();
            } else if at < bar.top() + END {
                move_to(&scroll, scrolled - px(40.), window);
            } else if at > bar.bottom() - END {
                move_to(&scroll, scrolled + px(40.), window);
            } else {
                move_to(&scroll, if at < grip.top() { scrolled - page } else { scrolled + page }, window);
            }
        });
        let drag = self.drag.clone();
        let inside = grip.contains(&window.mouse_position());
        window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
            if phase != DispatchPhase::Capture {
                return;
            }
            if let Some((start, scrolled)) = drag.get() {
                if event.pressed_button == Some(MouseButton::Left) {
                    let room = bar.size.height - END * 2. - height;
                    if room > px(0.) {
                        move_to(&moved, scrolled + most * ((event.position.y - start) / room), window);
                    }
                    cx.stop_propagation();
                } else {
                    drag.set(None);
                    window.refresh();
                }
            } else if grip.contains(&event.position) != inside {
                window.refresh();
            }
        });
        let drag = self.drag.clone();
        window.on_mouse_event(move |_: &MouseUpEvent, phase, window, _| {
            if phase == DispatchPhase::Capture && drag.take().is_some() {
                window.refresh();
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_thumb_shows_the_share_and_place_of_the_view() {
        // Measured in Chromium: 820px of 1178px, at the top and at the end.
        let (top, height) = thumb(px(820.), px(358.), px(0.));
        assert_eq!((top, height.round()), (px(18.), px(546.)));
        let (top, height) = thumb(px(820.), px(358.), px(358.));
        assert_eq!((top + height).round(), px(802.));
        assert_eq!(thumb(px(100.), px(100_000.), px(0.)).1, px(18.));
    }
}
