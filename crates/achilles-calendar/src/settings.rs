//! Organization calendar settings: working hours, week start and default time zone.

use achilles_contacts::profile::{
    EncodedWorkingHours, WorkingHours, decode_working_hours, validate_working_hours,
};
use achilles_contacts::time_zones::is_valid as is_valid_time_zone;
use achilles_contacts::{Caller, ContactsError};
use achilles_core::error::FieldError;
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

pub const DEFAULT_WORK_DAYS_MASK: i16 = 0b0001_1111; // Monday..=Friday (bits 0..=4)
pub const DEFAULT_WORK_START_MIN: i16 = 9 * 60;
pub const DEFAULT_WORK_END_MIN: i16 = 18 * 60;
pub const DEFAULT_WEEK_STARTS_ON: &str = "monday";
pub const DEFAULT_TIME_ZONE: &str = "Asia/Jakarta";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CalendarSettings {
    pub working_hours: WorkingHours,
    pub week_starts_on: String,
    pub default_time_zone: String,
    pub updated_at: Option<String>,
}

impl Default for CalendarSettings {
    fn default() -> Self {
        Self {
            working_hours: WorkingHours {
                days: vec![1, 2, 3, 4, 5],
                start: "09:00".to_owned(),
                end: "18:00".to_owned(),
            },
            week_starts_on: DEFAULT_WEEK_STARTS_ON.to_owned(),
            default_time_zone: DEFAULT_TIME_ZONE.to_owned(),
            updated_at: None,
        }
    }
}

/// Partial update to organization calendar settings. `None` leaves the field unchanged;
/// `Some(None)` is rejected with `400`.
#[derive(Clone, Debug, Default)]
pub struct UpdateCalendarSettings {
    pub working_hours: Option<Option<WorkingHours>>,
    pub week_starts_on: Option<Option<String>>,
    pub default_time_zone: Option<Option<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedSettingsPatch {
    pub working_hours: Option<EncodedWorkingHours>,
    pub week_starts_on: Option<String>,
    pub default_time_zone: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedSeedSettings {
    pub working_hours: EncodedWorkingHours,
    pub week_starts_on: String,
    pub default_time_zone: String,
}

#[derive(Clone)]
pub struct SettingsService {
    pool: PgPool,
}

impl SettingsService {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Reads the org's calendar settings, or the in-code defaults when no row exists yet.
    /// Any active member including a guest may read.
    pub async fn get(&self, caller: &Caller) -> Result<CalendarSettings, ContactsError> {
        let row: Option<SettingsRow> = sqlx::query_as(
            "SELECT work_days, work_start_min, work_end_min, week_starts_on, default_time_zone, \
                    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
             FROM org_calendar_settings \
             WHERE org_id = $1",
        )
        .bind(caller.org_id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(match row {
            Some(r) => r.into_domain(),
            None => CalendarSettings::default(),
        })
    }

    /// Partially updates the org's calendar settings. Owners and admins only.
    pub async fn update(
        &self,
        caller: &Caller,
        input: UpdateCalendarSettings,
    ) -> Result<CalendarSettings, ContactsError> {
        caller.require_org_admin()?;
        let patch = validate_settings_patch(&input)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;

        let existing = lock_or_init_settings(&mut tx, caller.org_id).await?;

        let mut changed_fields: Vec<&'static str> = Vec::new();
        let next_wh = match patch.working_hours {
            Some(wh) => {
                changed_fields.push("workingHours");
                wh
            }
            None => EncodedWorkingHours {
                days_mask: existing.work_days,
                start_min: existing.work_start_min,
                end_min: existing.work_end_min,
            },
        };
        let next_week_start = match patch.week_starts_on {
            Some(w) => {
                changed_fields.push("weekStartsOn");
                w
            }
            None => existing.week_starts_on,
        };
        let next_tz = match patch.default_time_zone {
            Some(tz) => {
                changed_fields.push("defaultTimeZone");
                tz
            }
            None => existing.default_time_zone,
        };

        let updated: SettingsRow = sqlx::query_as(
            "UPDATE org_calendar_settings \
             SET work_days = $2, work_start_min = $3, work_end_min = $4, \
                 week_starts_on = $5, default_time_zone = $6, updated_at = now() \
             WHERE org_id = $1 \
             RETURNING work_days, work_start_min, work_end_min, week_starts_on, default_time_zone, \
                       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at",
        )
        .bind(caller.org_id)
        .bind(next_wh.days_mask)
        .bind(next_wh.start_min)
        .bind(next_wh.end_min)
        .bind(&next_week_start)
        .bind(&next_tz)
        .fetch_one(&mut *tx)
        .await?;

        caller
            .audit(
                &mut tx,
                "calendar.settings_updated",
                "org_calendar_settings",
                existing.id,
                json!({ "fields": changed_fields }),
            )
            .await?;

        tx.commit().await?;
        Ok(updated.into_domain())
    }

    /// Inserts the initial calendar settings row with a deterministic id (for `seed-dev` only).
    pub async fn seed_with_id(
        &self,
        caller: &Caller,
        id: Uuid,
        working_hours: WorkingHours,
        week_starts_on: String,
        default_time_zone: String,
    ) -> Result<CalendarSettings, ContactsError> {
        caller.require_org_admin()?;
        let validated =
            validate_seed_settings(&working_hours, &week_starts_on, &default_time_zone)?;

        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;

        let row: SettingsRow = sqlx::query_as(
            "INSERT INTO org_calendar_settings \
                (id, org_id, work_days, work_start_min, work_end_min, week_starts_on, default_time_zone) \
             VALUES ($1, $2, $3, $4, $5, $6, $7) \
             RETURNING work_days, work_start_min, work_end_min, week_starts_on, default_time_zone, \
                       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at",
        )
        .bind(id)
        .bind(caller.org_id)
        .bind(validated.working_hours.days_mask)
        .bind(validated.working_hours.start_min)
        .bind(validated.working_hours.end_min)
        .bind(&validated.week_starts_on)
        .bind(&validated.default_time_zone)
        .fetch_one(&mut *tx)
        .await?;

        caller
            .audit(
                &mut tx,
                "calendar.settings_updated",
                "org_calendar_settings",
                id,
                json!({ "fields": ["workingHours", "weekStartsOn", "defaultTimeZone"] }),
            )
            .await?;

        tx.commit().await?;
        Ok(row.into_domain())
    }
}

/// Validates a partial settings update, reporting every invalid field together.
pub fn validate_settings_patch(
    input: &UpdateCalendarSettings,
) -> Result<ValidatedSettingsPatch, ContactsError> {
    let mut errors = Vec::new();

    let working_hours = match &input.working_hours {
        None => None,
        Some(None) => {
            errors.push(field_error(
                "/workingHours",
                "invalid",
                "Working hours cannot be null.",
            ));
            None
        }
        Some(Some(wh)) => validate_working_hours(wh, &mut errors),
    };

    let week_starts_on = match &input.week_starts_on {
        None => None,
        Some(None) => {
            errors.push(field_error(
                "/weekStartsOn",
                "invalid",
                "Use \"monday\" or \"sunday\".",
            ));
            None
        }
        Some(Some(w)) => validate_week_starts_on(w, &mut errors),
    };

    let default_time_zone = match &input.default_time_zone {
        None => None,
        Some(None) => {
            errors.push(field_error(
                "/defaultTimeZone",
                "invalid",
                "Use a valid IANA time zone.",
            ));
            None
        }
        Some(Some(tz)) => validate_time_zone(tz, &mut errors),
    };

    if errors.is_empty() {
        Ok(ValidatedSettingsPatch {
            working_hours,
            week_starts_on,
            default_time_zone,
        })
    } else {
        Err(ContactsError::Invalid(errors))
    }
}

/// Validates complete settings for `seed-dev`.
pub fn validate_seed_settings(
    working_hours: &WorkingHours,
    week_starts_on: &str,
    default_time_zone: &str,
) -> Result<ValidatedSeedSettings, ContactsError> {
    let mut errors = Vec::new();
    let encoded_wh = validate_working_hours(working_hours, &mut errors);
    let week_start = validate_week_starts_on(week_starts_on, &mut errors);
    let tz = validate_time_zone(default_time_zone, &mut errors);

    if let (Some(wh), Some(w), Some(tz)) = (encoded_wh, week_start, tz)
        && errors.is_empty()
    {
        Ok(ValidatedSeedSettings {
            working_hours: wh,
            week_starts_on: w,
            default_time_zone: tz,
        })
    } else {
        Err(ContactsError::Invalid(errors))
    }
}

fn validate_week_starts_on(raw: &str, errors: &mut Vec<FieldError>) -> Option<String> {
    if raw == "monday" || raw == "sunday" {
        Some(raw.to_owned())
    } else {
        errors.push(field_error(
            "/weekStartsOn",
            "invalid",
            "Use \"monday\" or \"sunday\".",
        ));
        None
    }
}

fn validate_time_zone(raw: &str, errors: &mut Vec<FieldError>) -> Option<String> {
    if is_valid_time_zone(raw) {
        Some(raw.to_owned())
    } else {
        errors.push(field_error(
            "/defaultTimeZone",
            "invalid",
            "Use a valid IANA time zone.",
        ));
        None
    }
}

async fn lock_or_init_settings(
    tx: &mut PgConnection,
    org_id: Uuid,
) -> Result<LockedSettingsRow, ContactsError> {
    // Insert defaults first so two concurrent first-time patches serialize on the row lock
    // instead of racing on an upsert and overwriting each other's partial update.
    sqlx::query(
        "INSERT INTO org_calendar_settings \
            (id, org_id, work_days, work_start_min, work_end_min, week_starts_on, default_time_zone) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) \
         ON CONFLICT (org_id) DO NOTHING",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(DEFAULT_WORK_DAYS_MASK)
    .bind(DEFAULT_WORK_START_MIN)
    .bind(DEFAULT_WORK_END_MIN)
    .bind(DEFAULT_WEEK_STARTS_ON)
    .bind(DEFAULT_TIME_ZONE)
    .execute(&mut *tx)
    .await?;

    let row: LockedSettingsRow = sqlx::query_as(
        "SELECT id, work_days, work_start_min, work_end_min, week_starts_on, default_time_zone \
         FROM org_calendar_settings \
         WHERE org_id = $1 \
         FOR UPDATE",
    )
    .bind(org_id)
    .fetch_one(&mut *tx)
    .await?;

    Ok(row)
}

#[derive(sqlx::FromRow)]
struct LockedSettingsRow {
    id: Uuid,
    work_days: i16,
    work_start_min: i16,
    work_end_min: i16,
    week_starts_on: String,
    default_time_zone: String,
}

#[derive(sqlx::FromRow)]
struct SettingsRow {
    work_days: i16,
    work_start_min: i16,
    work_end_min: i16,
    week_starts_on: String,
    default_time_zone: String,
    updated_at: Option<String>,
}

impl SettingsRow {
    fn into_domain(self) -> CalendarSettings {
        let working_hours = decode_working_hours(
            Some(self.work_days),
            Some(self.work_start_min),
            Some(self.work_end_min),
        )
        .unwrap_or_else(|| CalendarSettings::default().working_hours);
        CalendarSettings {
            working_hours,
            week_starts_on: self.week_starts_on,
            default_time_zone: self.default_time_zone,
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
    fn reports_all_bad_settings_fields_together() {
        let err = validate_settings_patch(&UpdateCalendarSettings {
            working_hours: Some(Some(WorkingHours {
                days: vec![0, 8],
                start: "25:00".to_owned(),
                end: "18:00".to_owned(),
            })),
            week_starts_on: Some(Some("friday".to_owned())),
            default_time_zone: Some(Some("Mars/Olympus".to_owned())),
        })
        .unwrap_err();
        assert_eq!(
            fields(err),
            [
                "/defaultTimeZone",
                "/weekStartsOn",
                "/workingHours/days",
                "/workingHours/start",
            ]
        );
    }

    #[test]
    fn rejects_null_fields_and_invalid_time_zones() {
        let null_err = validate_settings_patch(&UpdateCalendarSettings {
            working_hours: Some(None),
            week_starts_on: Some(None),
            default_time_zone: Some(None),
        })
        .unwrap_err();
        assert_eq!(
            fields(null_err),
            ["/defaultTimeZone", "/weekStartsOn", "/workingHours"]
        );

        for bad_tz in ["America/Coyhaique", "asia/jakarta", "GMT+7", ""] {
            let err = validate_settings_patch(&UpdateCalendarSettings {
                default_time_zone: Some(Some(bad_tz.to_owned())),
                ..Default::default()
            })
            .unwrap_err();
            assert_eq!(fields(err), ["/defaultTimeZone"]);
        }
    }
}
