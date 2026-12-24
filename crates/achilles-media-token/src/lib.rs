//! LiveKit access tokens: a JSON Web Token (RFC 7519) signed with HMAC-SHA-256.
//!
//! [`Keys::verify`] checks a token and returns what it grants. [`Key::sign`] makes one. Nothing
//! here knows about HTTP or about rooms, and no error or `Debug` output holds a key, a token or
//! a claim.
//!
//! What a check insists on:
//!
//! - The signature is HMAC-SHA-256, whatever the header says. A header with another `alg`, or
//!   with extensions the receiver must understand (`crit`), is refused.
//! - The key is found by the claim `iss`. An unknown `iss` and a wrong signature are the same
//!   error, after the same work.
//! - No claim but `iss` is used before the signature has been checked.
//! - `nbf` and `exp` are both there, whole numbers of seconds, in this order.

mod grants;
mod key;
mod token;

pub use grants::{Grants, VideoGrant};
pub use key::{Key, KeyError, Keys, MIN_SECRET_BYTES};
pub use token::{LEEWAY_SECS, MAX_TOKEN_BYTES, SignError, TokenError, Validity, Verified};
