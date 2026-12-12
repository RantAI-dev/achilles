//! The meetings of one series family, read inside the caller's transaction after the master
//! and exception locks are held: for each Achilles meeting named by a standing row, the
//! owning event, organizer, title and roster (without the organizer). A write snapshots the
//! family before and after, and [`compare`] derives the post-commit conference calls from
//! the difference, so no edit or cancel path decides meeting calls on its own. Meetings are
//! computed per family and grouped by meeting, not only through the master: a meeting named
//! by one row alone (an occurrence's own meeting) has that row as its owner and roster.

use std::collections::{BTreeMap, BTreeSet};

use achilles_core::meetings::ProvisionConferenceRequest;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::conference::{cancel_quietly, event_cancelled_quietly};
use super::conference_link::{achilles_meeting_id, is_own_link};
use super::service::EventService;

const MAX_SYNC_ROUNDS: usize = 5;

/// One roster sync to run after commit, with the family it was computed from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct MeetingSync {
    pub meeting_id: Uuid,
    pub master_id: Uuid,
    pub owner_event_id: Uuid,
    pub organizer_id: Uuid,
    pub title: String,
    pub attendee_ids: Vec<Uuid>,
}

/// The post-commit conference calls one calendar write derived: removals and whole-event
/// cancels first, then roster syncs. Run in that order; one failure never stops the next.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct SeriesFollowUps {
    pub cancels: Vec<Uuid>,
    pub event_cancelled: Vec<Uuid>,
    pub syncs: Vec<MeetingSync>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct RowSnapshot {
    organizer_id: Uuid,
    kind: String,
    title: String,
    conference: Option<Value>,
    cancelled: bool,
    updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct MeetingEntry {
    owner_event_id: Uuid,
    organizer_id: Uuid,
    title: String,
    roster: Vec<Uuid>,
    owner_attendees: Vec<Uuid>,
    linking_row_ids: Vec<Uuid>,
}

/// A whole series family as one transaction saw it: every row, every attendee, and the
/// standing meetings those rows name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct FamilySnapshot {
    master_id: Uuid,
    master_cancelled: bool,
    rows: BTreeMap<Uuid, RowSnapshot>,
    attendees: BTreeMap<Uuid, Vec<Uuid>>,
    meetings: BTreeMap<Uuid, MeetingEntry>,
}

#[derive(sqlx::FromRow)]
struct FamilyRow {
    id: Uuid,
    organizer_id: Uuid,
    kind: String,
    title: String,
    conference: Option<Value>,
    is_cancelled: bool,
    updated_at: String,
}

/// Reads the family of `master_id` (the master row plus its exception rows) and their
/// attendees in one query. The caller must already hold the master and exception locks.
pub(crate) async fn read_family(
    conn: &mut PgConnection,
    org_id: Uuid,
    master_id: Uuid,
) -> Result<FamilySnapshot, sqlx::Error> {
    let db_rows: Vec<FamilyRow> = sqlx::query_as(
        "SELECT e.id, e.organizer_id, e.kind, e.title, e.conference, \
                (e.cancelled_at IS NOT NULL) AS is_cancelled, \
                to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS updated_at \
         FROM calendar_events e \
         WHERE e.org_id = $1 AND (e.id = $2 OR e.series_id = $2) \
         ORDER BY e.id ASC",
    )
    .bind(org_id)
    .bind(master_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut rows: BTreeMap<Uuid, RowSnapshot> = BTreeMap::new();
    for r in db_rows {
        rows.insert(
            r.id,
            RowSnapshot {
                organizer_id: r.organizer_id,
                kind: r.kind,
                title: r.title,
                conference: r.conference,
                cancelled: r.is_cancelled,
                updated_at: r.updated_at,
            },
        );
    }

    let mut attendees: BTreeMap<Uuid, Vec<Uuid>> =
        rows.keys().map(|id| (*id, Vec::new())).collect();
    if !rows.is_empty() {
        let ids: Vec<Uuid> = rows.keys().copied().collect();
        let pairs: Vec<(Uuid, Uuid)> = sqlx::query_as(
            "SELECT event_id, user_id FROM calendar_event_attendees \
             WHERE org_id = $1 AND event_id = ANY($2) \
             ORDER BY event_id ASC, user_id ASC",
        )
        .bind(org_id)
        .bind(&ids)
        .fetch_all(&mut *conn)
        .await?;
        for (event_id, user_id) in pairs {
            attendees.entry(event_id).or_default().push(user_id);
        }
    }

    let master_cancelled = rows.get(&master_id).is_some_and(|r| r.cancelled);

    // D4: a meeting's roster is the union of the attendees of every standing row naming
    // it. The owner is the master when it names the meeting, else the first naming row.
    let mut linking: BTreeMap<Uuid, Vec<Uuid>> = BTreeMap::new();
    for (id, row) in &rows {
        if row.cancelled {
            continue;
        }
        if let Some(meeting_id) = achilles_meeting_id(row.conference.as_ref()) {
            linking.entry(meeting_id).or_default().push(*id);
        }
    }
    let mut meetings: BTreeMap<Uuid, MeetingEntry> = BTreeMap::new();
    for (meeting_id, linking_ids) in linking {
        let owner_id = linking_ids
            .iter()
            .copied()
            .find(|id| *id == master_id)
            .or_else(|| linking_ids.first().copied())
            .unwrap_or(master_id);
        let Some(owner) = rows.get(&owner_id) else {
            continue;
        };
        let mut roster = BTreeSet::new();
        for id in &linking_ids {
            for uid in attendees.get(id).into_iter().flatten() {
                if *uid != owner.organizer_id {
                    roster.insert(*uid);
                }
            }
        }
        let owner_attendees: Vec<Uuid> = attendees
            .get(&owner_id)
            .into_iter()
            .flatten()
            .copied()
            .filter(|uid| *uid != owner.organizer_id)
            .collect();
        meetings.insert(
            meeting_id,
            MeetingEntry {
                owner_event_id: owner_id,
                organizer_id: owner.organizer_id,
                title: owner.title.clone(),
                roster: roster.into_iter().collect(),
                owner_attendees,
                linking_row_ids: linking_ids,
            },
        );
    }

    Ok(FamilySnapshot {
        master_id,
        master_cancelled,
        rows,
        attendees,
        meetings,
    })
}

impl FamilySnapshot {
    /// The roster to send when `store_series_conference` links this family to a new value:
    /// the master plus every standing non-`ooo` row whose stored conference is `previous`
    /// or any Achilles link other than the row's own meeting link, minus the organizer.
    pub(crate) fn roster_after_linking(&self, previous: Option<&Value>) -> Vec<Uuid> {
        let Some(master) = self.rows.get(&self.master_id) else {
            return Vec::new();
        };
        let organizer_id = master.organizer_id;
        let mut roster = BTreeSet::new();
        for (id, row) in &self.rows {
            if row.cancelled || row.kind == "ooo" {
                continue;
            }
            let follows = row.conference.as_ref() == previous
                || (achilles_meeting_id(row.conference.as_ref()).is_some()
                    && !is_own_link(*id, row.conference.as_ref()));
            if *id != self.master_id && !follows {
                continue;
            }
            for uid in self.attendees.get(id).into_iter().flatten() {
                if *uid != organizer_id {
                    roster.insert(*uid);
                }
            }
        }
        roster.into_iter().collect()
    }

    /// The computed roster of one meeting in this snapshot, when a standing row names it.
    pub(crate) fn meeting_roster(&self, meeting_id: Uuid) -> Option<Vec<Uuid>> {
        self.meetings.get(&meeting_id).map(|m| m.roster.clone())
    }

    /// The organizer, title and computed roster of one meeting in this snapshot, when a
    /// standing row names it.
    pub(crate) fn meeting_details(&self, meeting_id: Uuid) -> Option<(Uuid, String, Vec<Uuid>)> {
        self.meetings
            .get(&meeting_id)
            .map(|m| (m.organizer_id, m.title.clone(), m.roster.clone()))
    }
}

/// Derives the post-commit calls from a before/after pair. Nothing changed sends nothing,
/// so a no-op write never syncs. A meeting that survives is synced when its roster or
/// title changed, and also whenever its computed roster differs from its owner's own
/// attendees (the union holds one-occurrence people), which heals a series whose last
/// sync failed or predates the union rule. A meeting that disappears is cancelled only
/// when a row that named it still stands (its link was dropped or replaced); when every
/// naming row was cancelled or deleted, or the master itself was cancelled, it has ended
/// with its event. Meetings named only by cancelled rows never appear here, so a link
/// rewritten on a tombstone alone leads to no call at all.
pub(crate) fn compare(before: &FamilySnapshot, after: &FamilySnapshot) -> SeriesFollowUps {
    if before.rows == after.rows && before.attendees == after.attendees {
        return SeriesFollowUps::default();
    }

    let mut follow = SeriesFollowUps::default();
    for (meeting_id, old) in &before.meetings {
        match after.meetings.get(meeting_id) {
            Some(current) => {
                if current.roster != old.roster
                    || current.title != old.title
                    || current.roster != current.owner_attendees
                {
                    follow.syncs.push(MeetingSync {
                        meeting_id: *meeting_id,
                        master_id: after.master_id,
                        owner_event_id: current.owner_event_id,
                        organizer_id: current.organizer_id,
                        title: current.title.clone(),
                        attendee_ids: current.roster.clone(),
                    });
                }
            }
            None => {
                let ended_with_event = after.master_cancelled
                    || old
                        .linking_row_ids
                        .iter()
                        .all(|id| after.rows.get(id).is_none_or(|row| row.cancelled));
                if ended_with_event {
                    follow.event_cancelled.push(*meeting_id);
                } else {
                    follow.cancels.push(*meeting_id);
                }
            }
        }
    }
    follow
}

/// Runs the derived calls after commit: cancels and event-cancels first, then syncs.
/// Failures are logged and never stop the next call or fail the request.
pub(crate) async fn run_series_follow_ups(
    svc: &EventService,
    org_id: Uuid,
    follow_up: &SeriesFollowUps,
) {
    for meeting_id in &follow_up.cancels {
        cancel_quietly(&*svc.conference, org_id, *meeting_id).await;
    }
    for meeting_id in &follow_up.event_cancelled {
        event_cancelled_quietly(&*svc.conference, org_id, *meeting_id).await;
    }
    for sync in &follow_up.syncs {
        sync_meeting_after_commit(svc, org_id, sync).await;
    }
}

/// Reads title and roster again after commit, calls the port, then reads again and repeats
/// while the answer changed (at most [`MAX_SYNC_ROUNDS`] rounds), so two concurrent edits
/// converge on the last committed roster. The connection is released before each port call.
/// The add paths resync with this same loop when the roster they read inside their
/// transaction differs from the one already provisioned: a snapshot taken under the lock
/// goes stale the moment the transaction commits, and a later edit must win.
pub(crate) async fn sync_meeting_after_commit(
    svc: &EventService,
    org_id: Uuid,
    entry: &MeetingSync,
) {
    let mut sent: Option<(String, Vec<Uuid>)> = None;
    for _ in 0..MAX_SYNC_ROUNDS {
        let Some((organizer_id, title, roster)) = read_current(svc, org_id, entry).await else {
            break;
        };
        if sent
            .as_ref()
            .is_some_and(|(sent_title, sent_roster)| *sent_title == title && *sent_roster == roster)
        {
            break;
        }
        let request = ProvisionConferenceRequest {
            org_id,
            host_user_id: organizer_id,
            calendar_event_id: entry.owner_event_id,
            title: title.clone(),
            attendee_user_ids: roster.clone(),
        };
        match svc.conference.sync_roster(entry.meeting_id, request).await {
            Ok(()) => sent = Some((title, roster)),
            Err(err) => {
                tracing::error!(
                    meeting_id = %entry.meeting_id,
                    master_id = %entry.master_id,
                    error = %err,
                    "calendar conference roster sync failed"
                );
                break;
            }
        }
    }
}

/// The meeting's current title and roster, or `None` when the sync must stop without a
/// call: the owning row is gone, cancelled, or no longer stores the meeting, or the
/// master is cancelled. The pooled connection is dropped before this returns.
async fn read_current(
    svc: &EventService,
    org_id: Uuid,
    entry: &MeetingSync,
) -> Option<(Uuid, String, Vec<Uuid>)> {
    let mut conn = match svc.pool.acquire().await {
        Ok(conn) => conn,
        Err(err) => {
            tracing::error!(
                meeting_id = %entry.meeting_id,
                error = %err,
                "calendar conference sync read failed"
            );
            return None;
        }
    };
    let snapshot = match read_family(&mut conn, org_id, entry.master_id).await {
        Ok(snapshot) => snapshot,
        Err(err) => {
            tracing::error!(
                meeting_id = %entry.meeting_id,
                master_id = %entry.master_id,
                error = %err,
                "calendar conference sync read failed"
            );
            return None;
        }
    };
    drop(conn);

    if snapshot.master_cancelled {
        return None;
    }
    let owner = snapshot.rows.get(&entry.owner_event_id)?;
    if owner.cancelled || achilles_meeting_id(owner.conference.as_ref()) != Some(entry.meeting_id) {
        return None;
    }
    let meeting = snapshot.meetings.get(&entry.meeting_id)?;
    Some((
        meeting.organizer_id,
        meeting.title.clone(),
        meeting.roster.clone(),
    ))
}
