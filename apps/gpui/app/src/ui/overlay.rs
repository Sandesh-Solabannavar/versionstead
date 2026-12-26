//! Tooltips, menus, selects, and the frames of dialogs and drawers.

use std::{cell::Cell, rc::Rc};

use gpui::{
    AnyElement, AnyView, App, AppContext, Bounds, Context, Div, ElementId, FocusHandle, InteractiveElement,
    IntoElement, KeyDownEvent, MouseButton, ParentElement, Pixels, Refineable, Render, RenderOnce, Role,
    ScrollHandle, SharedString, Stateful, StatefulInteractiveElement, StyleRefinement, Styled, WeakEntity,
    Window, canvas, div, prelude::FluentBuilder, relative,
};

use super::{Button, Glyph, LookExt, look, px, row, scrolls, spacer};
use crate::{
    layers::{self, LayerId, Place},
    theme,
};

struct TooltipView {
    text: SharedString,
    code: bool,
    /// The layer it was shown over: one opened since, such as by its own button, covers it.
    over: Option<LayerId>,
}
impl TooltipView {
    fn build(text: SharedString, code: bool) -> Build {
        let in_panel = theme::in_panel();
        Box::new(move |_, cx| {
            // The click that opens a panel can leave the page's own tooltip still to come.
            let over = layers::top(cx).filter(|_| in_panel);
            cx.new(|_| Self { text: text.clone(), code, over }).into()
        })
    }
}
impl Render for TooltipView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        if layers::top(cx) != self.over {
            return div();
        }
        // The pointer's own offset, plus a gap.
        div().pt(px(6.)).child(
            div()
                .id("tooltip")
                .role(Role::Tooltip)
                .max_w(px(if self.code { 480. } else { 320. }))
                .px(px(8.))
                .py(px(4.))
                .rounded(px(6.))
                .border_1()
                .border_color(look.border)
                .bg(look.popover)
                .shadow_md()
                .css_blur()
                .text_color(look.foreground)
                .text_size(px(if self.code { 11. } else { 12. }))
                .line_height(relative(if self.code { 1.625 } else { 1.375 }))
                // Outside the window's own element, which sets the font for the rest.
                .font_family(if self.code { look.mono } else { look.sans })
                .child(self.text.clone()),
        )
    }
}
type Build = Box<dyn Fn(&mut Window, &mut App) -> AnyView>;
pub fn tooltip(text: impl Into<SharedString>) -> Build {
    TooltipView::build(text.into(), false)
}
/// Wraps an element that has no tooltip of its own.
pub fn with_tooltip(
    id: impl Into<ElementId>,
    text: impl Into<SharedString>,
    child: impl IntoElement,
) -> Stateful<Div> {
    div().id(id.into()).flex_none().tooltip(tooltip(text)).child(child)
}
/// A path on one line, shortened from the left so its folder name stays; hovering shows it whole.
pub fn path_text(path: impl Into<SharedString>) -> Stateful<Div> {
    let path = path.into();
    div()
        .id("path")
        .min_w_0()
        .overflow_hidden()
        .whitespace_nowrap()
        .text_ellipsis_start()
        .tooltip(tooltip(path.clone()))
        .child(path)
}

type Run = Rc<dyn Fn(&mut Window, &mut App)>;
#[derive(Clone)]
pub struct MenuItem {
    label: SharedString,
    icon: Option<SharedString>,
    leading: Option<SharedString>,
    detail: Option<SharedString>,
    checked: bool,
    disabled: bool,
    danger: bool,
    heading: bool,
    run: Option<Run>,
}
impl MenuItem {
    pub fn new(label: impl Into<SharedString>, run: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        Self {
            label: label.into(),
            icon: None,
            leading: None,
            detail: None,
            checked: false,
            disabled: false,
            danger: false,
            heading: false,
            run: Some(Rc::new(run)),
        }
    }
    /// A quiet name above a group of items.
    pub fn heading(label: impl Into<SharedString>) -> Self {
        Self { heading: true, run: None, ..Self::new(label, |_, _| {}) }
    }
    /// Copies text and says so in a toast.
    pub fn copy(label: impl Into<SharedString>, text: impl Into<String>, done: &'static str) -> Self {
        let text = text.into();
        Self::new(label, move |_, cx| super::copy_text(&text, done, cx)).icon("copy")
    }
    /// Opens an allowlisted web address in the browser.
    pub fn link(label: impl Into<SharedString>, url: impl Into<String>) -> Self {
        let url = url.into();
        Self::new(label, move |_, cx| super::open_external(&url, cx)).icon("external-link")
    }
    /// Shown at the item's end.
    pub fn icon(mut self, icon: impl Into<SharedString>) -> Self {
        self.icon = Some(icon.into());
        self
    }
    /// Shown before the label.
    pub fn leading(mut self, icon: impl Into<SharedString>) -> Self {
        self.leading = Some(icon.into());
        self
    }
    /// Quiet text at the item's end, such as a shortcut.
    pub fn detail(mut self, detail: impl Into<SharedString>) -> Self {
        self.detail = Some(detail.into());
        self
    }
    pub fn checked(mut self, checked: bool) -> Self {
        self.checked = checked;
        self
    }
    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }
    /// Red, for what takes something away.
    pub fn danger(mut self) -> Self {
        self.danger = true;
        self
    }
    fn active(&self) -> bool {
        !self.disabled && !self.heading
    }
}

/// Builds a menu's items when it opens, so closed rows stay cheap.
pub type MenuItems = Rc<dyn Fn(&mut Window, &mut App) -> Vec<MenuItem>>;

/// Opens a row's own menu at the pointer on a right-click, and below the row on Shift+F10 or the Menu
/// key. `place` tracks the row; `focus` is the control a dialog from the menu returns focus to.
pub fn row_menu<E: InteractiveElement>(
    row: E,
    place: Place2D,
    focus: Option<FocusHandle>,
    items: MenuItems,
) -> E {
    let open = Rc::new(move |at: Bounds<Pixels>, window: &mut Window, cx: &mut App| {
        cx.stop_propagation();
        if let Some(focus) = &focus {
            window.focus(focus, cx);
        }
        open_menu(items(window, cx), at, false, window, cx);
    });
    let keys = open.clone();
    row.on_mouse_down(MouseButton::Right, move |event, window, cx| {
        open(Bounds::new(event.position, Default::default()), window, cx);
    })
    .on_key_down(move |event, window, cx| {
        let held = event.keystroke.modifiers;
        let asked = match event.keystroke.key.as_str() {
            "menu" => !held.modified(),
            "f10" => held.shift && held.number_of_modifiers() == 1,
            _ => false,
        };
        if asked {
            keys(place.get(), window, cx);
        }
    })
}

struct Menu {
    layer: LayerId,
    /// The list has focus itself: keys do not reach what is inside the focused element.
    focus: FocusHandle,
    items: Vec<MenuItem>,
    /// A select's list: denser, as wide as its button, with a check on the chosen item.
    select: Option<Pixels>,
    highlighted: Option<usize>,
    typed: String,
    scroll: ScrollHandle,
}
impl Menu {
    fn step(&mut self, down: bool, cx: &mut Context<Self>) {
        let count = self.items.len();
        let start = self.highlighted.unwrap_or(if down { count.saturating_sub(1) } else { 0 });
        let next = (1..=count)
            .map(|step| if down { (start + step) % count } else { (start + count - step) % count })
            .find(|index| self.items[*index].active());
        self.highlight(next, cx);
    }
    fn highlight(&mut self, index: Option<usize>, cx: &mut Context<Self>) {
        self.highlighted = index;
        if let Some(index) = index {
            self.scroll.scroll_to_item(index);
        }
        cx.notify();
    }
    fn choose(&self, index: usize, window: &mut Window, cx: &mut App) {
        let item = &self.items[index];
        if let Some(run) = item.run.clone().filter(|_| item.active()) {
            layers::close(self.layer, cx);
            // After focus is back on the button, so a dialog this opens returns there.
            window.defer(cx, move |window, cx| run(window, cx));
        }
    }
    fn key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let key = event.keystroke.key.as_str();
        match key {
            "down" => self.step(true, cx),
            "up" => self.step(false, cx),
            "home" => self.highlight(self.items.iter().position(MenuItem::active), cx),
            "end" => self.highlight(self.items.iter().rposition(MenuItem::active), cx),
            "enter" | "space" => {
                if let Some(index) = self.highlighted {
                    self.choose(index, window, cx);
                }
            }
            "tab" => layers::close(self.layer, cx),
            _ if key.chars().count() == 1 && !event.keystroke.modifiers.modified() => {
                self.typed.push_str(key);
                let find = |typed: &str| {
                    let matches =
                        |item: &MenuItem| item.active() && item.label.to_lowercase().starts_with(typed);
                    self.items.iter().position(matches)
                };
                let found = find(&self.typed).or_else(|| find(key));
                self.highlight(found.or(self.highlighted), cx);
                let length = self.typed.len();
                cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(std::time::Duration::from_millis(700)).await;
                    let _ = this.update(cx, |this, _| {
                        if this.typed.len() == length {
                            this.typed.clear();
                        }
                    });
                })
                .detach();
            }
            _ => return,
        }
        cx.stop_propagation();
    }
}
impl Render for Menu {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let select = self.select;
        let items = self.items.iter().enumerate().map(|(index, item)| {
            if item.heading {
                return div()
                    .px(px(8.))
                    .py(px(6.))
                    .text_size(look.font(12.))
                    .text_color(look.muted_foreground)
                    .child(item.label.clone())
                    .into_any_element();
            }
            row()
                .id(index)
                .role(if select.is_some() { Role::ListBoxOption } else { Role::MenuItem })
                .aria_label(item.label.clone())
                .aria_selected(self.highlighted == Some(index))
                .justify_between()
                .map(|this| match select {
                    Some(_) => {
                        let scale = look.scale;
                        this.gap(px(8. * scale))
                            .min_h(px(28. * scale))
                            .px(px(8. * scale))
                            .py(px(4. * scale))
                            .rounded(px(4.))
                    }
                    None => this.gap(px(14.)).min_h(px(32.)).px(px(10.)).py(px(6.)).rounded(px(5.)),
                })
                .text_size(px(12.))
                .when(select.is_some(), |this| this.text_size(look.font(12.)))
                .line_height(relative(1.5))
                .when(self.highlighted == Some(index), |this| this.bg(look.accent))
                .when(item.danger, |this| this.text_color(look.destructive))
                .when(!item.active(), |this| this.opacity(0.5))
                .when(item.active(), |this| {
                    this.cursor_pointer()
                        .on_mouse_move(cx.listener(move |this, _, _, cx| {
                            if this.highlighted != Some(index) {
                                this.highlighted = Some(index);
                                cx.notify();
                            }
                        }))
                        .on_click(cx.listener(move |this, _, window, cx| this.choose(index, window, cx)))
                })
                .children(item.leading.clone().map(|icon| Glyph::new(icon).size(14.)))
                .child(
                    div()
                        .min_w_0()
                        .when(item.leading.is_none(), |this| this.flex_1())
                        .child(item.label.clone()),
                )
                .children(item.detail.clone().map(|text| {
                    div()
                        .flex_none()
                        .map(|this| match item.leading {
                            // A project command's shortcut is set as a key, not as a quiet hint.
                            Some(_) => this.font_family(look.mono),
                            None => this.text_color(look.muted_foreground),
                        })
                        .child(text)
                }))
                .children(item.icon.clone().map(|icon| Glyph::new(icon).size(14.)))
                .when(item.checked, |this| this.child(Glyph::new("check").size(12.)))
                .into_any_element()
        });
        scrolls(div().id("menu"), &self.scroll)
            .role(if select.is_some() { Role::ListBox } else { Role::Menu })
            .track_focus(&self.focus)
            .on_key_down(cx.listener(Self::key))
            .max_h(
                px(if select.is_some() { 420. } else { 320. }).min(window.viewport_size().height - px(32.)),
            )
            .min_w(select.unwrap_or(px(200.)))
            .max_w(window.viewport_size().width - px(32.))
            .p(px(4.))
            .rounded(px(if select.is_some() { 8. } else { 9. }))
            .border_1()
            .border_color(look.border)
            .bg(look.card)
            .shadow_lg()
            .css_blur()
            .flex()
            .flex_col()
            .children(items)
    }
}

/// Opens a menu at a button. `end` lines it up with the button's right edge.
pub fn open_menu(items: Vec<MenuItem>, button: Bounds<Pixels>, end: bool, window: &mut Window, cx: &mut App) {
    show_menu(items, button, end, None, window, cx);
}
fn show_menu(
    items: Vec<MenuItem>,
    button: Bounds<Pixels>,
    end: bool,
    select: Option<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    layers::open(Place::Menu { button, end }, window, cx, |layer, window, cx| {
        let chosen = items.iter().position(|item| item.checked && select.is_some());
        // Opened with the pointer, a menu starts with nothing chosen for Enter to run.
        let first = || items.iter().position(MenuItem::active).filter(|_| window.last_input_was_keyboard());
        let highlighted = chosen.or_else(first);
        let scroll = ScrollHandle::new();
        if let Some(index) = highlighted {
            scroll.scroll_to_item(index);
        }
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        cx.new(|_| Menu { layer, focus, items, select, highlighted, typed: String::new(), scroll })
    });
}

/// Where an element was last drawn, for what opens beside it. Put `track` inside a `relative` element.
#[derive(Clone, Default)]
pub struct Place2D(Rc<Cell<Bounds<Pixels>>>);
impl Place2D {
    pub fn get(&self) -> Bounds<Pixels> {
        self.0.get()
    }
    pub fn track(&self) -> impl IntoElement + use<> {
        let bounds = self.0.clone();
        canvas(move |drawn, _, _| bounds.set(drawn), |_, _, _, _| {}).absolute().inset_0().size_full()
    }
}

/// A button that opens a menu built when it opens, so closed rows stay cheap.
#[derive(IntoElement)]
pub struct MenuButton {
    id: ElementId,
    button: Button,
    items: MenuItems,
}
impl MenuButton {
    /// `button` needs no click handler of its own.
    pub fn new(
        id: impl Into<ElementId>,
        button: impl FnOnce(ElementId) -> Button,
        items: impl Fn(&mut Window, &mut App) -> Vec<MenuItem> + 'static,
    ) -> Self {
        let id = id.into();
        Self { button: button(id.clone()), id, items: Rc::new(items) }
    }
}
impl RenderOnce for MenuButton {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let place =
            window.use_keyed_state((self.id, "place"), cx, |_, _| Place2D::default()).read(cx).clone();
        let (track, items) = (place.track(), self.items);
        div().relative().flex_none().child(track).child(self.button.on_click(move |window, cx| {
            let items = items(window, cx);
            open_menu(items, place.get(), true, window, cx);
        }))
    }
}
/// A row's overflow menu.
pub fn row_actions(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    items: impl Fn(&mut Window, &mut App) -> Vec<MenuItem> + 'static,
) -> MenuButton {
    let label = label.into();
    MenuButton::new(id, |id| Button::new(id).ghost().icon("ellipsis").aria_label(label), items)
}

/// A choice of one value. Each option has the value and its label.
#[derive(IntoElement)]
pub struct Select<T: Clone + PartialEq + 'static> {
    id: ElementId,
    label: SharedString,
    value: T,
    options: Vec<(T, SharedString)>,
    small: bool,
    disabled: bool,
    focus: Option<FocusHandle>,
    change: Rc<dyn Fn(&T, &mut Window, &mut App)>,
    style: StyleRefinement,
}
impl<T: Clone + PartialEq + 'static> Select<T> {
    /// `label` is what a screen reader hears.
    pub fn new(
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        value: T,
        options: impl IntoIterator<Item = (T, impl Into<SharedString>)>,
        change: impl Fn(&T, &mut Window, &mut App) + 'static,
    ) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            value,
            options: options.into_iter().map(|(value, label)| (value, label.into())).collect(),
            small: false,
            disabled: false,
            focus: None,
            change: Rc::new(change),
            style: StyleRefinement::default(),
        }
    }
    /// 28px high, 12px text.
    pub fn small(mut self) -> Self {
        self.small = true;
        self
    }
    /// For code that moves focus to this select.
    pub fn track_focus(mut self, focus: &FocusHandle) -> Self {
        self.focus = Some(focus.clone());
        self
    }
    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }
}
impl<T: Clone + PartialEq + 'static> Styled for Select<T> {
    fn style(&mut self) -> &mut StyleRefinement {
        &mut self.style
    }
}
impl<T: Clone + PartialEq + 'static> RenderOnce for Select<T> {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let place = window
            .use_keyed_state((self.id.clone(), "place"), cx, |_, _| Place2D::default())
            .read(cx)
            .clone();
        let chosen =
            self.options.iter().find(|(value, _)| *value == self.value).map(|(_, label)| label.clone());
        let label = match &chosen {
            Some(chosen) => format!("{}: {chosen}", self.label).into(),
            None => self.label.clone(),
        };
        let track = place.track();
        let (value, options, change) = (self.value, Rc::new(self.options), self.change);
        let open = Rc::new(move |window: &mut Window, cx: &mut App| {
            let items = options.iter().map(|(option, label)| {
                let (option, change) = (option.clone(), change.clone());
                let checked = option == value;
                MenuItem::new(label.clone(), move |window, cx| change(&option, window, cx)).checked(checked)
            });
            let button = place.get();
            show_menu(items.collect(), button, false, Some(button.size.width), window, cx);
        });
        let scale = theme::control_scale(cx);
        let mut select = row()
            .id(self.id)
            .role(Role::ComboBox)
            .aria_label(label)
            .relative()
            .flex_none()
            .justify_between()
            .gap(px(8. * scale))
            .h(px(if self.small { 28. } else { 32. } * scale))
            .min_w(px(140.))
            .px(px(10. * scale))
            .rounded(px(8.))
            .border_1()
            .border_color(look.control_border)
            .bg(look.popover)
            .text_color(look.foreground)
            .font_size(&look, if self.small { 12. } else { 13. })
            .child(track)
            .child(div().flex_1().min_w_0().truncate().children(chosen))
            .child(Glyph::new("chevron-down").size(14. * scale).color(look.muted_foreground))
            .map(|this| {
                if self.disabled {
                    return this.opacity(0.6);
                }
                let keys = open.clone();
                match &self.focus {
                    // A tracked handle brings its own tab stop, in place of the element's.
                    Some(focus) => this.track_focus(&focus.clone().tab_stop(true)),
                    None => this.focusable(),
                }
                .tab_index(0)
                .cursor_pointer()
                .focus_visible(|style| style.ring(&look))
                .on_key_down(move |event, window, cx| {
                    if matches!(event.keystroke.key.as_str(), "down" | "up") {
                        cx.stop_propagation();
                        keys(window, cx);
                    }
                })
                .on_click(move |_, window, cx| {
                    cx.stop_propagation();
                    open(window, cx);
                })
            });
        select.style().refine(&self.style);
        select
    }
}

/// A scrolling column with a scrollbar.
pub fn scroll_area(id: impl Into<ElementId>, scroll: &ScrollHandle) -> Stateful<Div> {
    scrolls(div().id(id.into()), scroll)
}

/// A dialog's head and body; the layer draws the box around it.
#[derive(IntoElement)]
pub struct DialogFrame {
    layer: LayerId,
    title: SharedString,
    description: Option<SharedString>,
    body: AnyElement,
    roomy: bool,
}
impl DialogFrame {
    pub fn new(layer: LayerId, title: impl Into<SharedString>, body: impl IntoElement) -> Self {
        let body = body.into_any_element();
        Self { layer, title: title.into(), description: None, body, roomy: false }
    }
    pub fn description(mut self, text: impl Into<SharedString>) -> Self {
        self.description = Some(text.into());
        self
    }
    /// A larger title with no rule below it, for a dialog that is a page of its own.
    pub fn roomy(mut self) -> Self {
        self.roomy = true;
        self
    }
}
impl RenderOnce for DialogFrame {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let layer = self.layer;
        let scroll = window.use_keyed_state("dialog-scroll", cx, |_, _| ScrollHandle::new()).read(cx).clone();
        div()
            .id("dialog")
            .role(Role::Dialog)
            .aria_label(self.title.clone())
            .flex()
            .flex_col()
            .min_h_0()
            .font_size(&look, 14.)
            .child(
                row()
                    .flex_none()
                    .justify_between()
                    .gap(px(16.))
                    .map(|this| match self.roomy {
                        true => this.items_start().px(px(24.)).pt(px(22.)),
                        false => this.px(px(20.)).py(px(14.)).border_b_1().border_color(look.border),
                    })
                    .child(
                        div()
                            .min_w_0()
                            .child(
                                div()
                                    .font_size(&look, if self.roomy { 18. } else { 14. })
                                    .strong()
                                    .child(self.title),
                            )
                            .children(self.description.map(|text| {
                                div()
                                    .when(self.roomy, |this| this.mt(px(4.)))
                                    .small(&look)
                                    .muted_text(&look)
                                    .child(text)
                            })),
                    )
                    .child(
                        Button::new("dialog-close")
                            .ghost()
                            .icon("x")
                            .w(px(42.))
                            .aria_label("Close dialog")
                            .disabled(!layers::is_dismissible(layer, cx))
                            .on_click(move |_, cx| layers::close(layer, cx)),
                    ),
            )
            .child(
                scroll_area("dialog-body", &scroll)
                    .min_h_0()
                    .map(|this| match self.roomy {
                        true => this.px(px(24.)).pt(px(20.)).pb(px(24.)),
                        false => this.p(px(22.)),
                    })
                    .child(self.body),
            )
    }
}

/// A drawer's head, scrolling body and foot.
#[derive(IntoElement)]
pub struct DrawerFrame {
    layer: LayerId,
    title: SharedString,
    body: AnyElement,
    footer: Option<AnyElement>,
}
impl DrawerFrame {
    pub fn new(layer: LayerId, title: impl Into<SharedString>, body: impl IntoElement) -> Self {
        Self { layer, title: title.into(), body: body.into_any_element(), footer: None }
    }
    /// Stays below the scrolling body.
    pub fn footer(mut self, footer: Option<AnyElement>) -> Self {
        self.footer = footer;
        self
    }
}
impl RenderOnce for DrawerFrame {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let layer = self.layer;
        let scroll = window.use_keyed_state("drawer-scroll", cx, |_, _| ScrollHandle::new()).read(cx).clone();
        let keys = scroll.clone();
        div()
            .id("drawer")
            .role(Role::Dialog)
            .aria_label(self.title.clone())
            .relative()
            .flex()
            .flex_col()
            .size_full()
            .font_size(&look, 14.)
            .when_some(layers::focus(layer, cx), |this, focus| this.track_focus(&focus))
            .on_key_down(move |event, _, cx| scroll_keys(&keys, event, cx))
            .child(
                div()
                    .flex_none()
                    .flex()
                    .flex_col()
                    .justify_center()
                    .min_h(px(56.))
                    .pl(px(20.))
                    .pr(px(60.))
                    .py(px(14.))
                    .border_b_1()
                    .border_color(look.border)
                    .child(div().font_size(&look, 14.).strong().child(self.title)),
            )
            .child(scroll_area("drawer-body", &scroll).flex_1().min_h_0().p(px(22.)).child(self.body))
            .children(self.footer.map(|footer| {
                row()
                    .flex_none()
                    .justify_between()
                    .gap(px(12.))
                    .pl(px(20.))
                    .pr(px(12.))
                    .py(px(10.))
                    .border_t_1()
                    .border_color(look.border)
                    .child(footer)
            }))
            .child(
                Button::new("drawer-close")
                    .ghost()
                    .icon("x")
                    .aria_label("Close dialog")
                    .absolute()
                    .right(px(12.))
                    .top(px(12.))
                    .on_click(move |_, cx| layers::close(layer, cx)),
            )
    }
}
/// Arrows, Page Up/Down, Home, End and Space scroll a region that has focus.
pub fn scroll_keys(scroll: &ScrollHandle, event: &KeyDownEvent, cx: &mut App) {
    let modifiers = event.keystroke.modifiers;
    if modifiers.control || modifiers.alt || modifiers.platform {
        return;
    }
    let (offset, limit) = (scroll.offset(), scroll.max_offset().y);
    let page = scroll.bounds().size.height * 0.875;
    let y = match event.keystroke.key.as_str() {
        "down" => offset.y - px(40.),
        "up" => offset.y + px(40.),
        "pagedown" => offset.y - page,
        "space" if !modifiers.shift => offset.y - page,
        "pageup" | "space" => offset.y + page,
        "home" => px(0.),
        "end" => -limit,
        _ => return,
    };
    scroll.set_offset(gpui::point(offset.x, y.clamp(-limit, px(0.))));
    cx.stop_propagation();
    cx.refresh_windows();
}

/// Asks before an action that is hard to undo. If the action fails, the reason shows by the buttons.
pub struct Confirm {
    layer: LayerId,
    title: SharedString,
    description: SharedString,
    label: SharedString,
    danger: bool,
    pending: bool,
    error: Option<SharedString>,
    run: Rc<dyn Fn(Answer, &mut Window, &mut App)>,
}
/// Tells an open confirmation how its action went.
#[derive(Clone)]
pub struct Answer {
    layer: LayerId,
    confirm: WeakEntity<Confirm>,
}
impl Answer {
    pub fn done(&self, cx: &mut App) {
        layers::close(self.layer, cx);
    }
    /// Shown in the dialog, or in a toast when it has gone.
    pub fn fail(&self, error: String, cx: &mut App) {
        layers::set_dismissible(self.layer, true, cx);
        fail_into(&self.confirm, |this, error| {
            this.pending = false;
            this.error = Some(error.into());
        })(error, cx);
    }
}
/// For `Change::on_error`: shows a failure in a form that is still open, or else in a toast.
pub fn fail_into<V: 'static>(
    view: &WeakEntity<V>,
    show: impl FnOnce(&mut V, String) + 'static,
) -> impl FnOnce(String, &mut App) + 'static {
    let view = view.clone();
    move |error, cx| {
        let Some(view) = view.upgrade() else { return crate::toast::report_error(error, cx) };
        view.update(cx, |this, cx| {
            show(this, error);
            cx.notify();
        });
    }
}
/// `run` starts the action; call `done` or `fail` on the answer it gets.
pub fn confirm(
    title: impl Into<SharedString>,
    description: impl Into<SharedString>,
    label: impl Into<SharedString>,
    danger: bool,
    window: &mut Window,
    cx: &mut App,
    run: impl Fn(Answer, &mut Window, &mut App) + 'static,
) {
    open_confirm(title, description, label, danger, window, cx, run);
}
/// `confirm`, for a caller that takes the question back when what it asks about has changed.
pub fn open_confirm(
    title: impl Into<SharedString>,
    description: impl Into<SharedString>,
    label: impl Into<SharedString>,
    danger: bool,
    window: &mut Window,
    cx: &mut App,
    run: impl Fn(Answer, &mut Window, &mut App) + 'static,
) -> LayerId {
    let (title, description, label) = (title.into(), description.into(), label.into());
    layers::dialog(window, cx, |layer, _, cx| {
        let run = Rc::new(run);
        cx.new(|_| Confirm { layer, title, description, label, danger, pending: false, error: None, run })
    })
}
impl Render for Confirm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let look = look(cx);
        let layer = self.layer;
        let body = div()
            .children(self.error.clone().map(|error| {
                div()
                    .id("confirm-error")
                    .role(Role::Alert)
                    .mb(px(12.))
                    .font_size(&look, 12.)
                    .text_color(look.destructive)
                    .child(error)
            }))
            .child(
                row()
                    .gap(px(8.))
                    .child(
                        Button::new("cancel")
                            .label("Cancel")
                            .disabled(self.pending)
                            .on_click(move |_, cx| layers::close(layer, cx)),
                    )
                    .child(
                        Button::new("confirm")
                            .label(self.label.clone())
                            .map(|this| if self.danger { this.danger() } else { this.primary() })
                            .disabled(self.pending)
                            .on_press(cx.listener(move |this, _, window, cx| {
                                this.pending = true;
                                this.error = None;
                                cx.notify();
                                layers::set_dismissible(layer, false, cx);
                                (this.run.clone())(Answer { layer, confirm: cx.weak_entity() }, window, cx);
                            })),
                    )
                    .child(spacer()),
            );
        DialogFrame::new(layer, self.title.clone(), body).description(self.description.clone())
    }
}
