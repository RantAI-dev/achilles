//! Removing one team's calendar events inside a team delete: the families
//! of the team's rows are locked master first, then exceptions in id order
//! (the order calendar writes take), the rows are read, deleted and read
//! again under the team lock, and the difference becomes meeting notices
//! due at once for the job runner. A family whose master belongs to the
//! team goes whole through the series cascade; a family where only an
//! exception belongs to the team loses that row and its meeting gets a
//! cancel while the series meeting gets a roster sync.

use achilles_core::meetings::BoxFuture;
use achilles_core::team_events::{TeamEventsError, TeamEventsRemoval};
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::reminders::{cancel_event_reminder, recompute_event_reminder};

use super::conference_link::achilles_meeting_id;
use super::meeting_notice::{PendingNotice, insert_pending_notices_with_delay};
use super::series_meetings::{compare, read_family};

/// Stateless removal port bound by `achilles-server`; the connection
/// carries all state.
#[derive(Clone, Copy, Debug, Default)]
pub struct PgTeamEventsRemoval;

impl PgTeamEventsRemoval {
    #[must_use]
    pub fn new() -> Self {
        Self
    }
}

fn map_err(err: sqlx::Error) -> TeamEventsError {
    let is_retryable = matches!(
        &err,
        sqlx::Error::Database(db) if matches!(db.code().as_deref(), Some("40P01") | Some("40001"))
    );
    TeamEventsError {
        message: err.to_string(),
        is_retryable,
    }
}

/// The master id of every family holding a row of `team_id`, in id order.
async fn find_family_ids(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
) -> Result<Vec<Uuid>, TeamEventsError> {
    sqlx::query_scalar::<_, Uuid>(
        "SELECT DISTINCT COALESCE(series_id, id) AS master_id \
         FROM calendar_events \
         WHERE org_id = $1 AND team_id = $2 \
         ORDER BY master_id ASC",
    )
    .bind(org_id)
    .bind(team_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(map_err)
}

/// Locks the masters in id order, then every exception of those families
/// in id order. Only `calendar_events` rows are locked.
async fn lock_families(
    conn: &mut PgConnection,
    org_id: Uuid,
    master_ids: &[Uuid],
) -> Result<(), TeamEventsError> {
    if master_ids.is_empty() {
        return Ok(());
    }
    sqlx::query_scalar::<_, Uuid>(
        "SELECT e.id FROM calendar_events e \
         WHERE e.org_id = $1 AND e.id = ANY($2) \
         ORDER BY e.id ASC FOR UPDATE OF e",
    )
    .bind(org_id)
    .bind(master_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(map_err)?;
    sqlx::query_scalar::<_, Uuid>(
        "SELECT e.id FROM calendar_events e \
         WHERE e.org_id = $1 AND e.series_id = ANY($2) \
         ORDER BY e.id ASC FOR UPDATE OF e",
    )
    .bind(org_id)
    .bind(master_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(map_err)?;
    Ok(())
}

async fn find_and_lock(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
) -> Result<Vec<Uuid>, TeamEventsError> {
    let master_ids = find_family_ids(conn, org_id, team_id).await?;
    lock_families(conn, org_id, &master_ids).await?;
    Ok(master_ids)
}

impl TeamEventsRemoval<PgConnection> for PgTeamEventsRemoval {
    fn lock_team_events<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>> {
        Box::pin(async move { find_and_lock(conn, org_id, team_id).await.map(|_| ()) })
    }

    fn remove_team_events<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>> {
        Box::pin(async move { remove_team_events(conn, org_id, team_id).await })
    }
}

async fn remove_team_events(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
) -> Result<(), TeamEventsError> {
    // Rows may have entered since the caller locked the families before
    // taking the team lock, so find and lock again; the team lock the
    // caller now holds keeps any later row out.
    let master_ids = find_and_lock(conn, org_id, team_id).await?;

    let mut notices: Vec<PendingNotice> = Vec::new();
    for master_id in master_ids {
        remove_family(conn, org_id, team_id, master_id, &mut notices).await?;
    }

    insert_pending_notices_with_delay(conn, org_id, &notices, 0)
        .await
        .map_err(map_err)
}

async fn remove_family(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
    master_id: Uuid,
    notices: &mut Vec<PendingNotice>,
) -> Result<(), TeamEventsError> {
    // One statement after the locks decides this family's shape: which
    // rows the delete takes, and whether any row names an Achilles meeting
    // (a family without a link needs no snapshot pair).
    let rows: Vec<(Uuid, bool, Option<Value>)> = sqlx::query_as(
        "SELECT id, COALESCE(team_id = $3, false) AS is_team_row, conference \
         FROM calendar_events \
         WHERE org_id = $1 AND (id = $2 OR series_id = $2) \
         ORDER BY id ASC",
    )
    .bind(org_id)
    .bind(master_id)
    .bind(team_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(map_err)?;

    let master_deleted = rows
        .iter()
        .any(|(id, is_team_row, _)| *id == master_id && *is_team_row);
    let exception_deleted = rows
        .iter()
        .any(|(id, is_team_row, _)| *id != master_id && *is_team_row);
    let has_link = rows
        .iter()
        .any(|(_, _, conference)| achilles_meeting_id(conference.as_ref()).is_some());

    let before = if has_link {
        Some(
            read_family(conn, org_id, master_id)
                .await
                .map_err(map_err)?,
        )
    } else {
        None
    };

    sqlx::query(
        "DELETE FROM calendar_events \
         WHERE org_id = $1 AND team_id = $2 AND (id = $3 OR series_id = $3)",
    )
    .bind(org_id)
    .bind(team_id)
    .bind(master_id)
    .execute(&mut *conn)
    .await
    .map_err(map_err)?;

    if let Some(before) = before {
        let after = read_family(conn, org_id, master_id)
            .await
            .map_err(map_err)?;
        notices.extend(compare(&before, &after).notices);
    }

    if master_deleted {
        cancel_event_reminder(conn, org_id, master_id)
            .await
            .map_err(map_err)?;
    } else if exception_deleted {
        recompute_event_reminder(conn, org_id, master_id)
            .await
            .map_err(map_err)?;
    }
    Ok(())
}
