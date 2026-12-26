//! A list beside the detail of its selected row. A narrow window shows one at a time.

use std::{cell::RefCell, rc::Rc};

use gpui::{
    AnyElement, App, ClickEvent, Div, ElementId, FocusHandle, InteractiveElement, IntoElement, KeyDownEvent,
    ParentElement, RenderOnce, Role, SharedString, Stateful, StatefulInteractiveElement, Styled, Window, div,
    point, prelude::FluentBuilder, px as exact, transparent_black,
};
use versionstead_core::{model::Finding, model::Severity, text::Tone, view};

use super::{
    Button, Checkbox, Glyph, Look, LookExt, MenuItems, Place2D, SteadyHover, column, look, mix, px, row,
    row_menu, with_tooltip,
};

/// Whether the window is at most this wide, in CSS pixels under the current zoom.
pub fn narrow(window: &Window, width: f32) -> bool {
    window.viewport_size().width <= px(width)
}

/// The state of a list with a detail beside it. In a narrow window, choosing a row moves focus to the
/// detail, and Back returns it to the row.
pub struct SplitState {
    pub open: bool,
    detail: FocusHandle,
    row: FocusHandle,
    place: Place2D,
    rows: Rows,
}
/// The rows drawn last, in order, for the keys that move between them.
type Rows = Rc<RefCell<Vec<ListedRow>>>;
#[derive(Clone)]
struct ListedRow {
    focus: FocusHandle,
    place: Place2D,
    select: Run,
}
impl SplitState {
    pub fn new(open: bool, cx: &App) -> Self {
        let (detail, row) = (cx.focus_handle(), cx.focus_handle());
        Self { open, detail, row, place: Place2D::default(), rows: Rows::default() }
    }
    pub fn show(&mut self, window: &mut Window, cx: &mut App) {
        self.open = true;
        if narrow(window, 980.) {
            window.focus(&self.detail, cx);
            let scroll = crate::shell::content_scroll(cx);
            // The detail's start goes to the top of the page; the scroll area itself stops at its end.
            let offset = scroll.offset().y + scroll.bounds().top() - self.place.get().top();
            scroll.set_offset(point(scroll.offset().x, offset.min(exact(0.))));
        } else {
            // The row that becomes current takes the state's handle in place of the one it was focused by.
            window.focus(&self.row, cx);
        }
    }
    /// Focuses the current row, or the detail where a narrow window shows that in the list's place.
    pub fn focus(&self, window: &mut Window, cx: &mut App) {
        window.focus(if self.open && narrow(window, 980.) { &self.detail } else { &self.row }, cx);
    }
    pub fn back(&mut self, window: &mut Window, cx: &mut App) {
        self.open = false;
        window.focus(&self.row, cx);
    }
}

type Run = Rc<dyn Fn(&ClickEvent, &mut Window, &mut App)>;
#[derive(IntoElement)]
pub struct SplitView {
    open: bool,
    focus: FocusHandle,
    place: Place2D,
    list_label: SharedString,
    detail_label: SharedString,
    back: SharedString,
    go_back: Run,
    list: Vec<AnyElement>,
    detail: Vec<AnyElement>,
    rows: Rows,
}
impl SplitView {
    /// `back` names what the narrow window's Back button returns to; `go_back` calls `SplitState::back`.
    pub fn new(
        state: &SplitState,
        list_label: impl Into<SharedString>,
        detail_label: impl Into<SharedString>,
        back: impl Into<SharedString>,
        go_back: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        Self {
            open: state.open,
            focus: state.detail.clone(),
            place: state.place.clone(),
            list_label: list_label.into(),
            detail_label: detail_label.into(),
            back: back.into(),
            go_back: Rc::new(go_back),
            list: Vec::new(),
            detail: Vec::new(),
            rows: state.rows.clone(),
        }
    }
    pub fn list(mut self, items: impl IntoIterator<Item = AnyElement>) -> Self {
        self.list.extend(items);
        self
    }
    /// The detail's blocks, 16px apart.
    pub fn detail(mut self, items: impl IntoIterator<Item = AnyElement>) -> Self {
        self.detail.extend(items);
        self
    }
}
impl RenderOnce for SplitView {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let single = narrow(window, 980.);
        let go_back = self.go_back;
        // Its rows are drawn after this and list themselves again.
        self.rows.borrow_mut().clear();
        div()
            .relative()
            .flex()
            .rounded(px(12.))
            .border_1()
            .border_color(look.border)
            .bg(look.card)
            .child(self.place.track())
            .when(!single || !self.open, |this| {
                this.child(
                    column()
                        .id("split-list")
                        .role(Role::Region)
                        .aria_label(self.list_label)
                        .flex_none()
                        .pb(px(12.))
                        .rounded_l(px(11.))
                        .bg(mix(look.background, 0.6, look.card))
                        .map(|this| {
                            if single {
                                this.w_full().rounded_r(px(11.))
                            } else {
                                this.w(px(340.)).border_r_1().border_color(look.border)
                            }
                        })
                        .children(self.list),
                )
            })
            .when(!single || self.open, |this| {
                this.child(
                    column()
                        .id("split-detail")
                        .role(Role::Region)
                        .aria_label(self.detail_label)
                        .track_focus(&self.focus)
                        .flex_1()
                        .min_w_0()
                        .p(px(20.))
                        .gap(px(16.))
                        .when(single, |this| {
                            this.child(
                                row().child(
                                    Button::new("split-back")
                                        .ghost()
                                        .size(super::Size::Compact)
                                        .icon("arrow-left")
                                        .label(self.back)
                                        .mt(px(-6.))
                                        .ml(px(-6.))
                                        .on_press(move |event, window, cx| go_back(event, window, cx)),
                                ),
                            )
                        })
                        .children(self.detail),
                )
            })
    }
}

/// A group of rows under its title; add the rows as children.
pub fn split_group(
    look: &Look,
    title: impl Into<SharedString>,
    count: Option<usize>,
    note: Option<SharedString>,
) -> Stateful<Div> {
    let title = title.into();
    column().id(title.clone()).role(Role::Group).aria_label(title.clone()).child(
        div()
            .flex()
            .items_baseline()
            .gap(px(8.))
            .px(px(16.))
            .pt(px(16.))
            .pb(px(8.))
            .small(look)
            .muted_text(look)
            .child(div().flex_none().font_size(look, 13.).strong().text_color(look.foreground).child(title))
            .children(count.map(|count| div().flex_none().child(count.to_string())))
            .children(note.map(|note| div().ml_auto().text_right().child(note))),
    )
}

struct Pick {
    label: SharedString,
    checked: bool,
    any: bool,
    change: Rc<dyn Fn(bool, &mut Window, &mut App)>,
}
/// One row of a split's list; a click anywhere on it selects it.
#[derive(IntoElement)]
pub struct SplitRow {
    id: ElementId,
    title: SharedString,
    current: Option<FocusHandle>,
    icon: Option<AnyElement>,
    detail: Option<AnyElement>,
    trailing: Option<AnyElement>,
    pick: Option<Pick>,
    select: Run,
    focus: Option<FocusHandle>,
    rows: Option<Rows>,
    menu: Option<MenuItems>,
}
impl SplitRow {
    pub fn new(
        id: impl Into<ElementId>,
        title: impl Into<SharedString>,
        select: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        Self {
            id: id.into(),
            title: title.into(),
            current: None,
            icon: None,
            detail: None,
            trailing: None,
            pick: None,
            focus: None,
            rows: None,
            menu: None,
            select: Rc::new(select),
        }
    }
    /// The split this row is in, and whether its detail is the one shown.
    pub fn current(mut self, current: bool, state: &SplitState) -> Self {
        self.current = current.then(|| state.row.clone());
        self.rows = Some(state.rows.clone());
        self
    }
    /// What a right-click on the row offers.
    pub fn menu(mut self, items: MenuItems) -> Self {
        self.menu = Some(items);
        self
    }
    /// For code that moves focus to this row while another is current; the current row has the state's.
    pub fn track_focus(mut self, focus: Option<FocusHandle>) -> Self {
        self.focus = focus;
        self
    }
    /// 36px square.
    pub fn icon(mut self, icon: impl IntoElement) -> Self {
        self.icon = Some(icon.into_any_element());
        self
    }
    pub fn detail(mut self, detail: impl IntoElement) -> Self {
        self.detail = Some(detail.into_any_element());
        self
    }
    /// Lined up at the row's end; several lines go in a `column().items_end()`.
    pub fn trailing(mut self, trailing: impl IntoElement) -> Self {
        self.trailing = Some(trailing.into_any_element());
        self
    }
    /// A checkbox over the icon on hover, on focus, and while `any` row of the list is checked.
    pub fn pick(
        mut self,
        label: impl Into<SharedString>,
        checked: bool,
        any: bool,
        change: impl Fn(bool, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.pick = Some(Pick { label: label.into(), checked, any, change: Rc::new(change) });
        self
    }
}
impl RenderOnce for SplitRow {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let select = self.select;
        let current = self.current;
        let focus = current.clone().or(self.focus).unwrap_or_else(|| {
            window.use_keyed_state((self.id.clone(), "focus"), cx, |_, cx| cx.focus_handle()).read(cx).clone()
        });
        // A tracked handle brings its own tab stop, in place of the element's.
        let focus = focus.tab_stop(true);
        let place = window
            .use_keyed_state((self.id.clone(), "place"), cx, |_, _| Place2D::default())
            .read(cx)
            .clone();
        if let Some(rows) = &self.rows {
            let (focus, place, select) = (focus.clone(), place.clone(), select.clone());
            rows.borrow_mut().push(ListedRow { focus, place, select });
        }
        let (rows, own, track) = (self.rows, focus.clone(), place.track());
        let ring = focus.is_focused(window) && window.last_input_was_keyboard();
        let press = select.clone();
        let mut any = self.pick.as_ref().is_some_and(|pick| pick.any);
        let pick = self.pick.map(|pick| {
            let focus = window
                .use_keyed_state((self.id.clone(), "pick"), cx, |_, cx| cx.focus_handle())
                .read(cx)
                .clone();
            // GPUI's `in_focus` also matches when the row around the checkbox has focus.
            any |= focus.contains_focused(window, cx) && window.last_input_was_keyboard();
            row()
                .absolute()
                .inset_0()
                .justify_center()
                .track_focus(&focus)
                .when(!any, |this| this.opacity(0.).group_hover("split-row", |style| style.opacity(1.)))
                .child(
                    Checkbox::new("pick", pick.label, pick.checked, move |checked, window, cx| {
                        (pick.change)(checked, window, cx)
                    })
                    .size(18.),
                )
        });
        let icon = div()
            .size(px(36.))
            .when(pick.is_some(), |this| {
                if any {
                    this.opacity(0.12)
                } else {
                    this.group_hover("split-row", |style| style.opacity(0.12))
                }
            })
            .children(self.icon);
        let line = row()
            .id(self.id)
            .relative()
            .child(track)
            .group("split-row")
            .gap(px(11.))
            .py(px(9.))
            .pr(px(16.))
            .pl(px(14.))
            .border_l_2()
            .border_color(if current.is_some() { look.primary } else { transparent_black() })
            .map(|this| match &current {
                Some(_) => this.bg(mix(look.primary, 0.11, look.card)).steady_hover(),
                None => this.hover(|style| style.bg(look.accent)),
            })
            .cursor_pointer()
            .when(ring, |this| {
                this.shadow(vec![gpui::BoxShadow {
                    color: look.primary,
                    offset: point(px(0.), px(0.)),
                    blur_radius: px(0.),
                    spread_radius: px(2.),
                    inset: true,
                }])
            })
            .child(div().relative().flex_none().size(px(36.)).child(icon).children(pick))
            .child(
                // The whole row takes a click; its focus is here, so that the checkbox comes first by Tab.
                div()
                    .id("open")
                    .role(Role::Button)
                    .aria_label(self.title.clone())
                    .aria_selected(current.is_some())
                    .track_focus(&focus)
                    .on_click(move |event, window, cx| {
                        cx.stop_propagation();
                        press(event, window, cx);
                    })
                    .on_key_down(move |event, window, cx| {
                        if let Some(rows) = &rows {
                            move_row(rows, &own, event, window, cx);
                        }
                    })
                    .flex_1()
                    .min_w_0()
                    // 19.5 and 16.5 on the web. GPUI rounds each down, which would add up over the rows.
                    .child(div().min_h(look.font(20.)).font_size(&look, 13.).strong().child(self.title))
                    .children(
                        self.detail
                            .map(|detail| div().mt(px(2.)).small(&look).muted_text(&look).child(detail)),
                    ),
            )
            .children(self.trailing.map(|trailing| column().flex_none().items_end().child(trailing)))
            .on_click(move |event, window, cx| select(event, window, cx));
        match self.menu {
            Some(items) => row_menu(line, place, Some(focus), items),
            None => line,
        }
    }
}
/// The row an unmodified arrow, Home or End key moves to from the one at `index`.
fn next_row(key: &str, index: usize, count: usize) -> Option<usize> {
    match key {
        "down" => Some(index + 1).filter(|next| *next < count),
        "up" => index.checked_sub(1),
        "home" => Some(0),
        "end" => count.checked_sub(1),
        _ => None,
    }
}
fn move_row(rows: &Rows, from: &FocusHandle, event: &KeyDownEvent, window: &mut Window, cx: &mut App) {
    let key = event.keystroke.key.as_str();
    if event.keystroke.modifiers.modified() || !matches!(key, "down" | "up" | "home" | "end") {
        return;
    }
    cx.stop_propagation();
    let next = {
        let rows = rows.borrow();
        let index = rows.iter().position(|row| row.focus == *from);
        index.and_then(|index| next_row(key, index, rows.len())).map(|next| rows[next].clone())
    };
    let Some(row) = next else { return };
    window.focus(&row.focus, cx);
    crate::shell::reveal(row.place.get(), cx);
    // Beside the list the detail follows; in a narrow window it would replace the list instead.
    if !narrow(window, 980.) {
        (row.select)(&ClickEvent::default(), window, cx);
    }
}
/// `.split-glyph`: an icon in a 36px tile.
pub fn split_glyph(look: &Look, icon: &'static str) -> Div {
    row()
        .flex_none()
        .justify_center()
        .size(px(36.))
        .rounded(px(9.))
        .border_1()
        .border_color(look.border)
        .bg(look.background)
        .child(Glyph::new(icon).size(16.).color(look.muted_foreground))
}
pub fn split_chevron(look: &Look) -> Glyph {
    Glyph::new("chevron-right").size(15.).color(look.muted_foreground)
}
/// The top of a detail: its icon, name, a line about it, and its actions.
pub fn detail_head(
    look: &Look,
    icon: impl IntoElement,
    name: impl Into<SharedString>,
    about: impl IntoElement,
    actions: Vec<AnyElement>,
) -> Div {
    let name = name.into();
    row()
        .flex_wrap()
        .gap(px(12.))
        .child(icon)
        .child(
            div()
                .flex_1()
                .min_w(px(160.))
                .child(
                    div()
                        .id("detail-name")
                        .role(Role::Heading)
                        .aria_label(name.clone())
                        .font_size(look, 18.)
                        .strong()
                        .child(name),
                )
                .child(div().mt(px(2.)).small(look).muted_text(look).child(about)),
        )
        .when(!actions.is_empty(), |this| this.child(row().flex_wrap().gap(px(7.)).children(actions)))
}
/// A section's title in a detail, 24px below what is above it.
pub fn detail_title(look: &Look, title: impl IntoElement) -> Div {
    div().mt(px(8.)).font_size(look, 13.).strong().child(title)
}
/// Quiet facts at the end of a detail.
pub fn detail_foot(look: &Look) -> Div {
    div().flex().flex_wrap().gap_x(px(22.)).gap_y(px(6.)).small(look).muted_text(look)
}

/// A severity in words, with its icon and tone.
pub fn severity(look: &Look, severity: Severity) -> Div {
    let icon = match severity {
        Severity::Critical => "octagon-alert",
        Severity::High => "triangle-alert",
        Severity::Moderate | Severity::Unknown => "circle-alert",
        Severity::Low | Severity::Info => "info",
    };
    let color = look.tone(view::severity_tone(severity));
    row()
        .flex_none()
        .gap(px(6.))
        .font_size(look, 12.)
        .strong()
        .whitespace_nowrap()
        .text_color(color)
        .child(Glyph::new(icon).size(14.).color(color))
        .child(view::severity_name(severity))
}
/// How advisories split by severity. The words carry it; the bar only shows proportion.
pub fn severity_bar<'a>(
    look: &Look,
    advisories: impl IntoIterator<Item = &'a Finding>,
) -> Option<AnyElement> {
    let segments = view::severity_segments(advisories);
    if segments.is_empty() {
        return None;
    }
    let total: usize = segments.iter().map(|segment| segment.count).sum();
    let text = segments
        .iter()
        .map(|segment| format!("{} {}", segment.count, view::severity_name(segment.severity).to_lowercase()))
        .collect::<Vec<_>>()
        .join(", ");
    let name = format!("{total} {}: {text}", if total == 1 { "advisory" } else { "advisories" });
    let error = look.tone(Tone::Error);
    let bar = div().flex().w_full().gap(px(2.)).h(px(4.)).mt(px(8.)).children(segments.into_iter().map(
        |segment| {
            div()
                .flex_grow(segment.count as f32)
                .flex_basis(px(0.))
                .min_w(px(4.))
                .h_full()
                .rounded(px(2.))
                .bg(match segment.severity {
                    Severity::Critical => error,
                    Severity::High => mix(error, 0.6, look.card),
                    Severity::Moderate => look.tone(Tone::Warning),
                    _ => mix(look.muted_foreground, 0.45, look.card),
                })
        },
    ));
    Some(
        with_tooltip("severity-bar", text, bar)
            .w_full()
            .role(Role::Image)
            .aria_label(name)
            .into_any_element(),
    )
}

#[cfg(test)]
mod tests {
    use super::next_row;

    #[test]
    fn arrows_stop_at_the_ends_of_the_list() {
        assert_eq!([next_row("down", 0, 3), next_row("down", 2, 3)], [Some(1), None]);
        assert_eq!([next_row("up", 2, 3), next_row("up", 0, 3)], [Some(1), None]);
        assert_eq!([next_row("home", 2, 3), next_row("end", 0, 3)], [Some(0), Some(2)]);
        assert_eq!(next_row("left", 1, 3), None);
    }
}
