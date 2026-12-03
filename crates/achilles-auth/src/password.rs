//! argon2id password hashing and the password policy for new passwords.

use argon2::Argon2;
use argon2::password_hash::rand_core::OsRng;
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use tokio::task::spawn_blocking;

use achilles_core::error::FieldError;

/// Smallest accepted new password, in Unicode scalar values.
pub const MIN_PASSWORD_CHARS: usize = 12;

/// Largest accepted new password, in Unicode scalar values.
pub const MAX_PASSWORD_CHARS: usize = 128;

/// A login password longer than this many bytes is rejected as wrong without hashing, bounding the
/// work a huge `password` field can cause.
pub const MAX_LOGIN_PASSWORD_BYTES: usize = 1024;

/// Policy violations for a new password; an empty slice means it passes.
#[must_use]
pub fn policy_errors(password: &str) -> Vec<FieldError> {
    let chars = password.chars().count();
    let (code, message) = if chars < MIN_PASSWORD_CHARS {
        ("too_short", "Use at least 12 characters.")
    } else if chars > MAX_PASSWORD_CHARS {
        ("too_long", "Use at most 128 characters.")
    } else {
        return Vec::new();
    };
    vec![FieldError {
        field: "/password".to_owned(),
        code: code.to_owned(),
        message: message.to_owned(),
    }]
}

/// Hashes `password` with argon2id (`Argon2::default()`), returning the PHC string for
/// `users.password_hash`. Runs off the async worker threads.
pub async fn hash(password: String) -> Result<String, PasswordFailure> {
    spawn_blocking(move || {
        let salt = SaltString::generate(&mut OsRng);
        Argon2::default()
            .hash_password(password.as_bytes(), &salt)
            .map(|hash| hash.to_string())
    })
    .await
    .map_err(PasswordFailure::new)?
    .map_err(PasswordFailure::new)
}

/// Whether `password` matches an argon2id PHC string. Unparsable hashes never match.
pub async fn verify(password: String, phc_hash: String) -> bool {
    spawn_blocking(move || {
        PasswordHash::new(&phc_hash).ok().is_some_and(|parsed| {
            Argon2::default()
                .verify_password(password.as_bytes(), &parsed)
                .is_ok()
        })
    })
    .await
    .unwrap_or(false)
}

/// Why an argon2id operation failed. Practically unreachable (RNG or encoding), but a result type
/// keeps the deny-on-panic rule intact.
#[derive(Debug)]
pub struct PasswordFailure(String);

impl PasswordFailure {
    fn new(err: impl std::fmt::Display) -> Self {
        Self(err.to_string())
    }

    /// The internal reason, for server logs only.
    #[must_use]
    pub fn message(&self) -> &str {
        &self.0
    }
}

/// A valid PHC string to burn time against when the user is missing, so a missing user and a wrong
/// password are indistinguishable by timing. Fixed password, random salt per process.
pub fn dummy_hash() -> Option<String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(b"achilles dummy password for even timing", &salt)
        .ok()
        .map(|hash| hash.to_string())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;
    use argon2::{Algorithm, Params, Version};

    #[test]
    fn the_policy_counts_unicode_scalars() {
        assert!(policy_errors("").iter().any(|e| e.code == "too_short"));
        assert!(policy_errors("short").iter().any(|e| e.code == "too_short"));
        // 12 two-byte characters are fine; 11 are not.
        let eleven = "ä".repeat(11);
        assert!(policy_errors(&eleven).iter().any(|e| e.code == "too_short"));
        let twelve = "ä".repeat(12);
        assert_eq!(policy_errors(&twelve), Vec::new());
        // 128 emoji are fine; 129 are not.
        let emoji_128 = "🗿".repeat(128);
        assert_eq!(policy_errors(&emoji_128), Vec::new());
        let emoji_129 = "🗿".repeat(129);
        assert!(
            policy_errors(&emoji_129)
                .iter()
                .any(|e| e.code == "too_long")
        );
    }

    #[test]
    fn policy_errors_name_the_password_field() {
        let errors = policy_errors("x");
        assert_eq!(errors.len(), 1);
        let error = &errors[0];
        assert_eq!(error.field, "/password");
        assert_eq!(error.code, "too_short");
        assert!(!error.message.is_empty());
    }

    #[tokio::test]
    async fn hash_produces_an_argon2id_phc_string_that_verifies() {
        let password = "correct horse battery";
        let phc = hash(password.to_owned()).await.unwrap();
        assert!(phc.starts_with("$argon2id$"), "{phc}");
        assert!(verify(password.to_owned(), phc.clone()).await);
        assert!(!verify("wrong password here".to_owned(), phc).await);
    }

    #[tokio::test]
    async fn verify_accepts_any_phc_parameters_not_only_defaults() {
        // A hash made with non-default argon2id parameters must still verify: the PHC string
        // carries its own parameters, exactly what a password reset on an old hash needs.
        let params = Params::new(8192, 3, 2, None).expect("valid params");
        let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
        let salt = SaltString::generate(&mut OsRng);
        let phc = argon
            .hash_password(b"an old password", &salt)
            .expect("hashing")
            .to_string();
        assert!(verify("an old password".to_owned(), phc.clone()).await);
        assert!(!verify("wrong password here".to_owned(), phc).await);
    }

    #[tokio::test]
    async fn verify_rejects_rubbish_without_panicking() {
        assert!(!verify("anything".to_owned(), "not a phc string".to_owned()).await);
        assert!(!verify("anything".to_owned(), String::new()).await);
    }

    #[test]
    fn the_dummy_hash_is_a_verifiable_argon2id_string() {
        let phc = dummy_hash().expect("the dummy hash");
        assert!(phc.starts_with("$argon2id$"), "{phc}");
        let another = dummy_hash();
        assert_ne!(
            phc,
            another.expect("the dummy hash"),
            "random salt each time"
        );
    }
}
