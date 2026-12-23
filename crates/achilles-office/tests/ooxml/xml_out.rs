use achilles_office::OfficeError;
use achilles_office::ooxml::xml_out::{XmlWriter, document};
use achilles_office::validate_xml;

fn text_of(body: impl FnOnce(&mut XmlWriter)) -> String {
    let bytes = document("r", &[], |writer| {
        body(writer);
        Ok(())
    })
    .unwrap();
    validate_xml(&bytes).unwrap();
    let text = String::from_utf8(bytes).unwrap();
    let (declaration, body) = text.split_once("\r\n").unwrap();
    assert_eq!(
        declaration,
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#
    );
    body.to_owned()
}

#[test]
fn elements_nest_and_close_by_construction() {
    let xml = text_of(|writer| {
        writer.element("a:p", &[("id", "1")], |writer| {
            writer.empty("a:br", &[]);
            writer.element("a:r", &[], |_| {});
        });
    });
    assert_eq!(xml, r#"<r><a:p id="1"><a:br/><a:r/></a:p></r>"#);
}

#[test]
fn an_error_from_a_body_reaches_the_caller() {
    let result = document("r", &[], |writer| {
        writer.element("a", &[], |_| Err::<(), _>(OfficeError::PayloadTooLarge))
    });
    assert_eq!(result, Err(OfficeError::PayloadTooLarge));
}

#[test]
fn markup_characters_are_escaped_in_text_and_attributes() {
    let xml = text_of(|writer| {
        writer.text_element("t", &[("v", "<a>&\"'\t\r\n")], "<a>&\"'\t\r\nx]]>");
    });
    // A literal CR would be read back as LF, and literal blanks in an attribute as spaces.
    assert_eq!(
        xml,
        "<r><t v=\"&lt;a&gt;&amp;&quot;'&#9;&#13;&#10;\">&lt;a&gt;&amp;\"'\t&#13;\nx]]&gt;</t></r>"
    );
}

#[test]
fn characters_xml_forbids_are_dropped() {
    let mut forbidden: Vec<char> = (0_u32..0x20)
        .filter(|code| !matches!(code, 0x09 | 0x0A | 0x0D))
        .filter_map(char::from_u32)
        .collect();
    forbidden.extend(['\u{FFFE}', '\u{FFFF}']);
    assert_eq!(forbidden.len(), 31);
    for ch in forbidden {
        let value = format!("a{ch}b");
        let xml = text_of(|writer| {
            writer.text_element("t", &[("v", &value)], &value);
        });
        assert_eq!(xml, r#"<r><t v="ab">ab</t></r>"#, "U+{:04X}", u32::from(ch));
    }
}

#[test]
fn text_with_outer_blanks_keeps_them() {
    for text in [" a", "a ", "\ta", "a\n", " "] {
        let xml = text_of(|writer| writer.text_element("t", &[], text));
        assert!(xml.starts_with(r#"<r><t xml:space="preserve">"#), "{xml}");
    }
    for text in ["a", "a b", ""] {
        let xml = text_of(|writer| writer.text_element("t", &[], text));
        assert!(!xml.contains("xml:space"), "{xml}");
    }
    // Blanks that only look outer because a dropped character hid them.
    let xml = text_of(|writer| writer.text_element("t", &[], "\u{1} a"));
    assert_eq!(xml, r#"<r><t xml:space="preserve"> a</t></r>"#);
    // A caller's own xml:space is not written a second time.
    let xml = text_of(|writer| writer.text_element("t", &[("xml:space", "preserve")], " a "));
    assert_eq!(xml, r#"<r><t xml:space="preserve"> a </t></r>"#);
}

#[test]
fn emoji_and_other_planes_pass_through() {
    let xml = text_of(|writer| writer.text_element("t", &[("v", "👩‍💻")], "😀 é 中"));
    assert_eq!(xml, "<r><t v=\"👩‍💻\">😀 é 中</t></r>");
}
