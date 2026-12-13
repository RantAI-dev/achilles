//! Refusing calendar writes into a team being deleted (`fk_calendar_events_team`)
//! and concurrent recurring edits on a team being deleted.

use std::sync::{Arc, Mutex};

use achilles_calendar::CalendarError;
use tokio::sync::{Barrier, oneshot};

use super::*;

struct PausingRemoval {
    inner: PgTeamEventsRemoval,
    pool: PgPool,
    entered: Mutex<Option<oneshot::Sender<i32>>>,
}

impl TeamEventsRemoval<PgConnection> for PausingRemoval {
    fn lock_team_events<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>> {
        self.inner.lock_team_events(conn, org_id, team_id)
    }

    fn remove_team_events<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>> {
        Box::pin(async move {
            let holder_pid = backend_pid(conn).await;
            let entered = self.entered.lock().expect("entered lock").take();
            if let Some(tx) = entered {
                let _ = tx.send(holder_pid);
                wait_for_lock_waiter(&self.pool, holder_pid).await;
            }
            self.inner.remove_team_events(conn, org_id, team_id).await
        })
    }
}

async fn wait_for_lock_waiter(pool: &PgPool, holder_pid: i32) {
    let mut observer = pool.acquire().await.unwrap();
    let observer_pid = backend_pid(&mut observer).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let waiting: Vec<(i32, Vec<i32>)> = sqlx::query_as(
            "SELECT blocked.pid, pg_blocking_pids(blocked.pid) \
             FROM pg_stat_activity blocked \
             WHERE blocked.datname = current_database() \
               AND blocked.wait_event_type = 'Lock' \
               AND blocked.pid <> $1 \
               AND blocked.pid <> $2",
        )
        .bind(holder_pid)
        .bind(observer_pid)
        .fetch_all(&mut *observer)
        .await
        .unwrap();
        if waiting
            .iter()
            .any(|(_, blockers)| blockers.contains(&holder_pid))
        {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for calendar write lock wait on holder_pid={holder_pid}; waits={waiting:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn run_paused_delete_race<T, F>(w: &World, team_id: Uuid, write: F) -> CalendarError
where
    F: Future<Output = Result<T, CalendarError>>,
{
    let (entered_tx, entered_rx) = oneshot::channel();
    let removal = Arc::new(PausingRemoval {
        inner: PgTeamEventsRemoval::new(),
        pool: w.pool.clone(),
        entered: Mutex::new(Some(entered_tx)),
    });
    let svc = team_svc(&w.pool);
    let caller = w.admin.clone();
    let removal_ref = Arc::clone(&removal);
    let delete_task =
        tokio::spawn(async move { svc.delete(&caller, team_id, removal_ref.as_ref()).await });

    let _holder_pid = bounded("delete paused inside remove_team_events", entered_rx)
        .await
        .expect("entered_rx receives holder_pid");

    let err = bounded("calendar write racing with team delete", write)
        .await
        .err()
        .expect("calendar write into deleting team must fail");

    bounded("paused team delete task", delete_task)
        .await
        .expect("join delete task")
        .unwrap();
    assert!(!team_exists(&w.pool, w.org, team_id).await);
    err
}

fn assert_admin_invalid_team(err: CalendarError) {
    let api = ApiError::from(err);
    assert_eq!(api.status(), 400, "unexpected api error: {api}");
    assert_eq!(api.code(), ErrorCode::InvalidRequest);
    assert!(
        api.field_errors()
            .iter()
            .any(|fe| fe.field == "/teamId" && fe.code == "invalid"),
        "expected /teamId invalid field error, got {:?}",
        api.field_errors()
    );
}

fn assert_member_denied(err: CalendarError) {
    let api = ApiError::from(err);
    assert_eq!(api.status(), 403, "unexpected api error: {api}");
    assert_eq!(api.code(), ErrorCode::PermissionDenied);
}

type EventSnapshot = (String, Option<Uuid>, String, Option<String>, String);

async fn event_snapshot(pool: &PgPool, org: Uuid, event_id: Uuid) -> EventSnapshot {
    sqlx::query_as(
        "SELECT layer, team_id, title, rrule, \
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
         FROM calendar_events WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(event_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn org_event_count(pool: &PgPool, org: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM calendar_events WHERE org_id = $1")
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap()
}

fn move_into_team_patch(team_id: Uuid, title: &str) -> UpdateEvent {
    UpdateEvent {
        layer: Some(Some("team".to_owned())),
        team_id: Some(Some(team_id.to_string())),
        title: Some(Some(title.to_owned())),
        ..Default::default()
    }
}

#[tokio::test]
async fn admin_create_into_deleting_team_returns_400_team_id() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;

    let err = run_paused_delete_race(
        &w,
        team,
        w.calendar.create(
            &w.admin,
            timed(
                "Admin race sync",
                Some("team"),
                Some(team),
                &[w.attendee.user_id],
                SERIES_START,
                None,
            ),
        ),
    )
    .await;

    assert_admin_invalid_team(err);
    assert_eq!(org_event_count(&db.pool, w.org).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn member_create_into_deleting_team_returns_403_permission_denied() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;

    let err = run_paused_delete_race(
        &w,
        team,
        w.calendar.create(
            &w.host,
            timed(
                "Member race sync",
                Some("team"),
                Some(team),
                &[w.attendee.user_id],
                SERIES_START,
                None,
            ),
        ),
    )
    .await;

    assert_member_denied(err);
    assert_eq!(org_event_count(&db.pool, w.org).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn single_event_edit_into_deleting_team_refuses_and_keeps_event() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;

    let team_a = make_team(&w, "alpha", &[&w.attendee]).await;
    let admin_ev = w
        .calendar
        .create(
            &w.admin,
            timed(
                "Admin single",
                None,
                None,
                &[w.attendee.user_id],
                SERIES_START,
                None,
            ),
        )
        .await
        .unwrap();
    let admin_before = event_snapshot(&db.pool, w.org, admin_ev.id).await;
    let count_before = org_event_count(&db.pool, w.org).await;
    let err = run_paused_delete_race(
        &w,
        team_a,
        w.calendar
            .update(&w.admin, admin_ev.id, move_into_team_patch(team_a, "Moved")),
    )
    .await;
    assert_admin_invalid_team(err);
    assert_eq!(
        event_snapshot(&db.pool, w.org, admin_ev.id).await,
        admin_before
    );
    assert_eq!(org_event_count(&db.pool, w.org).await, count_before);

    let team_b = make_team(&w, "beta", &[&w.attendee]).await;
    let host_ev = w
        .calendar
        .create(
            &w.host,
            timed(
                "Member single",
                None,
                None,
                &[w.attendee.user_id],
                SERIES_START,
                None,
            ),
        )
        .await
        .unwrap();
    let host_before = event_snapshot(&db.pool, w.org, host_ev.id).await;
    let count_before = org_event_count(&db.pool, w.org).await;
    let err = run_paused_delete_race(
        &w,
        team_b,
        w.calendar
            .update(&w.host, host_ev.id, move_into_team_patch(team_b, "Moved")),
    )
    .await;
    assert_member_denied(err);
    assert_eq!(
        event_snapshot(&db.pool, w.org, host_ev.id).await,
        host_before
    );
    assert_eq!(org_event_count(&db.pool, w.org).await, count_before);

    db.finish().await;
}

#[tokio::test]
async fn stored_exception_in_place_edit_into_deleting_team_refuses_and_keeps_event() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;

    for (is_admin, caller, handle) in [(true, &w.admin, "alpha"), (false, &w.host, "beta")] {
        let team = make_team(&w, handle, &[&w.attendee]).await;
        let master = w
            .calendar
            .create(caller, daily_series(None, None, &[w.attendee.user_id]))
            .await
            .unwrap();
        let exception = w
            .calendar
            .update(
                caller,
                master.id,
                UpdateEvent {
                    edit_scope: Some("this".to_owned()),
                    instance_start: Some(KEY1.to_owned()),
                    title: Some(Some("Personal exception".to_owned())),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let master_before = event_snapshot(&db.pool, w.org, master.id).await;
        let ex_before = event_snapshot(&db.pool, w.org, exception.id).await;
        let count_before = org_event_count(&db.pool, w.org).await;

        let err = run_paused_delete_race(
            &w,
            team,
            w.calendar.update(
                caller,
                exception.id,
                move_into_team_patch(team, "Moved exception"),
            ),
        )
        .await;

        if is_admin {
            assert_admin_invalid_team(err);
        } else {
            assert_member_denied(err);
        }
        assert_eq!(
            event_snapshot(&db.pool, w.org, master.id).await,
            master_before
        );
        assert_eq!(
            event_snapshot(&db.pool, w.org, exception.id).await,
            ex_before
        );
        assert_eq!(org_event_count(&db.pool, w.org).await, count_before);
    }

    db.finish().await;
}

#[tokio::test]
async fn recurring_this_edit_into_deleting_team_refuses_and_keeps_series() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;

    for (is_admin, caller, handle) in [(true, &w.admin, "alpha"), (false, &w.host, "beta")] {
        let team = make_team(&w, handle, &[&w.attendee]).await;
        let master = w
            .calendar
            .create(caller, daily_series(None, None, &[w.attendee.user_id]))
            .await
            .unwrap();
        let master_before = event_snapshot(&db.pool, w.org, master.id).await;
        let count_before = org_event_count(&db.pool, w.org).await;

        let patch = UpdateEvent {
            edit_scope: Some("this".to_owned()),
            instance_start: Some(KEY1.to_owned()),
            ..move_into_team_patch(team, "Moved this")
        };
        let err =
            run_paused_delete_race(&w, team, w.calendar.update(caller, master.id, patch)).await;

        if is_admin {
            assert_admin_invalid_team(err);
        } else {
            assert_member_denied(err);
        }
        assert_eq!(
            event_snapshot(&db.pool, w.org, master.id).await,
            master_before
        );
        assert_eq!(org_event_count(&db.pool, w.org).await, count_before);
    }

    db.finish().await;
}

#[tokio::test]
async fn recurring_following_edit_into_deleting_team_refuses_and_keeps_series() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;

    for (is_admin, caller, handle) in [(true, &w.admin, "alpha"), (false, &w.host, "beta")] {
        let team = make_team(&w, handle, &[&w.attendee]).await;
        let master = w
            .calendar
            .create(caller, daily_series(None, None, &[w.attendee.user_id]))
            .await
            .unwrap();
        let master_before = event_snapshot(&db.pool, w.org, master.id).await;
        let count_before = org_event_count(&db.pool, w.org).await;

        let patch = UpdateEvent {
            edit_scope: Some("following".to_owned()),
            instance_start: Some(KEY1.to_owned()),
            ..move_into_team_patch(team, "Moved following")
        };
        let err =
            run_paused_delete_race(&w, team, w.calendar.update(caller, master.id, patch)).await;

        if is_admin {
            assert_admin_invalid_team(err);
        } else {
            assert_member_denied(err);
        }
        assert_eq!(
            event_snapshot(&db.pool, w.org, master.id).await,
            master_before
        );
        assert_eq!(org_event_count(&db.pool, w.org).await, count_before);
    }

    db.finish().await;
}

#[tokio::test]
async fn recurring_all_edit_into_deleting_team_refuses_and_keeps_series() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;

    for (is_admin, caller, handle) in [(true, &w.admin, "alpha"), (false, &w.host, "beta")] {
        let team = make_team(&w, handle, &[&w.attendee]).await;
        let master = w
            .calendar
            .create(caller, daily_series(None, None, &[w.attendee.user_id]))
            .await
            .unwrap();
        let master_before = event_snapshot(&db.pool, w.org, master.id).await;
        let count_before = org_event_count(&db.pool, w.org).await;

        let patch = UpdateEvent {
            edit_scope: Some("all".to_owned()),
            ..move_into_team_patch(team, "Moved all")
        };
        let err =
            run_paused_delete_race(&w, team, w.calendar.update(caller, master.id, patch)).await;

        if is_admin {
            assert_admin_invalid_team(err);
        } else {
            assert_member_denied(err);
        }
        assert_eq!(
            event_snapshot(&db.pool, w.org, master.id).await,
            master_before
        );
        assert_eq!(org_event_count(&db.pool, w.org).await, count_before);
    }

    db.finish().await;
}

async fn run_concurrent_series_edit_and_delete(edit_scope: &str) {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;

    for round in 0..5 {
        let handle = format!("race-{edit_scope}-{round}");
        let team = make_team(&w, &handle, &[&w.attendee]).await;
        let master = w
            .calendar
            .create(
                &w.host,
                daily_series(Some("team"), Some(team), &[w.attendee.user_id]),
            )
            .await
            .unwrap();

        let barrier = Arc::new(Barrier::new(2));

        let svc = team_svc(&db.pool);
        let admin = w.admin.clone();
        let delete_barrier = Arc::clone(&barrier);
        let delete_task = tokio::spawn(async move {
            delete_barrier.wait().await;
            svc.delete(&admin, team, &PgTeamEventsRemoval::new()).await
        });

        let calendar = w.calendar.clone();
        let host = w.host.clone();
        let scope = edit_scope.to_owned();
        let edit_barrier = Arc::clone(&barrier);
        let edit_task = tokio::spawn(async move {
            edit_barrier.wait().await;
            calendar
                .update(
                    &host,
                    master.id,
                    UpdateEvent {
                        edit_scope: Some(scope),
                        instance_start: Some(KEY1.to_owned()),
                        title: Some(Some("Concurrent edit".to_owned())),
                        ..Default::default()
                    },
                )
                .await
        });

        let (delete_res, edit_res) = bounded("concurrent edit and team delete", async {
            tokio::join!(delete_task, edit_task)
        })
        .await;

        delete_res.expect("join delete task").unwrap();
        match edit_res.expect("join edit task") {
            Ok(updated) => {
                assert!(!event_exists(&db.pool, w.org, updated.id).await);
            }
            Err(err) => {
                let api = ApiError::from(err);
                assert_ne!(api.status(), 500, "unexpected 500 error: {api}");
                assert_eq!(api.status(), 404, "expected 404, got: {api}");
                assert_eq!(api.code(), ErrorCode::NotFound);
            }
        }
        assert!(!team_exists(&db.pool, w.org, team).await);
        assert!(!event_exists(&db.pool, w.org, master.id).await);
        let remaining: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM calendar_events WHERE org_id = $1 AND team_id = $2",
        )
        .bind(w.org)
        .bind(team)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(remaining, 0);
    }

    db.finish().await;
}

#[tokio::test]
async fn concurrent_this_edit_on_team_series_and_delete_never_returns_500() {
    run_concurrent_series_edit_and_delete("this").await;
}

#[tokio::test]
async fn concurrent_following_edit_on_team_series_and_delete_never_returns_500() {
    run_concurrent_series_edit_and_delete("following").await;
}
