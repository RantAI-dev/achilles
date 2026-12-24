//! Defects of a file, and what is left out of it and counted.

use achilles_office::OfficeError;
use achilles_office::docx::read_docx;
use serde_json::json;

use super::read_support::*;
use super::*;

fn refused(bytes: &[u8]) -> OfficeError {
    read_docx(bytes).unwrap_err()
}

#[test]
fn each_thing_left_out_is_listed_with_its_count() {
    let reference = |name: &str| format!("<w:r><w:{name} w:id=\"1\"/></w:r>");
    let body = [
        wp(
            "",
            &[reference("commentReference"), reference("commentReference")].concat(),
        ),
        wp(
            "<w:jc w:val=\"center\"/><w:pageBreakBefore/>",
            &run("<w:color w:val=\"FF0000\"/>", "red"),
        ),
        wp(
            "<w:jc w:val=\"left\"/><w:sectPr><w:cols w:num=\"2\"/></w:sectPr>",
            "",
        ),
        wp(
            "",
            &[
                run("<w:highlight w:val=\"yellow\"/>", "a"),
                run("<w:shd w:fill=\"00FF00\"/>", "b"),
                run(
                    "<w:color w:val=\"auto\"/><w:highlight w:val=\"none\"/>",
                    "c",
                ),
                run("<w:rFonts w:ascii=\"Arial\"/><w:sz w:val=\"40\"/>", "d"),
                run("<w:vertAlign w:val=\"superscript\"/>", "e"),
                run("<w:vanish/>", "secret"),
                "<w:r><w:br w:type=\"page\"/><w:sym w:font=\"Wingdings\" w:char=\"F0FC\"/></w:r>"
                    .to_owned(),
                format!(
                    "<w:ins>{}</w:ins><w:del>{}</w:del>",
                    run("", "f"),
                    run("", "gone")
                ),
                format!("<w:moveFrom>{}</w:moveFrom>", run("", "moved")),
                run("<w:rPrChange><w:rPr><w:b/></w:rPr></w:rPrChange>", "g"),
            ]
            .concat(),
        ),
        wp(
            "",
            "<m:oMathPara><m:oMath><m:r><m:t>x+1</m:t></m:r></m:oMath></m:oMathPara>",
        ),
        "<w:altChunk r:id=\"none\"/>".to_owned(),
    ]
    .concat();
    let macros = Word::new(&body).part("vba", "vbaProject", "vbaProject.bin", b"code");
    let imported = read(&macros);
    assert_eq!(
        imported.dropped,
        left_out(&[
            ("alignment", 1),
            ("comments", 2),
            ("embeddedObjects", 1),
            ("equations", 1),
            ("fonts", 1),
            ("hiddenText", 1),
            ("macros", 1),
            ("pageLayout", 4),
            ("superSubscript", 1),
            ("symbols", 1),
            ("textColors", 3),
            // The run property change is not looked into.
            ("trackedChanges", 3),
        ])
    );
    let shown = serde_json::to_string(&imported.doc).unwrap();
    for kept in ["red", "abcdefg", "x+1"] {
        assert!(shown.contains(kept), "{kept} in {shown}");
    }
    for gone in ["secret", "gone", "moved"] {
        assert!(!shown.contains(gone), "{gone} in {shown}");
    }
}

#[test]
fn links_that_do_not_lead_outside_are_text_and_listed() {
    let linked = |id: &str, content: &str| {
        format!(
            "<w:hyperlink r:id=\"{id}\">{}</w:hyperlink>",
            run("", content)
        )
    };
    let content = [
        linked("script", "a"),
        linked("file", "b"),
        linked("missing", "c"),
        linked("root", "d"),
        format!(
            "<w:hyperlink w:anchor=\"top\">{}</w:hyperlink>",
            run("", "e")
        ),
    ]
    .concat();
    let word = Word::new(&wp("", &content))
        .outside("script", "javascript:alert(1)")
        .outside("file", "other.docx")
        .outside("root", "/w/somewhere");
    let imported = read(&word);
    assert_eq!(slim(&imported.doc), json!([jp("abcde")]));
    assert_eq!(
        imported.dropped,
        left_out(&[("internalLinks", 2), ("links", 3)])
    );
}

#[test]
fn a_missing_or_broken_part_is_refused_or_read_with_defaults() {
    let word = Word::new(&line("a"));
    assert_eq!(
        refused(&word.with_document(b"<w:document")),
        OfficeError::Invalid
    );
    assert_eq!(refused(&word.with_document(b"<a/>")), OfficeError::Invalid);
    let no_body = root("document", "");
    assert_eq!(
        refused(&word.with_document(no_body.as_bytes())),
        OfficeError::Invalid
    );
    let no_document = package(Vec::new());
    assert_eq!(refused(&no_document), OfficeError::Invalid);
    for kind in ["styles", "numbering"] {
        let broken = Word::new(&line("a")).part("x", kind, "broken.xml", b"<w:styles>");
        assert_eq!(refused(&broken.bytes()), OfficeError::Invalid, "{kind}");
        // A link to a part that is not there, or one out of the package, is no part.
        for target in ["missing.xml", "../../outside.xml"] {
            let mut bytes = Word::new(&line("a"));
            bytes = bytes.dangling(kind, target);
            assert_eq!(slim(&read(&bytes).doc), json!([jp("a")]));
        }
    }
    assert_eq!(refused(b"not a zip"), OfficeError::UnsupportedMediaType);
}

#[test]
fn an_empty_body_is_one_empty_paragraph() {
    assert_eq!(whole(&Word::new("")), json!([{ "type": "paragraph" }]));
}

#[test]
fn a_table_is_the_text_of_its_cells_without_the_rows_and_cells_taken_out() {
    let cell = |properties: &str, content: &str| {
        format!(
            "<w:tc><w:tcPr>{properties}</w:tcPr>{}</w:tc>",
            line(content)
        )
    };
    let body = format!(
        "<w:tbl><w:tr>{}{}</w:tr><w:tr><w:trPr><w:del w:id=\"1\"/></w:trPr>{}</w:tr>\
         <w:tr>{}{}</w:tr></w:tbl>",
        cell("", "a"),
        cell("<w:gridSpan w:val=\"2000000000\"/>", "b"),
        cell("", "deleted row"),
        cell("<w:cellDel w:id=\"2\"/>", "deleted cell"),
        cell("", "c"),
    );
    let imported = read(&Word::new(&body));
    assert_eq!(slim(&imported.doc), json!([jp("a"), jp("b"), jp("c")]));
    assert_eq!(
        imported.dropped,
        left_out(&[("tables", 1), ("trackedChanges", 2)])
    );
}

#[test]
fn drawings_notes_and_headers_that_are_not_read_are_listed() {
    let drawn = |content: &str| {
        format!("<w:r><w:drawing><wp:inline>{content}</wp:inline></w:drawing></w:r>")
    };
    let kind = "http://schemas.openxmlformats.org/drawingml/2006/chart";
    let content = [
        drawn("<a:blip r:embed=\"a\"/>"),
        drawn(&format!(
            "<wps:txbx><w:txbxContent>{}</w:txbxContent></wps:txbx>",
            line("boxed")
        )),
        drawn(&format!("<a:graphicData uri=\"{kind}\"/>")),
        drawn("<wps:wsp/>"),
        "<w:r><w:pict><v:imagedata r:id=\"a\"/></w:pict></w:r>".to_owned(),
        "<w:r><w:object/></w:r>".to_owned(),
        "<w:r><w:footnoteReference w:id=\"1\"/><w:endnoteReference w:id=\"1\"/></w:r>".to_owned(),
        run("", "text"),
    ]
    .concat();
    let empty = root("hdr", "<w:p/>");
    let shown = root("ftr", &line("page 1"));
    let word = Word::new(&wp("", &content))
        .part("h", "header", "header1.xml", empty.as_bytes())
        .part("f", "footer", "footer1.xml", shown.as_bytes());
    let imported = read(&word);
    assert_eq!(slim(&imported.doc), json!([jp("text")]));
    assert_eq!(
        imported.dropped,
        left_out(&[
            ("charts", 1),
            ("drawings", 1),
            ("embeddedObjects", 1),
            ("footnotes", 2),
            ("headersFooters", 1),
            ("images", 2),
            ("textBoxes", 1),
        ])
    );
}
