//! Keyset cursors: base64url of a small JSON payload, generic over the sort-key type.

use base64ct::{Base64UrlUnpadded, Encoding};
use serde::Serialize;
use serde::de::DeserializeOwned;
use uuid::Uuid;

use crate::error::WorkspaceError;

/// The cursor payload version every list cursor carries.
pub const CURSOR_VERSION: u32 = 1;

/// One keyset cursor: the last row's sort key (`k`) and id, page by page.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct PageCursor<K> {
    pub v: u32,
    pub k: K,
    pub id: Uuid,
}

fn invalid_cursor() -> WorkspaceError {
    WorkspaceError::field("/cursor", "invalid", "Cursor is invalid.")
}

/// Encodes any JSON payload as unpadded base64url.
pub fn encode_payload<T: Serialize>(payload: &T) -> Result<String, WorkspaceError> {
    let json = serde_json::to_string(payload).map_err(|_| invalid_cursor())?;
    Ok(Base64UrlUnpadded::encode_string(json.as_bytes()))
}

/// Decodes an unpadded base64url payload back to JSON of type `T`.
pub fn decode_payload<T: DeserializeOwned>(raw: &str) -> Result<T, WorkspaceError> {
    let bytes = Base64UrlUnpadded::decode_vec(raw).map_err(|_| invalid_cursor())?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| invalid_cursor())?;
    // PostgreSQL text cannot hold NUL, so a key with one would fail in the query as a 500. The
    // check reads decoded strings: a title with a backslash and `u0000` as text is valid JSON.
    if has_nul(&value) {
        return Err(invalid_cursor());
    }
    serde_json::from_value(value).map_err(|_| invalid_cursor())
}

/// Whether any string in `value`, an object key included, holds a NUL character.
fn has_nul(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::String(text) => text.contains('\0'),
        serde_json::Value::Array(items) => items.iter().any(has_nul),
        serde_json::Value::Object(fields) => fields
            .iter()
            .any(|(key, field)| key.contains('\0') || has_nul(field)),
        _ => false,
    }
}

/// One asset-list cursor: the sort it was minted for (`s`), the canonical filters it was
/// minted under (`f`), the last row's sort key (`k`) and id. A replay under another sort
/// or other filters is a `400` on `/cursor`, checked by the list query.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct AssetCursor<K> {
    pub v: u32,
    pub s: String,
    pub f: String,
    pub k: K,
    pub id: Uuid,
}

/// Encodes one [`AssetCursor`].
pub fn encode_asset<K: Serialize>(cursor: &AssetCursor<K>) -> Result<String, WorkspaceError> {
    encode_payload(cursor)
}

/// Decodes one [`AssetCursor`], rejecting any payload whose version is not
/// [`CURSOR_VERSION`].
pub fn decode_asset<K: DeserializeOwned>(raw: &str) -> Result<AssetCursor<K>, WorkspaceError> {
    let cursor: AssetCursor<K> = decode_payload(raw)?;
    if cursor.v != CURSOR_VERSION {
        return Err(invalid_cursor());
    }
    Ok(cursor)
}

/// Encodes one [`PageCursor`] for key type `K`.
pub fn encode<K: Serialize>(cursor: &PageCursor<K>) -> Result<String, WorkspaceError> {
    encode_payload(cursor)
}

/// Decodes one [`PageCursor`], rejecting any payload whose version is not
/// [`CURSOR_VERSION`].
pub fn decode<K: DeserializeOwned>(raw: &str) -> Result<PageCursor<K>, WorkspaceError> {
    let cursor: PageCursor<K> = decode_payload(raw)?;
    if cursor.v != CURSOR_VERSION {
        return Err(invalid_cursor());
    }
    Ok(cursor)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn rejects_a_nul_byte_in_the_key() {
        let cursor = PageCursor {
            v: CURSOR_VERSION,
            k: "a\0b".to_owned(),
            id: Uuid::now_v7(),
        };
        let encoded = encode(&cursor).unwrap();
        assert!(decode::<String>(&encoded).is_err());
    }

    #[test]
    fn round_trips_a_string_key() {
        let cursor = PageCursor {
            v: CURSOR_VERSION,
            k: "Handbook".to_owned(),
            id: Uuid::now_v7(),
        };
        let encoded = encode(&cursor).unwrap();
        let decoded: PageCursor<String> = decode(&encoded).unwrap();
        assert_eq!(decoded, cursor);
    }

    #[test]
    fn round_trips_a_key_with_literal_backslash_u0000_text() {
        // The title `a\u0000b` (a backslash, not a NUL) is JSON `"a\\u0000b"`: no NUL to refuse.
        let cursor = PageCursor {
            v: CURSOR_VERSION,
            k: r"a\u0000b".to_owned(),
            id: Uuid::now_v7(),
        };
        let encoded = encode(&cursor).unwrap();
        let decoded: PageCursor<String> = decode(&encoded).unwrap();
        assert_eq!(decoded, cursor);
    }

    #[test]
    fn rejects_a_nul_byte_inside_an_array_key() {
        let cursor = PageCursor {
            v: CURSOR_VERSION,
            k: vec!["manager".to_owned(), "a\0b".to_owned()],
            id: Uuid::now_v7(),
        };
        let encoded = encode(&cursor).unwrap();
        assert!(decode::<Vec<String>>(&encoded).is_err());
    }

    #[test]
    fn round_trips_an_array_key() {
        let cursor = PageCursor {
            v: CURSOR_VERSION,
            k: vec!["manager".to_owned(), "Ada Lovelace".to_owned()],
            id: Uuid::now_v7(),
        };
        let encoded = encode(&cursor).unwrap();
        let decoded: PageCursor<Vec<String>> = decode(&encoded).unwrap();
        assert_eq!(decoded, cursor);
    }

    #[test]
    fn rejects_garbage_and_foreign_versions() {
        assert!(decode::<String>("!!!not-base64!!!").is_err());
        let foreign = encode_payload(&PageCursor {
            v: 99,
            k: "x".to_owned(),
            id: Uuid::now_v7(),
        })
        .unwrap();
        assert!(decode::<String>(&foreign).is_err());
        let not_json = Base64UrlUnpadded::encode_string(b"hello");
        assert!(decode::<String>(&not_json).is_err());
    }
}
