//! WHATWG-aligned URL allowlist and blob-reference checks (plan Behaviour 7-8).

use crate::ViolationKind;

/// Maximum URL length in UTF-8 bytes.
pub const MAX_URL_BYTES: usize = 2048;

/// Strict lowercase-hyphenated UUID: `[0-9a-f]{8}-...-{12}` (36 chars).
pub fn is_lowercase_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 36 {
        return false;
    }
    b.iter().enumerate().all(|(i, c)| match i {
        8 | 13 | 18 | 23 => *c == b'-',
        _ => c.is_ascii_hexdigit() && !c.is_ascii_uppercase(),
    })
}

/// `format: "lang"` for code-block languages: ASCII `[A-Za-z0-9_+#.-]{1,32}`.
pub fn is_language_tag(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 32
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'+' | b'#' | b'.' | b'-'))
}

/// Parses `/v1/blobs/<lowercase-uuid>` and returns the UUID slice.
pub fn parse_blob_ref(src: &str) -> Option<&str> {
    let rest = src.strip_prefix("/v1/blobs/")?;
    if is_lowercase_uuid(rest) {
        Some(rest)
    } else {
        None
    }
}

fn is_c0_or_space(c: char) -> bool {
    (c as u32) <= 0x1F || c == ' '
}

/// Validates a link URL with the exact 8-step sequence from the plan.
pub fn validate_url(raw: &str) -> Result<(), ViolationKind> {
    // Step 1: byte-length cap on the raw input.
    if raw.len() > MAX_URL_BYTES {
        return Err(ViolationKind::UrlNotAllowed);
    }
    // Step 2: trim leading/trailing C0 controls and ASCII space.
    let trimmed = raw.trim_matches(is_c0_or_space);
    // Step 3: strip all internal tab / LF / CR.
    let cleaned: String = trimmed
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
        .collect();
    // Step 4: non-empty and no remaining C0 controls or DEL.
    if cleaned.is_empty()
        || cleaned
            .chars()
            .any(|c| (c as u32) <= 0x1F || (c as u32) == 0x7F)
    {
        return Err(ViolationKind::UrlNotAllowed);
    }
    let mut chars = cleaned.chars();
    match chars.next() {
        Some('#') => return Ok(()), // Step 5: fragment.
        Some('/') => {
            // Step 6: root-relative only when the second char is not `/` or `\`.
            return match chars.next() {
                Some('/') | Some('\\') => Err(ViolationKind::UrlNotAllowed),
                _ => Ok(()),
            };
        }
        Some('\\') => return Err(ViolationKind::UrlNotAllowed), // Step 7.
        _ => {}
    }
    // Step 8: scheme before the first `:`, `/`, `?`, or `#`.
    let bytes = cleaned.as_bytes();
    let mut scheme_end: Option<usize> = None;
    for (i, c) in cleaned.char_indices() {
        if matches!(c, ':' | '/' | '?' | '#') {
            if c == ':' {
                scheme_end = Some(i);
            }
            break;
        }
    }
    let Some(end) = scheme_end else {
        return Err(ViolationKind::UrlNotAllowed);
    };
    let Some(scheme) = cleaned.get(..end) else {
        return Err(ViolationKind::UrlNotAllowed);
    };
    let valid_scheme = {
        let mut it = scheme.chars();
        matches!(it.next(), Some(c) if c.is_ascii_alphabetic())
            && it.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
    };
    if !valid_scheme {
        return Err(ViolationKind::UrlNotAllowed);
    }
    let lower = scheme.to_ascii_lowercase();
    if !matches!(lower.as_str(), "http" | "https" | "mailto" | "tel") {
        return Err(ViolationKind::UrlNotAllowed);
    }
    let Some(rest) = cleaned.get(end + 1..) else {
        return Err(ViolationKind::UrlNotAllowed);
    };
    if rest.is_empty() {
        return Err(ViolationKind::UrlNotAllowed);
    }
    if lower == "http" || lower == "https" {
        let Some(after) = rest.strip_prefix("//") else {
            return Err(ViolationKind::UrlNotAllowed);
        };
        let _ = bytes;
        match after.chars().next() {
            None | Some('/') | Some('\\') => {
                return Err(ViolationKind::UrlNotAllowed);
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{is_language_tag, is_lowercase_uuid, parse_blob_ref, validate_url};

    #[test]
    fn url_steps_block_obfuscations() {
        assert!(validate_url("https://example.com/a").is_ok());
        assert!(validate_url("  https://example.com  ").is_ok());
        assert!(validate_url("/docs/1").is_ok());
        assert!(validate_url("#frag").is_ok());
        assert!(validate_url("mailto:a@b.c").is_ok());
        assert!(validate_url("//evil.com").is_err());
        assert!(validate_url("/\\evil.com").is_err());
        assert!(validate_url("/\t/evil.com").is_err());
        assert!(validate_url("\\\\evil.com").is_err());
        assert!(validate_url("JaVa\tScript:alert(1)").is_err());
        assert!(validate_url("example.com").is_err());
        assert!(validate_url("ftp://x.com").is_err());
        assert!(validate_url("data:text/html,x").is_err());
        assert!(validate_url("https://").is_err());
        assert!(validate_url("https:///path").is_err());
        assert!(validate_url("").is_err());
        assert!(validate_url("https://exa\u{7}mple.com").is_err());
    }

    #[test]
    fn blob_and_uuid_and_lang_formats() {
        let id = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
        assert_eq!(parse_blob_ref(&format!("/v1/blobs/{id}")), Some(id));
        assert_eq!(
            parse_blob_ref("/v1/blobs/0193B2C4-7A1E-7C3F-9D2A-5E8F1B6C4D90"),
            None
        );
        assert_eq!(parse_blob_ref(&format!("/v1/blobs/{id}?x=1")), None);
        assert!(is_lowercase_uuid(id));
        assert!(!is_lowercase_uuid("0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d9g"));
        assert!(is_language_tag("c++"));
        assert!(is_language_tag("objective-c"));
        assert!(!is_language_tag("bad/lang"));
        assert!(!is_language_tag(""));
    }
}
