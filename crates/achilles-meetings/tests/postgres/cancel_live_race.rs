//! The racing cases of the cancel-live rules (docs/calendar-meetings.md "Meetings"): a
//! join and a whole-event cancel interleaved deterministically through the meeting row
//! lock, observed with `pg_blocking_pids`, plus the create-room failure and deleted
//! event row cases. Shared fixtures live in `cancel_live`.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use achilles_calendar::PgConferenceSeries;
use achilles_core::meetings::{
    AvailabilityError, BoxFuture as CoreBoxFuture, ConferenceSchedule, ConferenceSeries,
};
use achilles_meetings::{
    BoxFuture, Caller, EndReason, JoinGrant, JoinToken, KIND_DELETE_ROOM, MediaError, MediaPlane,
    MeetingError, RoomConfig,
};
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use uuid::Uuid;

use super::cancel_live::{assert_meeting_ended, calendar_svc, now_ms, run_reap, single_fixture};
use crate::pg::TestDb;
use crate::support::make_service;

/// A media plane whose room creation pauses until released, then fails.
struct BlockingFailMedia {
    entered: Arc<Notify>,
    release: Arc<Notify>,
}

impl MediaPlane for BlockingFailMedia {
    fn create_room<'a>(
        &'a self,
        _room: &'a str,
        _config: RoomConfig,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async move {
            self.entered.notify_one();
            self.release.notified().await;
            Err(MediaError::Upstream(502))
        })
    }

    fn delete_room<'a>(&'a self, _room: &'a str) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn remove_participant<'a>(
        &'a self,
        _room: &'a str,
        _identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn mute_participant<'a>(
        &'a self,
        _room: &'a str,
        _identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn mute_all<'a>(
        &'a self,
        _room: &'a str,
        _keep_identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn issue_join_token(
        &self,
        _room: &str,
        _grant: &JoinGrant,
        now_secs: i64,
    ) -> Result<JoinToken, MediaError> {
        Ok(JoinToken {
            token: "tok".to_owned(),
            expires_at_secs: now_secs + 60,
        })
    }
}

#[tokio::test]
async fn create_room_failure_after_a_cancel_in_between_ends_the_meeting() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let media: Arc<dyn MediaPlane> = Arc::new(BlockingFailMedia {
        entered: entered.clone(),
        release: release.clone(),
    });
    let pool = fx.pool.clone();
    let port = fx.port.clone();
    let host_caller = fx.host_caller();
    let meeting_id = fx.meeting_id;
    let join_task = tokio::spawn(async move {
        let svc = make_service(pool, Some(media)).with_series(port);
        svc.join_meeting(&host_caller, meeting_id).await
    });

    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("join reached create_room");
    // The join transaction has committed idle -> live; the whole cancel lands now.
    fx.cancel_single().await;
    assert_eq!(fx.meeting_row().await.status, "live");
    release.notify_one();

    let joined = tokio::time::timeout(Duration::from_secs(20), join_task)
        .await
        .expect("join finished")
        .unwrap();
    assert!(
        matches!(joined, Err(MeetingError::UpstreamFailed(_))),
        "got {joined:?}"
    );

    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended", "not idle and not stuck live");
    assert_eq!(row.end_reason.as_deref(), Some("empty"));
    assert!(row.cancelled_at_ms.is_some());
    assert_eq!(fx.pending_meeting_jobs(KIND_DELETE_ROOM).await, 1);
    let view = fx
        .svc()
        .get_meeting(&fx.host_caller(), meeting_id)
        .await
        .unwrap();
    assert_eq!(view.meeting.end_reason, Some(EndReason::EventCancelled));

    db.finish().await;
}

/// The real series port wrapped so a join pauses after the port answered, before its
/// transaction starts.
struct PausingSeriesPort {
    inner: Arc<PgConferenceSeries>,
    entered: Arc<Notify>,
    release: Arc<Notify>,
}

impl ConferenceSeries for PausingSeriesPort {
    fn series_ended<'a>(
        &'a self,
        org_id: Uuid,
        calendar_event_id: Uuid,
        at_ms: i64,
    ) -> CoreBoxFuture<'a, Result<bool, AvailabilityError>> {
        Box::pin(async move {
            let ended = self
                .inner
                .series_ended(org_id, calendar_event_id, at_ms)
                .await?;
            self.entered.notify_one();
            self.release.notified().await;
            Ok(ended)
        })
    }

    fn schedules<'a>(
        &'a self,
        org_id: Uuid,
        calendar_event_ids: &'a [Uuid],
    ) -> CoreBoxFuture<'a, Result<HashMap<Uuid, ConferenceSchedule>, AvailabilityError>> {
        self.inner.schedules(org_id, calendar_event_ids)
    }
}

fn spawn_join(
    pool: PgPool,
    media: Arc<dyn MediaPlane>,
    port: Arc<dyn ConferenceSeries>,
    who: Caller,
    meeting_id: Uuid,
) -> tokio::task::JoinHandle<Result<achilles_meetings::JoinMeetingResponse, MeetingError>> {
    tokio::spawn(async move {
        let svc = make_service(pool, Some(media)).with_series(port);
        svc.join_meeting(&who, meeting_id).await
    })
}

fn spawn_cancel(
    pool: PgPool,
    caller: achilles_calendar::Caller,
    master_id: Uuid,
) -> tokio::task::JoinHandle<Result<(), achilles_calendar::CalendarError>> {
    tokio::spawn(async move {
        let svc = calendar_svc(&pool);
        svc.cancel(&caller, master_id).await
    })
}

/// Waits until a backend other than `exclude` blocks on `holder_pid` or on one of the
/// excluded backends queued ahead of it (a lock queue reports only the direct blocker),
/// read from `pg_blocking_pids` in this database. Returns that backend's pid.
async fn wait_for_blocked(
    observer: &mut PgConnection,
    holder_pid: i32,
    exclude: &[i32],
    what: &str,
) -> i32 {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let rows: Vec<(i32, Vec<i32>)> = sqlx::query_as(
            "SELECT blocked.pid, pg_blocking_pids(blocked.pid) FROM pg_stat_activity blocked \
             WHERE blocked.datname = current_database()",
        )
        .fetch_all(&mut *observer)
        .await
        .unwrap();
        let found = rows.iter().find(|(pid, blockers)| {
            !exclude.contains(pid)
                && blockers
                    .iter()
                    .any(|b| *b == holder_pid || exclude.contains(b))
        });
        if let Some((pid, _)) = found {
            return *pid;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {what}; lock waits: {rows:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn lock_meeting_row(
    pool: &PgPool,
    meeting_id: Uuid,
) -> (sqlx::Transaction<'_, sqlx::Postgres>, i32) {
    let mut tx = pool.begin().await.unwrap();
    let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(meeting_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    (tx, holder_pid)
}

#[tokio::test]
async fn join_racing_a_whole_cancel_cancel_first_is_refused_and_ended() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let (holder_tx, holder_pid) = lock_meeting_row(&fx.pool, fx.meeting_id).await;
    let mut observer = fx.pool.acquire().await.unwrap();

    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let pausing: Arc<dyn ConferenceSeries> = Arc::new(PausingSeriesPort {
        inner: fx.port.clone(),
        entered: entered.clone(),
        release: release.clone(),
    });
    let media: Arc<dyn MediaPlane> = Arc::clone(&fx.media) as Arc<dyn MediaPlane>;
    let join_task = spawn_join(
        fx.pool.clone(),
        media,
        pausing,
        fx.attendee_caller(),
        fx.meeting_id,
    );
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("join reached the series lookup");

    let cancel_task = spawn_cancel(fx.pool.clone(), fx.calendar_caller.clone(), fx.master_id);
    let cancel_pid = wait_for_blocked(
        &mut observer,
        holder_pid,
        &[],
        "the cancel to block on the row",
    )
    .await;

    release.notify_one();
    wait_for_blocked(
        &mut observer,
        holder_pid,
        &[cancel_pid],
        "the join to block behind the cancel",
    )
    .await;

    holder_tx.commit().await.unwrap();
    let cancelled = tokio::time::timeout(Duration::from_secs(20), cancel_task)
        .await
        .expect("cancel finished")
        .unwrap();
    cancelled.unwrap();
    let joined = tokio::time::timeout(Duration::from_secs(20), join_task)
        .await
        .expect("join finished")
        .unwrap();
    assert_meeting_ended(&joined.expect_err("the racing join is refused"));

    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert!(row.cancelled_at_ms.is_some());

    drop(observer);
    db.finish().await;
}

#[tokio::test]
async fn join_racing_a_whole_cancel_join_first_is_admitted_live_then_reaped_ended() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let (holder_tx, holder_pid) = lock_meeting_row(&fx.pool, fx.meeting_id).await;
    let mut observer = fx.pool.acquire().await.unwrap();

    let media: Arc<dyn MediaPlane> = Arc::clone(&fx.media) as Arc<dyn MediaPlane>;
    let real_port: Arc<dyn ConferenceSeries> = fx.port.clone();
    let join_task = spawn_join(
        fx.pool.clone(),
        media,
        real_port,
        fx.attendee_caller(),
        fx.meeting_id,
    );
    let join_pid = wait_for_blocked(
        &mut observer,
        holder_pid,
        &[],
        "the join to block on the row",
    )
    .await;

    let cancel_task = spawn_cancel(fx.pool.clone(), fx.calendar_caller.clone(), fx.master_id);
    wait_for_blocked(
        &mut observer,
        holder_pid,
        &[join_pid],
        "the cancel to block behind the join",
    )
    .await;

    holder_tx.commit().await.unwrap();
    let joined = tokio::time::timeout(Duration::from_secs(20), join_task)
        .await
        .expect("join finished")
        .unwrap();
    joined.expect("the racing join is admitted");
    let cancelled = tokio::time::timeout(Duration::from_secs(20), cancel_task)
        .await
        .expect("cancel finished")
        .unwrap();
    cancelled.unwrap();

    let row = fx.meeting_row().await;
    assert_eq!(
        row.status, "live",
        "never idle, never a token for an ended meeting"
    );
    assert!(
        row.cancelled_at_ms.is_some(),
        "the mark is what ends it for good"
    );

    sqlx::query("UPDATE meetings SET empty_since = now() - interval '61 seconds' WHERE id = $1")
        .bind(fx.meeting_id)
        .execute(&fx.pool)
        .await
        .unwrap();
    run_reap(&fx).await;
    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert_eq!(row.end_reason.as_deref(), Some("empty"));
    assert_meeting_ended(&fx.join_err(&fx.attendee_caller()).await);

    drop(observer);
    db.finish().await;
}

#[tokio::test]
async fn a_meeting_whose_event_row_was_deleted_refuses_idle_and_finishes_live() {
    let db = TestDb::new().await;

    // Idle: the series has ended because its event row no longer exists.
    let fx = single_fixture(&db.pool).await;
    sqlx::query("DELETE FROM calendar_events WHERE id = $1")
        .bind(fx.master_id)
        .execute(&fx.pool)
        .await
        .unwrap();
    assert!(
        fx.port
            .series_ended(fx.org, fx.master_id, now_ms(&fx.pool).await)
            .await
            .unwrap()
    );
    assert_meeting_ended(&fx.join_err(&fx.attendee_caller()).await);

    // Live: the meeting finishes its session, returns to idle, and then refuses.
    let fx = single_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;
    sqlx::query("DELETE FROM calendar_events WHERE id = $1")
        .bind(fx.master_id)
        .execute(&fx.pool)
        .await
        .unwrap();
    fx.join_ok(&fx.attendee_caller()).await;
    fx.svc()
        .end_meeting(&fx.host_caller(), fx.meeting_id)
        .await
        .unwrap();
    assert_eq!(fx.meeting_row().await.status, "idle");
    assert_meeting_ended(&fx.join_err(&fx.attendee_caller()).await);

    db.finish().await;
}
