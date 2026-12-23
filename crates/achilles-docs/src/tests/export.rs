//! The Markdown export: exact strings written by hand from the CommonMark rules (no parser, so no
//! blind spot shared with the codec), what is refused as too large, and the size bound.

use std::collections::HashMap;
use std::sync::Arc;

use achilles_doc_codec::{
    ImageExportMode, MarkdownExportOptions, PmNode, markdown_to_pm, pm_to_markdown_with_options,
};
use yrs::types::Attrs;
use yrs::{
    Any, Doc, Text, Transact, TransactionMut, Xml, XmlElementPrelim, XmlElementRef, XmlFragment,
    XmlTextPrelim, XmlTextRef,
};

use crate::ROOT;
use crate::export::{MarkdownError, document_markdown, output_bound};

fn element(txn: &mut TransactionMut<'_>, parent: &impl XmlFragment, tag: &str) -> XmlElementRef {
    parent.push_back(txn, XmlElementPrelim::empty(tag))
}

fn block(
    txn: &mut TransactionMut<'_>,
    parent: &impl XmlFragment,
    tag: &str,
    text: &str,
) -> XmlTextRef {
    let node = element(txn, parent, tag);
    node.push_back(txn, XmlTextPrelim::new(text))
}

fn link(txn: &mut TransactionMut<'_>, parent: &impl XmlFragment, text: &str, href: &str) {
    let run = block(txn, parent, "paragraph", "");
    let href = HashMap::from([("href".to_owned(), Any::from(href))]);
    run.insert_with_attributes(
        txn,
        0,
        text,
        Attrs::from([(Arc::from("link"), Any::from(href))]),
    );
}

/// A document built by `change`, as the merge of its stored updates would hand it over.
fn doc_of(change: impl FnOnce(&mut TransactionMut<'_>, &yrs::XmlFragmentRef)) -> Doc {
    let doc = achilles_crdt::new_document();
    let body = doc.get_or_insert_xml_fragment(ROOT);
    change(&mut doc.transact_mut(), &body);
    doc
}

#[test]
fn hostile_content_exports_as_these_exact_lines() {
    let doc = doc_of(|txn, body| {
        block(txn, body, "paragraph", "<script>alert(1)</script>");
        link(txn, body, "bad script link", "javascript:alert(1)");
        link(
            txn,
            body,
            "bad data link",
            "data:text/html;base64,PHNjcmlwdD4=",
        );
        let line = element(txn, body, "paragraph");
        line.push_back(txn, XmlTextPrelim::new("Owner: "));
        let mention = element(txn, &line, "mention");
        mention.insert_attribute(txn, "id", "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90");
        mention.insert_attribute(txn, "label", "<b>Sari</b>");
        block(txn, body, "codeBlock", "before\n```\nafter");
        let table = element(txn, body, "table");
        for (tag, cells) in [
            ("tableHeader", ["Item", "Note"]),
            ("tableCell", ["steel | concrete", "ok"]),
        ] {
            let row = element(txn, &table, "tableRow");
            for text in cells {
                let cell = element(txn, &row, tag);
                block(txn, &cell, "paragraph", text);
            }
        }
        let image = element(txn, body, "image");
        image.insert_attribute(txn, "src", "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d91");
        image.insert_attribute(txn, "alt", "site <plan>\nsecond line");
    });

    let expected = [
        r"\<script\>alert(1)\</script\>",
        "bad script link",
        "bad data link",
        r"Owner: @\<b\>Sari\</b\>",
        "````\nbefore\n```\nafter\n````",
        "| Item | Note |\n| --- | --- |\n| steel \\| concrete | ok |",
        r"site \<plan\> second line",
    ]
    .join("\n\n");
    assert_eq!(document_markdown(&doc).unwrap(), expected);
}

#[test]
fn control_characters_leave_as_spaces() {
    let doc = doc_of(|txn, body| {
        block(txn, body, "paragraph", "red \u{1b}[31m\u{9b}0m\u{7}end");
        block(txn, body, "paragraph", "\u{1b}");
        block(txn, body, "codeBlock", "\tone\u{1b}]0;x\u{0}\ntwo");
        let image = element(txn, body, "image");
        image.insert_attribute(txn, "src", "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d91");
        image.insert_attribute(txn, "alt", "site\u{1b}plan");
        let line = element(txn, body, "paragraph");
        let mention = element(txn, &line, "mention");
        mention.insert_attribute(txn, "id", "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90");
        mention.insert_attribute(txn, "label", "Sari\u{1b}W");
        let run = block(txn, body, "paragraph", "");
        let target = [("href", "https://example.com/a"), ("title", "the\u{7}plan")];
        let target = target.map(|(key, value)| (key.to_owned(), Any::from(value)));
        let mark = Attrs::from([(Arc::from("link"), Any::from(HashMap::from(target)))]);
        run.insert_with_attributes(txn, 0, "code", mark);
    });
    let markdown = document_markdown(&doc).unwrap();
    let left = |c: char| c.is_control() && c != '\n' && c != '\t';
    assert!(!markdown.contains(left), "{markdown:?}");
    assert!(markdown.starts_with(r"red  \[31m 0m end"), "{markdown:?}");
    assert!(
        markdown.contains("```\n\tone ]0;x \ntwo\n```"),
        "{markdown:?}"
    );
    let end = "site plan\n\n@Sari W\n\n[code](https://example.com/a \"the plan\")";
    assert!(markdown.ends_with(end), "{markdown:?}");
}

#[test]
fn an_empty_document_is_an_empty_file() {
    assert_eq!(document_markdown(&Doc::new()).unwrap(), "");
}

#[test]
fn a_document_that_would_be_cut_is_refused() {
    let long = doc_of(|txn, body| {
        block(txn, body, "paragraph", &"a".repeat(65_537));
    });
    let many = doc_of(|txn, body| {
        for _ in 0..20_001 {
            element(txn, body, "paragraph");
        }
    });
    let tall = doc_of(|txn, body| {
        let table = element(txn, body, "table");
        for _ in 0..501 {
            let row = element(txn, &table, "tableRow");
            let cell = element(txn, &row, "tableCell");
            element(txn, &cell, "paragraph");
        }
    });
    let wide = doc_of(|txn, body| {
        let table = element(txn, body, "table");
        let row = element(txn, &table, "tableRow");
        for _ in 0..51 {
            let cell = element(txn, &row, "tableCell");
            element(txn, &cell, "paragraph");
        }
    });
    for (name, doc) in [
        ("long", long),
        ("many", many),
        ("tall", tall),
        ("wide", wide),
    ] {
        assert!(
            matches!(document_markdown(&doc), Err(MarkdownError::TooLarge)),
            "{name}"
        );
    }
}

/// The bound and the real length of the export of `pm`.
fn measured(pm: &PmNode) -> (usize, usize) {
    let options = MarkdownExportOptions {
        image_mode: ImageExportMode::AltText,
    };
    let rendered = pm_to_markdown_with_options(pm, options).unwrap();
    (output_bound(pm), rendered.len())
}

#[test]
fn the_bound_is_never_below_the_real_length() {
    let sources = [
        "- a\n  - b\n    - c\n      - d\n\n        second paragraph of d\n- e",
        "999998. one\n999999. two\n1000000. three\n    1. nested\n    2. nested",
        "- [ ] open\n  - [x] done\n\n    more\n- [ ] next",
        "> a\n> > b\n> > > - c\n> > >\n> > >   ```rs\n> > >   let x = `y`;\n> > >   ```",
        "```\n\n\n\n```\n\n- x\n\n  ```\n  `````\n  a\n\n  b\n  ```",
        "| a | b | c |\n| :--- | :---: | ---: |\n| `x\\|y` | **bold** *it* ~~no~~ | [l](<https://example.com/a b> \"t\") |\n| <i> | ![alt](/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90) | |",
        "# # # title #\n\n###### six\n\n---\n\n1\\. not a list\\\n\\- nor this\\\n\\# nor this",
        "!@$%^&*()_+{}|:<>?~`[]\\;',./ &amp; *_**nested** marks_* `` `tick` ``",
    ];
    for source in sources {
        let pm = markdown_to_pm(source).unwrap();
        let (bound, real) = measured(&pm);
        assert!(bound >= real, "{bound} < {real}: {source}");
    }
}
