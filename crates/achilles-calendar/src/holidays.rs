//! Organization holidays: CRUD and date-ordered listing.

use achilles_contacts::{Caller, ContactsError, Page};
use achilles_core::error::FieldError;
use base64ct::{Base64UrlUnpadded, Encoding};
use jiff::civil::Date;
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::date::{format_date, parse_date};

pub const DEFAULT_LIMIT: u32 = 50;
pub const MAX_LIMIT: u32 = 200;
pub const MAX_HOLIDAY_NAME_LEN: usize = 120;
const UQ_ORG_HOLIDAY_DAY: &str = "uq_org_holidays_org_id_occurs_on";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Holiday {
    pub id: Uuid,
    pub occurs_on: String,
    pub name: String,
    pub kind: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ListHolidaysQuery {
    pub from_on: Option<String>,
    pub to_on: Option<String>,
    pub limit: u32,
    pub after: Option<(String, Uuid)>,
}

impl ListHolidaysQuery {
    /// Parses `fromOn`, `toOn`, `limit` and `cursor` query parameters, reporting all bad
    /// parameters together.
    pub fn parse(
        from_on: Option<&str>,
        to_on: Option<&str>,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Self, ContactsError> {
        let mut errors = Vec::new();

        let from_date = parse_optional_query_date("fromOn", from_on, &mut errors);
        let to_date = parse_optional_query_date("toOn", to_on, &mut errors);
        if let (Some(from_d), Some(to_d)) = (from_date, to_date)
            && from_d > to_d
        {
            errors.push(field_error(
                "toOn",
                "invalid",
                "toOn must be on or after fromOn.",
            ));
        }

        let parsed_limit = match limit {
            None => DEFAULT_LIMIT,
            Some(raw) => match raw.trim().parse::<i64>() {
                Ok(n) if n >= 1 => u32::try_from(n).unwrap_or(MAX_LIMIT).min(MAX_LIMIT),
                Err(e) if *e.kind() == std::num::IntErrorKind::PosOverflow => MAX_LIMIT,
                _ => {
                    errors.push(field_error(
                        "limit",
                        "invalid",
                        "Use a whole number of at least 1.",
                    ));
                    DEFAULT_LIMIT
                }
            },
        };

        let after = match cursor {
            None => None,
            Some(raw) => match decode_holiday_cursor(raw) {
                Some(pair) => Some(pair),
                None => {
                    errors.push(field_error(
                        "cursor",
                        "invalid",
                        "Use the nextCursor of a previous page.",
                    ));
                    None
                }
            },
        };

        if errors.is_empty() {
            Ok(Self {
                from_on: from_date.map(format_date),
                to_on: to_date.map(format_date),
                limit: parsed_limit,
                after,
            })
        } else {
            Err(ContactsError::Invalid(errors))
        }
    }

    #[must_use]
    pub fn fetch_limit(&self) -> i64 {
        i64::from(self.limit) + 1
    }
}

#[derive(Clone, Debug)]
pub struct CreateHoliday {
    pub occurs_on: String,
    pub name: String,
    pub kind: String,
}

#[derive(Clone, Debug, Default)]
pub struct UpdateHoliday {
    pub occurs_on: Option<Option<String>>,
    pub name: Option<Option<String>>,
    pub kind: Option<Option<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedHoliday {
    pub occurs_on: String,
    pub name: String,
    pub kind: String,
}

#[derive(Clone)]
pub struct HolidayService {
    pool: PgPool,
}

impl HolidayService {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Lists org holidays ordered by `occurs_on ASC, id ASC`. Any active member including a guest
    /// may read.
    pub async fn list(
        &self,
        caller: &Caller,
        query: ListHolidaysQuery,
    ) -> Result<Page<Holiday>, ContactsError> {
        let fetch_limit = query.fetch_limit();
        let (after_date, after_id) = match &query.after {
            Some((d, id)) => (Some(d.as_str()), Some(*id)),
            None => (None, None),
        };

        let rows: Vec<HolidayRow> = sqlx::query_as(
            "SELECT id, to_char(occurs_on, 'YYYY-MM-DD') AS occurs_on, name, kind, \
                    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
             FROM org_holidays \
             WHERE org_id = $1 \
               AND ($2::date IS NULL OR occurs_on >= $2::date) \
               AND ($3::date IS NULL OR occurs_on <= $3::date) \
               AND ($4::date IS NULL OR (occurs_on, id) > ($4::date, $5::uuid)) \
             ORDER BY occurs_on ASC, id ASC \
             LIMIT $6",
        )
        .bind(caller.org_id)
        .bind(query.from_on.as_deref())
        .bind(query.to_on.as_deref())
        .bind(after_date)
        .bind(after_id)
        .bind(fetch_limit)
        .fetch_all(&self.pool)
        .await?;

        let mut data: Vec<Holiday> = rows.into_iter().map(HolidayRow::into_domain).collect();
        let limit = usize::try_from(query.limit).unwrap_or(usize::MAX);
        let next_cursor = if data.len() > limit {
            data.truncate(limit);
            data.last()
                .map(|h| encode_holiday_cursor(&h.occurs_on, h.id))
        } else {
            None
        };

        Ok(Page { data, next_cursor })
    }

    /// Creates a holiday for the caller's org. Owners and admins only.
    pub async fn create(
        &self,
        caller: &Caller,
        input: CreateHoliday,
    ) -> Result<Holiday, ContactsError> {
        self.create_with_id(caller, Uuid::now_v7(), input).await
    }

    /// Creates a holiday with an explicit id (for `seed-dev` only).
    pub async fn create_with_id(
        &self,
        caller: &Caller,
        id: Uuid,
        input: CreateHoliday,
    ) -> Result<Holiday, ContactsError> {
        caller.require_org_admin()?;
        let valid = validate_create_holiday(&input)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;

        let row: HolidayRow = sqlx::query_as(
            "INSERT INTO org_holidays (id, org_id, occurs_on, name, kind) \
             VALUES ($1, $2, $3::date, $4, $5) \
             RETURNING id, to_char(occurs_on, 'YYYY-MM-DD') AS occurs_on, name, kind, \
                       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at",
        )
        .bind(id)
        .bind(caller.org_id)
        .bind(&valid.occurs_on)
        .bind(&valid.name)
        .bind(&valid.kind)
        .fetch_one(&mut *tx)
        .await
        .map_err(map_holiday_db_error)?;

        caller
            .audit(
                &mut tx,
                "calendar.holiday_created",
                "org_holiday",
                id,
                json!({}),
            )
            .await?;

        tx.commit().await?;
        Ok(row.into_domain())
    }

    /// Partially updates a holiday. A no-op patch returns `200` with no write and no audit.
    pub async fn update(
        &self,
        caller: &Caller,
        holiday_id: Uuid,
        input: UpdateHoliday,
    ) -> Result<Holiday, ContactsError> {
        caller.require_org_admin()?;
        let patch = validate_update_holiday(&input)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;

        let existing = lock_holiday(&mut tx, caller.org_id, holiday_id)
            .await?
            .ok_or(ContactsError::NotFound)?;

        let next_occurs_on = patch
            .occurs_on
            .unwrap_or_else(|| existing.occurs_on.clone());
        let next_name = patch.name.unwrap_or_else(|| existing.name.clone());
        let next_kind = patch.kind.unwrap_or_else(|| existing.kind.clone());

        let mut changed_fields: Vec<&'static str> = Vec::new();
        if next_occurs_on != existing.occurs_on {
            changed_fields.push("occursOn");
        }
        if next_name != existing.name {
            changed_fields.push("name");
        }
        if next_kind != existing.kind {
            changed_fields.push("kind");
        }

        if changed_fields.is_empty() {
            tx.commit().await?;
            return Ok(existing.into_domain());
        }

        let updated: HolidayRow = sqlx::query_as(
            "UPDATE org_holidays \
             SET occurs_on = $3::date, name = $4, kind = $5, updated_at = now() \
             WHERE org_id = $1 AND id = $2 \
             RETURNING id, to_char(occurs_on, 'YYYY-MM-DD') AS occurs_on, name, kind, \
                       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at",
        )
        .bind(caller.org_id)
        .bind(holiday_id)
        .bind(&next_occurs_on)
        .bind(&next_name)
        .bind(&next_kind)
        .fetch_one(&mut *tx)
        .await
        .map_err(map_holiday_db_error)?;

        caller
            .audit(
                &mut tx,
                "calendar.holiday_updated",
                "org_holiday",
                holiday_id,
                json!({ "fields": changed_fields }),
            )
            .await?;

        tx.commit().await?;
        Ok(updated.into_domain())
    }

    /// Deletes a holiday in the caller's org. Owners and admins only.
    pub async fn delete(&self, caller: &Caller, holiday_id: Uuid) -> Result<(), ContactsError> {
        caller.require_org_admin()?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;

        let deleted: Option<(Uuid,)> =
            sqlx::query_as("DELETE FROM org_holidays WHERE org_id = $1 AND id = $2 RETURNING id")
                .bind(caller.org_id)
                .bind(holiday_id)
                .fetch_optional(&mut *tx)
                .await?;

        if deleted.is_none() {
            return Err(ContactsError::NotFound);
        }

        caller
            .audit(
                &mut tx,
                "calendar.holiday_deleted",
                "org_holiday",
                holiday_id,
                json!({}),
            )
            .await?;

        tx.commit().await?;
        Ok(())
    }
}

/// Validates a holiday creation payload, collecting all field errors together.
pub fn validate_create_holiday(input: &CreateHoliday) -> Result<ValidatedHoliday, ContactsError> {
    let mut errors = Vec::new();
    let occurs_on = validate_occurs_on(&input.occurs_on, &mut errors);
    let name = validate_holiday_name(&input.name, &mut errors);
    let kind = validate_holiday_kind(&input.kind, &mut errors);

    if let (Some(occurs_on), Some(name), Some(kind)) = (occurs_on, name, kind)
        && errors.is_empty()
    {
        Ok(ValidatedHoliday {
            occurs_on,
            name,
            kind,
        })
    } else {
        Err(ContactsError::Invalid(errors))
    }
}

#[derive(Clone, Debug, Default)]
struct ValidatedHolidayPatch {
    occurs_on: Option<String>,
    name: Option<String>,
    kind: Option<String>,
}

fn validate_update_holiday(input: &UpdateHoliday) -> Result<ValidatedHolidayPatch, ContactsError> {
    let mut errors = Vec::new();

    let occurs_on = match &input.occurs_on {
        None => None,
        Some(None) => {
            errors.push(field_error("/occursOn", "invalid", "Use YYYY-MM-DD."));
            None
        }
        Some(Some(raw)) => validate_occurs_on(raw, &mut errors),
    };

    let name = match &input.name {
        None => None,
        Some(None) => {
            errors.push(field_error(
                "/name",
                "invalid",
                "Enter a holiday name between 1 and 120 characters.",
            ));
            None
        }
        Some(Some(raw)) => validate_holiday_name(raw, &mut errors),
    };

    let kind = match &input.kind {
        None => None,
        Some(None) => {
            errors.push(field_error(
                "/kind",
                "invalid",
                "Use \"public\" or \"company\".",
            ));
            None
        }
        Some(Some(raw)) => validate_holiday_kind(raw, &mut errors),
    };

    if errors.is_empty() {
        Ok(ValidatedHolidayPatch {
            occurs_on,
            name,
            kind,
        })
    } else {
        Err(ContactsError::Invalid(errors))
    }
}

fn validate_occurs_on(raw: &str, errors: &mut Vec<FieldError>) -> Option<String> {
    match parse_date(raw) {
        Ok(d) => Some(format_date(d)),
        Err(msg) => {
            errors.push(field_error("/occursOn", "invalid", msg));
            None
        }
    }
}

fn validate_holiday_name(raw: &str, errors: &mut Vec<FieldError>) -> Option<String> {
    let trimmed = raw.trim();
    let len = trimmed.chars().count();
    if len == 0 || len > MAX_HOLIDAY_NAME_LEN || trimmed.chars().any(char::is_control) {
        errors.push(field_error(
            "/name",
            "invalid",
            "Enter a holiday name between 1 and 120 characters without control characters.",
        ));
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn validate_holiday_kind(raw: &str, errors: &mut Vec<FieldError>) -> Option<String> {
    if raw == "public" || raw == "company" {
        Some(raw.to_owned())
    } else {
        errors.push(field_error(
            "/kind",
            "invalid",
            "Use \"public\" or \"company\".",
        ));
        None
    }
}

fn parse_optional_query_date(
    param: &str,
    raw: Option<&str>,
    errors: &mut Vec<FieldError>,
) -> Option<Date> {
    let raw = raw?;
    match parse_date(raw) {
        Ok(d) => Some(d),
        Err(msg) => {
            errors.push(field_error(param, "invalid", msg));
            None
        }
    }
}

fn encode_holiday_cursor(occurs_on: &str, id: Uuid) -> String {
    let mut buf = [0_u8; 26];
    let (date_slot, id_slot) = buf.split_at_mut(10);
    date_slot.copy_from_slice(occurs_on.as_bytes());
    id_slot.copy_from_slice(id.as_bytes());
    Base64UrlUnpadded::encode_string(&buf)
}

fn decode_holiday_cursor(raw: &str) -> Option<(String, Uuid)> {
    let bytes = Base64UrlUnpadded::decode_vec(raw).ok()?;
    if bytes.len() != 26 {
        return None;
    }
    let date_bytes = bytes.get(0..10)?;
    let id_bytes = bytes.get(10..26)?;
    let date_str = std::str::from_utf8(date_bytes).ok()?;
    let date = parse_date(date_str).ok()?;
    let id = Uuid::from_slice(id_bytes).ok()?;
    Some((format_date(date), id))
}

async fn lock_holiday(
    tx: &mut PgConnection,
    org_id: Uuid,
    holiday_id: Uuid,
) -> Result<Option<HolidayRow>, sqlx::Error> {
    sqlx::query_as(
        "SELECT id, to_char(occurs_on, 'YYYY-MM-DD') AS occurs_on, name, kind, \
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
         FROM org_holidays \
         WHERE org_id = $1 AND id = $2 \
         FOR UPDATE",
    )
    .bind(org_id)
    .bind(holiday_id)
    .fetch_optional(tx)
    .await
}

fn map_holiday_db_error(err: sqlx::Error) -> ContactsError {
    match &err {
        sqlx::Error::Database(db_err) if db_err.constraint() == Some(UQ_ORG_HOLIDAY_DAY) => {
            ContactsError::Conflict("A holiday already exists on that date.")
        }
        _ => ContactsError::Database(err),
    }
}

#[derive(sqlx::FromRow)]
struct HolidayRow {
    id: Uuid,
    occurs_on: String,
    name: String,
    kind: String,
    created_at: String,
    updated_at: String,
}

impl HolidayRow {
    fn into_domain(self) -> Holiday {
        Holiday {
            id: self.id,
            occurs_on: self.occurs_on,
            name: self.name,
            kind: self.kind,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

fn field_error(field: &str, code: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: code.to_owned(),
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
            ContactsError::Invalid(errors) => {
                let mut f: Vec<String> = errors.into_iter().map(|e| e.field).collect();
                f.sort();
                f
            }
            other => panic!("expected Invalid, got {other:?}"),
        }
    }

    #[test]
    fn query_parses_dates_range_limit_and_cursor() {
        let q = ListHolidaysQuery::parse(Some("2027-01-01"), Some("2027-12-31"), Some("250"), None)
            .unwrap();
        assert_eq!(q.limit, MAX_LIMIT);
        assert_eq!(q.from_on.as_deref(), Some("2027-01-01"));
        assert_eq!(q.to_on.as_deref(), Some("2027-12-31"));

        let id = Uuid::now_v7();
        let cursor = encode_holiday_cursor("2027-06-01", id);
        let q2 = ListHolidaysQuery::parse(None, None, None, Some(&cursor)).unwrap();
        assert_eq!(q2.after, Some(("2027-06-01".to_owned(), id)));

        let bad_cursor_date = Base64UrlUnpadded::encode_string(
            &[b"2027-02-30".as_slice(), id.as_bytes().as_slice()].concat(),
        );
        assert_eq!(
            fields(ListHolidaysQuery::parse(None, None, None, Some(&bad_cursor_date)).unwrap_err()),
            ["cursor"]
        );

        let err = ListHolidaysQuery::parse(
            Some("2027-03-02"),
            Some("2027-03-01"),
            Some("0"),
            Some("bad"),
        )
        .unwrap_err();
        assert_eq!(fields(err), ["cursor", "limit", "toOn"]);
    }

    #[test]
    fn validates_holiday_create_and_update() {
        let err = validate_create_holiday(&CreateHoliday {
            occurs_on: "2027-13-01".to_owned(),
            name: "   ".to_owned(),
            kind: "bank".to_owned(),
        })
        .unwrap_err();
        assert_eq!(fields(err), ["/kind", "/name", "/occursOn"]);

        let ok = validate_create_holiday(&CreateHoliday {
            occurs_on: "2027-08-17".to_owned(),
            name: "  Independence Day  ".to_owned(),
            kind: "public".to_owned(),
        })
        .unwrap();
        assert_eq!(ok.name, "Independence Day");

        let null_err = validate_update_holiday(&UpdateHoliday {
            occurs_on: Some(None),
            name: Some(None),
            kind: Some(None),
        })
        .unwrap_err();
        assert_eq!(fields(null_err), ["/kind", "/name", "/occursOn"]);
    }
}
