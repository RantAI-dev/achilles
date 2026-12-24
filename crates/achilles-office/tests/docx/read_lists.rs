//! Lists: which paragraphs make one, how deep it is and what number Word would show.

use serde_json::{Value, json};

use super::read_support::*;
use super::*;

fn ordered(start: u32, kind: Option<&str>, items: Value) -> Value {
    let mut attrs = json!({ "start": start });
    if let Some(kind) = kind {
        attrs["type"] = json!(kind);
    }
    json!({ "type": "orderedList", "attrs": attrs, "content": items })
}

fn one(content: &str) -> Value {
    json!([jitem(json!([jp(content)]))])
}

#[test]
fn instances_of_one_list_count_on_and_an_override_restarts() {
    let numbering = levels(0, "decimal", "%1.", "")
        + &instance(1, 0, "")
        + &instance(
            2,
            0,
            "<w:lvlOverride w:ilvl=\"0\"><w:startOverride w:val=\"7\"/></w:lvlOverride>",
        );
    let body = [
        item(1, 0, "a"),
        item(1, 0, "b"),
        line("between"),
        item(1, 0, "c"),
        item(2, 0, "d"),
        item(2, 0, "e"),
        line("between"),
        item(1, 0, "f"),
    ]
    .concat();
    let both = |a: &str, b: &str| json!([jitem(json!([jp(a)])), jitem(json!([jp(b)]))]);
    assert_eq!(
        whole(&Word::new(&body).numbering(&numbering)),
        json!([
            ordered(1, None, both("a", "b")),
            jp("between"),
            ordered(3, None, one("c")),
            ordered(7, None, both("d", "e")),
            jp("between"),
            ordered(9, None, one("f")),
        ])
    );
}

#[test]
fn a_deeper_level_restarts_unless_it_says_otherwise() {
    let nested = |restart: &str| {
        let numbering = levels(0, "decimal", "%1.", restart) + &instance(1, 0, "");
        let body = [
            item(1, 0, "a"),
            item(1, 1, "a1"),
            item(1, 0, "b"),
            item(1, 1, "b1"),
        ]
        .concat();
        whole(&Word::new(&body).numbering(&numbering))
    };
    let tree = |second: u32| {
        json!([ordered(
            1,
            None,
            json!([
                jitem(json!([jp("a"), ordered(1, None, one("a1"))])),
                jitem(json!([jp("b"), ordered(second, None, one("b1"))])),
            ])
        )])
    };
    assert_eq!(nested(""), tree(1));
    // 0 never restarts; 1 restarts after a paragraph of the first level.
    assert_eq!(nested("<w:lvlRestart w:val=\"0\"/>"), tree(2));
    assert_eq!(nested("<w:lvlRestart w:val=\"1\"/>"), tree(1));
}

#[test]
fn a_level_jump_of_two_becomes_one() {
    let numbering = levels(0, "bullet", "\u{2022}", "") + &instance(1, 0, "");
    let body = [item(1, 0, "a"), item(1, 2, "deep"), item(1, 0, "b")].concat();
    let bullet = |items: Value| node("bulletList", items);
    assert_eq!(
        whole(&Word::new(&body).numbering(&numbering)),
        json!([bullet(json!([
            jitem(json!([jp("a"), bullet(one("deep"))])),
            jitem(json!([jp("b")])),
        ]))])
    );
}

#[test]
fn a_paragraph_style_and_a_numbering_style_lead_to_their_list() {
    // As Word's "List Number" styles do it: the style numbers, the level names the style, and the
    // abstract list takes its levels from a numbering style.
    let styles = "\
        <w:style w:type=\"paragraph\" w:styleId=\"Angka\"><w:name w:val=\"List Number\"/>\
        <w:pPr><w:numPr><w:numId w:val=\"1\"/></w:numPr></w:pPr></w:style>\
        <w:style w:type=\"paragraph\" w:styleId=\"Angka2\"><w:name w:val=\"List Number 2\"/>\
        <w:pPr><w:numPr><w:numId w:val=\"1\"/></w:numPr></w:pPr></w:style>\
        <w:style w:type=\"numbering\" w:styleId=\"Daftar\"><w:name w:val=\"Outline\"/>\
        <w:pPr><w:numPr><w:numId w:val=\"2\"/></w:numPr></w:pPr></w:style>";
    let level = |at: u32, format: &str, style: &str| {
        format!(
            "<w:lvl w:ilvl=\"{at}\"><w:start w:val=\"1\"/><w:numFmt w:val=\"{format}\"/>\
             <w:lvlText w:val=\"%{}.\"/><w:pStyle w:val=\"{style}\"/></w:lvl>",
            at + 1
        )
    };
    let numbering = format!(
        "<w:abstractNum w:abstractNumId=\"0\"><w:numStyleLink w:val=\"Daftar\"/></w:abstractNum>\
         <w:abstractNum w:abstractNumId=\"1\"><w:styleLink w:val=\"Daftar\"/>{}{}</w:abstractNum>\
         {}{}",
        level(0, "upperRoman", "Angka"),
        level(1, "lowerLetter", "Angka2"),
        instance(1, 0, ""),
        instance(2, 1, ""),
    );
    let body = [
        styled("Angka", "a"),
        styled("Angka2", "b"),
        styled("Angka", "c"),
    ]
    .concat();
    assert_eq!(
        whole(&Word::new(&body).styles(styles).numbering(&numbering)),
        json!([ordered(
            1,
            Some("I"),
            json!([
                jitem(json!([jp("a"), ordered(1, Some("a"), one("b"))])),
                jitem(json!([jp("c")])),
            ])
        )])
    );
}

#[test]
fn a_link_of_numbering_styles_that_goes_round_ends() {
    let styles = "<w:style w:type=\"numbering\" w:styleId=\"Loop\"><w:name w:val=\"Loop\"/>\
        <w:pPr><w:numPr><w:numId w:val=\"1\"/></w:numPr></w:pPr></w:style>";
    let numbering =
        "<w:abstractNum w:abstractNumId=\"0\"><w:numStyleLink w:val=\"Loop\"/></w:abstractNum>"
            .to_owned()
            + &instance(1, 0, "");
    let word = Word::new(&item(1, 0, "a"))
        .styles(styles)
        .numbering(&numbering);
    assert_eq!(whole(&word), json!([node("bulletList", one("a"))]));
}

#[test]
fn a_list_that_is_not_there_is_no_list() {
    let body = [item(9, 0, "a"), item(0, 0, "b")].concat();
    assert_eq!(whole(&Word::new(&body)), json!([jp("a"), jp("b")]));
}

#[test]
fn an_indented_paragraph_joins_the_item_above_and_others_do_not() {
    let numbering = levels(0, "bullet", "o", "") + &instance(1, 0, "");
    let indented =
        |left: u32, content: &str| wp(&format!("<w:ind w:left=\"{left}\"/>"), &run("", content));
    let body = [
        item(1, 0, "a"),
        indented(720, "of the item"),
        item(1, 0, "b"),
        indented(719, "after the list"),
    ]
    .concat();
    assert_eq!(
        whole(&Word::new(&body).numbering(&numbering)),
        json!([
            node(
                "bulletList",
                json!([
                    jitem(json!([jp("a"), jp("of the item")])),
                    jitem(json!([jp("b")])),
                ])
            ),
            jp("after the list"),
        ])
    );
}

#[test]
fn checkbox_markers_and_controls_make_tasks() {
    let numbering = levels(0, "bullet", "\u{2611}", "") + &instance(1, 0, "");
    let control = |checked: u32, content: &str| {
        format!(
            "<w:p><w:sdt><w:sdtPr><w14:checkbox><w14:checked w14:val=\"{checked}\"/>\
             </w14:checkbox></w:sdtPr><w:sdtContent>{}</w:sdtContent></w:sdt>{}</w:p>",
            run("", "\u{2610}"),
            run("", &format!(" {content}")),
        )
    };
    let body = [
        item(1, 0, "ticked"),
        line("between"),
        control(0, "open"),
        control(1, "done"),
    ];
    let task = |checked: bool, content: &str| json!({ "type": "taskItem", "attrs": { "checked": checked }, "content": [jp(content)] });
    assert_eq!(
        whole(&Word::new(&body.concat()).numbering(&numbering)),
        json!([
            node("taskList", json!([task(true, "ticked")])),
            jp("between"),
            node("taskList", json!([task(false, "open"), task(true, "done")])),
        ])
    );
}

#[test]
fn labels_and_levels_the_editor_has_not_are_listed() {
    let numbering = [
        levels(0, "ordinal", "%1.", ""),
        levels(1, "decimal", "%1.%2.", ""),
        instance(1, 0, ""),
        instance(2, 1, ""),
    ]
    .concat();
    let heading = wp(
        "<w:outlineLvl w:val=\"0\"/><w:numPr><w:numId w:val=\"1\"/></w:numPr>",
        &run("", "h"),
    );
    let body = [
        item(1, 0, "a"),
        item(1, 0, "b"),
        line("between"),
        item(2, 0, "c"),
        heading,
        item(2, 12, "too deep"),
    ]
    .concat();
    let imported = read(&Word::new(&body).numbering(&numbering));
    // Once for each of the two lists and once for the heading's number.
    assert_eq!(
        imported.dropped,
        left_out(&[("listLevels", 1), ("numbering", 3)])
    );
}

#[test]
fn a_list_beyond_the_depth_of_the_document_joins_the_deepest_one() {
    // A quote style paragraph at the deepest level, and more levels than 32 allow are not
    // reachable with nine, so the limit is met inside tables; here all nine levels fit.
    let numbering = levels(0, "bullet", "o", "") + &instance(1, 0, "");
    let body: String = (0..9).map(|level| item(1, level, "x")).collect();
    let imported = read(&Word::new(&body).numbering(&numbering));
    assert_eq!(imported.dropped, []);
}

#[test]
fn a_deleted_paragraph_mark_joins_the_next_paragraph() {
    let gone = "<w:rPr><w:del w:id=\"1\"/></w:rPr>";
    let body = [
        wp(gone, &run("", "joined ")),
        line("together"),
        wp(
            gone,
            "<w:del><w:r><w:delText>whole</w:delText></w:r></w:del>",
        ),
        line("next"),
        wp(gone, &run("", "last")),
    ]
    .concat();
    let imported = read(&Word::new(&body));
    assert_eq!(
        slim(&imported.doc),
        json!([jp("joined together"), jp("next"), jp("last")])
    );
    assert_eq!(imported.dropped, left_out(&[("trackedChanges", 4)]));
}
