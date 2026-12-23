//! Quotes, lists, code blocks and what keeps neighbours apart.

use serde_json::{Value, json};

use super::*;

fn item(content: Value) -> Value {
    node("listItem", content)
}

fn task(checked: bool, content: &str) -> Value {
    json!({ "type": "taskItem", "attrs": { "checked": checked }, "content": [para(content)] })
}

fn code(content: &str) -> Value {
    node("codeBlock", json!([text(content)]))
}

fn quote(content: Value) -> Value {
    node("blockquote", content)
}

fn list(level: u32, num: u32) -> String {
    format!("<w:numPr><w:ilvl w:val=\"{level}\"/><w:numId w:val=\"{num}\"/></w:numPr>")
}

#[test]
fn a_quote_indents_and_styles_its_paragraphs_by_depth() {
    assert_eq!(
        body(json!([quote(json!([
            para("a"),
            quote(json!([para("b")]))
        ]))])),
        [
            pp("<w:pStyle w:val=\"Quote\"/><w:ind w:left=\"720\"/>", "a"),
            pp("<w:pStyle w:val=\"Quote\"/><w:ind w:left=\"1440\"/>", "b"),
        ]
        .concat()
    );
}

#[test]
fn what_a_quote_holds_stays_what_it_is_and_is_indented() {
    let written = body(json!([quote(json!([
        { "type": "heading", "attrs": { "level": 2 }, "content": [text("h")] },
        node("bulletList", json!([item(json!([para("i")]))])),
        code("c"),
        node("table", json!([node("tableRow", json!([node("tableCell", json!([para("t")]))]))])),
    ]))]));
    let expected_start = [
        pp("<w:pStyle w:val=\"Heading2\"/><w:ind w:left=\"720\"/>", "h"),
        pp(
            &format!(
                "<w:pStyle w:val=\"Quote\"/>{}<w:ind w:left=\"1440\" w:hanging=\"360\"/>",
                list(0, 1)
            ),
            "i",
        ),
        pp("<w:pStyle w:val=\"Code\"/><w:ind w:left=\"720\"/>", "c"),
        "<w:tbl><w:tblPr><w:tblW w:w=\"9026\" w:type=\"dxa\"/>\
         <w:tblInd w:w=\"720\" w:type=\"dxa\"/>"
            .to_owned(),
    ]
    .concat();
    assert!(written.starts_with(&expected_start), "{written}");
    // A cell starts afresh: the table is indented, not its text again.
    assert!(
        written.contains(&format!("</w:tcPr>{}</w:tc>", p("t"))),
        "{written}"
    );
}

#[test]
fn a_bullet_list_numbers_its_first_paragraph_and_indents_the_rest() {
    let written = body(json!([node(
        "bulletList",
        json!([item(json!([
            para("a"),
            para("more"),
            node(
                "bulletList",
                json!([item(json!([para("b"), para("deeper")]))])
            ),
        ]))])
    )]));
    assert_eq!(
        written,
        [
            pp(&list(0, 1), "a"),
            pp("<w:ind w:left=\"720\"/>", "more"),
            pp(&list(1, 2), "b"),
            pp("<w:ind w:left=\"1440\"/>", "deeper"),
        ]
        .concat()
    );
}

#[test]
fn a_list_deeper_than_nine_levels_stays_at_the_last_level() {
    let mut nested = node("bulletList", json!([item(json!([para("x")]))]));
    for _ in 0..9 {
        nested = node("bulletList", json!([item(json!([para("x"), nested]))]));
    }
    let written = body(json!([nested]));
    assert!(written.ends_with(&pp(
        &format!("{}<w:ind w:left=\"7200\" w:hanging=\"360\"/>", list(8, 10)),
        "x"
    )));
    assert!(!written.contains("<w:ilvl w:val=\"9\"/>"));
}

#[test]
fn an_ordered_list_restarts_at_its_start_in_its_own_form() {
    let ordered = |kind: Value, start: u32| {
        json!({ "type": "orderedList", "attrs": { "type": kind, "start": start },
                "content": [item(json!([para("x")]))] })
    };
    let written = write(&doc(json!([
        ordered(Value::Null, 1),
        ordered(json!("1"), 4),
        ordered(json!("a"), 1),
        ordered(json!("A"), 1),
        ordered(json!("i"), 1),
        ordered(json!("I"), 2),
    ])));
    assert_eq!(
        body_of(&written),
        (1..=6)
            .map(|num| pp(&list(0, num), "x"))
            .collect::<String>()
    );
    let numbering = part(&written, "word/numbering.xml");
    let num = |id: u32, abstract_id: u32, start: u32| {
        format!(
            "<w:num w:numId=\"{id}\"><w:abstractNumId w:val=\"{abstract_id}\"/>\
             <w:lvlOverride w:ilvl=\"0\"><w:startOverride w:val=\"{start}\"/>\
             </w:lvlOverride></w:num>"
        )
    };
    let lists = [(3, 1), (3, 4), (4, 1), (5, 1), (6, 1), (7, 2)];
    let nums: String = (1..)
        .zip(lists)
        .map(|(id, (kind, at))| num(id, kind, at))
        .collect();
    assert!(
        numbering.ends_with(&format!("{nums}</w:numbering>")),
        "{numbering}"
    );
    let formats = [
        "decimal",
        "lowerLetter",
        "upperLetter",
        "lowerRoman",
        "upperRoman",
    ];
    for (id, format) in (3..).zip(formats) {
        let start = format!(
            "<w:abstractNum w:abstractNumId=\"{id}\">\
             <w:multiLevelType w:val=\"hybridMultilevel\"/>\
             <w:lvl w:ilvl=\"0\"><w:start w:val=\"1\"/><w:numFmt w:val=\"{format}\"/>\
             <w:lvlText w:val=\"%1.\"/><w:lvlJc w:val=\"left\"/>\
             <w:pPr><w:ind w:left=\"720\" w:hanging=\"360\"/></w:pPr></w:lvl>"
        );
        assert!(numbering.contains(&start), "{format}: {numbering}");
    }
    let last = "<w:lvl w:ilvl=\"8\"><w:start w:val=\"1\"/><w:numFmt w:val=\"decimal\"/>\
                <w:lvlText w:val=\"%9.\"/><w:lvlJc w:val=\"left\"/>\
                <w:pPr><w:ind w:left=\"6480\" w:hanging=\"360\"/></w:pPr></w:lvl>";
    assert!(numbering.contains(last), "{numbering}");
}

#[test]
fn a_nested_ordered_list_overrides_the_start_of_its_own_level() {
    let inner = node("orderedList", json!([item(json!([para("b")]))]));
    let written = write(&doc(json!([node(
        "orderedList",
        json!([item(json!([para("a"), inner]))])
    )])));
    assert!(part(&written, "word/numbering.xml").contains(
        "<w:num w:numId=\"2\"><w:abstractNumId w:val=\"3\"/><w:lvlOverride w:ilvl=\"1\">"
    ));
}

#[test]
fn checked_and_unchecked_items_of_one_task_list_use_two_lists() {
    let written = write(&doc(json!([node(
        "taskList",
        json!([
            task(false, "a"),
            task(true, "b"),
            task(false, "c"),
            task(true, "d")
        ])
    )])));
    assert_eq!(
        body_of(&written),
        [(1, "a"), (2, "b"), (1, "c"), (2, "d")]
            .map(|(num, text)| pp(&list(0, num), text))
            .concat()
    );
    let numbering = part(&written, "word/numbering.xml");
    for (id, marker) in [(1, "\u{2610}"), (2, "\u{2612}")] {
        let level = format!(
            "<w:abstractNum w:abstractNumId=\"{id}\">\
             <w:multiLevelType w:val=\"hybridMultilevel\"/>\
             <w:lvl w:ilvl=\"0\"><w:start w:val=\"1\"/><w:numFmt w:val=\"bullet\"/>\
             <w:lvlText w:val=\"{marker}\"/><w:lvlJc w:val=\"left\"/>\
             <w:pPr><w:ind w:left=\"720\" w:hanging=\"360\"/></w:pPr>\
             <w:rPr><w:rFonts w:ascii=\"Segoe UI Symbol\" w:hAnsi=\"Segoe UI Symbol\"/>\
             </w:rPr></w:lvl>"
        );
        assert!(numbering.contains(&level), "{numbering}");
    }
    // A marker list counts nothing, so there is nothing to restart.
    assert!(!numbering.contains("w:lvlOverride"));
}

#[test]
fn a_bullet_is_u_2022_and_neighbouring_lists_get_their_own_num() {
    let bullets = node("bulletList", json!([item(json!([para("a")]))]));
    let written = write(&doc(json!([bullets.clone(), bullets])));
    assert_eq!(
        body_of(&written),
        [pp(&list(0, 1), "a"), pp(&list(0, 2), "a")].concat()
    );
    let numbering = part(&written, "word/numbering.xml");
    assert!(numbering.contains("<w:lvlText w:val=\"\u{2022}\"/>"));
    assert_eq!(numbering.matches("<w:abstractNum ").count(), 1);
    assert_eq!(numbering.matches("<w:num ").count(), 2);
}

#[test]
fn a_code_block_is_one_paragraph_with_breaks_and_tabs() {
    let block = json!({ "type": "codeBlock", "attrs": { "language": "rust" },
                        "content": [text("fn a() {\n\tb();\r\n}\n")] });
    let written = write(&doc(json!([block, { "type": "codeBlock" }])));
    assert_eq!(
        body_of(&written),
        [
            "<w:p><w:pPr><w:pStyle w:val=\"Code\"/></w:pPr><w:r><w:t>fn a() {</w:t><w:br/>\
             <w:tab/><w:t>b();</w:t><w:br/><w:t>}</w:t><w:br/></w:r></w:p>",
            SEPARATOR,
            "<w:p><w:pPr><w:pStyle w:val=\"Code\"/></w:pPr></w:p>",
        ]
        .concat()
    );
    assert!(!part(&written, "word/document.xml").contains("rust"));
}

#[test]
fn neighbouring_tables_code_blocks_and_quotes_are_kept_apart() {
    let table = node(
        "table",
        json!([node(
            "tableRow",
            json!([node("tableCell", json!([para("t")]))])
        )]),
    );
    let tables = body(json!([table.clone(), table.clone()]));
    assert!(
        tables.contains(&format!("</w:tbl>{SEPARATOR}<w:tbl>")),
        "{tables}"
    );

    // The first table ends a quote, so the two touch in the file and not in the document.
    let across = body(json!([quote(json!([table.clone()])), table]));
    assert!(
        across.contains(&format!("</w:tbl>{SEPARATOR}<w:tbl>")),
        "{across}"
    );

    let codes = body(json!([code("a"), code("b")]));
    let code_xml = |c: &str| pp("<w:pStyle w:val=\"Code\"/>", c);
    assert_eq!(codes, [&code_xml("a"), SEPARATOR, &code_xml("b")].concat());

    let quoted = |c: &str| pp("<w:pStyle w:val=\"Quote\"/><w:ind w:left=\"720\"/>", c);
    let quotes = body(json!([
        quote(json!([para("a")])),
        quote(json!([para("b")]))
    ]));
    assert_eq!(quotes, [&quoted("a"), SEPARATOR, &quoted("b")].concat());

    // A paragraph between them is separation enough.
    let apart = body(json!([code("a"), para("p"), code("b")]));
    assert!(!apart.contains("BlockSeparator"), "{apart}");
}

#[test]
fn a_document_that_shows_nothing_is_still_a_paragraph() {
    assert_eq!(body_of(&write(&unchecked(json!([])))), "<w:p/>");
    assert_eq!(body(json!([{ "type": "paragraph" }])), "<w:p/>");
}

#[test]
fn a_list_item_that_does_not_start_with_a_paragraph_keeps_its_marker() {
    let written = body_of(&write(&unchecked(json!([node(
        "bulletList",
        json!([item(json!([code("c")]))])
    )]))));
    assert_eq!(
        written,
        format!(
            "<w:p><w:pPr>{}</w:pPr></w:p>{}",
            list(0, 1),
            pp("<w:pStyle w:val=\"Code\"/><w:ind w:left=\"720\"/>", "c")
        )
    );
}
