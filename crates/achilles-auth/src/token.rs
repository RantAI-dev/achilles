//! Opaque tokens for sessions, invites and password resets.
//!
//! A token is 32 bytes from `OsRng`, shown as 43 unpadded base64url characters. Only
//! `sha256(token)` is ever stored, so a database leak yields no usable credentials.

use argon2::password_hash::rand_core::{OsRng, RngCore};
use base64ct::{Base64UrlUnpadded, Encoding};
use sha2::{Digest, Sha256};

/// Random bytes behind one token.
pub const TOKEN_BYTES: usize = 32;

/// Base64url length of `TOKEN_BYTES` without padding.
pub const TOKEN_CHARS: usize = 43;

/// A fresh token: 32 random bytes, base64url, no padding.
#[must_use]
pub fn generate() -> String {
    let mut bytes = [0u8; TOKEN_BYTES];
    OsRng.fill_bytes(&mut bytes);
    Base64UrlUnpadded::encode_string(&bytes)
}

/// The bytes to store for `token`: `sha256(token)`.
#[must_use]
pub fn stored_hash(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

/// The raw bytes behind a well-formed token, or `None` for anything else.
///
/// Callers treat `None` as "no token", never as an error, so a malformed cookie value behaves like
/// a missing session.
#[must_use]
pub fn decode(token: &str) -> Option<[u8; TOKEN_BYTES]> {
    if token.len() != TOKEN_CHARS {
        // A cheap first gate: decode_vec would reject these anyway.
        return None;
    }
    let bytes = Base64UrlUnpadded::decode_vec(token).ok()?;
    let bytes: [u8; TOKEN_BYTES] = bytes.try_into().ok()?;
    Some(bytes)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_43_base64url_characters() {
        let token = generate();
        assert_eq!(token.len(), TOKEN_CHARS);
        assert!(
            token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
            "{token}"
        );
    }

    #[test]
    fn tokens_are_random() {
        assert_ne!(generate(), generate());
        assert_ne!(generate(), generate());
    }

    #[test]
    fn well_formed_tokens_decode() {
        let token = generate();
        let bytes = decode(&token).expect("a fresh token decodes");
        assert_eq!(bytes.len(), TOKEN_BYTES);
        assert_eq!(decode(&token), Some(bytes));
    }

    #[test]
    fn malformed_tokens_decode_to_none() {
        let wrong_alphabet = format!("{}+", "a".repeat(42)); // '+' is standard base64, not base64url
        let too_short = "a".repeat(42);
        let too_long = "a".repeat(44);
        let bad = [
            "",
            "not-a-token",
            "short",
            too_long.as_str(),
            wrong_alphabet.as_str(),
            too_short.as_str(),
        ];
        for case in bad {
            assert_eq!(decode(case), None, "{case:?} must not decode");
        }
    }

    #[test]
    fn stored_hash_is_sha256() {
        let token = generate();
        let hash = stored_hash(&token);
        assert_eq!(hash.len(), 32);
        assert_eq!(stored_hash(&token), hash, "stable");
        assert_ne!(stored_hash(&token), stored_hash(&generate()));
    }
}
