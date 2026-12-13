//! Removing one team's calendar events inside a team delete: the families
//! of the team's rows are locked master first, then exceptions in id order
//! (the order calendar writes take), the rows are read, deleted and read
//! again under the team lock, and the difference becomes meeting notices
//! due at once for the job runner. A family whose master belongs to the
//! team goes whole through the series cascade; a family where only an
//! exception belongs to the team loses that row and its meeting gets a
//! cancel while the series meeting gets a roster sync. A cancelled
//! exception of the team under a surviving master stays, moved to the
//! personal layer without a team, so the cancelled occurrence does not
//! come back to life.

use std::collections::BTreeMap;

use achilles_core::meetings::BoxFuture;
use achilles_core::team_events::{TeamEventsError, TeamEventsRemoval};
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::reminders::{cancel_event_reminder, recompute_event_reminder};

use super::conference_link::achilles_meeting_id;
use super::meeting_notice::{PendingNotice, insert_pending_notices_with_delay};
use super::series_meetings::{FamilySnapshot, compare, read_families};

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

/// What the delete does with one family, decided in the one read of all
/// families' rows below.
#[derive(Clone, Debug, Default)]
struct FamilyPlan {
    master_deleted: bool,
    live_exception_deleted: bool,
    has_link: bool,
    has_reminder: bool,
    cancelled_team_exceptions: Vec<Uuid>,
}

async fn remove_team_events(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
) -> Result<(), TeamEventsError> {
    let mut master_ids = find_and_lock(conn, org_id, team_id).await?;
    // A split that held the first master can move a team row to a new
    // master while this waits, so look again after locking until no
    // new family appears. Both lists come back in id order.
    for round in 0..5 {
        let found = find_family_ids(conn, org_id, team_id).await?;
        if found.iter().all(|id| master_ids.binary_search(id).is_ok()) {
            master_ids = found;
            break;
        }
        if round == 4 {
            return Err(TeamEventsError {
                message: "team event families kept changing during removal".to_owned(),
                is_retryable: true,
            });
        }
        lock_families(conn, org_id, &found).await?;
        master_ids = found;
    }
    if master_ids.is_empty() {
        return Ok(());
    }

    // One statement reads every family's rows and decides each family's
    // shape: which rows the delete takes, whether any row names an
    // Achilles meeting (a family without a link needs no snapshot pair),
    // and whether the master has a reminder to maintain.
    let rows: Vec<(Uuid, Uuid, bool, bool, Option<Value>, bool)> = sqlx::query_as(
        "SELECT COALESCE(e.series_id, e.id) AS master_id, e.id AS row_id, \
                COALESCE(e.team_id = $3, false) AS is_team_row, \
                (e.cancelled_at IS NOT NULL) AS is_cancelled, \
                e.conference, \
                (m.reminder_minutes IS NOT NULL) AS master_has_reminder \
         FROM calendar_events e \
         LEFT JOIN calendar_events m \
           ON m.org_id = e.org_id AND m.id = COALESCE(e.series_id, e.id) \
         WHERE e.org_id = $1 AND (e.id = ANY($2) OR e.series_id = ANY($2)) \
         ORDER BY e.id ASC",
    )
    .bind(org_id)
    .bind(&master_ids)
    .bind(team_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(map_err)?;

    let mut plans: BTreeMap<Uuid, FamilyPlan> = BTreeMap::new();
    for (master_id, row_id, is_team_row, is_cancelled, conference, master_has_reminder) in rows {
        let plan = plans.entry(master_id).or_default();
        if row_id == master_id {
            plan.master_deleted = is_team_row;
            plan.has_reminder = master_has_reminder;
        } else if is_team_row {
            if is_cancelled {
                plan.cancelled_team_exceptions.push(row_id);
            } else {
                plan.live_exception_deleted = true;
            }
        }
        if achilles_meeting_id(conference.as_ref()).is_some() {
            plan.has_link = true;
        }
    }

    // A cancelled exception stays only under a surviving master. The
    // personal layer satisfies every check constraint with no team, and
    // for a cancelled row it shows to the same people (organizer and
    // attendees), so nothing else on the row changes.
    let mut kept_rows: Vec<Uuid> = Vec::new();
    let mut linked_masters: Vec<Uuid> = Vec::new();
    for master_id in &master_ids {
        let Some(plan) = plans.get(master_id) else {
            continue;
        };
        if !plan.master_deleted {
            kept_rows.extend(plan.cancelled_team_exceptions.iter().copied());
        }
        if plan.has_link {
            linked_masters.push(*master_id);
        }
    }

    let before = read_linked_families(conn, org_id, &linked_masters).await?;

    if !kept_rows.is_empty() {
        sqlx::query(
            "UPDATE calendar_events \
             SET layer = 'personal', team_id = NULL \
             WHERE org_id = $1 AND id = ANY($2)",
        )
        .bind(org_id)
        .bind(&kept_rows)
        .execute(&mut *conn)
        .await
        .map_err(map_err)?;
    }

    // The series cascade takes every exception of a deleted master; kept
    // rows sit under surviving masters, so the cascade never reaches them.
    sqlx::query(
        "DELETE FROM calendar_events \
         WHERE org_id = $1 AND team_id = $2 \
           AND (id = ANY($3) OR series_id = ANY($3)) \
           AND NOT (id = ANY($4))",
    )
    .bind(org_id)
    .bind(team_id)
    .bind(&master_ids)
    .bind(&kept_rows)
    .execute(&mut *conn)
    .await
    .map_err(map_err)?;

    let after = read_linked_families(conn, org_id, &linked_masters).await?;
    let mut notices: Vec<PendingNotice> = Vec::new();
    for master_id in &linked_masters {
        if let (Some(before), Some(after)) = (before.get(master_id), after.get(master_id)) {
            notices.extend(compare(before, after).notices);
        }
    }

    for master_id in &master_ids {
        let Some(plan) = plans.get(master_id) else {
            continue;
        };
        // A master without reminder minutes has no pending reminder job
        // to cancel or recompute. A kept cancelled exception changes no
        // occurrence, so only a deleted live exception recomputes.
        if plan.master_deleted {
            if plan.has_reminder {
                cancel_event_reminder(conn, org_id, *master_id)
                    .await
                    .map_err(map_err)?;
            }
        } else if plan.live_exception_deleted && plan.has_reminder {
            recompute_event_reminder(conn, org_id, *master_id)
                .await
                .map_err(map_err)?;
        }
    }

    insert_pending_notices_with_delay(conn, org_id, &notices, 0)
        .await
        .map_err(map_err)
}

/// The snapshots of the linked families in `master_ids` order, keyed by
/// master for the before/after pairing. No linked master, no statement.
async fn read_linked_families(
    conn: &mut PgConnection,
    org_id: Uuid,
    master_ids: &[Uuid],
) -> Result<BTreeMap<Uuid, FamilySnapshot>, TeamEventsError> {
    if master_ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    let snapshots = read_families(conn, org_id, master_ids)
        .await
        .map_err(map_err)?;
    Ok(master_ids.iter().copied().zip(snapshots).collect())
}
