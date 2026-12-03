//! Keyset pages for every list in this crate: `{ data, nextCursor }`, ascending by one UUID key.
//!
//! `limit` and `cursor` arrive as raw query strings and are parsed here, so a non-numeric `limit`
//! is a field error on `limit` rather than a framework rejection.

use base64ct::{Base64UrlUnpadded, Encoding};
use uuid::Uuid;

use crate::error::ContactsError;

/// The page size when `limit` is absent.
pub const DEFAULT_LIMIT: u32 = 50;
/// The largest page; a larger `limit` is lowered to this.
pub const MAX_LIMIT: u32 = 200;

/// A validated page request: at most `limit` rows whose key is greater than `after`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PageRequest {
    pub limit: u32,
    pub after: Option<Uuid>,
}

impl PageRequest {
    /// Parses the raw `limit` and `cursor` query values. Both errors are reported together.
    pub fn parse(limit: Option<&str>, cursor: Option<&str>) -> Result<Self, ContactsError> {
        let mut errors = Vec::new();
        let limit = match limit {
            None => DEFAULT_LIMIT,
            Some(raw) => match raw.trim().parse::<i64>() {
                Ok(n) if n >= 1 => u32::try_from(n).unwrap_or(MAX_LIMIT).min(MAX_LIMIT),
                // Too many digits for i64 is still a whole number above the cap, so it is lowered.
                Err(e) if *e.kind() == std::num::IntErrorKind::PosOverflow => MAX_LIMIT,
                _ => {
                    errors.push(field_error("limit", "Use a whole number of at least 1."));
                    DEFAULT_LIMIT
                }
            },
        };
        let after = match cursor {
            None => None,
            Some(raw) => match decode_cursor(raw) {
                Some(id) => Some(id),
                None => {
                    errors.push(field_error(
                        "cursor",
                        "Use the nextCursor of a previous page.",
                    ));
                    None
                }
            },
        };
        if errors.is_empty() {
            Ok(Self { limit, after })
        } else {
            Err(ContactsError::Invalid(errors))
        }
    }

    /// The row count to fetch: one more than the page, to learn whether another page follows.
    #[must_use]
    pub fn fetch_limit(&self) -> i64 {
        i64::from(self.limit) + 1
    }
}

/// One page of results.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Page<T> {
    pub data: Vec<T>,
    pub next_cursor: Option<String>,
}

impl<T> Page<T> {
    /// Builds a page from up to `fetch_limit()` rows fetched in key order; `key` gives a row's
    /// ordering UUID.
    pub fn from_rows(request: PageRequest, mut rows: Vec<T>, key: impl Fn(&T) -> Uuid) -> Self {
        let limit = usize::try_from(request.limit).unwrap_or(usize::MAX);
        if rows.len() > limit {
            rows.truncate(limit);
            let next_cursor = rows.last().map(|row| encode_cursor(key(row)));
            Self {
                data: rows,
                next_cursor,
            }
        } else {
            Self {
                data: rows,
                next_cursor: None,
            }
        }
    }

    /// The same page with every row converted.
    pub fn map<U>(self, f: impl FnMut(T) -> U) -> Page<U> {
        Page {
            data: self.data.into_iter().map(f).collect(),
            next_cursor: self.next_cursor,
        }
    }
}

fn encode_cursor(id: Uuid) -> String {
    Base64UrlUnpadded::encode_string(id.as_bytes())
}

fn decode_cursor(raw: &str) -> Option<Uuid> {
    let bytes = Base64UrlUnpadded::decode_vec(raw).ok()?;
    Uuid::from_slice(&bytes).ok()
}

fn field_error(field: &str, message: &str) -> achilles_core::error::FieldError {
    achilles_core::error::FieldError {
        field: field.to_owned(),
        code: "invalid".to_owned(),
        message: message.to_owned(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use super::*;

    fn fields(err: ContactsError) -> Vec<String> {
        match err {
            ContactsError::Invalid(errors) => errors.into_iter().map(|e| e.field).collect(),
            other => panic!("expected Invalid, got {other:?}"),
        }
    }

    #[test]
    fn limit_defaults_caps_and_rejects() {
        assert_eq!(PageRequest::parse(None, None).unwrap().limit, DEFAULT_LIMIT);
        assert_eq!(PageRequest::parse(Some("1"), None).unwrap().limit, 1);
        assert_eq!(PageRequest::parse(Some("200"), None).unwrap().limit, 200);
        assert_eq!(
            PageRequest::parse(Some("201"), None).unwrap().limit,
            MAX_LIMIT
        );
        assert_eq!(
            PageRequest::parse(Some("99999999999999"), None)
                .unwrap()
                .limit,
            MAX_LIMIT
        );
        assert_eq!(
            PageRequest::parse(Some("99999999999999999999"), None)
                .unwrap()
                .limit,
            MAX_LIMIT
        );
        for bad in ["0", "-1", "abc", "", "1.5", "-99999999999999999999"] {
            assert_eq!(
                fields(PageRequest::parse(Some(bad), None).unwrap_err()),
                ["limit"]
            );
        }
    }

    #[test]
    fn cursors_round_trip_and_bad_ones_name_the_field() {
        let id = Uuid::now_v7();
        let page = Page::from_rows(
            PageRequest {
                limit: 1,
                after: None,
            },
            vec![id, Uuid::now_v7()],
            |row| *row,
        );
        assert_eq!(page.data, vec![id]);
        let cursor = page.next_cursor.expect("a next page");
        assert_eq!(
            PageRequest::parse(None, Some(&cursor)).unwrap().after,
            Some(id)
        );
        assert_eq!(
            fields(PageRequest::parse(Some("x"), Some("%%%")).unwrap_err()),
            ["limit", "cursor"]
        );
    }

    #[test]
    fn the_last_page_has_no_cursor() {
        let request = PageRequest {
            limit: 2,
            after: None,
        };
        let page = Page::from_rows(request, vec![Uuid::now_v7(), Uuid::now_v7()], |row| *row);
        assert_eq!(page.data.len(), 2);
        assert_eq!(page.next_cursor, None);
    }
}
