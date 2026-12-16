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

fn all_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

/// `text` as a number when it is exactly `width` ASCII digits.
fn fixed_digits(text: &str, width: usize) -> Option<u32> {
    if text.len() != width || !all_digits(text) {
        return None;
    }
    text.parse().ok()
}

fn is_leap_year(year: u32) -> bool {
    (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400)
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        2 if is_leap_year(year) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Whether `raw` is an RFC 3339 date-time, such as `2026-12-16T10:00:00.123Z` or
/// `2026-12-16T10:00:00+07:00`. A cursor's `updatedAt` key must pass this before SQL casts it.
/// Leap seconds (`:60`) and year `0000` are refused, which PostgreSQL refuses too.
pub fn is_rfc3339(raw: &str) -> bool {
    let Some((date, time)) = raw.split_once(['T', 't']) else {
        return false;
    };
    let (year, month, day) = match date.split('-').collect::<Vec<_>>().as_slice() {
        [y, m, d] => match (fixed_digits(y, 4), fixed_digits(m, 2), fixed_digits(d, 2)) {
            (Some(y), Some(m), Some(d)) => (y, m, d),
            _ => return false,
        },
        _ => return false,
    };
    if year == 0 || !(1..=12).contains(&month) || day == 0 || day > days_in_month(year, month) {
        return false;
    }
    // `HH:MM:SS`, an optional `.fraction`, then `Z` or a `+HH:MM` / `-HH:MM` offset.
    let Some(zone_at) = time.find(['Z', 'z', '+', '-']) else {
        return false;
    };
    let (clock, zone) = time.split_at(zone_at);
    let clock = match clock.split_once('.') {
        // PostgreSQL refuses date/time text over 128 characters; the server mints 6 digits.
        Some((clock, fraction)) if all_digits(fraction) && fraction.len() <= 9 => clock,
        Some(_) => return false,
        None => clock,
    };
    let (hour, minute, second) = match clock.split(':').collect::<Vec<_>>().as_slice() {
        [h, m, s] => match (fixed_digits(h, 2), fixed_digits(m, 2), fixed_digits(s, 2)) {
            (Some(h), Some(m), Some(s)) => (h, m, s),
            _ => return false,
        },
        _ => return false,
    };
    if hour > 23 || minute > 59 || second > 59 {
        return false;
    }
    if zone == "Z" || zone == "z" {
        return true;
    }
    let Some(offset) = zone.strip_prefix(['+', '-']) else {
        return false;
    };
    // PostgreSQL refuses an offset of 16 hours or more, so such a cursor would fail as a 500.
    match offset.split_once(':') {
        Some((oh, om)) => matches!(
            (fixed_digits(oh, 2), fixed_digits(om, 2)),
            (Some(h), Some(m)) if h <= 15 && m <= 59
        ),
        None => false,
    }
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

    #[test]
    fn checks_rfc3339_date_times() {
        for good in [
            "2026-12-16T10:00:00.123Z",
            "2026-12-16t10:00:00z",
            "2024-02-29T23:59:59+07:00",
            "2026-01-01T00:00:00-00:30",
        ] {
            assert!(is_rfc3339(good), "{good} is RFC 3339");
        }
        for bad in [
            "",
            "updatedAt",
            "2026-12-16 10:00:00Z",
            "2026-12-16T10:00:00",
            "2026-02-29T10:00:00Z",
            "2100-02-29T10:00:00Z",
            "2026-13-01T00:00:00Z",
            "2026-12-16T24:00:00Z",
            "2026-12-16T10:00:60Z",
            "2026-12-16T10:00:00.Z",
            "2026-12-16T10:00:00.1234567890Z",
            "2026-12-16T10:00:00+7:00",
            "2026-12-16T10:00:00+16:00",
            "9999-12-31T23:59:59+23:59",
            "0000-01-01T00:00:00Z",
        ] {
            assert!(!is_rfc3339(bad), "{bad} is not RFC 3339");
        }
    }
}
