//! The durable calendar notice settle: makes one meeting match the calendar inside
//! the caller's transaction, and the `meetings.calendar_notice` job handler that
//! runs it. Lock order is the settle's own: org members FOR SHARE, then the
//! meeting, then participants; nothing here waits for a calendar lock, because the
//! calendar is only read (one statement per read) and a write that commits after
//! the second read has its own notice waiting on the meeting lock.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_core::meetings::{
    BoxFuture, CalendarNotice, ConferenceError, KIND_CALENDAR_NOTICE, LinkedMeeting,
    LinkedMeetingReader, MeetingEnd, MeetingOpenCheck, not_stored_dedupe_key,
};
use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobRegistry, JobRegistryError, NewScheduledJob, RecoveryPolicy,
    ScheduledJobHandler, exists_recoverable_failed_job, schedule_job,
};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::conference::{
    CancelRow, LockedMeeting, checked_title, db_err, end_meeting_now_in_tx,
    lock_meeting_for_update, meeting_err, roster_context, sync_existing_roster,
};
use crate::queries::find_active_org_members;
use crate::roster::evict_removed_participants;

const JOB_TIMEOUT: Duration = Duration::from_secs(10);
/// How long an exhausted notice stays recoverable. Shared by the handler's
/// recovery policy and the settle's deferral check so both mean one span.
const NOTICE_RECOVERY_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const MAX_SETTLE_TRIES: usize = 3;
const NOT_STORED_RETRY_MS: i64 = 60_000;

/// What a settle did or left for the caller to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SettleOutcome {
    /// Nothing more: the notice is done, without ending or stamping the meeting.
    Done,
    /// This settle ended the meeting or stamped `cancelled_at` on it.
    EndedOrStamped,
    /// The meeting is live and unlinked: the job handler schedules the same
    /// `NotStored` notice again and looks after the call closes.
    RetryNotStored,
}

/// The ids a linked answer names: its host and its attendees.
fn named_ids(linked: &LinkedMeeting) -> BTreeSet<Uuid> {
    let mut ids: BTreeSet<Uuid> = linked.attendee_user_ids.iter().copied().collect();
    ids.insert(linked.host_user_id);
    ids
}

/// Whether an unfinished calendar notice matching `payload_match` exists for
/// this org: a `pending` row first (its own statement, for the org pending
/// index), and only when there is none, a `failed` row recovery will still run.
pub(crate) async fn has_unfinished_notice(
    conn: &mut PgConnection,
    org_id: Uuid,
    payload_match: &serde_json::Value,
) -> Result<bool, ConferenceError> {
    let pending: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM scheduled_jobs \
             WHERE org_id = $1 AND kind = $2 AND status = 'pending' AND payload @> $3 \
         )",
    )
    .bind(org_id)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(payload_match)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    if pending {
        return Ok(true);
    }
    exists_recoverable_failed_job(
        conn,
        org_id,
        KIND_CALENDAR_NOTICE,
        payload_match,
        NOTICE_RECOVERY_MAX_AGE,
    )
    .await
    .map_err(db_err)
}

/// Whether an unfinished `EventCancelled` notice for this meeting exists. Ids
/// are not compared: an `EventCancelled` is final for its meeting, so whichever
/// notice runs first, the cancel is the verdict that must land.
async fn has_unfinished_cancelled_notice(
    conn: &mut PgConnection,
    org_id: Uuid,
    meeting_id: Uuid,
) -> Result<bool, ConferenceError> {
    let cancel = serde_json::json!({ "meetingId": meeting_id, "ended": { "eventCancelled": {} } });
    has_unfinished_notice(conn, org_id, &cancel).await
}

async fn release_settle_savepoint(conn: &mut PgConnection) -> Result<(), ConferenceError> {
    sqlx::query("RELEASE SAVEPOINT calendar_notice_settle")
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// Makes the meeting behind `notice` match the calendar, inside the caller's
/// transaction. A missing, other-org or event-less meeting, and an ended one,
/// complete with nothing to do. Only a notice run by the job handler defers to
/// an unfinished `EventCancelled` notice; a direct `deliver` or `sync_roster`
/// applies its verdict at once.
pub(crate) async fn settle_on(
    conn: &mut PgConnection,
    reader: &dyn LinkedMeetingReader<PgConnection>,
    org_id: Uuid,
    notice: &CalendarNotice,
    via_job_handler: bool,
) -> Result<SettleOutcome, ConferenceError> {
    // Step 1: the meeting's linkage, then the calendar answer, with no locks.
    let step1 = sqlx::query("SELECT org_id, calendar_event_id FROM meetings WHERE id = $1")
        .bind(notice.meeting_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let Some(step1) = step1 else {
        return Ok(SettleOutcome::Done);
    };
    let meeting_org: Option<Uuid> = step1.try_get("org_id").map_err(db_err)?;
    let calendar_event_id: Option<Uuid> = step1.try_get("calendar_event_id").map_err(db_err)?;
    let (Some(calendar_event_id), true) = (calendar_event_id, meeting_org == Some(org_id)) else {
        return Ok(SettleOutcome::Done);
    };
    let mut current = reader
        .linked(conn, org_id, calendar_event_id, notice.meeting_id)
        .await?;

    for attempt in 0..MAX_SETTLE_TRIES {
        // Step 2: savepoint, then the asked-for members FOR SHARE in id order.
        sqlx::query("SAVEPOINT calendar_notice_settle")
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        let asked: BTreeSet<Uuid> = current.as_ref().map_or_else(BTreeSet::new, named_ids);
        let asked_vec: Vec<Uuid> = asked.iter().copied().collect();
        let active = if asked_vec.is_empty() {
            HashMap::new()
        } else {
            find_active_org_members(conn, org_id, &asked_vec, true)
                .await
                .map_err(meeting_err)?
        };

        // Step 3: lock the meeting; an ended one is done.
        let Some(meeting) = lock_meeting_for_update(conn, notice.meeting_id).await? else {
            release_settle_savepoint(conn).await?;
            return Ok(SettleOutcome::Done);
        };
        if meeting.status == "ended" {
            release_settle_savepoint(conn).await?;
            return Ok(SettleOutcome::Done);
        }

        // Step 4: read the link again under the meeting lock. A person it now
        // names that step 2 did not ask for repeats the settle with fresh locks:
        // a deactivated member is never found, so compare asked ids, not found ids.
        let linked_now = reader
            .linked(conn, org_id, calendar_event_id, notice.meeting_id)
            .await?;
        if let Some(linked) = &linked_now
            && !named_ids(linked).is_subset(&asked)
        {
            sqlx::query("ROLLBACK TO SAVEPOINT calendar_notice_settle")
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            if attempt + 1 == MAX_SETTLE_TRIES {
                return Err(ConferenceError::Internal {
                    message: "calendar notice kept changing under the meeting lock".to_owned(),
                    retry: achilles_core::error::RetryClass::Refused,
                });
            }
            current = linked_now;
            continue;
        }

        // Step 5: apply the second answer.
        let outcome = apply_settle(
            conn,
            org_id,
            calendar_event_id,
            notice,
            &meeting,
            linked_now.as_ref(),
            &active,
            via_job_handler,
        )
        .await?;
        release_settle_savepoint(conn).await?;
        return Ok(outcome);
    }
    Err(ConferenceError::Internal {
        message: "calendar notice kept changing under the meeting lock".to_owned(),
        retry: achilles_core::error::RetryClass::Refused,
    })
}

/// Step 5 of the settle, with the meeting locked and the second calendar answer in
/// hand. Linked syncs as a roster sync does after its lock (same skips); unlinked
/// acts on the notice verdict alone.
#[allow(clippy::too_many_arguments, reason = "settle apply helper")]
async fn apply_settle(
    conn: &mut PgConnection,
    org_id: Uuid,
    calendar_event_id: Uuid,
    notice: &CalendarNotice,
    meeting: &LockedMeeting,
    linked: Option<&LinkedMeeting>,
    active: &HashMap<Uuid, OrgRole>,
    via_job_handler: bool,
) -> Result<SettleOutcome, ConferenceError> {
    if let Some(linked) = linked {
        if meeting.org_id != Some(org_id)
            || meeting.cancelled_stamp
            || meeting.calendar_event_id != Some(calendar_event_id)
            || meeting.host_user_id != linked.host_user_id
        {
            return Ok(SettleOutcome::Done);
        }
        let title = checked_title(&linked.title)?;
        let mut attendees: Vec<Uuid> = linked
            .attendee_user_ids
            .iter()
            .copied()
            .filter(|id| !id.is_nil() && *id != linked.host_user_id)
            .collect();
        attendees.sort();
        attendees.dedup();
        let active_attendees: Vec<(Uuid, OrgRole)> = attendees
            .iter()
            .filter_map(|uid| active.get(uid).map(|role| (*uid, *role)))
            .collect();
        let rc = roster_context(meeting.id, org_id, meeting.host_user_id)?;
        sync_existing_roster(
            conn,
            meeting,
            org_id,
            &title,
            &active_attendees,
            rc.org,
            &rc.ctx,
            &rc.meeting_obj,
            &rc.participant_rel,
        )
        .await?;
        return Ok(SettleOutcome::Done);
    }

    match &notice.ended {
        None => Ok(SettleOutcome::Done),
        Some(MeetingEnd::LinkRemoved) => {
            if meeting.cancelled_stamp {
                return Ok(SettleOutcome::Done);
            }
            // The meeting was linked again and its event then cancelled: that
            // notice lets a live call run on, so this one writes nothing.
            if via_job_handler && has_unfinished_cancelled_notice(conn, org_id, meeting.id).await? {
                return Ok(SettleOutcome::Done);
            }
            end_meeting_now_in_tx(conn, meeting.id, &CancelRow::from(meeting), false).await?;
            Ok(SettleOutcome::EndedOrStamped)
        }
        Some(MeetingEnd::EventCancelled { last_attendee_ids }) => {
            if let Some(last_ids) = last_attendee_ids {
                let mut wanted: HashSet<Uuid> =
                    last_ids.iter().copied().filter(|id| !id.is_nil()).collect();
                wanted.insert(meeting.host_user_id);
                let rc = roster_context(meeting.id, org_id, meeting.host_user_id)?;
                evict_removed_participants(
                    conn,
                    meeting,
                    org_id,
                    &wanted,
                    rc.org,
                    &rc.ctx,
                    &rc.meeting_obj,
                    &rc.participant_rel,
                )
                .await?;
            }
            if meeting.status == "live" {
                // The call runs on; the stamp ends it for good at its close. On an
                // already stamped meeting this changes nothing more.
                let result = sqlx::query(
                    "UPDATE meetings \
                     SET cancelled_at = now(), updated_at = now() \
                     WHERE id = $1 AND cancelled_at IS NULL",
                )
                .bind(meeting.id)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
                if result.rows_affected() > 0 {
                    Ok(SettleOutcome::EndedOrStamped)
                } else {
                    Ok(SettleOutcome::Done)
                }
            } else {
                end_meeting_now_in_tx(conn, meeting.id, &CancelRow::from(meeting), true).await?;
                Ok(SettleOutcome::EndedOrStamped)
            }
        }
        Some(MeetingEnd::NotStored) => {
            if meeting.status == "live" {
                // Never written while live; the handler looks again in 60 s.
                Ok(SettleOutcome::RetryNotStored)
            } else if via_job_handler
                && has_unfinished_cancelled_notice(conn, org_id, meeting.id).await?
            {
                // The cancel notice stamps the meeting; ending it here would
                // lose the stamp. It completes through that notice instead.
                Ok(SettleOutcome::Done)
            } else {
                end_meeting_now_in_tx(conn, meeting.id, &CancelRow::from(meeting), false).await?;
                Ok(SettleOutcome::EndedOrStamped)
            }
        }
    }
}

/// Registers the calendar notice handler with `reader` bound, for `achilles-server`
/// to call even when no media plane is configured.
pub fn register_calendar_notice_handler(
    registry: JobRegistry,
    reader: Arc<dyn LinkedMeetingReader<PgConnection>>,
) -> Result<JobRegistry, JobRegistryError> {
    registry.register(Arc::new(CalendarNoticeHandler::new(reader)))
}

/// Runs one `meetings.calendar_notice` job: settle, and for a live unlinked
/// `NotStored` meeting schedule the same notice again in 60 s (the sweeper marked
/// this row completed before the handler ran, so the fixed key is free again).
/// An invalid notice is permanent; everything else is retried.
#[derive(Clone)]
pub struct CalendarNoticeHandler {
    reader: Arc<dyn LinkedMeetingReader<PgConnection>>,
}

impl CalendarNoticeHandler {
    #[must_use]
    pub fn new(reader: Arc<dyn LinkedMeetingReader<PgConnection>>) -> Self {
        Self { reader }
    }
}

impl ScheduledJobHandler for CalendarNoticeHandler {
    fn kind(&self) -> &'static str {
        KIND_CALENDAR_NOTICE
    }

    fn timeout(&self) -> Duration {
        JOB_TIMEOUT
    }

    fn recovery(&self) -> Option<RecoveryPolicy> {
        Some(RecoveryPolicy {
            max_age: NOTICE_RECOVERY_MAX_AGE,
        })
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        ctx: &'a JobContext,
    ) -> achilles_db::BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move {
            let notice: CalendarNotice = serde_json::from_value(job.payload.clone())
                .map_err(|err| JobError::Permanent(format!("invalid calendar notice: {err}")))?;
            let outcome = settle_on(conn, self.reader.as_ref(), job.org_id, &notice, true)
                .await
                .map_err(|err| match err {
                    ConferenceError::Invalid(msg) => JobError::Permanent(msg),
                    other => JobError::Retry(other.to_string()),
                })?;
            if outcome == SettleOutcome::RetryNotStored {
                let payload = serde_json::to_value(&notice).map_err(|err| {
                    JobError::Permanent(format!("invalid calendar notice: {err}"))
                })?;
                schedule_job(
                    conn,
                    &NewScheduledJob {
                        id: Uuid::now_v7(),
                        org_id: job.org_id,
                        kind: KIND_CALENDAR_NOTICE.to_owned(),
                        run_at_ms: ctx.now_ms.saturating_add(NOT_STORED_RETRY_MS),
                        payload,
                        dedupe_key: Some(not_stored_dedupe_key(notice.meeting_id)),
                    },
                )
                .await
                .map_err(|err| JobError::Retry(err.to_string()))?;
            }
            Ok(())
        })
    }
}

/// The meetings side of the store guard: a meeting is open when its row, locked
/// FOR SHARE in the caller's transaction, is neither ended nor stamped cancelled.
#[derive(Clone, Copy, Debug, Default)]
pub struct PgMeetingOpenCheck;

impl PgMeetingOpenCheck {
    #[must_use]
    pub fn new() -> Self {
        Self
    }
}

impl MeetingOpenCheck<PgConnection> for PgMeetingOpenCheck {
    fn is_open<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<bool, ConferenceError>> {
        Box::pin(async move {
            if org_id.is_nil() || meeting_id.is_nil() {
                return Ok(false);
            }
            let maybe_row = sqlx::query(
                "SELECT status, (cancelled_at IS NOT NULL) AS cancelled_stamp \
                 FROM meetings \
                 WHERE id = $1 AND org_id = $2 \
                 FOR SHARE",
            )
            .bind(meeting_id)
            .bind(org_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
            let Some(row) = maybe_row else {
                return Ok(false);
            };
            let status: String = row.try_get("status").map_err(db_err)?;
            let cancelled_stamp: bool = row.try_get("cancelled_stamp").map_err(db_err)?;
            Ok(status != "ended" && !cancelled_stamp)
        })
    }
}
