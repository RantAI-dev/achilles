//! Word refuses or "repairs" a file whose children are out of order. One test per element with
//! several children: each names the order of the schema, over a document that uses them all.

use std::collections::BTreeSet;

use achilles_office::ooxml::xml_in::{Node, XmlReader};

use super::write_package::{rich, rich_pictures};
use super::*;

const PREFIXES: [(&str, &str); 4] = [
    (
        "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
        "w",
    ),
    ("http://schemas.openxmlformats.org/drawingml/2006/main", "a"),
    (
        "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
        "wp",
    ),
    (
        "http://schemas.openxmlformats.org/drawingml/2006/picture",
        "pic",
    ),
];

/// The child names of every `parent` element of a part.
fn children_of(xml: &str, parent: &str) -> Vec<Vec<String>> {
    let mut reader = XmlReader::new(xml.as_bytes(), &[]).unwrap();
    let mut open: Vec<(String, Vec<String>)> = Vec::new();
    let mut found = Vec::new();
    loop {
        match reader.next_node().unwrap() {
            Node::Start(element) => {
                let (_, prefix) = PREFIXES
                    .iter()
                    .find(|(space, _)| *space == element.namespace())
                    .unwrap();
                let name = format!("{prefix}:{}", element.local_name());
                if let Some((_, children)) = open.last_mut() {
                    children.push(name.clone());
                }
                open.push((name, Vec::new()));
            }
            Node::End => {
                let (name, children) = open.pop().unwrap();
                if name == parent {
                    found.push(children);
                }
            }
            Node::Text(_) => {}
            Node::Eof => return found,
        }
    }
}

/// Every `parent` of `part` has its children in the order of `schema`, and every child that
/// `schema` names appears somewhere. `repeated` names may follow one another in any order.
fn assert_order(name: &str, parent: &str, schema: &[&str], repeated: &[&str]) {
    let xml = part(&write_with(&rich(), rich_pictures()), name);
    let elements = children_of(&xml, parent);
    assert!(!elements.is_empty(), "no {parent}");
    let mut seen = BTreeSet::new();
    for children in elements {
        let rank = |child: &String| {
            let child = child.as_str();
            let child = if repeated.contains(&child) {
                repeated[0]
            } else {
                child
            };
            schema
                .iter()
                .position(|one| *one == child)
                .unwrap_or_else(|| panic!("{parent} holds {child}"))
        };
        let ranks: Vec<usize> = children.iter().map(rank).collect();
        assert!(ranks.is_sorted(), "{parent}: {children:?}");
        seen.extend(children);
    }
    let missing: Vec<&&str> = schema
        .iter()
        .chain(repeated)
        .filter(|child| !seen.contains(**child))
        .collect();
    assert!(missing.is_empty(), "{parent} never holds {missing:?}");
}

const DOCUMENT: &str = "word/document.xml";
const STYLES: &str = "word/styles.xml";
const NUMBERING: &str = "word/numbering.xml";

/// One test per parent: the children in schema order, then those that stand where the first
/// of them does.
macro_rules! order {
    ($($test:ident: $part:ident $parent:literal [$($child:literal)*] $(as [$($same:literal)*])?;)*) => {$(
        #[test]
        fn $test() {
            assert_order($part, $parent, &[$($child),*], &[$($($same),*)?]);
        }
    )*};
}

order! {
    order_in_the_body: DOCUMENT "w:body" ["w:p" "w:sectPr"] as ["w:p" "w:tbl"];
    order_in_the_section: DOCUMENT "w:sectPr" ["w:pgSz" "w:pgMar"];
    order_in_a_paragraph: DOCUMENT "w:p" ["w:pPr" "w:r"] as ["w:r" "w:hyperlink"];
    order_in_paragraph_properties: DOCUMENT "w:pPr" ["w:pStyle" "w:numPr" "w:pBdr" "w:ind" "w:jc"];
    order_in_the_numbering_of_a_paragraph: DOCUMENT "w:numPr" ["w:ilvl" "w:numId"];
    order_in_a_run: DOCUMENT "w:r" ["w:rPr" "w:t"] as ["w:t" "w:br" "w:tab" "w:drawing"];
    order_in_run_properties: DOCUMENT "w:rPr" ["w:rStyle" "w:b" "w:i" "w:strike" "w:u"];
    order_in_a_table: DOCUMENT "w:tbl" ["w:tblPr" "w:tblGrid" "w:tr"];
    order_in_table_properties: DOCUMENT "w:tblPr" ["w:tblW" "w:tblInd" "w:tblBorders" "w:tblLayout"];
    order_in_table_borders: DOCUMENT "w:tblBorders"
        ["w:top" "w:left" "w:bottom" "w:right" "w:insideH" "w:insideV"];
    order_in_a_row: DOCUMENT "w:tr" ["w:trPr" "w:tc"];
    order_in_a_cell: DOCUMENT "w:tc" ["w:tcPr" "w:p"] as ["w:p"];
    order_in_cell_properties: DOCUMENT "w:tcPr" ["w:tcW" "w:gridSpan" "w:vMerge" "w:shd"];
    order_in_a_drawing: DOCUMENT "wp:inline"
        ["wp:extent" "wp:docPr" "wp:cNvGraphicFramePr" "a:graphic"];
    order_in_a_picture: DOCUMENT "pic:pic" ["pic:nvPicPr" "pic:blipFill" "pic:spPr"];
    order_in_picture_names: DOCUMENT "pic:nvPicPr" ["pic:cNvPr" "pic:cNvPicPr"];
    order_in_a_picture_fill: DOCUMENT "pic:blipFill" ["a:blip" "a:stretch"];
    order_in_picture_shape: DOCUMENT "pic:spPr" ["a:xfrm" "a:prstGeom"];
    order_in_a_picture_transform: DOCUMENT "a:xfrm" ["a:off" "a:ext"];
    order_in_the_styles: STYLES "w:styles" ["w:docDefaults" "w:style"];
    order_in_the_defaults: STYLES "w:docDefaults" ["w:rPrDefault" "w:pPrDefault"];
    order_in_a_style: STYLES "w:style"
        ["w:name" "w:basedOn" "w:next" "w:qFormat" "w:pPr" "w:rPr"];
    order_in_style_run_properties: STYLES "w:rPr"
        ["w:rFonts" "w:b" "w:i" "w:color" "w:sz" "w:szCs" "w:u" "w:shd"];
    order_in_style_paragraph_properties: STYLES "w:pPr"
        ["w:shd" "w:spacing" "w:ind" "w:outlineLvl"];
    order_in_the_numbering_part: NUMBERING "w:numbering" ["w:abstractNum" "w:num"];
    order_in_an_abstract_list: NUMBERING "w:abstractNum" ["w:multiLevelType" "w:lvl"];
    order_in_a_list_level: NUMBERING "w:lvl"
        ["w:start" "w:numFmt" "w:lvlText" "w:lvlJc" "w:pPr" "w:rPr"];
    order_in_a_list: NUMBERING "w:num" ["w:abstractNumId" "w:lvlOverride"];
}
