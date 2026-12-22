//! The XML safety guard shared by every Office part.
//!
//! OOXML parts need no DTD. The guard rejects any `<!DOCTYPE` (which carries `<!ENTITY`
//! declarations, Billion Laughs and XXE payloads) and any entity reference beyond the five
//! predefined XML entities (`amp`, `lt`, `gt`, `quot`, `apos`) and numeric character
//! references — as [`OfficeError::UnsafeXml`] (`400 invalid_request`). Malformed XML that is
//! not an attack is [`OfficeError::Invalid`], also `400`.
//!
//! quick-xml never expands entities itself; references surface as `Event::GeneralRef`, and the
//! guard also scans text and attribute bytes for a reference the reader kept inline. The fast
//! byte scan for `<!DOCTYPE`/`<!ENTITY` runs first so a payload is refused even before the
//! event reader reaches it.

use quick_xml::Reader;
use quick_xml::events::Event;

use crate::error::OfficeError;

/// Validates one XML document against the DTD/entity rules above.
pub fn validate_xml(bytes: &[u8]) -> Result<(), OfficeError> {
    if contains_bytes(bytes, b"<!DOCTYPE") || contains_bytes(bytes, b"<!ENTITY") {
        return Err(OfficeError::UnsafeXml);
    }
    let mut reader = Reader::from_reader(bytes);
    // No entity expansion exists to switch off (quick-xml surfaces references instead of
    // expanding them); pin the strict checks so a future default change cannot loosen them.
    reader.config_mut().allow_dangling_amp = false;
    reader.config_mut().allow_unmatched_ends = false;
    reader.config_mut().check_end_names = true;
    // quick-xml reports mismatched ends but not elements left open at EOF; depth catches those.
    let mut depth: u32 = 0;
    loop {
        match reader.read_event() {
            Ok(Event::Eof) => {
                return if depth == 0 {
                    Ok(())
                } else {
                    Err(OfficeError::Invalid)
                };
            }
            Ok(Event::Start(start)) => {
                depth = depth.saturating_add(1);
                for attribute in start.attributes() {
                    let attribute = attribute.map_err(|_| OfficeError::Invalid)?;
                    if contains_unsafe_entity(&attribute.value) {
                        return Err(OfficeError::UnsafeXml);
                    }
                }
            }
            Ok(Event::End(_)) => depth = depth.saturating_sub(1),
            Ok(Event::DocType(_)) => return Err(OfficeError::UnsafeXml),
            Ok(Event::GeneralRef(reference)) => {
                if !is_predefined_or_numeric(&reference) {
                    return Err(OfficeError::UnsafeXml);
                }
            }
            Ok(Event::Text(text)) => {
                if contains_unsafe_entity(&text) {
                    return Err(OfficeError::UnsafeXml);
                }
            }
            Ok(Event::Empty(start)) => {
                for attribute in start.attributes() {
                    let attribute = attribute.map_err(|_| OfficeError::Invalid)?;
                    if contains_unsafe_entity(&attribute.value) {
                        return Err(OfficeError::UnsafeXml);
                    }
                }
            }
            Ok(_) => {}
            Err(_) => return Err(OfficeError::Invalid),
        }
    }
}

/// Whether `reference` (the bytes between `&` and `;`) is a predefined entity or a numeric
/// character reference.
fn is_predefined_or_numeric(reference: &[u8]) -> bool {
    matches!(reference, b"amp" | b"lt" | b"gt" | b"quot" | b"apos") || reference.starts_with(b"#")
}

/// Whether escaped text or an attribute value carries a non-predefined `&name;` reference.
fn contains_unsafe_entity(bytes: &[u8]) -> bool {
    let mut rest = bytes;
    while let Some((before, after_amp)) = split_at_first(rest, b'&') {
        let _ = before;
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
    fn malformed_xml_is_invalid_not_unsafe() {
        assert_eq!(validate_xml(b"<a><b></a>"), Err(OfficeError::Invalid));
        assert_eq!(validate_xml(b"<a>"), Err(OfficeError::Invalid));
    }

    #[test]
    fn inline_entity_scan_finds_only_real_references() {
        assert!(contains_unsafe_entity(b"a &xxe; b"));
        assert!(!contains_unsafe_entity(b"a &amp; b"));
        assert!(!contains_unsafe_entity(b"a &#38; b"));
        assert!(!contains_unsafe_entity(b"fish & chips"));
        assert!(!contains_unsafe_entity(b"plain text"));
    }
}
