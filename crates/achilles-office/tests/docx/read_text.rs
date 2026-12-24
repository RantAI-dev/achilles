//! Styles, marks, links, fields and what else a paragraph of another editor holds.

use serde_json::json;

use super::read_support::*;
use super::*;

/// Style ids as a localised Word writes them; the built-in names stay English.
const STYLES: &str = "\
    <w:style w:type=\"paragraph\" w:default=\"1\" w:styleId=\"Standar\"><w:name w:val=\"Normal\"/></w:style>\
    <w:style w:type=\"paragraph\" w:styleId=\"Judul1\"><w:name w:val=\"heading 1\"/>\
    <w:rPr><w:b/></w:rPr></w:style>\
    <w:style w:type=\"paragraph\" w:styleId=\"Judul8\"><w:name w:val=\"Heading 8\"/></w:style>\
    <w:style w:type=\"paragraph\" w:styleId=\"Judul\"><w:name w:val=\"Title\"/></w:style>\
    <w:style w:type=\"paragraph\" w:styleId=\"Bab\"><w:name w:val=\"Chapter\"/>\
    <w:pPr><w:outlineLvl w:val=\"2\"/></w:pPr></w:style>\
    <w:style w:type=\"paragraph\" w:styleId=\"SubBab\"><w:name w:val=\"Part\"/><w:basedOn w:val=\"Bab\"/></w:style>\
    <w:style w:type=\"paragraph\" w:styleId=\"Kutipan\"><w:name w:val=\"Intense Quote\"/>\
    <w:pPr><w:ind w:left=\"864\"/></w:pPr><w:rPr><w:i/></w:rPr></w:style>\
    <w:style w:type=\"paragraph\" w:styleId=\"Pre\"><w:name w:val=\"HTML Preformatted\"/></w:style>\
    <w:style w:type=\"paragraph\" w:styleId=\"Kode\"><w:name w:val=\"Source Code\"/></w:style>\
    <w:style w:type=\"character\" w:styleId=\"Kuat\"><w:name w:val=\"Strong\"/>\
    <w:rPr><w:b/><w:i/></w:rPr></w:style>\
    <w:style w:type=\"paragraph\" w:styleId=\"Tebal\"><w:name w:val=\"Bold text\"/>\
    <w:rPr><w:b/><w:u w:val=\"single\"/></w:rPr></w:style>\
    <w:style w:type=\"paragraph\" w:styleId=\"Turunan\"><w:name w:val=\"Child\"/>\
    <w:basedOn w:val=\"Tebal\"/><w:rPr><w:i/></w:rPr></w:style>\
    <w:style w:type=\"character\" w:styleId=\"KodeHtml\"><w:name w:val=\"HTML Code\"/></w:style>";

fn heading(level: u32, content: &str) -> serde_json::Value {
    json!({ "type": "heading", "attrs": { "level": level }, "content": [text(content)] })
}

#[test]
fn headings_are_told_by_the_built_in_name_or_the_outline_level() {
    let body = [
        styled("Judul1", "one"),
        styled("Judul8", "eight"),
        styled("Judul", "title"),
        styled("Bab", "chapter"),
        styled("SubBab", "part"),
        wp("<w:outlineLvl w:val=\"4\"/>", &run("", "direct")),
        wp("<w:outlineLvl w:val=\"9\"/>", &run("", "body text")),
    ]
    .concat();
    assert_eq!(
        whole(&Word::new(&body).styles(STYLES)),
        json!([
            heading(1, "one"),
            heading(6, "eight"),
            heading(1, "title"),
            heading(3, "chapter"),
            heading(3, "part"),
            heading(5, "direct"),
            jp("body text"),
        ])
    );
}

#[test]
fn a_style_that_is_not_defined_is_known_by_its_id() {
    let body = [styled("Heading2", "two"), styled("Quote", "said")].concat();
    assert_eq!(
        whole(&Word::new(&body)),
        json!([heading(2, "two"), node("blockquote", json!([jp("said")]))])
    );
}

#[test]
fn quote_and_code_styles_join_their_neighbours_and_give_no_marks() {
    let body = [
        styled("Kutipan", "first"),
        styled("Kutipan", "second"),
        styled("Pre", "line 1"),
        styled("Kode", "line 2"),
        wp("<w:pStyle w:val=\"BlockSeparator\"/>", ""),
        styled("Kode", "another block"),
    ]
    .concat();
    assert_eq!(
        whole(&Word::new(&body).styles(STYLES)),
        json!([
            node("blockquote", json!([jp("first"), jp("second")])),
            node("codeBlock", json!([text("line 1\nline 2")])),
            node("codeBlock", json!([text("another block")])),
        ])
    );
}

#[test]
fn bold_italic_and_strike_toggle_between_styles_and_the_run_has_the_last_word() {
    let body = [
        // Paragraph style and character style both bold cancel; italic of the latter stays.
        wp(
            "<w:pStyle w:val=\"Tebal\"/>",
            &run("<w:rStyle w:val=\"Kuat\"/>", "a"),
        ),
        wp("<w:pStyle w:val=\"Turunan\"/>", &run("", "b")),
        wp(
            "<w:pStyle w:val=\"Tebal\"/>",
            &run("<w:b w:val=\"0\"/><w:u w:val=\"none\"/>", "c"),
        ),
        wp("", &run("<w:dstrike/><w:rStyle w:val=\"KodeHtml\"/>", "d")),
        wp("", &run("<w:dstrike/><w:i w:val=\"false\"/>", "e")),
    ]
    .concat();
    let one = |content: &str, marks: &[&str]| node("paragraph", json!([marked(content, marks)]));
    assert_eq!(
        whole(&Word::new(&body).styles(STYLES)),
        json!([
            one("a", &["italic", "underline"]),
            one("b", &["bold", "italic", "underline"]),
            jp("c"),
            one("d", &["code"]),
            one("e", &["strike"]),
        ])
    );
}

#[test]
fn a_bold_default_stays_unless_the_run_says_otherwise() {
    let styles = "<w:docDefaults><w:rPrDefault><w:rPr><w:b/></w:rPr></w:rPrDefault></w:docDefaults>\
        <w:style w:type=\"character\" w:styleId=\"Kuat\"><w:name w:val=\"Strong\"/>\
        <w:rPr><w:b/></w:rPr></w:style>";
    let body = [
        wp("", &run("<w:rStyle w:val=\"Kuat\"/>", "a")),
        wp("", &run("<w:b w:val=\"off\"/>", "b")),
    ]
    .concat();
    assert_eq!(
        whole(&Word::new(&body).styles(styles)),
        json!([node("paragraph", json!([marked("a", &["bold"])])), jp("b")])
    );
}

#[test]
fn a_style_cycle_ends() {
    let styles = "<w:style w:type=\"paragraph\" w:styleId=\"A\"><w:name w:val=\"A\"/>\
        <w:basedOn w:val=\"B\"/></w:style>\
        <w:style w:type=\"paragraph\" w:styleId=\"B\"><w:name w:val=\"B\"/>\
        <w:basedOn w:val=\"A\"/><w:rPr><w:i/></w:rPr></w:style>";
    assert_eq!(
        whole(&Word::new(&styled("A", "x")).styles(styles)),
        json!([node("paragraph", json!([marked("x", &["italic"])]))])
    );
}

#[test]
fn blanks_count_only_where_they_are_preserved() {
    let body = "<w:p><w:r><w:t>  trimmed\n </w:t><w:t xml:space=\"preserve\"> kept </w:t>\
        <w:noBreakHyphen/><w:softHyphen/><w:sym w:font=\"Arial\" w:char=\"00A9\"/>\
        <w:cr/><w:br w:type=\"textWrapping\"/><w:lastRenderedPageBreak/></w:r></w:p>";
    assert_eq!(
        whole(&Word::new(body)),
        json!([node(
            "paragraph",
            json!([
                text("trimmed kept \u{2011}\u{a9}"),
                { "type": "hardBreak" },
                { "type": "hardBreak" },
            ])
        )])
    );
}

fn link(content: &str, href: &str) -> serde_json::Value {
    linked(content, href)
}

#[test]
fn hyperlinks_and_link_fields_keep_an_absolute_address() {
    let field = |instruction: &str, content: &str| {
        format!(
            "<w:r><w:fldChar w:fldCharType=\"begin\"/></w:r>\
             <w:r><w:instrText xml:space=\"preserve\">{instruction}</w:instrText></w:r>\
             <w:r><w:fldChar w:fldCharType=\"separate\"/></w:r>{}\
             <w:r><w:fldChar w:fldCharType=\"end\"/></w:r>",
            run("", content)
        )
    };
    let body = [
        wp(
            "",
            &format!(
                "<w:hyperlink r:id=\"one\" w:tooltip=\"tip\">{}</w:hyperlink>",
                run("", "a")
            ),
        ),
        wp(
            "",
            &format!(
                "<w:hyperlink r:id=\"one\" w:anchor=\"part\">{}</w:hyperlink>",
                run("", "b")
            ),
        ),
        wp(
            "",
            &field(
                " HYPERLINK \"https://example.com/f\" \\o \"a \\\"b\\\"\" \\t _blank",
                "c",
            ),
        ),
        wp(
            "",
            &format!(
                "<w:fldSimple w:instr=\"HYPERLINK mailto:dina@example.com\">{}</w:fldSimple>",
                run("", "d")
            ),
        ),
        // Any other field keeps what it showed last.
        wp("", &field(" DATE ", "1 July")),
    ]
    .concat();
    let word = Word::new(&body).outside("one", " https://example.com/a\t ");
    let titled = |content: &str, href: &str, title: &str| {
        json!({ "type": "text", "text": content,
            "marks": [{ "type": "link", "attrs": { "href": href, "title": title } }] })
    };
    let para = |content: serde_json::Value| node("paragraph", json!([content]));
    assert_eq!(
        whole(&word),
        json!([
            para(titled("a", "https://example.com/a", "tip")),
            para(link("b", "https://example.com/a#part")),
            para(titled("c", "https://example.com/f", "a \"b\"")),
            para(link("d", "mailto:dina@example.com")),
            jp("1 July"),
        ])
    );
}

#[test]
fn a_field_across_paragraphs_links_them_all_and_an_unclosed_one_keeps_its_text() {
    let begin = "<w:r><w:fldChar w:fldCharType=\"begin\"/></w:r>\
        <w:r><w:instrText>HYPERLINK \"https://example.com/\"</w:instrText></w:r>\
        <w:r><w:fldChar w:fldCharType=\"separate\"/></w:r>";
    let end = "<w:r><w:fldChar w:fldCharType=\"end\"/></w:r>";
    let closed = [
        wp("", &format!("{begin}{}", run("", "a"))),
        wp("", &format!("{}{end}{}", run("", "b"), run("", "c"))),
    ]
    .concat();
    let marked = |content: &str| link(content, "https://example.com/");
    assert_eq!(
        whole(&Word::new(&closed)),
        json!([
            node("paragraph", json!([marked("a")])),
            node("paragraph", json!([marked("b"), text("c")])),
        ])
    );

    let contents = "<w:r><w:fldChar w:fldCharType=\"begin\"/></w:r>\
        <w:r><w:instrText> TOC \\o </w:instrText></w:r>";
    let unclosed = [
        wp("", &format!("{contents}{}", run("", "shown"))),
        line("still shown"),
        wp(
            "",
            &format!(
                "<w:r><w:fldChar w:fldCharType=\"separate\"/></w:r>{}",
                run("", "x")
            ),
        ),
    ]
    .concat();
    assert_eq!(
        whole(&Word::new(&unclosed)),
        json!([jp("shown"), jp("still shown"), jp("x")])
    );
}

#[test]
fn a_table_of_contents_is_left_out_whole() {
    let toc = [
        wp(
            "",
            &format!(
                "<w:r><w:fldChar w:fldCharType=\"begin\"/></w:r>\
                 <w:r><w:instrText> TOC \\o \"1-3\" </w:instrText></w:r>\
                 <w:r><w:fldChar w:fldCharType=\"separate\"/></w:r>\
                 <w:r><w:fldChar w:fldCharType=\"begin\"/></w:r>\
                 <w:r><w:instrText> HYPERLINK \\l \"a\" </w:instrText></w:r>\
                 <w:r><w:fldChar w:fldCharType=\"separate\"/></w:r>{}\
                 <w:r><w:fldChar w:fldCharType=\"end\"/></w:r>",
                run("", "Chapter 1 ..... 3")
            ),
        ),
        line("Chapter 2 ..... 5"),
        wp("", "<w:r><w:fldChar w:fldCharType=\"end\"/></w:r>"),
    ]
    .concat();
    let boxed = format!(
        "<w:sdt><w:sdtPr><w:docPartObj><w:docPartGallery w:val=\"Table of Contents\"/>\
         </w:docPartObj></w:sdtPr><w:sdtContent>{}</w:sdtContent></w:sdt>",
        line("Contents")
    );
    let body = [line("before"), toc, boxed, line("after")].concat();
    let imported = read(&Word::new(&body));
    assert_eq!(slim(&imported.doc), json!([jp("before"), jp("after")]));
    assert_eq!(imported.dropped, left_out(&[("tableOfContents", 2)]));
}

#[test]
fn wrappers_are_unwrapped_and_one_branch_of_alternate_content_is_read() {
    let wrapped = format!(
        "<w:customXml><w:p><w:smartTag>{}</w:smartTag><w:sdt><w:sdtContent>{}</w:sdtContent></w:sdt>\
         <w:dir>{}</w:dir><w:unheardOf>{}</w:unheardOf></w:p></w:customXml>",
        run("", "a"),
        run("", "b"),
        run("", "c"),
        run("", "d"),
    );
    let branches = format!(
        "<w:p><mc:AlternateContent><mc:Choice Requires=\"odd\">{}</mc:Choice>\
         <mc:Fallback>{}</mc:Fallback></mc:AlternateContent></w:p>",
        run("", "new"),
        run("", "old"),
    );
    // An element of a namespace this reader does not know is passed over, with all in it.
    let ignorable = format!(
        "<w:p><odd:aside>{}</odd:aside>{}</w:p><odd:block>{}</odd:block>",
        run("", "hidden in the extension"),
        run("", "seen"),
        line("not a paragraph of the body"),
    );
    let body = [wrapped, branches, ignorable].concat();
    assert_eq!(
        whole(&Word::new(&body)),
        json!([jp("abcd"), jp("old"), jp("seen")])
    );
}

#[test]
fn long_text_is_split_into_more_blocks_of_the_same_kind() {
    let long = "é".repeat(40_000);
    let body = [
        styled("Heading2", &long),
        styled("Code", &long),
        styled("Code", &long),
    ]
    .concat();
    let imported = read(&Word::new(&body));
    let kinds: Vec<(&str, usize)> = imported
        .doc
        .content
        .iter()
        .map(|block| {
            let text = block.content.iter().filter_map(|t| t.text.as_deref());
            (block.kind.as_str(), text.map(str::len).sum())
        })
        .collect();
    assert_eq!(
        kinds,
        [
            ("heading", 65_536),
            ("heading", 14_464),
            ("codeBlock", 65_536),
            // The rest of the first paragraph; the second does not fit beside it.
            ("codeBlock", 14_464),
            ("codeBlock", 65_536),
            ("codeBlock", 14_464),
        ]
    );
}
