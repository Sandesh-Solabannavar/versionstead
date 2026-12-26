//! A table of evidence: a head, rows ruled off below, 200 at a time.

use std::rc::Rc;

use gpui::{
    AnyElement, App, Div, ElementId, FontWeight, InteractiveElement, IntoElement, ParentElement, RenderOnce,
    Role, SharedString, StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder, relative,
};

use super::{Button, LookExt, MenuItem, Place2D, look, px, row_menu};

const PAGE: usize = 200;

/// A column's head and its share of the width.
// ponytail: HTML sizes columns to their content and GPUI does not, so each table states its widths.
pub struct TableColumn {
    label: SharedString,
    hidden: bool,
    grow: f32,
    min: f32,
    fit: Option<f32>,
}
/// A column at least `min` wide that takes `grow` shares of the room left over; 0 keeps it fixed.
pub fn table_column(label: impl Into<SharedString>, min: f32, grow: f32) -> TableColumn {
    TableColumn { label: label.into(), hidden: false, grow, min, fit: None }
}
impl TableColumn {
    /// The label is only for a screen reader, or for nobody when it is empty.
    pub fn hidden(mut self) -> Self {
        self.hidden = true;
        self
    }
    /// The width its widest content needs on one line (see `text_width`). As in an HTML table, the column
    /// has it while there is room, takes its share of the rest by it, and gives way down to `min`.
    pub fn fit(mut self, width: f32) -> Self {
        self.fit = Some(width.max(self.min));
        self
    }
}

type Cells = Rc<dyn Fn(usize, &mut Window, &mut App) -> Vec<AnyElement>>;
#[derive(IntoElement)]
pub struct Table {
    id: ElementId,
    label: SharedString,
    columns: Vec<TableColumn>,
    rows: usize,
    pad: f32,
    head: Option<AnyElement>,
    cells: Cells,
    menu: Option<Rc<dyn Fn(usize, &mut Window, &mut App) -> Vec<MenuItem>>>,
}
impl Table {
    /// `id` should change with the filter or search, which starts the table at its first page again.
    /// `cells` gives one row's cells, in the columns' order.
    pub fn new(
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        columns: Vec<TableColumn>,
        rows: usize,
        cells: impl Fn(usize, &mut Window, &mut App) -> Vec<AnyElement> + 'static,
    ) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            columns,
            rows,
            pad: 13.,
            head: None,
            cells: Rc::new(cells),
            menu: None,
        }
    }
    /// What a right-click on a row offers: the same as the menu at its end.
    pub fn menu(mut self, items: impl Fn(usize, &mut Window, &mut App) -> Vec<MenuItem> + 'static) -> Self {
        self.menu = Some(Rc::new(items));
        self
    }
    /// The space above and below a row's content: 13 unless a place sets its own (10 in a split's detail).
    pub fn pad(mut self, pad: f32) -> Self {
        self.pad = pad;
        self
    }
    /// Shown in the first column's head in place of its label, such as "select all".
    pub fn first_head(mut self, element: impl IntoElement) -> Self {
        self.head = Some(element.into_any_element());
        self
    }
}
impl RenderOnce for Table {
    fn render(mut self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let look = look(cx);
        let limit = window.use_keyed_state((self.id.clone(), "limit"), cx, |_, _| PAGE);
        let shown = self.rows.min(*limit.read(cx));
        let pad = if look.compact { 5. } else { self.pad };
        let last = self.columns.len().saturating_sub(1);
        let frame = |index: usize, column: &TableColumn| -> Div {
            div()
                .min_w(px(column.min))
                .map(|this| match column.fit {
                    Some(fit) => this.flex_grow(fit).flex_shrink(1.).flex_basis(px(fit)),
                    None => this
                        .flex_grow(column.grow)
                        .flex_shrink_0()
                        .flex_basis(px(column.min))
                        .when(column.grow == 0., |this| this.w(px(column.min))),
                })
                .when(index > 0, |this| this.pl(px(9.)))
                .when(index < last, |this| this.pr(px(9.)))
        };
        let mut first = self.head.take();
        let head = self.columns.iter().enumerate().map(|(index, column)| {
            let cell =
                frame(index, column).id(index).role(Role::ColumnHeader).aria_label(column.label.clone());
            match first.take() {
                Some(element) if index == 0 => cell.child(element),
                _ => cell.when(!column.hidden, |this| this.child(column.label.clone())),
            }
        });
        let mut rows = Vec::with_capacity(shown);
        for row in 0..shown {
            let cells = (self.cells)(row, window, cx);
            let line = div()
                .id(row)
                .role(Role::Row)
                .flex()
                .items_center()
                .py(px(pad))
                .border_b_1()
                .border_color(look.border)
                .hover(|style| style.bg(look.muted))
                .children(self.columns.iter().zip(cells).enumerate().map(|(index, (column, cell))| {
                    frame(index, column).id(index).role(Role::Cell).child(cell)
                }));
            rows.push(match self.menu.clone() {
                Some(items) => {
                    let id = (self.id.clone(), SharedString::from(format!("row-{row}")));
                    let place = window.use_keyed_state(id, cx, |_, _| Place2D::default()).read(cx).clone();
                    let line = line.relative().child(place.track());
                    row_menu(line, place, None, Rc::new(move |window, cx| items(row, window, cx)))
                }
                None => line,
            });
        }
        let remaining = self.rows - shown;
        let text = look.table_font.unwrap_or(11. * look.scale);
        div()
            .min_w_0()
            .child(
                div()
                    .id(self.id)
                    .role(Role::Table)
                    .aria_label(self.label)
                    .w_full()
                    .overflow_x_scroll()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .min_w_full()
                            .w(px(self.columns.iter().map(|column| column.min).sum()))
                            .text_size(px(text))
                            .line_height(relative(4. / 3.))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .min_h(px(40.))
                                    .border_b_1()
                                    .border_color(look.border)
                                    .text_size(px(look.table_font.unwrap_or(10. * look.scale)))
                                    .medium()
                                    .muted_text(&look)
                                    .whitespace_nowrap()
                                    .children(head),
                            )
                            .children(rows),
                    ),
            )
            .when(remaining > 0, |this| {
                let label = format!("Show {} more ({remaining} remaining)", remaining.min(PAGE));
                let more = Button::new("more").small().label(label).on_click(move |_, cx| {
                    limit.update(cx, |limit, cx| {
                        *limit += PAGE;
                        cx.notify();
                    });
                });
                this.child(div().flex().mt(px(16.)).child(more))
            })
    }
}
/// How wide a line of the interface's font is, in CSS pixels, for a column's `fit`. `size` includes the
/// interface scale.
pub fn text_width(text: &str, size: f32, weight: FontWeight, window: &Window) -> f32 {
    let mut run = window.text_style().to_run(text.len());
    run.font.weight = weight;
    // Shaping has no line breaks.
    let text = SharedString::from(text.replace(['\n', '\r'], " "));
    window.text_system().shape_line(text, gpui::px(size), &[run], None).width.into()
}
/// `.table-subtext`: a quiet second line in a cell.
pub fn subtext(look: &super::Look, text: impl IntoElement) -> Div {
    div()
        .max_w(px(260.))
        .mt(px(3.))
        .text_size(look.table_font.map_or_else(|| look.font(10.), px))
        .line_height(relative(4. / 3.))
        .muted_text(look)
        .child(text)
}
