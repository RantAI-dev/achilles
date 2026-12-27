//! The keys tokens are signed with.

use std::fmt;

use hmac::{Hmac, KeyInit, Mac};
use sha2_011::Sha256;

/// A secret has to be at least this long: the output size of SHA-256, below which RFC 7518
/// (section 3.2) forbids a key for HS256.
pub const MIN_SECRET_BYTES: usize = 32;

/// A key id longer than this is a mistake in the settings.
const MAX_ID_BYTES: usize = 256;

/// Why a key cannot be used. It never says what the key looks like.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum KeyError {
    #[error("the key id must be 1 to 256 printable ASCII characters without a space")]
    Id,
    #[error("the secret must have at least 32 bytes and no control characters")]
    Secret,
}

/// A key id and its secret. The secret is kept only as the prepared state of the HMAC.
#[derive(Clone)]
pub struct Key {
    id: String,
    mac: Hmac<Sha256>,
}

impl fmt::Debug for Key {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Key(..)")
    }
}

impl Key {
    pub fn new(id: &str, secret: &str) -> Result<Self, KeyError> {
        if id.is_empty() || id.len() > MAX_ID_BYTES || !id.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(KeyError::Id);
        }
        // A control character is a line break or worse that came along from a file.
        if secret.len() < MIN_SECRET_BYTES || secret.chars().any(char::is_control) {
            return Err(KeyError::Secret);
        }
        let mac =
            Hmac::<Sha256>::new_from_slice(secret.as_bytes()).map_err(|_| KeyError::Secret)?;
        Ok(Self { id: id.into(), mac })
    }

    /// The claim `iss` of the tokens it signs.
    pub fn id(&self) -> &str {
        &self.id
    }

    pub(crate) fn tag(&self, signed: &[u8]) -> Vec<u8> {
        let mut mac = self.mac.clone();
        mac.update(signed);
        mac.finalize().into_bytes().to_vec()
    }

    /// Compares in constant time.
    pub(crate) fn matches(&self, signed: &[u8], tag: &[u8]) -> bool {
        let mut mac = self.mac.clone();
        mac.update(signed);
        mac.verify_slice(tag).is_ok()
    }
}

/// The keys whose tokens are accepted. More than one while a key is being replaced.
#[derive(Clone)]
pub struct Keys {
    /// Never empty: the first one also does the work for an unknown id.
    first: Key,
    more: Vec<Key>,
}

impl fmt::Debug for Keys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Keys(..)")
    }
}

impl From<Key> for Keys {
    fn from(first: Key) -> Self {
        Self {
            first,
            more: Vec::new(),
        }
    }
}

impl Keys {
    /// Accepts the tokens of `key` too. A key with an id that is there already replaces it.
    #[must_use]
    pub fn with(mut self, key: Key) -> Self {
        let known = std::iter::once(&mut self.first)
            .chain(&mut self.more)
            .find(|known| known.id == key.id);
        match known {
            Some(known) => *known = key,
            None => self.more.push(key),
        }
        self
    }

    /// The key with this id.
    pub fn get(&self, id: &str) -> Option<&Key> {
        std::iter::once(&self.first)
            .chain(&self.more)
            .find(|key| key.id == id)
    }

    /// The key that signed `signed` with `tag`, if its id is `id`. An unknown id costs the same
    /// work as a wrong tag, so the time does not tell them apart.
    pub(crate) fn signer(&self, id: &str, signed: &[u8], tag: &[u8]) -> Option<&Key> {
        let known = self.get(id);
        let matches = known.unwrap_or(&self.first).matches(signed, tag);
        known.filter(|_| matches)
    }
}
