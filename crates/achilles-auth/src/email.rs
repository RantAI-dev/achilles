//! Email address normalization and shape validation.

use unicode_normalization::UnicodeNormalization;

/// Normalizes an address for storage and lookup: trim, then NFKC, then lowercase.
///
/// This is the same order `user_emails.email_normalized` documents, so one address can never exist
/// in two spellings.
#[must_use]
pub fn normalize(raw: &str) -> String {
    raw.trim().nfkc().collect::<String>().to_lowercase()
}

/// The RFC 5321 limit on an address, in bytes after normalization.
pub const MAX_BYTES: usize = 254;

/// Whether a normalized address can be invited: exactly one `@`, non-empty local and domain parts,
/// no control or whitespace character, and at most [`MAX_BYTES`] bytes after normalization.
#[must_use]
pub fn is_valid(normalized: &str) -> bool {
    if normalized.len() > MAX_BYTES {
        return false;
    }
    // PostgreSQL rejects a NUL in text, and an address with a control or space character could
    // be stored but never typed at login.
    if normalized
        .chars()
        .any(|c| c.is_control() || c.is_whitespace())
    {
        return false;
    }
    match normalized.split_once('@') {
        Some((local, domain)) => !local.is_empty() && !domain.is_empty() && !domain.contains('@'),
        None => false,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn normalization_is_trim_then_nfkc_then_lowercase() {
        assert_eq!(normalize("  Ada@Example.COM "), "ada@example.com");
        assert_eq!(
            normalize("ＡＤＡ@ＥＸＡＭＰＬＥ.ＴＥＳＴ"),
            "ada@example.test"
        );
        // Full-width ＠ folds onto @, so NFKC must run before the shape check.
        assert!(is_valid(&normalize("Ａ＠ＥＸＡＭＰＬＥ.ＴＥＳＴ")));
        assert_eq!(normalize("\ta@b.test\n"), "a@b.test");
        assert_eq!(normalize("Ada@EXAMPLE.com"), "ada@example.com");
    }

    #[test]
    fn validity_needs_one_at_and_non_empty_parts() {
        for good in [
            "a@b",
            "ada@example.test",
            "ada.lovelace+1@mail.example.test",
        ] {
            assert!(is_valid(good), "{good:?} must be valid");
        }
        let too_long = format!("{}@b", "a".repeat(253)); // 255 bytes
        let bad = [
            "",
            "ada",
            "@example.test",
            "ada@",
            "ada@@example.test",
            "ada@exa@mple.test",
            "a\0b@x.test",
            "a\nb@x.test",
            "a b@x.test",
            too_long.as_str(),
        ];
        for case in bad {
            assert!(!is_valid(case), "{case:?} must be invalid");
        }
    }

    #[test]
    fn a_254_byte_address_is_still_valid() {
        let local = "a".repeat(249);
        let address = format!("{local}@b.cd"); // 254 bytes
        assert_eq!(address.len(), 254);
        assert!(is_valid(&address));
        let address = format!("{local}@b.cde"); // 255 bytes
        assert!(!is_valid(&address));
    }
}
