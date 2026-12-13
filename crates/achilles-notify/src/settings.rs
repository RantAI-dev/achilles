//! Per-user, per-org Do Not Disturb settings validation and storage.

use std::time::SystemTime;

use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::error::NotifyError;
use crate::time::{InstantError, ParsedInstant};
use crate::types::NotificationSettings;

/// Pure DND active rule: active iff `is_dnd_enabled` and (`dnd_ends_at` is absent or strictly after `now`).
#[must_use]
pub fn is_dnd_active(
    is_dnd_enabled: bool,
    dnd_ends_at: Option<&ParsedInstant>,
    now: SystemTime,
) -> bool {
    is_dnd_enabled && dnd_ends_at.is_none_or(|ends_at| ends_at.is_after(now))
}

/// Validates a `PUT /v1/notification-settings` request against `now`.
pub(crate) fn validate_settings_update(
    is_dnd_enabled: bool,
    dnd_ends_at_raw: Option<&str>,
    now: SystemTime,
) -> Result<Option<ParsedInstant>, NotifyError> {
    let Some(raw) = dnd_ends_at_raw else {
        return Ok(None);
    };
    if !is_dnd_enabled {
        return Err(NotifyError::field(
            "/dndEndsAt",
            "invalid",
            "dndEndsAt must be null when DND is disabled.",
        ));
    }
    let parsed = ParsedInstant::parse_rfc3339(raw).map_err(|InstantError| {
        NotifyError::field(
            "/dndEndsAt",
            "invalid",
            "Use a valid RFC 3339 instant after now.",
        )
    })?;
    if !parsed.is_after(now) {
        return Err(NotifyError::field(
            "/dndEndsAt",
            "invalid",
            "dndEndsAt must be in the future.",
        ));
    }
    Ok(Some(parsed))
}

pub(crate) async fn fetch_settings(
    pool: &PgPool,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<NotificationSettings, NotifyError> {
    let row = sqlx::query(
        "SELECT is_dnd_enabled, \
                to_char(dnd_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS dnd_ends_at, \
                (is_dnd_enabled AND (dnd_ends_at IS NULL OR dnd_ends_at > now())) AS is_dnd_active \
         FROM notification_settings \
         WHERE org_id = $1 AND user_id = $2",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;

    match row {
        Some(row) => Ok(NotificationSettings {
            is_dnd_enabled: row.try_get("is_dnd_enabled")?,
            dnd_ends_at: row.try_get("dnd_ends_at")?,
            is_dnd_active: row.try_get("is_dnd_active")?,
        }),
        None => Ok(NotificationSettings {
            is_dnd_enabled: false,
            dnd_ends_at: None,
            is_dnd_active: false,
        }),
    }
}

pub(crate) async fn upsert_settings<'e, E>(
    executor: E,
    org_id: Uuid,
    user_id: Uuid,
    is_dnd_enabled: bool,
    dnd_ends_at: Option<&ParsedInstant>,
) -> Result<NotificationSettings, NotifyError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let row = sqlx::query(
        "INSERT INTO notification_settings (id, org_id, user_id, is_dnd_enabled, dnd_ends_at) \
         VALUES ($1, $2, $3, $4, $5::timestamptz) \
         ON CONFLICT (org_id, user_id) DO UPDATE \
         SET is_dnd_enabled = EXCLUDED.is_dnd_enabled, \
             dnd_ends_at = EXCLUDED.dnd_ends_at, \
             updated_at = now() \
         RETURNING is_dnd_enabled, \
                   to_char(dnd_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS dnd_ends_at, \
                   (is_dnd_enabled AND (dnd_ends_at IS NULL OR dnd_ends_at > now())) AS is_dnd_active",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(user_id)
    .bind(is_dnd_enabled)
    .bind(dnd_ends_at.map(ParsedInstant::pg_utc))
    .fetch_one(executor)
    .await?;

    Ok(NotificationSettings {
        is_dnd_enabled: row.try_get("is_dnd_enabled")?,
        dnd_ends_at: row.try_get("dnd_ends_at")?,
        is_dnd_active: row.try_get("is_dnd_active")?,
    })
}

/// The users in `user_ids` whose Do Not Disturb is active in `org_id` now, read on `conn` (the
/// caller's open transaction). Calls ring these users silently (W3-7).
pub async fn dnd_active_user_ids(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_ids: &[Uuid],
) -> Result<std::collections::HashSet<Uuid>, sqlx::Error> {
    if user_ids.is_empty() {
        return Ok(std::collections::HashSet::new());
    }
    let rows: Vec<Uuid> = sqlx::query_scalar(
        "SELECT user_id \
         FROM notification_settings \
         WHERE org_id = $1 \
           AND user_id = ANY($2) \
           AND is_dnd_enabled \
           AND (dnd_ends_at IS NULL OR dnd_ends_at > now())",
    )
    .bind(org_id)
    .bind(user_ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().collect())
}

pub(crate) async fn is_dnd_active_in_tx(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT COALESCE( \
             (SELECT is_dnd_enabled AND (dnd_ends_at IS NULL OR dnd_ends_at > now()) \
              FROM notification_settings \
              WHERE org_id = $1 AND user_id = $2), \
             false \
         )",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn dnd_active_rule_respects_enabled_and_end_time() {
        let now = SystemTime::now();
        let future = ParsedInstant::parse_rfc3339("2099-01-01T00:00:00.000Z").unwrap();
        let past = ParsedInstant::parse_rfc3339("2000-01-01T00:00:00.000Z").unwrap();

        assert!(!is_dnd_active(false, None, now));
        assert!(!is_dnd_active(false, Some(&future), now));
        assert!(is_dnd_active(true, None, now));
        assert!(is_dnd_active(true, Some(&future), now));
        assert!(!is_dnd_active(true, Some(&past), now));
    }

    #[test]
    fn validate_settings_update_enforces_future_and_disabled_rules() {
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        assert!(
            validate_settings_update(false, None, now)
                .unwrap()
                .is_none()
        );
        assert!(validate_settings_update(true, None, now).unwrap().is_none());
        assert!(validate_settings_update(false, Some("2099-01-01T00:00:00Z"), now).is_err());
        assert!(validate_settings_update(true, Some("2020-01-01T00:00:00Z"), now).is_err());
        assert!(validate_settings_update(true, Some("not-a-date"), now).is_err());
        assert!(validate_settings_update(true, Some("2099-01-01T00:00:00Z"), now).is_ok());
    }
}
