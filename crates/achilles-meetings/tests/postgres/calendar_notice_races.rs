//! Overlapping calendar notice races: an add, a removal, a split or a store
//! landing between another request's commit and its notice delivery. Ordered
//! with paused provisioners and row locks, never sleeps.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::time::Duration;

use achilles_calendar::UpdateEvent;
use achilles_core::meetings::ProvisionConferenceRequest;
use tokio::sync::Notify;
use uuid::Uuid;

use super::calendar_notice_support::{bound_provisioner, meeting_cancelled_ms, meeting_status};
use super::calendar_notice_writers::{
    PauseDeliverProvisioner, PauseProvisionProvisioner, calendar_with, create_unlinked_event,
    linked_meeting_id, open_meeting_count, own_fixture_inner, pending_not_stored, pending_notices,
    run_notices,
};
use super::cancel_live::single_fixture;
use crate::pg::TestDb;

/// Series, removal's delivery lands last: a removal commits
/// and pauses in its delivery while the add re-stores the same meeting; the
/// late delivery must not end it, and exactly one meeting is open.
#[tokio::test]
async fn off_then_on_series_remove_first_stores_one_open_meeting() {
    let db = TestDb::new().await;
    let mut fx = single_fixture(&db.pool).await;
    let first_meeting = fx.meeting_id;
    let pausing = Arc::new(PauseDeliverProvisioner {
        inner: bound_provisioner(&fx.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        paused: AtomicBool::new(false),
    });
    fx.calendar = calendar_with(&fx.pool, pausing.clone());
    let remove_calendar = fx.calendar.clone();
    let remove_caller = fx.calendar_caller.clone();
    let remove_master = fx.master_id;
    let entered = pausing.entered.clone();
    let release = pausing.release.clone();
    let removal = tokio::spawn(async move {
        remove_calendar
            .remove_conference(&remove_caller, remove_master)
            .await
    });
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("removal entered delivery");
    // The add lands while the removal's delivery is paused: it re-stores the
    // same meeting's link.
    let plain = calendar_with(&fx.pool, bound_provisioner(&fx.pool));
    let added = plain
        .add_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let stored: Uuid = added.conference.expect("stored")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(stored, first_meeting);
    release.notify_one();
    tokio::time::timeout(Duration::from_secs(20), removal)
        .await
        .expect("removal finished")
        .unwrap()
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, first_meeting).await, "idle");
    assert_eq!(meeting_cancelled_ms(&fx.pool, first_meeting).await, None);
    assert_eq!(open_meeting_count(&fx.pool, fx.org, fx.master_id).await, 1);
    assert_eq!(pending_notices(&fx.pool, fx.org, first_meeting).await, 0);
    db.finish().await;
}

/// Series, add provisions first: the removal lands before the
/// store, the add answers 409 without storing the ended meeting, and the
/// retry stores a new open meeting; exactly one meeting is open.
#[tokio::test]
async fn off_then_on_series_add_first_conflicts_then_retry_stores_open_meeting() {
    let db = TestDb::new().await;
    let mut fx = single_fixture(&db.pool).await;
    let first_meeting = fx.meeting_id;
    let pausing = Arc::new(PauseProvisionProvisioner {
        inner: bound_provisioner(&fx.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        mode: AtomicUsize::new(2),
        paused: AtomicBool::new(false),
    });
    fx.calendar = calendar_with(&fx.pool, pausing.clone());
    let add_calendar = fx.calendar.clone();
    let add_caller = fx.calendar_caller.clone();
    let add_master = fx.master_id;
    let entered = pausing.entered.clone();
    let release = pausing.release.clone();
    let add =
        tokio::spawn(async move { add_calendar.add_conference(&add_caller, add_master).await });
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("add entered provision");
    let plain = calendar_with(&fx.pool, bound_provisioner(&fx.pool));
    plain
        .remove_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, first_meeting).await, "ended");
    release.notify_one();
    let result = tokio::time::timeout(Duration::from_secs(20), add)
        .await
        .expect("add finished")
        .unwrap();
    assert!(
        result.is_err(),
        "the stale add must not store the ended meeting"
    );
    let plain2 = calendar_with(&fx.pool, bound_provisioner(&fx.pool));
    plain2
        .add_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let stored = linked_meeting_id(&plain2, &fx.calendar_caller, fx.master_id).await;
    assert_ne!(stored, first_meeting);
    assert_eq!(meeting_status(&fx.pool, stored).await, "idle");
    assert_eq!(meeting_cancelled_ms(&fx.pool, stored).await, None);
    assert_eq!(open_meeting_count(&fx.pool, fx.org, fx.master_id).await, 1);
    db.finish().await;
}

/// Occurrence, removal completes first: a `this` PATCH turning
/// the occurrence's meeting off lands while the add is paused; the add then
/// provisions for the stored row and stores one open meeting.
#[tokio::test]
async fn off_then_on_occurrence_remove_first_stores_one_open_meeting() {
    let db = TestDb::new().await;
    let mut own = own_fixture_inner(&db.pool, false).await;
    let pausing = Arc::new(PauseProvisionProvisioner {
        inner: bound_provisioner(&own.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        mode: AtomicUsize::new(1),
        paused: AtomicBool::new(false),
    });
    own.rebind(pausing.clone());
    let add_calendar = own.calendar.clone();
    let add_caller = own.calendar_caller.clone();
    let add_master = own.master_id;
    let add_key = own.keys[1].clone();
    let entered = pausing.entered.clone();
    let release = pausing.release.clone();
    let add = tokio::spawn(async move {
        add_calendar
            .add_occurrence_conference(&add_caller, add_master, Some(add_key.as_str()))
            .await
    });
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("add entered provision");
    // Turning it off: a `this` PATCH with no link stores the occurrence row
    // without a meeting while the add is paused.
    let plain = calendar_with(&own.pool, bound_provisioner(&own.pool));
    plain
        .update(
            &own.calendar_caller,
            own.master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(own.keys[1].clone()),
                conference: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    release.notify_one();
    let added = tokio::time::timeout(Duration::from_secs(20), add)
        .await
        .expect("add finished")
        .unwrap()
        .unwrap();
    let stored: Uuid = added.conference.expect("stored")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(meeting_status(&own.pool, stored).await, "idle");
    assert_eq!(meeting_cancelled_ms(&own.pool, stored).await, None);
    let ex_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM calendar_events WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NULL",
    )
    .bind(own.org)
    .bind(own.master_id)
    .fetch_one(&own.pool)
    .await
    .unwrap();
    assert_eq!(open_meeting_count(&own.pool, own.org, ex_id).await, 1);
    db.finish().await;
}

/// Occurrence, add provisions first: the provisioned meeting
/// is ended by its `NotStored` notice before the store; the guard rejects
/// it, the add provisions again, and one open meeting is stored.
#[tokio::test]
async fn off_then_on_occurrence_guard_rejects_ended_provision_and_restores() {
    let db = TestDb::new().await;
    let mut own = own_fixture_inner(&db.pool, false).await;
    let pausing = Arc::new(PauseProvisionProvisioner {
        inner: bound_provisioner(&own.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        mode: AtomicUsize::new(2),
        paused: AtomicBool::new(false),
    });
    own.rebind(pausing.clone());
    let add_calendar = own.calendar.clone();
    let add_caller = own.calendar_caller.clone();
    let add_master = own.master_id;
    let add_key = own.keys[1].clone();
    let entered = pausing.entered.clone();
    let release = pausing.release.clone();
    let add = tokio::spawn(async move {
        add_calendar
            .add_occurrence_conference(&add_caller, add_master, Some(add_key.as_str()))
            .await
    });
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("add entered provision");
    // The `NotStored` job ends the provisioned idle meeting before the store.
    let provisioned: Uuid = sqlx::query_scalar(
        "SELECT id FROM meetings WHERE org_id = $1 AND status <> 'ended' ORDER BY created_at DESC LIMIT 1",
    )
    .bind(own.org)
    .fetch_one(&own.pool)
    .await
    .unwrap();
    run_notices(&own.pool, own.org, 3600).await;
    assert_eq!(meeting_status(&own.pool, provisioned).await, "ended");
    release.notify_one();
    let added = tokio::time::timeout(Duration::from_secs(20), add)
        .await
        .expect("add finished")
        .unwrap()
        .unwrap();
    let stored: Uuid = added.conference.expect("stored")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_ne!(stored, provisioned);
    assert_eq!(meeting_status(&own.pool, stored).await, "idle");
    assert_eq!(meeting_cancelled_ms(&own.pool, stored).await, None);
    assert_eq!(meeting_status(&own.pool, provisioned).await, "ended");
    db.finish().await;
}

/// Waits until at least `count` backends other than the excluded ones block
/// on `holder_pid`, read from `pg_blocking_pids` on the observer connection.
async fn wait_for_blocked_count(
    observer: &mut sqlx::PgConnection,
    holder_pid: i32,
    exclude: &[i32],
    count: usize,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let rows: Vec<(i32, Vec<i32>)> = sqlx::query_as(
            "SELECT blocked.pid, pg_blocking_pids(blocked.pid) FROM pg_stat_activity blocked \
             WHERE blocked.datname = current_database()",
        )
        .fetch_all(&mut *observer)
        .await
        .unwrap();
        let blocked = rows
            .iter()
            .filter(|(pid, blockers)| !exclude.contains(pid) && blockers.contains(&holder_pid))
            .count();
        if blocked >= count {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {count} blocked backends; waits: {rows:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// After a store of a link no pending `NotStored` row is left for the stored
/// meeting, also when the handler was running while the store waited.
#[tokio::test]
async fn no_pending_not_stored_after_store_when_handler_was_running() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let event_id = create_unlinked_event(fx.attendee, &fx.calendar, &fx.calendar_caller).await;
    let port = bound_provisioner(&fx.pool);
    let link = port
        .provision(ProvisionConferenceRequest {
            org_id: fx.org,
            host_user_id: fx.host,
            calendar_event_id: event_id,
            title: "Unstored provision".to_owned(),
            attendee_user_ids: vec![fx.attendee],
        })
        .await
        .unwrap();
    let provisioned = link.meeting_id;
    // The observer and the lock holder use their own small pool: the fixture
    // pool (four connections) must still serve the handler and the storing
    // request at the same time.
    use std::str::FromStr;
    let url = std::env::var("TEST_DATABASE_URL").unwrap();
    let options = sqlx::postgres::PgConnectOptions::from_str(&url)
        .unwrap()
        .database(db.db_name());
    let side_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .connect_with(options)
        .await
        .unwrap();
    let mut observer = side_pool.acquire().await.unwrap();
    let observer_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *observer)
        .await
        .unwrap();
    // Hold the meeting row lock: the due `NotStored` handler queues on it.
    let mut holder = side_pool.begin().await.unwrap();
    let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(provisioned)
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    let job_pool = fx.pool.clone();
    let job_org = fx.org;
    let job_task = tokio::spawn(async move { run_notices(&job_pool, job_org, 3600).await });
    wait_for_blocked_count(&mut observer, holder_pid, &[holder_pid, observer_pid], 1).await;
    // The storing request pauses before its provision, then both proceed
    // while the handler is still queued on the meeting lock.
    let pausing = Arc::new(PauseProvisionProvisioner {
        inner: bound_provisioner(&fx.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        mode: AtomicUsize::new(1),
        paused: AtomicBool::new(false),
    });
    let add_calendar = calendar_with(&fx.pool, pausing.clone());
    let add_caller = fx.calendar_caller.clone();
    let entered = pausing.entered.clone();
    let release = pausing.release.clone();
    let add_task =
        tokio::spawn(async move { add_calendar.add_conference(&add_caller, event_id).await });
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("add entered provision");
    holder.commit().await.unwrap();
    release.notify_one();
    let job_report = tokio::time::timeout(Duration::from_secs(30), job_task)
        .await
        .expect("job finished")
        .unwrap();
    assert!(job_report.succeeded >= 1);
    let added = tokio::time::timeout(Duration::from_secs(30), add_task)
        .await
        .expect("add finished")
        .unwrap()
        .unwrap();
    let stored: Uuid = added.conference.expect("stored")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, stored).await, "idle");
    assert_eq!(meeting_cancelled_ms(&fx.pool, stored).await, None);
    assert_eq!(pending_not_stored(&fx.pool, fx.org, stored).await, 0);
    assert_eq!(open_meeting_count(&fx.pool, fx.org, event_id).await, 1);
    drop(observer);
    drop(side_pool);
    db.finish().await;
}
