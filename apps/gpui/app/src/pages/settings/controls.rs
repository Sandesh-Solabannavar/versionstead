//! The pieces every settings section is built from: groups of rows, each with a label, what it does and
//! its control.

use std::cell::Cell;

use gpui::{
    AnyElement, App, Div, ElementId, FocusHandle, Global, InteractiveElement, IntoElement, ParentElement,
    Refineable, RenderOnce, Role, SharedString, StatefulInteractiveElement, StyleRefinement, Styled, Window,
    canvas, div, point, prelude::FluentBuilder, relative,
};
use versionstead_core::settings::setting_target_id;

use crate::{
    shell::content_scroll,
    ui::{LookExt, column, look, narrow, px, row},
};

/// The row a search or a link asked for. Set by the page; the row with this ID scrolls into view, takes
/// focus and is outlined while it has it.
struct Marked {
    target: Option<String>,
    focus: FocusHandle,
    /// The row has not been drawn since it was asked for: its section may still be loading.
    waiting: Cell<bool>,
}
impl Global for Marked {}
pub(super) fn mark(target: Option<String>, cx: &mut App) {
    let waiting = Cell::new(target.is_some());
    let focus = cx.focus_handle();
    cx.set_global(Marked { target, focus, waiting });
}

/// `.preference-row`: a setting's name and description, with its control at the right.
#[derive(IntoElement)]
pub struct SettingRow {
    label: SharedString,
    description: AnyElement,
    mark: Option<AnyElement>,
    searchable: bool,
    controls: Vec<AnyElement>,
    style: StyleRefinement,
}
impl SettingRow {
    /// The controls are its children.
    pub fn new(label: impl Into<SharedString>, description: impl IntoElement) -> Self {
        Self {
            label: label.into(),
            description: description.into_any_element(),
            mark: None,
            searchable: true,
            controls: Vec::new(),
            style: StyleRefinement::default(),
        }
    }
    /// Shown before the label.
    pub fn mark(mut self, mark: impl IntoElement) -> Self {
        self.mark = Some(mark.into_any_element());
        self
    }
    /// For a row named by the owner's data, which must not answer to a setting's link.
    pub fn unsearchable(mut self) -> Self {
        self.searchable = false;
        self
    }
}
impl ParentElement for SettingRow {
    fn extend(&mut self, elements: impl IntoIterator<Item = AnyElement>) {
        self.controls.extend(elements);
    }
}
impl Styled for SettingRow {
    fn style(&mut self) -> &mut StyleRefinement {
        &mut self.style
    }
}
impl RenderOnce for SettingRow {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let narrow = narrow(window, 700.);
        let id = setting_target_id(&self.label);
        let marked =
            cx.try_global::<Marked>().filter(|marked| self.searchable && marked.target.as_ref() == Some(&id));
        let marked = marked.map(|marked| marked.focus.clone());
        let mut frame = row()
            .id(SharedString::from(id))
            .role(Role::Group)
            .aria_label(self.label.clone())
            .relative()
            .justify_between()
            .gap(px(if narrow { 12. } else { 24. }))
            .when(narrow, |this| this.flex_wrap())
            .p(px(16.))
            .child(
                div()
                    .flex_1()
                    .when(narrow, |this| this.flex_basis(relative(0.65)))
                    .min_w_0()
                    .child(setting_name(&look, self.label, self.mark, None, None))
                    .child(setting_description(&look, self.description)),
            )
            .when(!self.controls.is_empty(), |this| {
                let widest = relative(if narrow { 1. } else { 0.45 });
                this.child(row().flex_none().gap(px(8.)).max_w(widest).children(self.controls))
            })
            .when_some(marked, |this, focus| {
                let focused = focus.is_focused(window);
                this.track_focus(&focus).child(find_row()).when(focused, |this| {
                    let ring =
                        div().absolute().inset_0().rounded(px(13.)).border_2().border_color(look.primary);
                    this.child(ring)
                })
            });
        frame.style().refine(&self.style);
        frame
    }
}
/// Brings the marked row to the middle of the page once its place is known, and focuses it.
fn find_row() -> impl IntoElement {
    canvas(
        |bounds, window, cx| {
            if !cx.global::<Marked>().waiting.replace(false) {
                return;
            }
            window.defer(cx, move |window, cx| {
                let scroll = content_scroll(cx);
                let (offset, limit) = (scroll.offset(), scroll.max_offset().y);
                let y = offset.y + scroll.bounds().center().y - bounds.center().y;
                scroll.set_offset(point(offset.x, y.clamp(-limit, px(0.))));
                let focus = cx.global::<Marked>().focus.clone();
                window.focus(&focus, cx);
                window.refresh();
            });
        },
        |_, _, _, _| {},
    )
    .absolute()
    .inset_0()
    .size_full()
}

/// `.setting-description h3`: a setting's name, after its mark and before its version and badge.
pub fn setting_name(
    look: &crate::ui::Look,
    label: SharedString,
    mark: Option<AnyElement>,
    version: Option<SharedString>,
    badge: Option<AnyElement>,
) -> Div {
    row()
        .flex_wrap()
        .gap(px(8.))
        .mb(px(4.))
        .font_size(look, 13.)
        .strong()
        .children(mark)
        .child(div().min_w_0().child(label))
        .children(version.map(|version| {
            div()
                .font_family(look.mono)
                .small(look)
                .font_weight(gpui::FontWeight::NORMAL)
                .muted_text(look)
                .child(version)
        }))
        .children(badge)
}
/// `.setting-description p`
pub fn setting_description(look: &crate::ui::Look, text: impl IntoElement) -> Div {
    div().max_w(px(660.)).font_size(look, 12.).muted_text(look).child(text)
}

/// `.setting-section`: a titled box of rows, ruled off from each other. 28px below what precedes it.
#[derive(IntoElement)]
pub struct SettingGroup {
    title: AnyElement,
    action: Option<AnyElement>,
    rows: Vec<AnyElement>,
    style: StyleRefinement,
}
impl SettingGroup {
    pub fn new(title: impl Into<SharedString>) -> Self {
        let title = title.into();
        let id = ElementId::from(title.clone());
        Self::titled(div().id(id).role(Role::Heading).aria_label(title.clone()).child(title))
    }
    /// With a title that is more than text.
    pub fn titled(title: impl IntoElement) -> Self {
        Self {
            title: title.into_any_element(),
            action: None,
            rows: Vec::new(),
            style: StyleRefinement::default(),
        }
    }
    /// Shown at the end of the title's line.
    pub fn action(mut self, action: impl IntoElement) -> Self {
        self.action = Some(action.into_any_element());
        self
    }
}
impl ParentElement for SettingGroup {
    fn extend(&mut self, elements: impl IntoIterator<Item = AnyElement>) {
        self.rows.extend(elements);
    }
}
impl Styled for SettingGroup {
    fn style(&mut self) -> &mut StyleRefinement {
        &mut self.style
    }
}
impl RenderOnce for SettingGroup {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let mut section = div()
            .mt(px(28.))
            .child(
                row()
                    .justify_between()
                    .gap(px(8.))
                    .mb(px(12.))
                    .child(
                        div().mx(px(16.)).font_size(&look, 13.).medium().muted_text(&look).child(self.title),
                    )
                    .children(self.action),
            )
            .child(group_box(&look, self.rows));
        section.style().refine(&self.style);
        section
    }
}

/// `.setting-group`: the box around rows, ruled off from each other.
pub fn group_box(look: &crate::ui::Look, rows: impl IntoIterator<Item = AnyElement>) -> Div {
    let border = look.border;
    column().rounded(px(14.)).border_1().border_color(border).bg(look.card).overflow_hidden().children(
        rows.into_iter().enumerate().map(move |(index, item)| {
            div().when(index > 0, |this| this.border_t_1().border_color(border)).child(item)
        }),
    )
}

/// `.dialog-body > p`
pub fn dialog_text(look: &crate::ui::Look, text: impl IntoElement) -> Div {
    div().mt(px(12.)).text_size(look.font(12.)).line_height(relative(1.7)).child(text)
}
