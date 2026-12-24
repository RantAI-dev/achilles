//! Making and checking a token.

use std::collections::HashMap;
use std::fmt;

use base64ct::{Base64UrlUnpadded, Encoding};
use serde::{Deserialize, Serialize};

use crate::grants::{Grants, VideoGrant};
use crate::key::{Key, Keys};

/// How far the clock of the signer may be off, in either direction. Both sides usually run on
/// one machine, and a join token lives 60 seconds: ten do not change what it is good for.
pub const LEEWAY_SECS: i64 = 10;

/// The longest token that is looked at. A browser sends it in the address of the request, next
/// to a join request that may carry a session description, and an address has at most 64 KiB.
/// Our own tokens have less than 1 KiB. The rest is for metadata and attributes.
pub const MAX_TOKEN_BYTES: usize = 16 * 1024;

/// The end of the year 9999. A later time is a mistake, milliseconds for example.
const LATEST: i64 = 253_402_300_799;

/// Why a token is refused. It never says what the token holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum TokenError {
    #[error("the token is malformed")]
    Malformed,
    /// Signed with another key, changed after it was signed, or from an unknown issuer.
    #[error("the token is not signed with a known key")]
    Signature,
    #[error("the token has expired")]
    Expired,
    #[error("the token is not valid yet")]
    NotYetValid,
}

/// Why a token was not made.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SignError {
    #[error("the token would never be valid")]
    Validity,
    #[error("the token would be too long")]
    TooLong,
}

/// When a token is valid, in seconds since 1970.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Validity {
    pub not_before: i64,
    pub expires_at: i64,
}

impl Validity {
    fn is_sane(self) -> bool {
        0 <= self.not_before && self.not_before < self.expires_at && self.expires_at <= LATEST
    }
}

/// A token that passed every check.
#[derive(Clone)]
pub struct Verified {
    /// The id of the key that signed it.
    pub issuer: String,
    pub validity: Validity,
    pub grants: Grants,
}

/// Names no claim.
impl fmt::Debug for Verified {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Verified").finish_non_exhaustive()
    }
}

#[derive(Serialize)]
struct NewHeader {
    alg: &'static str,
    typ: &'static str,
}

#[derive(Deserialize)]
struct Header {
    alg: String,
    /// Names extensions that a receiver has to understand (RFC 7515, section 4.1.11). There are
    /// none here, so its presence is what counts.
    #[serde(default, deserialize_with = "present")]
    crit: bool,
}

/// `true` for a field that is there, `null` included.
fn present<'de, D: serde::Deserializer<'de>>(field: D) -> Result<bool, D::Error> {
    serde::de::IgnoredAny::deserialize(field).map(|_| true)
}

/// The one claim that is needed to find the key.
#[derive(Deserialize)]
struct Issuer {
    iss: String,
}

/// Unknown claims are ignored, and one that is there twice is an error.
#[derive(Serialize, Deserialize)]
struct Claims {
    iss: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    sub: String,
    nbf: i64,
    exp: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    metadata: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    kind: String,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    attributes: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    video: Option<VideoGrant>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    sha256: String,
}

impl Key {
    /// A token that carries `grants` for the time in `validity`.
    pub fn sign(&self, grants: Grants, validity: Validity) -> Result<String, SignError> {
        if !validity.is_sane() {
            return Err(SignError::Validity);
        }
        let claims = Claims {
            iss: self.id().into(),
            sub: grants.identity,
            nbf: validity.not_before,
            exp: validity.expires_at,
            name: grants.name,
            metadata: grants.metadata,
            kind: grants.kind,
            attributes: grants.attributes,
            video: grants.video,
            sha256: grants.sha256,
        };
        let header = NewHeader {
            alg: "HS256",
            typ: "JWT",
        };
        // Writing strings, numbers and maps with string keys to memory cannot fail.
        let header = serde_json::to_vec(&header).map_err(|_| SignError::TooLong)?;
        let claims = serde_json::to_vec(&claims).map_err(|_| SignError::TooLong)?;
        let mut token = Base64UrlUnpadded::encode_string(&header);
        token.push('.');
        token.push_str(&Base64UrlUnpadded::encode_string(&claims));
        let tag = Base64UrlUnpadded::encode_string(&self.tag(token.as_bytes()));
        token.push('.');
        token.push_str(&tag);
        if token.len() > MAX_TOKEN_BYTES {
            return Err(SignError::TooLong);
        }
        Ok(token)
    }
}

impl Keys {
    /// Checks `token` at the time `now`, in seconds since 1970.
    pub fn verify(&self, token: &str, now: i64) -> Result<Verified, TokenError> {
        if token.len() > MAX_TOKEN_BYTES {
            return Err(TokenError::Malformed);
        }
        let (signed, tag) = token.rsplit_once('.').ok_or(TokenError::Malformed)?;
        let (header, claims) = signed.split_once('.').ok_or(TokenError::Malformed)?;
        let header: Header = part(header)?;
        // The algorithm is fixed. This only refuses a token that says it is something else.
        if header.alg != "HS256" || header.crit {
            return Err(TokenError::Malformed);
        }
        let tag = decoded(tag)?;
        let claims = decoded(claims)?;
        let issuer: Issuer = parsed(&claims)?;
        let key = self
            .signer(&issuer.iss, signed.as_bytes(), &tag)
            .ok_or(TokenError::Signature)?;

        let claims: Claims = parsed(&claims)?;
        let validity = Validity {
            not_before: claims.nbf,
            expires_at: claims.exp,
        };
        if !validity.is_sane() {
            return Err(TokenError::Malformed);
        }
        if now >= validity.expires_at.saturating_add(LEEWAY_SECS) {
            return Err(TokenError::Expired);
        }
        if now < validity.not_before.saturating_sub(LEEWAY_SECS) {
            return Err(TokenError::NotYetValid);
        }
        Ok(Verified {
            issuer: key.id().into(),
            validity,
            grants: Grants {
                identity: claims.sub,
                name: claims.name,
                metadata: claims.metadata,
                kind: claims.kind,
                attributes: claims.attributes,
                video: claims.video,
                sha256: claims.sha256,
            },
        })
    }
}

fn part<T: serde::de::DeserializeOwned>(text: &str) -> Result<T, TokenError> {
    parsed(&decoded(text)?)
}

fn decoded(text: &str) -> Result<Vec<u8>, TokenError> {
    Base64UrlUnpadded::decode_vec(text).map_err(|_| TokenError::Malformed)
}

/// The error of the parser may quote the claim it stopped at, so it goes no further.
fn parsed<T: serde::de::DeserializeOwned>(json: &[u8]) -> Result<T, TokenError> {
    serde_json::from_slice(json).map_err(|_| TokenError::Malformed)
}

#[cfg(test)]
mod tests;
