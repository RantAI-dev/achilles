//! Opaque keyset pagination cursors and query parameter parsing for `GET /v1/notifications`.

use achilles_core::error::FieldError;
use base64ct::{Base64UrlUnpadded, Encoding};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::NotifyError;
use crate::time::{max_day_in_month, parse_digits};
use crate::types::ListParams;

pub const DEFAULT_LIMIT: u32 = 30;
pub const MAX_LIMIT: u32 = 100;

/// Validated query parameters for `GET /v1/notifications`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ListPageRequest {
    pub limit: u32,
    pub cursor: Option<NotificationCursor>,
    pub unread_only: bool,
}

/// Keyset cursor on `(occurred_at DESC, id DESC)`. Version 2 also carries `sx`, the snapshot xmin
/// of the page that issued it, so the next page can return rows bumped since then (see
/// docs/notifications.md, "Paging that survives a bump"). Version 1 has no `sx`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NotificationCursor {
    pub v: u8,
    pub oa: String,
    #[serde(with = "uuid_serde")]
    pub id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sx: Option<String>,
}

mod uuid_serde {
    use serde::{Deserialize, Deserializer, Serializer};
    use uuid::Uuid;

    pub fn serialize<S: Serializer>(id: &Uuid, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(id)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Uuid, D::Error> {
        let s = String::deserialize(deserializer)?;
        Uuid::parse_str(&s).map_err(serde::de::Error::custom)
    }
}

pub(crate) fn parse_list_page(params: &ListParams) -> Result<ListPageRequest, NotifyError> {
    let mut errors = Vec::new();
    let limit = parse_limit(params.limit.as_deref(), &mut errors);
    let unread_only = parse_unread_only(params.unread_only.as_deref(), &mut errors);
    let cursor = match params.cursor.as_deref() {
        None => None,
        Some(raw) => match decode_cursor::<NotificationCursor>(raw) {
            Some(c) if is_valid_cursor(&c) => Some(c),
            _ => {
                errors.push(FieldError {
                    field: "cursor".to_owned(),
                    code: "invalid".to_owned(),
                    message: "Use the nextCursor of a previous page.".to_owned(),
                });
                None
            }
        },
    };

    if errors.is_empty() {
        Ok(ListPageRequest {
            limit,
            cursor,
            unread_only,
        })
    } else {
        Err(NotifyError::Invalid(errors))
    }
}

fn parse_limit(raw: Option<&str>, errors: &mut Vec<FieldError>) -> u32 {
    match raw {
        None => DEFAULT_LIMIT,
        Some(value) => match value.trim().parse::<i64>() {
            Ok(n) if n >= 1 => u32::try_from(n).unwrap_or(MAX_LIMIT).min(MAX_LIMIT),
            Err(e) if *e.kind() == std::num::IntErrorKind::PosOverflow => MAX_LIMIT,
            _ => {
                errors.push(FieldError {
                    field: "limit".to_owned(),
                    code: "invalid".to_owned(),
                    message: "Use a whole number of at least 1.".to_owned(),
                });
                DEFAULT_LIMIT
            }
        },
    }
}

fn parse_unread_only(raw: Option<&str>, errors: &mut Vec<FieldError>) -> bool {
    match raw {
        None | Some("false") => false,
        Some("true") => true,
        Some(_) => {
            errors.push(FieldError {
                field: "unreadOnly".to_owned(),
                code: "invalid".to_owned(),
                message: "Use true or false.".to_owned(),
            });
            false
        }
    }
}

fn is_valid_cursor(cursor: &NotificationCursor) -> bool {
    if cursor.id.is_nil() || !is_pg_timestamp(&cursor.oa) {
        return false;
    }
    match (cursor.v, cursor.sx.as_deref()) {
        (1, None) => true,
        (2, Some(sx)) => is_snapshot_xmin(sx),
        _ => false,
    }
}

/// One to 20 ASCII digits that fit an `xid8`, so `$n::xid8` never fails on a forged cursor.
fn is_snapshot_xmin(sx: &str) -> bool {
    (1..=20).contains(&sx.len())
        && sx.bytes().all(|b| b.is_ascii_digit())
        && sx.parse::<u64>().is_ok()
}

pub(crate) fn encode_cursor(cursor: &NotificationCursor) -> Result<String, NotifyError> {
    let bytes = serde_json::to_vec(cursor)
        .map_err(|err| NotifyError::Internal(format!("cursor encode failed: {err}")))?;
    Ok(Base64UrlUnpadded::encode_string(&bytes))
}

fn decode_cursor<T: for<'de> Deserialize<'de>>(raw: &str) -> Option<T> {
    let bytes = Base64UrlUnpadded::decode_vec(raw).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Validates exact PostgreSQL UTC `to_char(..., 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` strings so a
/// forged cursor returns `400 invalid_request` rather than a `$n::timestamptz` cast failure.
fn is_pg_timestamp(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 27
        || b.get(4) != Some(&b'-')
        || b.get(7) != Some(&b'-')
        || b.get(10) != Some(&b'T')
        || b.get(13) != Some(&b':')
        || b.get(16) != Some(&b':')
        || b.get(19) != Some(&b'.')
        || b.get(26) != Some(&b'Z')
    {
        return false;
    }

    let (Some(y), Some(mo), Some(d), Some(h), Some(mi), Some(sec), Some(_frac)) = (
        b.get(0..4).and_then(|s| parse_digits(s).ok()),
        b.get(5..7).and_then(|s| parse_digits(s).ok()),
        b.get(8..10).and_then(|s| parse_digits(s).ok()),
        b.get(11..13).and_then(|s| parse_digits(s).ok()),
        b.get(14..16).and_then(|s| parse_digits(s).ok()),
        b.get(17..19).and_then(|s| parse_digits(s).ok()),
        b.get(20..26).and_then(|s| parse_digits(s).ok()),
    ) else {
        return false;
    };

    y >= 1
        && (1..=12).contains(&mo)
        && h <= 23
        && mi <= 59
        && sec <= 59
        && d >= 1
        && d <= max_day_in_month(y, mo)
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
mod tests {
    use super::*;

    #[test]
    fn cursor_round_trips_and_validates_limit_and_unread_only() {
        let id = Uuid::now_v7();
        let cur = NotificationCursor {
            v: 1,
            oa: "2026-12-04T10:00:00.123000Z".to_owned(),
            id,
            sx: None,
        };
        let encoded = encode_cursor(&cur).unwrap();
        let parsed = parse_list_page(&ListParams {
            limit: Some("500".to_owned()),
            cursor: Some(encoded),
            unread_only: Some("true".to_owned()),
        })
        .unwrap();
        assert_eq!(parsed.limit, MAX_LIMIT);
        assert!(parsed.unread_only);
        assert_eq!(parsed.cursor, Some(cur));

        let defaults = parse_list_page(&ListParams::default()).unwrap();
        assert_eq!(defaults.limit, DEFAULT_LIMIT);
        assert!(!defaults.unread_only);
        assert_eq!(defaults.cursor, None);
    }

    #[test]
    fn rejects_bad_limit_unread_only_and_forged_cursors() {
        let Err(NotifyError::Invalid(errs)) = parse_list_page(&ListParams {
            limit: Some("0".to_owned()),
            cursor: Some("bm90LWEtY3Vyc29y".to_owned()),
            unread_only: Some("maybe".to_owned()),
        }) else {
            panic!("expected invalid");
        };
        let fields: Vec<&str> = errs.iter().map(|e| e.field.as_str()).collect();
        assert_eq!(fields, vec!["limit", "unreadOnly", "cursor"]);

        let forged_ts = Base64UrlUnpadded::encode_string(
            serde_json::json!({
                "v": 1,
                "oa": "0000-01-01T00:00:00.000000Z",
                "id": Uuid::now_v7().to_string(),
            })
            .to_string()
            .as_bytes(),
        );
        let Err(NotifyError::Invalid(ts_errs)) = parse_list_page(&ListParams {
            cursor: Some(forged_ts),
            ..Default::default()
        }) else {
            panic!("expected invalid");
        };
        assert_eq!(ts_errs[0].field, "cursor");
    }

    fn cursor_param(cursor: &NotificationCursor) -> ListParams {
        ListParams {
            cursor: Some(encode_cursor(cursor).unwrap()),
            ..Default::default()
        }
    }

    #[test]
    fn version_two_cursor_parses_with_a_valid_snapshot_xmin() {
        let cur = NotificationCursor {
            v: 2,
            oa: "2026-12-04T10:00:00.123000Z".to_owned(),
            id: Uuid::now_v7(),
            sx: Some("18446744073709551615".to_owned()),
        };
        let parsed = parse_list_page(&cursor_param(&cur)).unwrap();
        assert_eq!(parsed.cursor, Some(cur));
    }

    #[test]
    fn version_two_cursor_rejects_a_forged_snapshot_xmin() {
        let base = NotificationCursor {
            v: 2,
            oa: "2026-12-04T10:00:00.123000Z".to_owned(),
            id: Uuid::now_v7(),
            sx: None,
        };
        let forged = [
            None,
            Some(String::new()),
            Some("12a".to_owned()),
            Some("-1".to_owned()),
            Some("123456789012345678901".to_owned()),
            Some("18446744073709551616".to_owned()),
        ];
        for sx in forged {
            let cur = NotificationCursor { sx, ..base.clone() };
            let Err(NotifyError::Invalid(errs)) = parse_list_page(&cursor_param(&cur)) else {
                panic!("expected invalid for {:?}", cur.sx);
            };
            assert_eq!(errs[0].field, "cursor");
        }
    }

    #[test]
    fn version_one_cursor_must_not_carry_a_snapshot_xmin() {
        let cur = NotificationCursor {
            v: 1,
            oa: "2026-12-04T10:00:00.123000Z".to_owned(),
            id: Uuid::now_v7(),
            sx: Some("42".to_owned()),
        };
        assert!(matches!(
            parse_list_page(&cursor_param(&cur)),
            Err(NotifyError::Invalid(_))
        ));
    }
}
