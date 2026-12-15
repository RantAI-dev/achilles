//! Durable calendar-to-meeting notices: a calendar write inserts one
//! `scheduled_jobs` row per affected meeting inside its own transaction, then
//! tries each notice once after the commit and cancels the row that went
//! through. A failed try leaves the row for the job runner, and a rollback
//! leaves nothing. No calendar lock and no pooled connection is held while a
//! notice is tried: the transaction has committed, and the job cancellation
//! after a successful try takes its own short-lived connection.

use achilles_core::meetings::{
    CalendarNotice, KIND_CALENDAR_NOTICE, MeetingEnd, not_stored_dedupe_key,
};
use achilles_db::jobs::{NewScheduledJob, cancel_job, schedule_job};
use sqlx::PgConnection;
use uuid::Uuid;

use super::series_meetings::{MeetingSync, sync_meeting_after_commit};
use super::service::EventService;

/// The delay before the job runner retries a notice, so an immediate try that
/// failed is not also raced by the sweeper.
const RETRY_DELAY_MS: i64 = 5_000;

/// One notice a calendar write derived, with the key of its `scheduled_jobs`
/// row. `sync` is set for an `ended: None` notice whose immediate try runs the
/// read, send, read again loop instead of a plain `deliver`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PendingNotice {
    pub notice: CalendarNotice,
    pub dedupe_key: String,
    pub sync: Option<MeetingSync>,
}

fn dedupe_key(meeting_id: Uuid) -> String {
    format!("{meeting_id}:{}", Uuid::now_v7())
}

impl PendingNotice {
    /// A verdict notice (`ended: Some(..)`), tried after commit through `deliver`.
    pub(crate) fn ended(meeting_id: Uuid, ended: MeetingEnd) -> Self {
        Self {
            notice: CalendarNotice {
                meeting_id,
                ended: Some(ended),
            },
            dedupe_key: dedupe_key(meeting_id),
            sync: None,
        }
    }

    /// A sync notice (`ended: None`) for a stored link, with the sync loop entry
    /// when the immediate try needs one and `None` when a plain `deliver` is enough.
    pub(crate) fn none(meeting_id: Uuid, sync: Option<MeetingSync>) -> Self {
        Self {
            notice: CalendarNotice {
                meeting_id,
                ended: None,
            },
            dedupe_key: dedupe_key(meeting_id),
            sync,
        }
    }

    /// A sync notice (`ended: None`) for a meeting that survives the write.
    pub(crate) fn sync(sync: MeetingSync) -> Self {
        let dedupe_key = dedupe_key(sync.meeting_id);
        Self {
            notice: CalendarNotice {
                meeting_id: sync.meeting_id,
                ended: None,
            },
            dedupe_key,
            sync: Some(sync),
        }
    }
}

/// Inserts the notices as pending `scheduled_jobs` rows in the caller's
/// transaction, due shortly after `now` for the job runner to retry.
pub(crate) async fn insert_pending_notices(
    conn: &mut PgConnection,
    org_id: Uuid,
    notices: &[PendingNotice],
) -> Result<(), sqlx::Error> {
    insert_pending_notices_with_delay(conn, org_id, notices, RETRY_DELAY_MS).await
}

/// [`insert_pending_notices`] with an explicit delay in milliseconds: a
/// caller whose notices no immediate try follows makes them due at once.
pub(crate) async fn insert_pending_notices_with_delay(
    conn: &mut PgConnection,
    org_id: Uuid,
    notices: &[PendingNotice],
    delay_ms: i64,
) -> Result<(), sqlx::Error> {
    if notices.is_empty() {
        return Ok(());
    }
    let now_ms: i64 = sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(&mut *conn)
        .await?;
    for pending in notices {
        let payload = serde_json::to_value(&pending.notice)
            .map_err(|err| sqlx::Error::Encode(Box::new(err)))?;
        schedule_job(
            conn,
            &NewScheduledJob {
                id: Uuid::now_v7(),
                org_id,
                kind: KIND_CALENDAR_NOTICE.to_owned(),
                run_at_ms: now_ms.saturating_add(delay_ms),
                payload,
                dedupe_key: Some(pending.dedupe_key.clone()),
            },
        )
        .await?;
    }
    Ok(())
}

/// Cancels the pending `NotStored` notice of `meeting_id` inside the
/// transaction that stores its link, so a stored meeting has no orphan notice
/// left. Skips a locked (running) row; that run then reads the stored link.
pub(crate) async fn cancel_not_stored_notice(
    conn: &mut PgConnection,
    org_id: Uuid,
    meeting_id: Uuid,
) -> Result<(), sqlx::Error> {
    cancel_job(
        conn,
        org_id,
        KIND_CALENDAR_NOTICE,
        &not_stored_dedupe_key(meeting_id),
    )
    .await?;
    Ok(())
}

/// Tries each notice once, in order, after the calendar commit. A success
/// cancels its job row; a failure is logged and the row stays for the
/// sweeper. One failure never stops the next notice and never fails the
/// request. When the provisioner does not deliver, every row is left to the
/// sweeper untouched.
pub(crate) async fn try_pending_notices(
    svc: &EventService,
    org_id: Uuid,
    notices: &[PendingNotice],
) {
    for pending in notices {
        if !svc.conference.delivers() {
            continue;
        }
        let result = match &pending.sync {
            Some(sync) => sync_meeting_after_commit(svc, org_id, sync).await,
            None => svc.conference.deliver(org_id, pending.notice.clone()).await,
        };
        match result {
            Ok(()) => cancel_delivered_notice(svc, org_id, pending).await,
            Err(err) => {
                tracing::warn!(
                    meeting_id = %pending.notice.meeting_id,
                    error = %err,
                    "calendar meeting notice delivery failed; the job runner will retry it"
                );
            }
        }
    }
}

/// Cancels the durable row of a notice that was just delivered. Takes its own
/// pooled connection and releases it before the next notice is tried.
async fn cancel_delivered_notice(svc: &EventService, org_id: Uuid, pending: &PendingNotice) {
    let mut conn = match svc.pool.acquire().await {
        Ok(conn) => conn,
        Err(err) => {
            tracing::warn!(
                meeting_id = %pending.notice.meeting_id,
                error = %err,
                "calendar meeting notice delivered but its job row could not be cancelled"
            );
            return;
        }
    };
    if let Err(err) = cancel_job(&mut conn, org_id, KIND_CALENDAR_NOTICE, &pending.dedupe_key).await
    {
        tracing::warn!(
            meeting_id = %pending.notice.meeting_id,
            error = %err,
            "calendar meeting notice delivered but its job row could not be cancelled"
        );
    }
}

/// The store guard: asks the bound open check, on this transaction's
/// connection, whether the just-provisioned meeting is still open (neither
/// ended nor stamped cancelled), with the calendar locks already held. The
/// check locks the meeting FOR SHARE, so a settle running concurrently
/// cannot end or stamp it after the check and before the store. Unbound
/// means no check.
pub(crate) async fn meeting_is_open(
    svc: &EventService,
    conn: &mut PgConnection,
    org_id: Uuid,
    meeting_id: Uuid,
) -> Result<bool, super::error::CalendarError> {
    match &svc.meeting_open_check {
        None => Ok(true),
        Some(check) => check
            .is_open(conn, org_id, meeting_id)
            .await
            .map_err(super::error::CalendarError::from),
    }
}

/// Delivers a `NotStored` notice at once for a meeting whose provision this
/// request did not store. The provision's own durable `NotStored` row
/// is the safety net when this try fails. Logs and never fails the request.
pub(crate) async fn deliver_not_stored(svc: &EventService, org_id: Uuid, meeting_id: Uuid) {
    let notice = CalendarNotice {
        meeting_id,
        ended: Some(MeetingEnd::NotStored),
    };
    if let Err(err) = svc.conference.deliver(org_id, notice).await {
        tracing::warn!(
            meeting_id = %meeting_id,
            error = %err,
            "calendar conference not-stored delivery failed; the job runner will retry it"
        );
    }
    svc.wake_outbox();
}
