//! The text a deck is found by: slide by slide in reading order, hidden ones too; of each the
//! title first, then its other elements in drawing order, table cells by row, then the notes.
//! Each paragraph is a line.

use crate::deck::{Content, Deck, Element, Paragraph, RunContent};
use crate::inherit::family;
use crate::limits::MAX_SEARCH_TEXT_BYTES;

struct Text(String);

impl Text {
    /// Adds the lines of a body until the text is full.
    fn body(&mut self, body: &[Paragraph]) {
        for paragraph in body {
            if self.0.len() > MAX_SEARCH_TEXT_BYTES {
                return;
            }
            let before = self.0.len();
            for run in &paragraph.runs {
                match &run.content {
                    RunContent::Text(text) => self.0.push_str(text),
                    RunContent::Break => self.0.push('\n'),
                    // The place of a slide is not a word on it.
                    RunContent::SlideNumber => {}
                }
            }
            if self.0.len() > before {
                self.0.push('\n');
            }
        }
    }

    fn element(&mut self, element: &Element) {
        match &element.content {
            Content::Text(body) | Content::Shape(body) => self.body(body),
            Content::Table(table) => {
                for cell in table.cells.iter().filter(|cell| !cell.covered) {
                    self.body(&cell.look.body);
                }
            }
            Content::Line { .. } | Content::Image(_) => {}
        }
    }
}

fn is_title(element: &Element) -> bool {
    element
        .placeholder
        .is_some_and(|ph| family(ph.0) == "title")
}

impl Deck {
    /// At most 1 MiB, cut at a character.
    #[must_use]
    pub fn search_text(&self) -> String {
        let mut text = Text(String::new());
        for slide in &self.slides {
            let elements = &slide.page.elements;
            let titles = elements.iter().filter(|e| is_title(e));
            let others = elements.iter().filter(|e| !is_title(e));
            for element in titles.chain(others) {
                text.element(element);
            }
            text.body(&slide.notes);
        }
        let mut text = text.0;
        let mut end = text.len().min(MAX_SEARCH_TEXT_BYTES);
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        if text.ends_with('\n') {
            text.pop();
        }
        text
    }
}
