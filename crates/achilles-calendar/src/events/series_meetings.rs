//! The meetings of one series family, read inside the caller's transaction after the master
//! and exception locks are held: for each Achilles meeting named by a standing row, the
//! owning event, organizer, title and roster (without the organizer). A write snapshots the
//! family before and after, and [`compare`] derives the post-commit conference calls from
//! the difference, so no edit or cancel path decides meeting calls on its own. Meetings are
//! computed per family and grouped by meeting, not only through the master: a meeting named
//! by one row alone (an occurrence's own meeting) has that row as its owner and roster.

use std::collections::{BTreeMap, BTreeSet};

use achilles_core::meetings::{
    CalendarNotice, ConferenceError, MeetingEnd, ProvisionConferenceRequest,
};
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::conference_link::{achilles_meeting_id, is_own_link};
use super::meeting_notice::{PendingNotice, try_pending_notices};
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

/// The durable notices one calendar write derived: verdict notices (removals
/// and whole-event cancels) first, then roster syncs. The writer inserts them
/// in its transaction before commit and tries them after it, in this order.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct SeriesFollowUps {
    pub notices: Vec<PendingNotice>,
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
    resolved_master_id: Uuid,
    attendee_ids: Vec<Uuid>,
}

/// Reads the family of `master_id` (the master row plus its exception rows) and their
/// attendees in one statement. `master_id` may name any row of the family: the master
/// is resolved from that row (`series_id`, or the row itself) inside the same
/// statement, so one READ COMMITTED snapshot sees the master, every row and every
/// attendee together. The caller must already hold the master and exception locks
/// when it needs them; a lock-free reader (the meetings settle) relies on the single
/// snapshot instead.
pub(crate) async fn read_family(
    conn: &mut PgConnection,
    org_id: Uuid,
    master_id: Uuid,
) -> Result<FamilySnapshot, sqlx::Error> {
    let db_rows: Vec<FamilyRow> = sqlx::query_as(
        "WITH resolved AS ( \
             SELECT COALESCE(\
                 (SELECT series_id FROM calendar_events WHERE org_id = $1 AND id = $2), \
                 $2) AS master_id \
         ) \
         SELECT e.id, e.organizer_id, e.kind, e.title, e.conference, \
                (e.cancelled_at IS NOT NULL) AS is_cancelled, \
                to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS updated_at, \
                r.master_id AS resolved_master_id, \
                COALESCE(att.attendee_ids, ARRAY[]::uuid[]) AS attendee_ids \
         FROM resolved r \
         JOIN calendar_events e \
           ON e.org_id = $1 AND (e.id = r.master_id OR e.series_id = r.master_id) \
         LEFT JOIN LATERAL ( \
             SELECT COALESCE(array_agg(a.user_id ORDER BY a.user_id), ARRAY[]::uuid[]) \
                    AS attendee_ids \
             FROM calendar_event_attendees a \
             WHERE a.org_id = $1 AND a.event_id = e.id \
         ) att ON true \
         ORDER BY e.id ASC",
    )
    .bind(org_id)
    .bind(master_id)
    .fetch_all(&mut *conn)
    .await?;

    Ok(snapshot_from_rows(master_id, db_rows))
}

/// Reads the families of several masters in one statement, one snapshot per
/// master in the order given. Each id must already name the master row; a
/// master with no rows left gives the same empty snapshot [`read_family`]
/// gives for a missing family.
pub(crate) async fn read_families(
    conn: &mut PgConnection,
    org_id: Uuid,
    master_ids: &[Uuid],
) -> Result<Vec<FamilySnapshot>, sqlx::Error> {
    if master_ids.is_empty() {
        return Ok(Vec::new());
    }
    let db_rows: Vec<FamilyRow> = sqlx::query_as(
        "SELECT e.id, e.organizer_id, e.kind, e.title, e.conference, \
                (e.cancelled_at IS NOT NULL) AS is_cancelled, \
                to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS updated_at, \
                COALESCE(e.series_id, e.id) AS resolved_master_id, \
                COALESCE(att.attendee_ids, ARRAY[]::uuid[]) AS attendee_ids \
         FROM calendar_events e \
         LEFT JOIN LATERAL ( \
             SELECT COALESCE(array_agg(a.user_id ORDER BY a.user_id), ARRAY[]::uuid[]) \
                    AS attendee_ids \
             FROM calendar_event_attendees a \
             WHERE a.org_id = $1 AND a.event_id = e.id \
         ) att ON true \
         WHERE e.org_id = $1 AND (e.id = ANY($2) OR e.series_id = ANY($2)) \
         ORDER BY e.id ASC",
    )
    .bind(org_id)
    .bind(master_ids)
    .fetch_all(&mut *conn)
    .await?;

    let mut grouped: BTreeMap<Uuid, Vec<FamilyRow>> = BTreeMap::new();
    for row in db_rows {
        grouped.entry(row.resolved_master_id).or_default().push(row);
    }
    Ok(master_ids
        .iter()
        .map(|master_id| {
            snapshot_from_rows(*master_id, grouped.remove(master_id).unwrap_or_default())
        })
        .collect())
}

/// Turns one family's statement rows into its snapshot. `fallback_master_id`
/// names the family when no row stands, as [`read_family`] resolves it.
fn snapshot_from_rows(fallback_master_id: Uuid, db_rows: Vec<FamilyRow>) -> FamilySnapshot {
    let resolved_master_id = db_rows
        .first()
        .map_or(fallback_master_id, |r| r.resolved_master_id);

    let mut rows: BTreeMap<Uuid, RowSnapshot> = BTreeMap::new();
    let mut attendees: BTreeMap<Uuid, Vec<Uuid>> = BTreeMap::new();
    for r in db_rows {
        attendees.insert(r.id, r.attendee_ids);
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

    let master_cancelled = rows.get(&resolved_master_id).is_some_and(|r| r.cancelled);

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
            .find(|id| *id == resolved_master_id)
            .or_else(|| linking_ids.first().copied())
            .unwrap_or(resolved_master_id);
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

    FamilySnapshot {
        master_id: resolved_master_id,
        master_cancelled,
        rows,
        attendees,
        meetings,
    }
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

    /// The same, only when the master itself stands (its row exists and is not
    /// cancelled): the answer the meetings settle may act on as still linked.
    pub(crate) fn linked_meeting(&self, meeting_id: Uuid) -> Option<(Uuid, String, Vec<Uuid>)> {
        let master = self.rows.get(&self.master_id)?;
        if master.cancelled {
            return None;
        }
        self.meeting_details(meeting_id)
    }
}

/// Derives the durable notices from a before/after pair. Nothing changed sends nothing,
/// so a no-op write never syncs. A meeting that survives gets a sync notice when its
/// roster or title changed, and also whenever its computed roster differs from its
/// owner's own attendees (the union holds one-occurrence people), which heals a
/// series whose last sync failed or predates the union rule. A meeting that
/// disappears gets a link-removed notice only when a row that named it still stands
/// (its link was dropped or replaced); when every naming row was cancelled or
/// deleted, or the master itself was cancelled, it has ended with its event and gets
/// an event-cancelled notice carrying the before snapshot's roster (without the
/// organizer), so a late delivery still evicts people the cancel write removed.
/// Meetings named only by cancelled rows never appear here, so a link rewritten on
/// a tombstone alone leads to no notice at all.
pub(crate) fn compare(before: &FamilySnapshot, after: &FamilySnapshot) -> SeriesFollowUps {
    if before.rows == after.rows && before.attendees == after.attendees {
        return SeriesFollowUps::default();
    }

    let mut verdicts: Vec<PendingNotice> = Vec::new();
    let mut syncs: Vec<PendingNotice> = Vec::new();
    for (meeting_id, old) in &before.meetings {
        match after.meetings.get(meeting_id) {
            Some(current) => {
                if current.roster != old.roster
                    || current.title != old.title
                    || current.roster != current.owner_attendees
                {
                    syncs.push(PendingNotice::sync(MeetingSync {
                        meeting_id: *meeting_id,
                        master_id: after.master_id,
                        owner_event_id: current.owner_event_id,
                        organizer_id: current.organizer_id,
                        title: current.title.clone(),
                        attendee_ids: current.roster.clone(),
                    }));
                }
            }
            None => {
                let ended_with_event = after.master_cancelled
                    || old
                        .linking_row_ids
                        .iter()
                        .all(|id| after.rows.get(id).is_none_or(|row| row.cancelled));
                if ended_with_event {
                    verdicts.push(PendingNotice::ended(
                        *meeting_id,
                        MeetingEnd::EventCancelled {
                            last_attendee_ids: Some(old.roster.clone()),
                        },
                    ));
                } else {
                    verdicts.push(PendingNotice::ended(*meeting_id, MeetingEnd::LinkRemoved));
                }
            }
        }
    }
    let mut notices = verdicts;
    notices.extend(syncs);
    SeriesFollowUps { notices }
}

/// Tries the derived notices once after the commit that inserted their rows.
/// Failures are logged and never stop the next notice or fail the request.
pub(crate) async fn run_series_follow_ups(
    svc: &EventService,
    org_id: Uuid,
    follow_up: &SeriesFollowUps,
) {
    try_pending_notices(svc, org_id, &follow_up.notices).await;
}

/// Reads title and roster again after commit, calls the port, then reads again and repeats
/// while the answer changed (at most [`MAX_SYNC_ROUNDS`] rounds), so two concurrent edits
/// converge on the last committed roster. The connection is released before each port call.
/// The add paths resync with this same loop when the roster they read inside their
/// transaction differs from the one already provisioned: a snapshot taken under the lock
/// goes stale the moment the transaction commits, and a later edit must win. A port or
/// read failure is returned so the caller can leave the durable notice for the job
/// runner; a meeting its owning row no longer names goes to `deliver`, which changes
/// nothing when no row names it, because the write that unlinked it carries its own notice.
pub(crate) async fn sync_meeting_after_commit(
    svc: &EventService,
    org_id: Uuid,
    entry: &MeetingSync,
) -> Result<(), ConferenceError> {
    let mut sent: Option<(String, Vec<Uuid>)> = None;
    for _ in 0..MAX_SYNC_ROUNDS {
        let Some((organizer_id, title, roster)) = read_current(svc, org_id, entry).await? else {
            // The owning row moved on, but another row may still name the meeting with this
            // write's people: let the meeting side read the calendar and settle it.
            let notice = CalendarNotice {
                meeting_id: entry.meeting_id,
                ended: None,
            };
            return svc.conference.deliver(org_id, notice).await;
        };
        if sent
            .as_ref()
            .is_some_and(|(sent_title, sent_roster)| *sent_title == title && *sent_roster == roster)
        {
            return Ok(());
        }
        let request = ProvisionConferenceRequest {
            org_id,
            host_user_id: organizer_id,
            calendar_event_id: entry.owner_event_id,
            title: title.clone(),
            attendee_user_ids: roster.clone(),
        };
        svc.conference
            .sync_roster(entry.meeting_id, request)
            .await?;
        sent = Some((title, roster));
    }
    Err(ConferenceError::Internal {
        message: "calendar conference roster sync did not converge".to_owned(),
        retry: achilles_core::error::RetryClass::Refused,
    })
}

/// The meeting's current title and roster, or `None` when the sync must stop without a
/// call: the owning row is gone, cancelled, or no longer stores the meeting, or the
/// master is cancelled. The pooled connection is dropped before this returns. A
/// failed read is an error, so the durable notice stays for the job runner.
async fn read_current(
    svc: &EventService,
    org_id: Uuid,
    entry: &MeetingSync,
) -> Result<Option<(Uuid, String, Vec<Uuid>)>, ConferenceError> {
    let mut conn = svc
        .pool
        .acquire()
        .await
        .map_err(|err| ConferenceError::Internal {
            message: format!("calendar conference sync read failed: {err}"),
            retry: achilles_db::retry_class(&err),
        })?;
    let snapshot = read_family(&mut conn, org_id, entry.master_id)
        .await
        .map_err(|err| ConferenceError::Internal {
            message: format!("calendar conference sync read failed: {err}"),
            retry: achilles_db::retry_class(&err),
        })?;
    drop(conn);

    if snapshot.master_cancelled {
        return Ok(None);
    }
    let Some(owner) = snapshot.rows.get(&entry.owner_event_id) else {
        return Ok(None);
    };
    if owner.cancelled || achilles_meeting_id(owner.conference.as_ref()) != Some(entry.meeting_id) {
        return Ok(None);
    }
    Ok(snapshot.meetings.get(&entry.meeting_id).map(|meeting| {
        (
            meeting.organizer_id,
            meeting.title.clone(),
            meeting.roster.clone(),
        )
    }))
}
