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

use super::calendar_notice_support::{
    bound_provisioner, meeting_cancelled_ms, meeting_status, meeting_title,
};
use super::calendar_notice_writers::{
    PauseDeliverProvisioner, PauseProvisionProvisioner, calendar_with, create_unlinked_event,
    linked_meeting_id, open_meeting_count, own_fixture_inner, pending_not_stored, pending_notices,
    run_notices,
};
use super::cancel_live::single_fixture;
use super::occurrence_join::fixture as series_fixture;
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

/// Series, removal's delivery lands after the add provisioned the same
/// meeting: the removal commits and pauses in its delivery, the add
/// provisions the still-open meeting, the delivery ends it, and the store
/// guard then rejects it, so the add provisions again and stores an open
/// meeting instead of naming the ended one.
#[tokio::test]
async fn add_after_late_removal_delivery_stores_open_meeting() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let first = fx.meeting_id;
    let pausing_deliver = Arc::new(PauseDeliverProvisioner {
        inner: bound_provisioner(&fx.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        paused: AtomicBool::new(false),
    });
    let remove_calendar = calendar_with(&fx.pool, pausing_deliver.clone());
    let remove_caller = fx.calendar_caller.clone();
    let remove_master = fx.master_id;
    let removal = tokio::spawn(async move {
        remove_calendar
            .remove_conference(&remove_caller, remove_master)
            .await
    });
    tokio::time::timeout(Duration::from_secs(20), pausing_deliver.entered.notified())
        .await
        .expect("removal entered delivery");
    // The add provisions the same, still open meeting while the removal's
    // delivery is paused, then pauses after provisioning.
    let pausing_provision = Arc::new(PauseProvisionProvisioner {
        inner: bound_provisioner(&fx.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        mode: AtomicUsize::new(2),
        paused: AtomicBool::new(false),
    });
    let add_calendar = calendar_with(&fx.pool, pausing_provision.clone());
    let add_caller = fx.calendar_caller.clone();
    let add_master = fx.master_id;
    let add =
        tokio::spawn(async move { add_calendar.add_conference(&add_caller, add_master).await });
    tokio::time::timeout(
        Duration::from_secs(20),
        pausing_provision.entered.notified(),
    )
    .await
    .expect("add entered provision");
    pausing_deliver.release.notify_one();
    tokio::time::timeout(Duration::from_secs(20), removal)
        .await
        .expect("removal finished")
        .unwrap()
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, first).await, "ended");
    pausing_provision.release.notify_one();
    tokio::time::timeout(Duration::from_secs(20), add)
        .await
        .expect("add finished")
        .unwrap()
        .unwrap();
    let stored = linked_meeting_id(&fx.calendar, &fx.calendar_caller, fx.master_id).await;
    assert_ne!(stored, first, "link names the ended meeting");
    assert_eq!(meeting_status(&fx.pool, stored).await, "idle");
    assert_eq!(open_meeting_count(&fx.pool, fx.org, fx.master_id).await, 1);
    db.finish().await;
}

/// Split, provision ended before the store: the provisioned meeting is
/// ended by its `NotStored` notice while the split is paused, so the store
/// guard rejects it, the split provisions again, stores an open meeting,
/// and loses no sync.
#[tokio::test]
async fn split_reprovisions_when_provision_ended_before_store() {
    let db = TestDb::new().await;
    let fx = series_fixture(&db.pool, -1_460, 5, 60).await;
    let pausing = Arc::new(PauseProvisionProvisioner {
        inner: bound_provisioner(&fx.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        mode: AtomicUsize::new(2),
        paused: AtomicBool::new(false),
    });
    let split_calendar = calendar_with(&fx.pool, pausing.clone());
    let split_caller = fx.calendar_caller.clone();
    let (master_id, key) = (fx.master_id, fx.keys[3].clone());
    let split = tokio::spawn(async move {
        split_calendar
            .update(
                &split_caller,
                master_id,
                UpdateEvent {
                    edit_scope: Some("following".to_owned()),
                    instance_start: Some(key),
                    title: Some(Some("Second half".to_owned())),
                    ..Default::default()
                },
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(20), pausing.entered.notified())
        .await
        .expect("split entered provision");
    // The provisioned meeting's `NotStored` notice ends it before the store.
    run_notices(&fx.pool, fx.org, 3600).await;
    pausing.release.notify_one();
    let ev = tokio::time::timeout(Duration::from_secs(20), split)
        .await
        .expect("split finished")
        .unwrap()
        .unwrap();
    let stored: Uuid = ev.conference.expect("split link")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_ne!(stored, fx.meeting_id);
    assert_eq!(meeting_status(&fx.pool, stored).await, "idle");
    assert_eq!(meeting_title(&fx.pool, stored).await, "Second half");
    assert_eq!(pending_notices(&fx.pool, fx.org, stored).await, 0);
    assert_eq!(pending_not_stored(&fx.pool, fx.org, stored).await, 0);
    db.finish().await;
}

/// Waits until at least `count` backends other than the excluded ones wait
/// on `holder_pid`, directly or queued behind another waiter, read from
/// `pg_blocking_pids` on the observer connection.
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
        let blockers: std::collections::HashMap<i32, &[i32]> = rows
            .iter()
            .map(|(pid, blockers)| (*pid, blockers.as_slice()))
            .collect();
        let reaches_holder = |pid: i32| {
            let mut seen = vec![pid];
            let mut queue = vec![pid];
            while let Some(current) = queue.pop() {
                let Some(current_blockers) = blockers.get(&current) else {
                    continue;
                };
                if current_blockers.contains(&holder_pid) {
                    return true;
                }
                for blocker in *current_blockers {
                    if !seen.contains(blocker) {
                        seen.push(*blocker);
                        queue.push(*blocker);
                    }
                }
            }
            false
        };
        let blocked = rows
            .iter()
            .filter(|(pid, _)| !exclude.contains(pid) && reaches_holder(*pid))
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
/// meeting, also when the handler was running while the store waited: the
/// store queues behind the running handler (both blocked on the meeting row
/// lock), the handler ends the first provision, and storing the replacement
/// meeting cancels its own pending `NotStored` row.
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
    // while the handler and the store are queued behind the lock holder.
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
    release.notify_one();
    // The handler waits first; the storing request waits behind it. Only
    // then does the holder let the queued handler take the meeting lock.
    wait_for_blocked_count(&mut observer, holder_pid, &[holder_pid, observer_pid], 2).await;
    holder.commit().await.unwrap();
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
    // The handler ran first and ended the first provision; the store then
    // had to provision and store a replacement meeting.
    assert_eq!(meeting_status(&fx.pool, provisioned).await, "ended");
    assert_ne!(stored, provisioned);
    assert_eq!(meeting_status(&fx.pool, stored).await, "idle");
    assert_eq!(meeting_cancelled_ms(&fx.pool, stored).await, None);
    assert_eq!(pending_not_stored(&fx.pool, fx.org, stored).await, 0);
    assert_eq!(open_meeting_count(&fx.pool, fx.org, event_id).await, 1);
    drop(observer);
    drop(side_pool);
    db.finish().await;
}

/// A sync whose owning master row dropped the meeting after the write
/// committed but before its sync read the calendar still lands through the
/// meeting side, because another row still names the meeting.
#[tokio::test]
async fn sync_still_lands_when_the_owning_row_dropped_the_link() {
    let db = TestDb::new().await;
    let mut own = own_fixture_inner(&db.pool, true).await;
    let added = own
        .calendar
        .add_conference(&own.calendar_caller, own.master_id)
        .await
        .unwrap();
    let series_meeting: Uuid = added.conference.expect("stored")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_ne!(series_meeting, own.own_meeting_id);
    let pausing = Arc::new(PauseDeliverProvisioner {
        inner: bound_provisioner(&own.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        paused: AtomicBool::new(false),
    });
    own.rebind(pausing.clone());
    let entered = pausing.entered.clone();
    let release = pausing.release.clone();
    let write_calendar = own.calendar.clone();
    let write_caller = own.calendar_caller.clone();
    let master_id = own.master_id;
    let write_a = tokio::spawn(async move {
        write_calendar
            .update(
                &write_caller,
                master_id,
                UpdateEvent {
                    edit_scope: Some("all".to_owned()),
                    title: Some(Some("Rotation handover and notes".to_owned())),
                    ..Default::default()
                },
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("write entered delivery");
    // Store a row naming the series meeting through a location-only edit of
    // another occurrence; it carries neither a title nor a people change.
    let plain = calendar_with(&own.pool, bound_provisioner(&own.pool));
    plain
        .update(
            &own.calendar_caller,
            own.master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(own.keys[2].clone()),
                location: Some(Some("North office".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    // Every real write that drops a series link clears all rows, so drop only the master's link with one SQL UPDATE.
    let dropped =
        sqlx::query("UPDATE calendar_events SET conference = NULL WHERE org_id = $1 AND id = $2")
            .bind(own.org)
            .bind(own.master_id)
            .execute(&own.pool)
            .await
            .unwrap();
    assert_eq!(dropped.rows_affected(), 1);
    let occurrence_meeting: Option<String> = sqlx::query_scalar(
        "SELECT conference->>'meetingId' FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 \
           AND recurrence_instance_start = $3::timestamptz AND cancelled_at IS NULL",
    )
    .bind(own.org)
    .bind(own.master_id)
    .bind(own.keys[2].clone())
    .fetch_one(&own.pool)
    .await
    .unwrap();
    assert_eq!(occurrence_meeting, Some(series_meeting.to_string()));
    release.notify_one();
    tokio::time::timeout(Duration::from_secs(20), write_a)
        .await
        .expect("write finished")
        .unwrap()
        .unwrap();
    assert_eq!(
        meeting_title(&own.pool, series_meeting).await,
        "Rotation handover and notes"
    );
    assert_eq!(meeting_status(&own.pool, series_meeting).await, "idle");
    assert_eq!(meeting_cancelled_ms(&own.pool, series_meeting).await, None);
    assert_eq!(pending_notices(&own.pool, own.org, series_meeting).await, 0);
    db.finish().await;
}
