//! The XML safety guard shared by every Office part.
//!
//! OOXML parts need no DTD. The guard rejects any `<!DOCTYPE` (which carries `<!ENTITY`
//! declarations, Billion Laughs and XXE payloads) and any entity reference beyond the five
//! predefined XML entities (`amp`, `lt`, `gt`, `quot`, `apos`) and numeric character
//! references — as [`OfficeError::UnsafeXml`] (`400 invalid_request`). Malformed XML that is
//! not an attack is [`OfficeError::Invalid`], also `400`.
//!
//! Encoding boundary first: UTF-16/UTF-32 BOMs are refused, an optional UTF-8 BOM is
//! stripped, the rest must be valid UTF-8, and an `encoding="..."` declaration other than
//! UTF-8 or US-ASCII is refused. The document must then hold exactly one root element.
//!
//! quick-xml never expands entities itself; references surface as `Event::GeneralRef`, and the
//! guard also scans text and attribute bytes for a reference the reader kept inline. Attribute
//! values are strict: every `&` must immediately start a predefined or numeric reference.
//! Attribute checks run with quick-xml's own duplicate check off (`with_checks(false)`, which
//! is quadratic), a per-element cap, and an `O(n)` hash set for duplicate names. The fast byte
//! scan for `<!DOCTYPE`/`<!ENTITY` runs before the event reader so a payload is refused even
//! before the reader reaches it.

use std::collections::HashSet;

use quick_xml::Reader;
use quick_xml::events::{BytesStart, Event};

use crate::error::OfficeError;

/// The most attributes one element may carry.
pub const MAX_ATTRIBUTES_PER_ELEMENT: usize = 256;

/// The most elements one inside another. A tree reader frees its tree by recursion.
const MAX_DEPTH: u32 = 256;

/// Validates one XML document against the rules above.
pub fn validate_xml(bytes: &[u8]) -> Result<(), OfficeError> {
    let text = decode_boundary(bytes)?;
    if contains_bytes(text.as_bytes(), b"<!DOCTYPE") || contains_bytes(text.as_bytes(), b"<!ENTITY")
    {
        return Err(OfficeError::UnsafeXml);
    }
    let mut reader = Reader::from_str(text);
    // No entity expansion exists to switch off (quick-xml surfaces references instead of
    // expanding them); pin the strict checks so a future default change cannot loosen them.
    reader.config_mut().allow_dangling_amp = false;
    reader.config_mut().allow_unmatched_ends = false;
    reader.config_mut().check_end_names = true;
    // quick-xml reports mismatched ends but not elements left open at EOF; depth catches those.
    let mut depth: u32 = 0;
    let mut seen_root = false;
    let mut seen_any_token = false;
    let mut seen_decl = false;
    loop {
        let event = match reader.read_event() {
            Ok(event) => event,
            Err(_) => return Err(OfficeError::Invalid),
        };
        if let Event::Decl(decl) = &event {
            // The XML declaration is only legal as the very first token of the document.
            if seen_any_token || seen_decl {
                return Err(OfficeError::Invalid);
            }
            seen_decl = true;
            match decl.encoding() {
                Some(Ok(value)) => {
                    if !value.eq_ignore_ascii_case(b"UTF-8")
                        && !value.eq_ignore_ascii_case(b"US-ASCII")
                    {
                        return Err(OfficeError::Invalid);
                    }
                }
                Some(Err(_)) => return Err(OfficeError::Invalid),
                None => {}
            }
        }
        seen_any_token = true;
        match event {
            Event::Eof => {
                return match (depth, seen_root) {
                    (0, true) => Ok(()),
                    _ => Err(OfficeError::Invalid),
                };
            }
            Event::Start(start) => {
                if depth == 0 {
                    if seen_root {
                        return Err(OfficeError::Invalid);
                    }
                    seen_root = true;
                }
                depth = depth.saturating_add(1);
                check_depth(depth)?;
                check_attributes(&start)?;
            }
            Event::Empty(start) => {
                check_depth(depth.saturating_add(1))?;
                if depth == 0 {
                    if seen_root {
                        return Err(OfficeError::Invalid);
                    }
                    seen_root = true;
                }
                check_attributes(&start)?;
            }
            Event::End(_) => depth = depth.saturating_sub(1),
            Event::DocType(_) => return Err(OfficeError::UnsafeXml),
            Event::GeneralRef(reference) => {
                if !is_predefined_or_numeric(&reference) {
                    return Err(OfficeError::UnsafeXml);
                }
                if depth == 0 {
                    return Err(OfficeError::Invalid);
                }
            }
            Event::Text(text) => {
                if depth == 0
                    && !text
                        .iter()
                        .all(|byte| matches!(byte, b' ' | b'\t' | b'\r' | b'\n'))
                {
                    return Err(OfficeError::Invalid);
                }
                if contains_unsafe_entity(&text) {
                    return Err(OfficeError::UnsafeXml);
                }
            }
            Event::CData(_) if depth == 0 => return Err(OfficeError::Invalid),
            Event::CData(_) => {}
            _ => {}
        }
    }
}

fn check_depth(depth: u32) -> Result<(), OfficeError> {
    if depth > MAX_DEPTH {
        return Err(OfficeError::Invalid);
    }
    Ok(())
}

/// The encoding boundary: refuse UTF-16/UTF-32 BOMs, strip an optional UTF-8 BOM, require
/// valid UTF-8, and refuse any declared encoding other than UTF-8 or US-ASCII.
fn decode_boundary(bytes: &[u8]) -> Result<&str, OfficeError> {
    for bom in [
        &[0x00, 0x00, 0xFE, 0xFF][..],
        &[0xFF, 0xFE, 0x00, 0x00][..],
        &[0xFF, 0xFE][..],
        &[0xFE, 0xFF][..],
    ] {
        if bytes.starts_with(bom) {
            return Err(OfficeError::Invalid);
        }
    }
    let rest = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    let text = std::str::from_utf8(rest).map_err(|_| OfficeError::Invalid)?;
    check_declared_encoding(text)?;
    Ok(text)
}

/// Inspects a leading `<?xml ...?>` declaration: only UTF-8 and US-ASCII encodings pass.
fn check_declared_encoding(text: &str) -> Result<(), OfficeError> {
    let Some(declaration) = text.strip_prefix("<?xml") else {
        return Ok(());
    };
    let Some(end) = declaration.find("?>") else {
        return Err(OfficeError::Invalid);
    };
    let declaration = declaration.get(..end).unwrap_or(declaration);
    let Some(at) = declaration.find("encoding") else {
        return Ok(());
    };
    let after_name = declaration.get(at + "encoding".len()..).unwrap_or("");
    let after_name = after_name.trim_start();
    let Some(after_equals) = after_name.strip_prefix('=') else {
        return Err(OfficeError::Invalid);
    };
    let after_equals = after_equals.trim_start();
    let quote = after_equals.chars().next().ok_or(OfficeError::Invalid)?;
    if quote != '"' && quote != '\'' {
        return Err(OfficeError::Invalid);
    }
    let value_start = after_equals.get(quote.len_utf8()..).unwrap_or("");
    let Some(value_end) = value_start.find(quote) else {
        return Err(OfficeError::Invalid);
    };
    let encoding = value_start.get(..value_end).unwrap_or("");
    if encoding.eq_ignore_ascii_case("utf-8") || encoding.eq_ignore_ascii_case("us-ascii") {
        Ok(())
    } else {
        Err(OfficeError::Invalid)
    }
}

/// One element's attributes in linear time: cap the count, refuse duplicate names, and apply
/// the strict attribute entity scan to every value.
fn check_attributes(start: &BytesStart<'_>) -> Result<(), OfficeError> {
    let mut attributes = start.attributes();
    attributes.with_checks(false);
    let mut seen: HashSet<&[u8]> = HashSet::new();
    let mut count: usize = 0;
    for attribute in &mut attributes {
        let attribute = attribute.map_err(|_| OfficeError::Invalid)?;
        count += 1;
        if count > MAX_ATTRIBUTES_PER_ELEMENT {
            return Err(OfficeError::Invalid);
        }
        let key: &[u8] = attribute.key.into_inner();
        if !seen.insert(key) {
            return Err(OfficeError::Invalid);
        }
        if attribute_has_unsafe_entity(&attribute.value) {
            return Err(OfficeError::UnsafeXml);
        }
    }
    Ok(())
}

/// Whether `reference` (the bytes between `&` and `;`) is a predefined entity or a numeric
/// character reference.
fn is_predefined_or_numeric(reference: &[u8]) -> bool {
    matches!(reference, b"amp" | b"lt" | b"gt" | b"quot" | b"apos")
        || is_valid_numeric_char_ref(reference)
}

/// Whether `reference` (the bytes between `&` and `;`) is a numeric character reference to
/// a valid XML 1.0 `Char`: `#` + decimal digits, or strictly lowercase `#x` + hex digits,
/// parsing to a `u32` inside the XML 1.0 character ranges. `&#0;`, `&#xD800;`, `&#X41;`
/// and overflows are not references a safe document may carry.
fn is_valid_numeric_char_ref(reference: &[u8]) -> bool {
    let (radix, digits) = match reference.strip_prefix(b"#x") {
        Some(hex) => (16, hex),
        None => match reference.strip_prefix(b"#") {
            Some(decimal) => (10, decimal),
            None => return false,
        },
    };
    if digits.is_empty() {
        return false;
    }
    let valid_digits = if radix == 16 {
        digits.iter().all(|byte| byte.is_ascii_hexdigit())
    } else {
        digits.iter().all(|byte| byte.is_ascii_digit())
    };
    if !valid_digits {
        return false;
    }
    let Ok(text) = std::str::from_utf8(digits) else {
        return false;
    };
    let Ok(code_point) = u32::from_str_radix(text, radix) else {
        return false;
    };
    char::from_u32(code_point).is_some_and(is_xml_char)
}

/// The `Char` production of XML 1.0: what a document may hold, written or referenced.
pub(crate) fn is_xml_char(ch: char) -> bool {
    matches!(
        ch,
        '\t' | '\n' | '\r' | '\u{20}'..='\u{D7FF}' | '\u{E000}'..='\u{FFFD}' | '\u{10000}'..
    )
}

/// The strict attribute scan: every `&` must immediately start a predefined entity
/// (`&amp;` and friends) or a well-formed numeric reference (`&#123;`, `&#x1F;`). A bare
/// ampersand or any other name is unsafe, so `<foo a="fish & chips &xxe;"/>` is refused
/// instead of slipping the lenient text scan past the first `&`.
fn attribute_has_unsafe_entity(bytes: &[u8]) -> bool {
    let mut rest = bytes;
    while let Some((_, after_amp)) = split_at_first(rest, b'&') {
        match valid_reference_at(after_amp) {
            Some(consumed) => {
                rest = after_amp.get(consumed..).unwrap_or(&[]);
            }
            None => return true,
        }
    }
    false
}

/// If `after_amp` (the bytes right after `&`) starts a predefined or numeric reference,
/// returns the length through its `;`.
fn valid_reference_at(after_amp: &[u8]) -> Option<usize> {
    for entity in [
        b"amp;".as_slice(),
        b"lt;".as_slice(),
        b"gt;".as_slice(),
        b"quot;".as_slice(),
        b"apos;".as_slice(),
    ] {
        if after_amp.starts_with(entity) {
            return Some(entity.len());
        }
    }
    if !after_amp.starts_with(b"#") {
        return None;
    }
    let end = after_amp.iter().position(|byte| *byte == b';')?;
    let reference = after_amp.get(..end)?;
    if is_valid_numeric_char_ref(reference) {
        Some(end + 1)
    } else {
        None
    }
}

/// Whether escaped text carries a non-predefined `&name;` reference. Text references surface
/// as `GeneralRef` events, so this only catches a reference the reader kept inline.
fn contains_unsafe_entity(bytes: &[u8]) -> bool {
    let mut rest = bytes;
    while let Some((_, after_amp)) = split_at_first(rest, b'&') {
        match after_amp.iter().position(|&byte| byte == b';') {
            Some(end) => {
                let name = after_amp.get(..end).unwrap_or(&[]);
                if !name.is_empty()
                    && name
                        .iter()
                        .all(|byte| !byte.is_ascii_whitespace() && *byte != b'<')
                    && !is_predefined_or_numeric(name)
                {
                    return true;
                }
                rest = after_amp.get(end + 1..).unwrap_or(&[]);
            }
            None => return false,
        }
    }
    false
}

fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len().max(1))
        .any(|window| window == needle)
}

fn split_at_first(bytes: &[u8], separator: u8) -> Option<(&[u8], &[u8])> {
    let position = bytes.iter().position(|&byte| byte == separator)?;
    let (before, with_separator) = bytes.split_at(position);
    let (_, after) = with_separator.split_at(1);
    Some((before, after))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn predefined_and_numeric_references_are_allowed() {
        let xml =
            b"<w:p><w:t>a &amp; b &lt;x&gt; &quot;q&quot; &apos;a&apos; &#233; &#xE9;</w:t></w:p>";
        assert!(validate_xml(xml).is_ok());
        let attributed = b"<w:p w:rsidR=\"1 &amp; 2\">text</w:p>";
        assert!(validate_xml(attributed).is_ok());
    }

    #[test]
    fn doctype_and_unknown_entities_are_refused_as_unsafe() {
        for xml in [
            &b"<!DOCTYPE greeting [<!ENTITY x \"y\">]><greeting>&x;</greeting>"[..],
            b"<!DOCTYPE greeting><greeting/>",
            b"<greeting>&undefined;</greeting>",
            b"<greeting a=\"&xxe;\"/>",
        ] {
            assert_eq!(
                validate_xml(xml),
                Err(OfficeError::UnsafeXml),
                "{}",
                String::from_utf8_lossy(xml)
            );
        }
    }

    #[test]
    fn attribute_bare_ampersand_before_an_entity_is_refused() {
        assert_eq!(
            validate_xml(b"<foo a=\"fish & chips &xxe;\"/>"),
            Err(OfficeError::UnsafeXml)
        );
        assert_eq!(
            validate_xml(b"<foo a=\"fish & chips\"/>"),
            Err(OfficeError::UnsafeXml)
        );
        assert!(attribute_has_unsafe_entity(b"a & b"));
        assert!(attribute_has_unsafe_entity(b"&#xZZ;"));
        assert!(!attribute_has_unsafe_entity(b"&amp; &#233; &#x41;"));
    }

    #[test]
    fn malformed_xml_is_invalid_not_unsafe() {
        assert_eq!(validate_xml(b"<a><b></a>"), Err(OfficeError::Invalid));
        assert_eq!(validate_xml(b"<a>"), Err(OfficeError::Invalid));
    }

    #[test]
    fn exactly_one_root_element_is_required() {
        assert_eq!(validate_xml(b""), Err(OfficeError::Invalid));
        assert_eq!(validate_xml(b"plain text"), Err(OfficeError::Invalid));
        assert_eq!(validate_xml(b"<a/><b/>"), Err(OfficeError::Invalid));
        assert_eq!(validate_xml(b"&amp;<a/>"), Err(OfficeError::Invalid));
        assert_eq!(validate_xml(b"<a/>&#32;"), Err(OfficeError::Invalid));
        assert_eq!(validate_xml(b"<a>x</a><b>y</b>"), Err(OfficeError::Invalid));
        assert!(validate_xml(b"<?xml version=\"1.0\"?><!-- c --><a/>").is_ok());
        assert!(validate_xml(b"<a>text</a>").is_ok());
    }

    #[test]
    fn encoding_boundary_is_enforced() {
        // UTF-16 LE / BE and UTF-32 BOMs.
        assert_eq!(
            validate_xml(&[0xFF, 0xFE, b'<', 0x00, b'a', 0x00]),
            Err(OfficeError::Invalid)
        );
        assert_eq!(
            validate_xml(&[0xFE, 0xFF, 0x00, b'<', 0x00, b'a']),
            Err(OfficeError::Invalid)
        );
        assert_eq!(
            validate_xml(&[0x00, 0x00, 0xFE, 0xFF, 0x00, 0x00, 0x00, b'<']),
            Err(OfficeError::Invalid)
        );
        assert_eq!(
            validate_xml(&[0xFF, 0xFE, 0x00, 0x00, b'<', 0x00, 0x00, 0x00]),
            Err(OfficeError::Invalid)
        );
        // A UTF-8 BOM is stripped and the document parses.
        let mut bommed = vec![0xEF, 0xBB, 0xBF];
        bommed.extend_from_slice(b"<a/>");
        assert!(validate_xml(&bommed).is_ok());
        // Invalid UTF-8 bytes never reach the reader.
        assert_eq!(validate_xml(b"<a>\xFF\xFE</a>"), Err(OfficeError::Invalid));
        // Declared encodings: UTF-8 and US-ASCII pass, anything else is refused.
        assert!(validate_xml(b"<?xml version=\"1.0\" encoding=\"UTF-8\"?><a/>").is_ok());
        assert!(validate_xml(b"<?xml version=\"1.0\" encoding='US-ASCII'?><a/>").is_ok());
        assert_eq!(
            validate_xml(b"<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?><a/>"),
            Err(OfficeError::Invalid)
        );
        assert_eq!(
            validate_xml(b"<?xml version=\"1.0\" encoding=\"UTF-16\"?><a/>"),
            Err(OfficeError::Invalid)
        );
    }

    #[test]
    fn duplicate_and_excess_attributes_are_refused() {
        assert_eq!(
            validate_xml(b"<a x=\"1\" x=\"2\"/>"),
            Err(OfficeError::Invalid)
        );
        assert!(validate_xml(b"<a x=\"1\" y=\"2\"/>").is_ok());
        let mut many = String::from("<a");
        for index in 0..(MAX_ATTRIBUTES_PER_ELEMENT + 1) {
            many.push_str(&format!(" a{index}=\"v\""));
        }
        many.push_str("/>");
        assert_eq!(validate_xml(many.as_bytes()), Err(OfficeError::Invalid));
        let mut at_cap = String::from("<a");
        for index in 0..MAX_ATTRIBUTES_PER_ELEMENT {
            at_cap.push_str(&format!(" a{index}=\"v\""));
        }
        at_cap.push_str("/>");
        assert!(validate_xml(at_cap.as_bytes()).is_ok());
    }

    #[test]
    fn content_outside_the_root_is_whitespace_only() {
        assert_eq!(validate_xml(b"hello<a/>"), Err(OfficeError::Invalid));
        assert_eq!(validate_xml(b"<a/>trailing"), Err(OfficeError::Invalid));
        assert_eq!(
            validate_xml(b"<![CDATA[x]]><a/>"),
            Err(OfficeError::Invalid)
        );
        assert!(validate_xml(b"  <a><![CDATA[x]]></a>\n").is_ok());
        assert!(validate_xml(b"<a/>  \n").is_ok());
    }

    #[test]
    fn xml_declaration_must_be_the_first_token() {
        assert_eq!(
            validate_xml(b" <?xml version=\"1.0\"?><a/>"),
            Err(OfficeError::Invalid)
        );
        assert_eq!(
            validate_xml(b"<!-- c --><?xml version=\"1.0\"?><a/>"),
            Err(OfficeError::Invalid)
        );
        assert_eq!(
            validate_xml(b"<a/><?xml version=\"1.0\"?>"),
            Err(OfficeError::Invalid)
        );
        assert_eq!(
            validate_xml(b"<?xml version=\"1.0\"?><?xml version=\"1.0\"?><a/>"),
            Err(OfficeError::Invalid)
        );
        assert!(validate_xml(b"<?xml version=\"1.0\" encoding=\"UTF-8\"?><a/>").is_ok());
    }

    #[test]
    fn numeric_references_must_be_xml_chars_in_text_and_attributes() {
        for bad in [
            b"<a>&#0;</a>".as_slice(),
            b"<a>&#xD800;</a>".as_slice(),
            b"<a>&#x110000;</a>".as_slice(),
            b"<a>&#abc;</a>".as_slice(),
            b"<a>&#;</a>".as_slice(),
            b"<a>&#X41;</a>".as_slice(),
            b"<a>&#8;</a>".as_slice(),
            b"<a>&#xFFFE;</a>".as_slice(),
            b"<a>&#99999999999;</a>".as_slice(),
        ] {
            assert_eq!(
                validate_xml(bad),
                Err(OfficeError::UnsafeXml),
                "{}",
                String::from_utf8_lossy(bad)
            );
        }
        for bad_attr in [
            b"<a b=\"&#0;\"/>".as_slice(),
            b"<a b=\"&#xD800;\"/>".as_slice(),
            b"<a b=\"&#X41;\"/>".as_slice(),
            b"<a b=\"&#x110000;\"/>".as_slice(),
        ] {
            assert_eq!(
                validate_xml(bad_attr),
                Err(OfficeError::UnsafeXml),
                "{}",
                String::from_utf8_lossy(bad_attr)
            );
        }
        assert!(validate_xml(b"<a>&#9;&#x1F600;&#233;</a>").is_ok());
        assert!(validate_xml(b"<a b=\"&#x41;&#65;\"/>").is_ok());
        assert!(is_valid_numeric_char_ref(b"#x1F600"));
        assert!(!is_valid_numeric_char_ref(b"#X41"));
        assert!(!is_valid_numeric_char_ref(b"#0"));
        assert!(!is_valid_numeric_char_ref(b"#xD800"));
    }

    #[test]
    fn inline_entity_scan_finds_only_real_references() {
        assert!(contains_unsafe_entity(b"a &xxe; b"));
        assert!(!contains_unsafe_entity(b"a &amp; b"));
        assert!(!contains_unsafe_entity(b"a &#38; b"));
        assert!(!contains_unsafe_entity(b"fish & chips"));
        assert!(!contains_unsafe_entity(b"plain text"));
    }

    #[test]
    fn elements_nest_to_the_bound_and_no_deeper() {
        let nested = |n: usize, leaf: &str| "<a>".repeat(n) + leaf + &"</a>".repeat(n);
        for (xml, ok) in [
            (nested(256, ""), true),
            (nested(255, "<b/>"), true),
            (nested(257, ""), false),
            (nested(256, "<b/>"), false),
        ] {
            assert_eq!(validate_xml(xml.as_bytes()).is_ok(), ok, "{}", xml.len());
        }
    }
}
