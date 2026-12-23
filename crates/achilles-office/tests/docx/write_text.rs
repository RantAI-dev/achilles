//! Textblocks and what they hold: runs, marks, breaks, mentions and links.

use serde_json::json;

use super::*;

#[test]
fn a_paragraph_is_a_w_p() {
    assert_eq!(
        body(json!([para("Hello"), { "type": "paragraph" }])),
        format!("{}<w:p/>", p("Hello"))
    );
}

#[test]
fn a_heading_takes_the_style_of_its_level() {
    let headings: Vec<_> = (1..=6)
        .map(|level| {
            json!({ "type": "heading", "attrs": { "level": level },
                    "content": [text("Title")] })
        })
        .collect();
    let expected: String = (1..=6)
        .map(|level| pp(&format!("<w:pStyle w:val=\"Heading{level}\"/>"), "Title"))
        .collect();
    assert_eq!(body(json!(headings)), expected);
}

#[test]
fn a_hard_break_is_a_w_br() {
    assert_eq!(
        body(json!([node(
            "paragraph",
            json!([text("one"), { "type": "hardBreak" }, text("two")])
        )])),
        "<w:p><w:r><w:t>one</w:t><w:br/><w:t>two</w:t></w:r></w:p>"
    );
}

#[test]
fn a_horizontal_rule_is_an_empty_paragraph_with_a_bottom_border() {
    assert_eq!(
        body(json!([{ "type": "horizontalRule" }])),
        "<w:p><w:pPr><w:pBdr><w:bottom w:val=\"single\" w:sz=\"6\" w:space=\"1\" \
         w:color=\"auto\"/></w:pBdr></w:pPr></w:p>"
    );
}

#[test]
fn a_mention_is_its_label_and_never_its_id() {
    let id = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
    let written = write(&doc(json!([node(
        "paragraph",
        json!([
            { "type": "mention", "attrs": { "id": id, "label": "Sari" } },
            text(" and "),
            { "type": "mention", "attrs": { "id": id, "label": null } },
        ])
    )])));
    assert_eq!(body_of(&written), p("@Sari and @unknown"));
    assert!(!part(&written, "word/document.xml").contains(id));
}

#[test]
fn each_mark_is_its_run_property() {
    let run = |property: &str, content: &str| {
        format!("<w:r><w:rPr>{property}</w:rPr><w:t>{content}</w:t></w:r>")
    };
    let content = json!([
        marked("b", &["bold"]),
        marked("i", &["italic"]),
        marked("u", &["underline"]),
        marked("s", &["strike"]),
        marked("c", &["code"]),
    ]);
    let expected = [
        run("<w:b/>", "b"),
        run("<w:i/>", "i"),
        run("<w:u w:val=\"single\"/>", "u"),
        run("<w:strike/>", "s"),
        run("<w:rStyle w:val=\"InlineCode\"/>", "c"),
    ]
    .concat();
    assert_eq!(
        body(json!([node("paragraph", content)])),
        format!("<w:p>{expected}</w:p>")
    );
}

#[test]
fn a_code_run_keeps_its_marks_only_under_a_link() {
    let all = ["code", "bold", "italic", "underline", "strike"];
    let linked_code = json!({ "type": "text", "text": "l", "marks": [{ "type": "code" },
        { "type": "bold" }, { "type": "link", "attrs": { "href": "https://example.com/" } }] });
    // The schema keeps other marks off a code run, so the document is one that never passed it.
    let written = write(&unchecked(json!([node(
        "paragraph",
        json!([marked("a", &all), marked("b", &["code"]), linked_code])
    )])));
    assert_eq!(
        body_of(&written),
        "<w:p><w:r><w:rPr><w:rStyle w:val=\"InlineCode\"/></w:rPr><w:t>ab</w:t></w:r>\
         <w:hyperlink r:id=\"rId2\"><w:r><w:rPr><w:rStyle w:val=\"Hyperlink\"/><w:b/></w:rPr>\
         <w:t>l</w:t></w:r></w:hyperlink></w:p>"
    );
}

#[test]
fn neighbours_with_equal_marks_share_a_run() {
    assert_eq!(
        body(json!([node(
            "paragraph",
            json!([
                marked("a", &["bold"]),
                marked("b", &["bold"]),
                text("c"),
                text("d"),
            ])
        )])),
        "<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>ab</w:t></w:r><w:r><w:t>cd</w:t></w:r></w:p>"
    );
}

#[test]
fn a_control_character_that_xml_forbids_becomes_a_space() {
    // The blank a last character became is kept like any other.
    assert_eq!(
        body(json!([para("a\u{0}b\u{b}c\u{fffe}")])),
        "<w:p><w:r><w:t xml:space=\"preserve\">a b c </w:t></w:r></w:p>"
    );
}

#[test]
fn a_link_is_a_hyperlink_to_an_external_relationship() {
    let written = write(&doc(json!([node(
        "paragraph",
        json!([
            { "type": "text", "text": "read ", "marks": [{ "type": "link", "attrs":
                { "href": "https://example.com/a?b=1&c=2", "title": "The page" } }] },
            { "type": "text", "text": "this", "marks": [{ "type": "bold" }, { "type": "link",
                "attrs": { "href": "https://example.com/a?b=1&c=2", "title": "The page" } }] },
        ])
    )])));
    assert_eq!(
        body_of(&written),
        "<w:p><w:hyperlink r:id=\"rId2\" w:tooltip=\"The page\">\
         <w:r><w:rPr><w:rStyle w:val=\"Hyperlink\"/></w:rPr>\
         <w:t xml:space=\"preserve\">read </w:t></w:r>\
         <w:r><w:rPr><w:rStyle w:val=\"Hyperlink\"/><w:b/></w:rPr><w:t>this</w:t></w:r>\
         </w:hyperlink></w:p>"
    );
    assert!(part(&written, "word/_rels/document.xml.rels").contains(
        "<Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/officeDocument/\
             2006/relationships/hyperlink\" Target=\"https://example.com/a?b=1&amp;c=2\" \
             TargetMode=\"External\"/>"
    ));
    assert_eq!(written.dropped, []);
}

#[test]
fn links_to_one_address_share_one_relationship() {
    let written = write(&doc(json!([
        node("paragraph", json!([linked("a", "https://example.com/")])),
        node("paragraph", json!([linked("b", "https://example.com/")])),
    ])));
    let relationships = part(&written, "word/_rels/document.xml.rels");
    assert_eq!(relationships.matches("relationships/hyperlink").count(), 1);
    assert_eq!(body_of(&written).matches("r:id=\"rId2\"").count(), 2);
}

#[test]
fn a_link_address_is_cleaned_before_it_is_written() {
    let written = write(&doc(json!([node(
        "paragraph",
        json!([linked("a", " \u{1}https://exa\tmple.com/\r\nx ")])
    )])));
    assert!(
        part(&written, "word/_rels/document.xml.rels").contains("Target=\"https://example.com/x\"")
    );
}

/// The relationship target a link to `href` is written with.
fn target(href: &str) -> String {
    let written = write(&doc(json!([node("paragraph", json!([linked("a", href)]))])));
    let relationships = part(&written, "word/_rels/document.xml.rels");
    let (_, rest) = relationships.split_once("/hyperlink\" Target=\"").unwrap();
    rest.split('"').next().unwrap().to_owned()
}

#[test]
fn a_link_address_is_written_as_a_uri_reference() {
    assert_eq!(
        target("https://example.com/a b|c\\d^e{f}g<h>i\"j`k"),
        "https://example.com/a%20b%7Cc/d%5Ee%7Bf%7Dg%3Ch%3Ei%22j%60k"
    );
    // An escape already there stays; a percent sign that starts none is escaped.
    assert_eq!(
        target("https://example.com/%41%2f?a=100%&b=%zz%4"),
        "https://example.com/%41%2f?a=100%25&amp;b=%25zz%254"
    );
    assert_eq!(
        target("https://example.com/\u{e9}\u{20ac}"),
        "https://example.com/%C3%A9%E2%82%AC"
    );
    assert_eq!(target("https://\u{fffe}"), "https://%20");
    let held = "https://u@[::1]:8/-._~!$'()*+,;=:@?q#f";
    assert_eq!(target(held), held);
}

#[test]
fn encoding_a_link_address_does_not_change_where_it_leads() {
    // A browser goes to good.example: there `\` ends the host as `/` does.
    assert_eq!(
        target("https://good.example\\@evil.example/"),
        "https://good.example/@evil.example/"
    );
    assert_eq!(target("HTTP://a\\b?c\\d"), "HTTP://a/b?c%5Cd");
    assert_eq!(target("https://a#b\\c"), "https://a#b%5Cc");
    assert_eq!(
        target("mailto:a\\b@example.com"),
        "mailto:a%5Cb@example.com"
    );
}

#[test]
fn brackets_and_hashes_stay_only_where_a_uri_may_hold_them() {
    assert_eq!(
        target("https://[u]@[::1]:8/[p]?q[0]=1#a#[b]"),
        "https://%5Bu%5D@[::1]:8/%5Bp%5D?q%5B0%5D=1#a%23%5Bb%5D"
    );
    assert_eq!(target("https://[name]/"), "https://%5Bname%5D/");
    assert_eq!(target("https://[::1]x/"), "https://%5B::1%5Dx/");
}

#[test]
fn a_javascript_link_is_text() {
    // The schema refuses it, so the document is one that never passed it.
    let written = write(&unchecked(json!([node(
        "paragraph",
        json!([linked("click", "java\tscript:alert(1)")])
    )])));
    assert_eq!(body_of(&written), p("click"));
    assert!(!part(&written, "word/_rels/document.xml.rels").contains("script"));
    assert_eq!(written.dropped, []);
}

#[test]
fn a_link_into_the_application_is_text_and_is_counted() {
    let written = write(&doc(json!([node(
        "paragraph",
        json!([
            linked("doc", "/docs/1"),
            // One link over two text nodes is one link.
            { "type": "text", "text": " more", "marks":
                [{ "type": "bold" }, { "type": "link", "attrs": { "href": "/docs/1" } }] },
            text(" or "),
            linked("part", "#part"),
        ])
    )])));
    assert_eq!(
        body_of(&written),
        "<w:p><w:r><w:t>doc</w:t></w:r>\
         <w:r><w:rPr><w:b/></w:rPr><w:t xml:space=\"preserve\"> more</w:t></w:r>\
         <w:r><w:t xml:space=\"preserve\"> or </w:t></w:r><w:r><w:t>part</w:t></w:r></w:p>"
    );
    assert!(!part(&written, "word/_rels/document.xml.rels").contains("External"));
    assert_eq!(
        written.dropped,
        [achilles_office::docx::Dropped {
            feature: "internalLinks",
            count: 2
        }]
    );
    assert_eq!(
        serde_json::to_value(&written.dropped).unwrap(),
        json!([{ "feature": "internalLinks", "count": 2 }])
    );
}
