//! LiveKit webhook JWT and body SHA-256 verification.

use achilles_core::config::LiveKitKeys;
use base64ct::{Base64, Base64UrlUnpadded, Encoding};
use hmac::{Hmac, KeyInit, Mac};
use serde::Deserialize;
use sha2_011::{Digest, Sha256};

const CLOCK_SKEW_SECS: i64 = 10;

/// Failure returned by [`WebhookVerifier::verify`].
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum WebhookAuthError {
    #[error("malformed authorization header")]
    MalformedToken,
    #[error("unsupported jwt algorithm")]
    UnsupportedAlg,
    #[error("invalid signature")]
    InvalidSignature,
    #[error("invalid claims")]
    InvalidClaims,
    #[error("token expired or not yet valid")]
    InvalidTime,
    #[error("body hash mismatch")]
    BodyHashMismatch,
}

#[derive(Deserialize)]
struct WebhookHeader {
    alg: Option<String>,
}

#[derive(Deserialize)]
struct WebhookClaims {
    iss: Option<String>,
    nbf: Option<i64>,
    exp: Option<i64>,
    sha256: Option<String>,
}

/// Verifies `Authorization` JWTs and SHA-256 body digests on LiveKit webhooks.
#[derive(Clone)]
pub struct WebhookVerifier {
    keys: LiveKitKeys,
}

impl std::fmt::Debug for WebhookVerifier {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebhookVerifier")
            .field("keys", &self.keys)
            .finish()
    }
}

impl WebhookVerifier {
    #[must_use]
    pub fn new(keys: LiveKitKeys) -> Self {
        Self { keys }
    }

    /// Verifies `authorization` (raw JWT or `Bearer <jwt>`) against `body` at `now_secs`.
    pub fn verify(
        &self,
        authorization: &str,
        body: &[u8],
        now_secs: i64,
    ) -> Result<(), WebhookAuthError> {
        let token = authorization
            .strip_prefix("Bearer ")
            .unwrap_or(authorization)
            .trim();
        let mut parts = token.split('.');
        let (Some(header_b64), Some(claims_b64), Some(sig_b64), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(WebhookAuthError::MalformedToken);
        };
        if header_b64.is_empty() || claims_b64.is_empty() || sig_b64.is_empty() {
            return Err(WebhookAuthError::MalformedToken);
        }

        let header_bytes = Base64UrlUnpadded::decode_vec(header_b64)
            .map_err(|_| WebhookAuthError::MalformedToken)?;
        let header: WebhookHeader =
            serde_json::from_slice(&header_bytes).map_err(|_| WebhookAuthError::MalformedToken)?;
        if header.alg.as_deref() != Some("HS256") {
            return Err(WebhookAuthError::UnsupportedAlg);
        }

        let sig_bytes =
            Base64UrlUnpadded::decode_vec(sig_b64).map_err(|_| WebhookAuthError::MalformedToken)?;
        let mut mac = Hmac::<Sha256>::new_from_slice(self.keys.api_secret.as_bytes())
            .map_err(|_| WebhookAuthError::InvalidSignature)?;
        mac.update(header_b64.as_bytes());
        mac.update(b".");
        mac.update(claims_b64.as_bytes());
        mac.verify_slice(&sig_bytes)
            .map_err(|_| WebhookAuthError::InvalidSignature)?;

        let claims_bytes = Base64UrlUnpadded::decode_vec(claims_b64)
            .map_err(|_| WebhookAuthError::MalformedToken)?;
        let claims: WebhookClaims =
            serde_json::from_slice(&claims_bytes).map_err(|_| WebhookAuthError::InvalidClaims)?;

        if claims.iss.as_deref() != Some(self.keys.api_key.as_str()) {
            return Err(WebhookAuthError::InvalidClaims);
        }

        let exp = claims.exp.ok_or(WebhookAuthError::InvalidClaims)?;
        if now_secs > exp.saturating_add(CLOCK_SKEW_SECS) {
            return Err(WebhookAuthError::InvalidTime);
        }
        if let Some(nbf) = claims.nbf
            && now_secs < nbf.saturating_sub(CLOCK_SKEW_SECS)
        {
            return Err(WebhookAuthError::InvalidTime);
        }

        let claim_sha = claims.sha256.ok_or(WebhookAuthError::InvalidClaims)?;
        let claimed_digest =
            Base64::decode_vec(&claim_sha).map_err(|_| WebhookAuthError::BodyHashMismatch)?;
        let actual_digest = Sha256::digest(body);
        if !constant_time_eq(&claimed_digest, actual_digest.as_slice()) {
            return Err(WebhookAuthError::BodyHashMismatch);
        }

        Ok(())
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}
