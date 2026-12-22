//! Text with letter spacing, which GPUI has no style for: the line is shaped as usual, so kerning
//! holds, and each glyph is painted a little further along. Lines wrap between words.

use std::ops::Range;

use gpui::{
    App, AvailableSpace, Bounds, Element, ElementId, GlobalElementId, InspectorElementId, LayoutId, Pixels,
    ShapedLine, SharedString, Style, Window, point, px, size,
};

pub struct Spaced {
    text: SharedString,
    spacing: Pixels,
}

pub fn spaced_text(text: SharedString, spacing: Pixels) -> Spaced {
    Spaced { text, spacing }
}

impl Spaced {
    fn shape(text: &SharedString, window: &Window) -> ShapedLine {
        let style = window.text_style();
        let size = style.font_size.to_pixels(window.rem_size());
        window.text_system().shape_line(text.clone(), size, &[style.to_run(text.len())], None)
    }
}

/// The words of each line, as byte ranges, with each line's width.
fn lines(text: &str, x: impl Fn(usize) -> Pixels, available: Option<Pixels>) -> Vec<(Range<usize>, Pixels)> {
    let mut lines = Vec::new();
    let (mut start, mut end) = (0, 0);
    for word in text.split_inclusive(' ') {
        let word_end = end + word.trim_end().len();
        // A second space stays with the word before it.
        if end > start && word != " " && available.is_some_and(|width| x(word_end) - x(start) > width) {
            lines.push(start..end);
            start = end;
        }
        end += word.len();
    }
    lines.push(start..end);
    lines
        .into_iter()
        .map(|line| {
            let shown = line.start + text[line.clone()].trim_end().len();
            (line.clone(), x(shown) - x(line.start))
        })
        .collect()
}

impl Element for Spaced {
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
        _: &mut App,
    ) -> (LayoutId, ()) {
        let line = Self::shape(&self.text, window);
        let height = window.line_height();
        let (text, spacing) = (self.text.clone(), self.spacing);
        let layout = window.request_measured_layout(Style::default(), move |known, available, _, _| {
            let limit = known.width.or(match available.width {
                AvailableSpace::Definite(width) => Some(width),
                AvailableSpace::MinContent => Some(px(0.)),
                AvailableSpace::MaxContent => None,
            });
            let found = lines(&text, |index| offset(&text, &line, spacing, index), limit);
            let width = found.iter().map(|(_, width)| *width).fold(px(0.), Pixels::max);
            size(width.ceil(), height * found.len() as f32)
        });
        (layout, ())
    }
    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut (),
        _: &mut Window,
        _: &mut App,
    ) {
    }
    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        _: &mut (),
        window: &mut Window,
        _: &mut App,
    ) {
        let line = Self::shape(&self.text, window);
        let height = window.line_height();
        let color = window.text_style().color;
        let x = |index| offset(&self.text, &line, self.spacing, index);
        let baseline = (height - line.ascent - line.descent) / 2. + line.ascent;
        for (row, (range, _)) in
            lines(&self.text, x, Some(bounds.size.width + px(0.5))).into_iter().enumerate()
        {
            let start = x(range.start);
            for run in &line.runs {
                for glyph in run.glyphs.iter().filter(|glyph| range.contains(&glyph.index)) {
                    let before = self.text[..glyph.index].chars().count() as f32;
                    let origin = bounds.origin
                        + point(
                            glyph.position.x + self.spacing * before - start,
                            baseline + height * row as f32,
                        );
                    // A glyph the atlas has no room for is left out, as GPUI's own text does.
                    let _ = window.paint_glyph(origin, run.font_id, glyph.id, line.font_size, color);
                }
            }
        }
    }
}

fn offset(text: &str, line: &ShapedLine, spacing: Pixels, index: usize) -> Pixels {
    line.x_for_index(index) + spacing * text[..index].chars().count() as f32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wraps_between_words() {
        let x = |index: usize| px(index as f32);
        let found = |width| lines("one two  three", x, width);
        assert_eq!(found(None), [(0..14, px(14.))]);
        assert_eq!(found(Some(px(7.))), [(0..9, px(7.)), (9..14, px(5.))]);
        assert_eq!(found(Some(px(0.))).len(), 3);
        assert_eq!(lines("", x, Some(px(0.))), [(0..0, px(0.))]);
    }
}
