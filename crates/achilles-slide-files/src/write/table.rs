//! A table as a `graphicFrame`: every crossing has a cell, also the covered ones.

use std::collections::BTreeMap;

use achilles_office::OfficeError;
use achilles_office::ooxml::xml_out::XmlWriter;
use achilles_slide_codec::deck::{CellLook, Element, Merge, Source, Table};

use super::object::{anchor, own, properties};
use super::paint::{line, transform};
use super::refs::PageRefs;
use super::text::paragraphs;
use super::xml::Attributes;

const TABLE: &str = "http://schemas.openxmlformats.org/drawingml/2006/table";
/// The built-in "No Style, No Grid". Without an id each program may pick a style of its own.
const NO_STYLE: &str = "{2D5ABB26-0587-4C30-8999-92F81FD0307C}";

/// The spans and merge marks of the cell at `row` and `col`, which `merge` covers.
fn spans(merge: Option<&Merge>, row: usize, col: usize) -> Attributes {
    let Some(merge) = merge else {
        return Attributes::new();
    };
    let span = |count: usize, here: bool| (here && count > 1).then_some(count);
    Attributes::new()
        .maybe("gridSpan", span(merge.cols, col == merge.col))
        .maybe("rowSpan", span(merge.rows, row == merge.row))
        .maybe("hMerge", (col > merge.col).then_some(1))
        .maybe("vMerge", (row > merge.row).then_some(1))
}

impl PageRefs<'_, '_> {
    pub(super) fn table(
        &mut self,
        writer: &mut XmlWriter,
        element: &Element,
        table: &Table,
    ) -> Result<(), OfficeError> {
        let cells = table.cells.iter();
        let cells: BTreeMap<_, _> = cells.map(|c| ((c.row, c.col), &c.look)).collect();
        let mut merged = BTreeMap::new();
        for merge in &table.merges {
            for row in merge.row..merge.row + merge.rows {
                for col in merge.col..merge.col + merge.cols {
                    merged.insert((row, col), merge);
                }
            }
        }
        let [_, _, width, height] = element.frame.value;
        writer.element("p:graphicFrame", &[], |writer| {
            writer.element("p:nvGraphicFramePr", &[], |writer| {
                properties(self, writer, element, "Table")?;
                writer.element("p:cNvGraphicFramePr", &[], |writer| {
                    writer.empty("a:graphicFrameLocks", &[("noGrp", "1")]);
                });
                writer.empty("p:nvPr", &[]);
                Ok::<_, OfficeError>(())
            })?;
            // The format requires it, so an inherited box is written as it reads.
            transform(writer, "p:xfrm", element.frame.value, 0, None);
            writer.element("a:graphic", &[], |writer| {
                writer.element("a:graphicData", &[("uri", TABLE)], |writer| {
                    writer.element("a:tbl", &[], |writer| {
                        let header = table.header_row.then_some(1);
                        let header = Attributes::new().maybe("firstRow", header);
                        header.element(writer, "a:tblPr", |writer| {
                            // Without its placeholder nothing in the file can hand the fill
                            // down, so it is written as it reads.
                            if element.fill.from != Source::Default {
                                self.fill(writer, &element.fill.value, [width, height])?;
                            }
                            writer.text_element("a:tableStyleId", &[], NO_STYLE);
                            Ok::<_, OfficeError>(())
                        })?;
                        writer.element("a:tblGrid", &[], |writer| {
                            for col in &table.cols {
                                let width = Attributes::new().with("w", col.size);
                                width.empty(writer, "a:gridCol");
                            }
                        });
                        for (row, track) in table.rows.iter().enumerate() {
                            let height = Attributes::new().with("h", track.size);
                            height.element(writer, "a:tr", |writer| {
                                for col in 0..table.cols.len() {
                                    let look = cells.get(&(row, col)).copied();
                                    let look = look.unwrap_or(&table.blank);
                                    let merge = merged.get(&(row, col)).copied();
                                    let size = cell_size(table, merge, row, col);
                                    let spans = spans(merge, row, col);
                                    spans.element(writer, "a:tc", |writer| {
                                        self.cell(writer, look, size)
                                    })?;
                                }
                                Ok::<_, OfficeError>(())
                            })?;
                        }
                        Ok(())
                    })
                })
            })
        })
    }

    fn cell(
        &mut self,
        writer: &mut XmlWriter,
        look: &CellLook,
        size: [i64; 2],
    ) -> Result<(), OfficeError> {
        writer.element("a:txBody", &[], |writer| {
            writer.empty("a:bodyPr", &[]);
            writer.empty("a:lstStyle", &[]);
            paragraphs(self, writer, &[], &look.body)
        })?;
        let inset = own(&look.inset);
        let sides = ["marL", "marT", "marR", "marB"].into_iter().enumerate();
        let attributes = sides.fold(Attributes::new(), |attributes, (side, name)| {
            attributes.maybe(name, inset.and_then(|inset| inset.get(side)))
        });
        let attributes = attributes.maybe("anchor", own(&look.v_align).map(|a| anchor(a)));
        attributes.element(writer, "a:tcPr", |writer| {
            let [top, right, bottom, left] = &look.borders;
            let borders = [
                ("a:lnL", left),
                ("a:lnR", right),
                ("a:lnT", top),
                ("a:lnB", bottom),
            ];
            for (name, border) in borders {
                line(writer, name, own(border), ["none"; 2]);
            }
            match own(&look.fill) {
                Some(fill) => self.fill(writer, fill, size),
                None => Ok(()),
            }
        })
    }
}

/// The box a cell covers, its merged neighbours included.
fn cell_size(table: &Table, merge: Option<&Merge>, row: usize, col: usize) -> [i64; 2] {
    let (cols, rows) = merge.map_or((1, 1), |m| (m.cols, m.rows));
    let total = |tracks: &[achilles_slide_codec::deck::Track], from: usize, count: usize| {
        let covered = tracks.get(from..).unwrap_or_default().iter().take(count);
        covered.map(|track| i64::from(track.size)).sum()
    };
    [total(&table.cols, col, cols), total(&table.rows, row, rows)]
}
