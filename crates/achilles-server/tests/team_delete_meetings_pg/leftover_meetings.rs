//! Startup repair of meetings left over from deleted teams (without durable notices):
//! real server startup, series/occurrence/soft-cancelled edge cases, concurrent server
//! starts, concurrent event+meeting transactions, non-blocking startup, and query plan.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::sync::Barrier as StdBarrier;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use achilles_core::meetings::{ConferenceError, LeftoverMeeting, LeftoverMeetingFinder};
use achilles_meetings::{EndReason, MeetingError, MeetingStatus, repair_leftover_meetings_once};
use achilles_server::meetings::PgLeftoverMeetingFinder;
use tokio::sync::watch;

use super::*;

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");
const KEY2: &str = "2037-01-08T14:00:00.000Z";
const KEY3: &str = "2037-01-09T14:00:00.000Z";

struct ChildGuard(Option<Child>);

impl ChildGuard {
    fn new(child: Child) -> Self {
        Self(Some(child))
    }

    fn take(&mut self) -> Child {
        self.0.take().expect("child already taken")
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn db_url_for(db_name: &str) -> String {
    let base = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set");
    let (without_query, query) = match base.split_once('?') {
        Some((l, r)) => (l, Some(r)),
        None => (base.as_str(), None),
    };
    let slash = without_query.rfind('/').expect("db url has /db");
    let prefix = &without_query[..slash];
    match query {
        Some(q) => format!("{prefix}/{db_name}?{q}"),
        None => format!("{prefix}/{db_name}"),
    }
}

fn spawn_server(db_name: &str, port: u16) -> ChildGuard {
    let db_url = db_url_for(db_name);
    let mut cmd = Command::new(BIN);
    cmd.env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("DATABASE_URL", db_url)
        .env("ACHILLES_HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("ACHILLES_ENV", "test")
        .env("ACHILLES_WEB_ORIGIN", WEB_ORIGIN)
        .env("ACHILLES_MEDIA_PLANE", "noop")
        .env("ACHILLES_LIVEKIT_API_KEY", "test-livekit-key")
        .env(
            "ACHILLES_LIVEKIT_API_SECRET",
            "test-livekit-secret-0123456789abcdef",
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    ChildGuard::new(cmd.spawn().expect("spawn achilles-server"))
}

fn http_get(port: u16, path: &str) -> Option<String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    let request = format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).ok()?;
    let mut reply = String::new();
    stream.read_to_string(&mut reply).ok()?;
    Some(reply)
}

fn wait_until_serving(guard: &mut ChildGuard, port: u16) {
    let child = guard.0.as_mut().expect("child present");
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if let Some(reply) = http_get(port, "/health") {
            assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
            return;
        }
        if let Some(status) = child.try_wait().unwrap() {
            let mut stderr = String::new();
            if let Some(mut err) = child.stderr.take() {
                let _ = err.read_to_string(&mut stderr);
            }
            panic!("server exited early with {status}: {stderr}");
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("server did not answer /health within 20 s");
}

fn stop_server_sigterm(mut guard: ChildGuard) -> String {
    let mut child = guard.take();
    let killed = Command::new("kill")
        .arg("-TERM")
        .arg(child.id().to_string())
        .status()
        .unwrap();
    assert!(killed.success());
    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        assert!(
            Instant::now() < deadline,
            "server did not exit within 10 s of SIGTERM"
        );
        std::thread::sleep(Duration::from_millis(25));
    };
    assert_eq!(status.code(), Some(0), "exit after SIGTERM");
    let mut stdout = String::new();
    if let Some(mut out) = child.stdout.take() {
        out.read_to_string(&mut stdout).unwrap();
    }
    stdout
}

async fn delete_event_without_notice(pool: &PgPool, org_id: Uuid, event_id: Uuid) {
    sqlx::query("DELETE FROM calendar_events WHERE org_id = $1 AND id = $2")
        .bind(org_id)
        .bind(event_id)
        .execute(pool)
        .await
        .unwrap();
}

async fn wait_for_condition<F, Fut>(what: &str, mut cond: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        if cond().await {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {what}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn server_startup_ends_leftover_meetings_and_keeps_others_untouched() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team_a = make_team(&w, "alpha", &[&w.attendee]).await;

    // 1. Org A idle leftover meeting (event deleted without notice).
    let (idle_ev, idle_meeting) = linked_event(
        &w,
        &w.host,
        timed(
            "Old Team Meeting",
            Some("team"),
            Some(team_a),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    delete_event_without_notice(&db.pool, w.org, idle_ev).await;
    sqlx::query("DELETE FROM outbox_events WHERE aggregate_id = $1")
        .bind(idle_meeting)
        .execute(&db.pool)
        .await
        .unwrap();

    // 2. Org A live leftover meeting (event deleted while live).
    let (live_ev, live_meeting) = linked_event(
        &w,
        &w.host,
        timed(
            "Live Team Meeting",
            Some("team"),
            Some(team_a),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    let m_svc = meetings_svc(&db.pool);
    m_svc
        .join_meeting(&mc(&w.host), live_meeting)
        .await
        .unwrap();
    delete_event_without_notice(&db.pool, w.org, live_ev).await;
    sqlx::query("DELETE FROM outbox_events WHERE aggregate_id = $1")
        .bind(live_meeting)
        .execute(&db.pool)
        .await
        .unwrap();

    // 3. Another org (Org B) with the same leftover meeting situation.
    let w_b = world(&db.pool).await;
    let team_b = make_team(&w_b, "beta", &[&w_b.attendee]).await;
    let (org_b_ev, org_b_meeting) = linked_event(
        &w_b,
        &w_b.host,
        timed(
            "Org B Leftover",
            Some("team"),
            Some(team_b),
            &[w_b.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    delete_event_without_notice(&db.pool, w_b.org, org_b_ev).await;
    sqlx::query("DELETE FROM outbox_events WHERE aggregate_id = $1")
        .bind(org_b_meeting)
        .execute(&db.pool)
        .await
        .unwrap();

    // 4. Series master + occurrences:
    //    - series meeting stays open when only an occurrence was deleted;
    //    - occurrence own meeting stays open when its occurrence stands;
    //    - occurrence own meeting ends when its occurrence was deleted (while master survives).
    let (series_id, series_meeting) =
        linked_event(&w, &w.host, daily_series(None, None, &[w.attendee.user_id])).await;
    let occ_deleted_by_team = w
        .calendar
        .update(
            &w.host,
            series_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(KEY1.to_owned()),
                layer: Some(Some("team".to_owned())),
                team_id: Some(Some(team_a.to_string())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    delete_event_without_notice(&db.pool, w.org, occ_deleted_by_team.id).await;

    let (own_series_id, _) = {
        let ev = w
            .calendar
            .create(&w.host, daily_series(None, None, &[w.attendee.user_id]))
            .await
            .unwrap();
        (ev.id, Uuid::nil())
    };
    let occ_own_standing = w
        .calendar
        .add_occurrence_conference(&w.host, own_series_id, Some(KEY2))
        .await
        .unwrap();
    let occ_own_standing_meeting = meeting_id_of(&occ_own_standing.conference).unwrap();

    let occ_own_deleted = w
        .calendar
        .add_occurrence_conference(&w.host, own_series_id, Some(KEY3))
        .await
        .unwrap();
    let occ_own_deleted_meeting = meeting_id_of(&occ_own_deleted.conference).unwrap();
    delete_event_without_notice(&db.pool, w.org, occ_own_deleted.id).await;
    sqlx::query("DELETE FROM outbox_events WHERE aggregate_id = $1")
        .bind(occ_own_deleted_meeting)
        .execute(&db.pool)
        .await
        .unwrap();

    // 5. Soft-cancelled event whose row still exists (with an open meeting): must stay untouched.
    let (soft_ev, soft_meeting) = linked_event(
        &w,
        &w.host,
        timed(
            "Soft Cancelled",
            None,
            None,
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    sqlx::query(
        "UPDATE calendar_events SET cancelled_at = now(), cancelled_by_id = $2 WHERE id = $1",
    )
    .bind(soft_ev)
    .bind(w.host.user_id)
    .execute(&db.pool)
    .await
    .unwrap();

    // 6. Standing scheduled meeting, instant meeting, in-org call, and cross-org call.
    let (_standing_ev, standing_meeting) = linked_event(
        &w,
        &w.host,
        timed(
            "Standing",
            None,
            None,
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    let instant_meeting = m_svc
        .create_meeting(
            &mc(&w.host),
            achilles_meetings::CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Instant".to_owned(),
                participant_ids: vec![w.attendee.user_id.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap()
        .meeting
        .id;
    let in_org_call_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO meetings (id, org_id, host_org_id, host_user_id, kind, status, title, livekit_room_name) \
         VALUES ($1, $2, $2, $3, 'call', 'idle', 'In-org call', $4)",
    )
    .bind(in_org_call_id)
    .bind(w.org)
    .bind(w.host.user_id)
    .bind(format!("c_{in_org_call_id}"))
    .execute(&db.pool)
    .await
    .unwrap();
    let cross_org_call_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO meetings (id, org_id, host_org_id, host_user_id, kind, status, title, livekit_room_name) \
         VALUES ($1, NULL, $2, $3, 'call', 'idle', 'Cross-org call', $4)",
    )
    .bind(cross_org_call_id)
    .bind(w.org)
    .bind(w.host.user_id)
    .bind(format!("c_{cross_org_call_id}"))
    .execute(&db.pool)
    .await
    .unwrap();

    // Before server start: leftover meetings still list as Idle ("not started").
    let listed_before = m_svc
        .list_meetings(&mc(&w.attendee), None, None)
        .await
        .unwrap();
    let idle_before = listed_before
        .data
        .iter()
        .find(|m| m.id == idle_meeting)
        .expect("idle leftover meeting is listed");
    assert_eq!(idle_before.status, MeetingStatus::Idle);
    assert_eq!(idle_before.end_reason, None);

    // Start the real server binary.
    let port = free_port();
    let mut server = spawn_server(db.db_name(), port);
    wait_until_serving(&mut server, port);

    wait_for_condition("leftover meetings repaired on startup", || async {
        let m1 = meeting_row(&db.pool, idle_meeting).await;
        let m2 = meeting_row(&db.pool, live_meeting).await;
        let m3 = meeting_row(&db.pool, org_b_meeting).await;
        let m4 = meeting_row(&db.pool, occ_own_deleted_meeting).await;
        m1.status == "ended" && m2.cancelled && m3.status == "ended" && m4.status == "ended"
    })
    .await;

    let stdout = stop_server_sigterm(server);
    assert!(
        stdout.contains("leftover meetings repaired"),
        "expected repair log line in server stdout: {stdout}"
    );

    // Idle leftover meetings (Org A, Org B, deleted-occurrence own meeting) ended as EventCancelled.
    for (svc_caller, mid, expected_targets) in [
        (
            &w.attendee,
            idle_meeting,
            vec![w.host.user_id, w.attendee.user_id],
        ),
        (
            &w_b.attendee,
            org_b_meeting,
            vec![w_b.host.user_id, w_b.attendee.user_id],
        ),
        (
            &w.attendee,
            occ_own_deleted_meeting,
            vec![w.host.user_id, w.attendee.user_id],
        ),
    ] {
        let detail = m_svc.get_meeting(&mc(svc_caller), mid).await.unwrap();
        assert_eq!(detail.meeting.status, MeetingStatus::Ended);
        assert_eq!(detail.meeting.end_reason, Some(EndReason::EventCancelled));

        let listed = m_svc
            .list_meetings(&mc(svc_caller), None, None)
            .await
            .unwrap();
        let in_list = listed.data.iter().find(|m| m.id == mid).unwrap();
        assert_eq!(in_list.status, MeetingStatus::Ended);
        assert_eq!(in_list.end_reason, Some(EndReason::EventCancelled));

        let err = m_svc.join_meeting(&mc(svc_caller), mid).await.unwrap_err();
        assert!(matches!(err, MeetingError::MeetingEnded), "{err:?}");

        let mut want = expected_targets;
        want.sort_unstable();
        assert_eq!(ended_frame_targets(&db.pool, mid).await, want);
        let frames: Vec<serde_json::Value> = sqlx::query_scalar(
            "SELECT payload FROM outbox_events \
             WHERE aggregate_id = $1 AND event_type = 'meeting.status_changed'",
        )
        .bind(mid)
        .fetch_all(&db.pool)
        .await
        .unwrap();
        assert!(frames.iter().all(|p| p["endReason"] == "event_cancelled"));
    }

    // Live leftover meeting stayed live with cancelled_at set, and ends for good on close.
    let live_state = meeting_row(&db.pool, live_meeting).await;
    assert_eq!(live_state.status, "live");
    assert!(live_state.cancelled);
    assert!(!live_state.has_ended_at);

    // Every untouched row stayed idle and unstamped.
    for untouched in [
        series_meeting,
        occ_own_standing_meeting,
        soft_meeting,
        standing_meeting,
        instant_meeting,
        in_org_call_id,
        cross_org_call_id,
    ] {
        let row = meeting_row(&db.pool, untouched).await;
        assert_eq!(row.status, "idle", "meeting {untouched} should stay idle");
        assert!(!row.cancelled, "meeting {untouched} should stay unstamped");
        assert!(!row.has_ended_at);
    }

    // Second server start changes nothing.
    type MeetingStamp = (Uuid, String, Option<String>, Option<String>, String);
    let before_stamps: Vec<MeetingStamp> = sqlx::query_as(
        "SELECT id, status, ended_at::text, cancelled_at::text, updated_at::text \
         FROM meetings ORDER BY id ASC",
    )
    .fetch_all(&db.pool)
    .await
    .unwrap();
    let outbox_before: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox_events")
        .fetch_one(&db.pool)
        .await
        .unwrap();

    let port2 = free_port();
    let mut server2 = spawn_server(db.db_name(), port2);
    wait_until_serving(&mut server2, port2);
    tokio::time::sleep(Duration::from_millis(200)).await;
    let stdout2 = stop_server_sigterm(server2);
    assert!(
        !stdout2.contains("leftover meetings repaired"),
        "second server start must repair nothing: {stdout2}"
    );

    let after_stamps: Vec<MeetingStamp> = sqlx::query_as(
        "SELECT id, status, ended_at::text, cancelled_at::text, updated_at::text \
         FROM meetings ORDER BY id ASC",
    )
    .fetch_all(&db.pool)
    .await
    .unwrap();
    let outbox_after: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox_events")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(before_stamps, after_stamps);
    assert_eq!(outbox_before, outbox_after);

    // Close the live meeting now and verify it ends for good instead of returning to idle.
    m_svc.end_meeting(&mc(&w.host), live_meeting).await.unwrap();
    assert_eq!(meeting_row(&db.pool, live_meeting).await.status, "ended");

    db.finish().await;
}

#[tokio::test]
async fn two_servers_starting_at_once_end_leftover_meetings_once() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;

    let mut idle_meetings = Vec::new();
    for i in 0..4 {
        let (ev, mid) = linked_event(
            &w,
            &w.host,
            timed(
                &format!("Concurrent {i}"),
                Some("team"),
                Some(team),
                &[w.attendee.user_id],
                SERIES_START,
                None,
            ),
        )
        .await;
        delete_event_without_notice(&db.pool, w.org, ev).await;
        sqlx::query("DELETE FROM outbox_events WHERE aggregate_id = $1")
            .bind(mid)
            .execute(&db.pool)
            .await
            .unwrap();
        idle_meetings.push(mid);
    }

    let (live_ev, live_meeting) = linked_event(
        &w,
        &w.host,
        timed(
            "Concurrent live",
            Some("team"),
            Some(team),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    meetings_svc(&db.pool)
        .join_meeting(&mc(&w.host), live_meeting)
        .await
        .unwrap();
    delete_event_without_notice(&db.pool, w.org, live_ev).await;

    let p1 = free_port();
    let p2 = free_port();
    let start_barrier = std::sync::Arc::new(StdBarrier::new(2));
    let db_name1 = db.db_name().to_owned();
    let db_name2 = db.db_name().to_owned();
    let b1 = std::sync::Arc::clone(&start_barrier);
    let b2 = std::sync::Arc::clone(&start_barrier);

    let h1 = std::thread::spawn(move || {
        b1.wait();
        let mut s = spawn_server(&db_name1, p1);
        wait_until_serving(&mut s, p1);
        s
    });
    let h2 = std::thread::spawn(move || {
        b2.wait();
        let mut s = spawn_server(&db_name2, p2);
        wait_until_serving(&mut s, p2);
        s
    });

    let s1 = h1.join().unwrap();
    let s2 = h2.join().unwrap();

    wait_for_condition(
        "both servers finish repairing leftover meetings",
        || async {
            for mid in &idle_meetings {
                if meeting_row(&db.pool, *mid).await.status != "ended" {
                    return false;
                }
            }
            meeting_row(&db.pool, live_meeting).await.cancelled
        },
    )
    .await;

    let _ = stop_server_sigterm(s1);
    let _ = stop_server_sigterm(s2);

    for mid in &idle_meetings {
        let mut expected = vec![w.host.user_id, w.attendee.user_id];
        expected.sort_unstable();
        assert_eq!(ended_frame_targets(&db.pool, *mid).await, expected);
    }
    let live_row = meeting_row(&db.pool, live_meeting).await;
    assert_eq!(live_row.status, "live");
    assert!(live_row.cancelled);

    db.finish().await;
}

#[tokio::test]
async fn event_and_meeting_written_in_one_tx_while_pass_runs_are_never_ended() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let finder = Arc::new(PgLeftoverMeetingFinder::new(db.pool.clone()));
    let reader = Arc::new(PgLinkedMeetingReader::new());
    let (stop_tx, stop_rx) = watch::channel(false);

    let pool_loop = db.pool.clone();
    let finder_loop = Arc::clone(&finder);
    let reader_loop = Arc::clone(&reader);
    let repair_task = tokio::spawn(async move {
        while !*stop_rx.borrow() {
            let failed = repair_leftover_meetings_once(
                &pool_loop,
                finder_loop.as_ref(),
                reader_loop.as_ref(),
            )
            .await
            .unwrap();
            assert!(failed.is_empty());
            tokio::task::yield_now().await;
        }
    });

    let mut created_meetings = Vec::new();
    for i in 0..20 {
        let ev_id = Uuid::now_v7();
        let m_id = Uuid::now_v7();
        let mut tx = db.pool.begin().await.unwrap();
        let conf = serde_json::json!({
            "provider": "achilles",
            "meetingId": m_id.to_string(),
            "joinUrl": format!("{WEB_ORIGIN}/meetings/{m_id}"),
        });
        if i % 2 == 0 {
            sqlx::query(
                "INSERT INTO calendar_events ( \
                     id, org_id, organizer_id, layer, kind, show_as, visibility, title, \
                     conference, is_all_day, start_local, time_zone, duration_minutes, \
                     start_at, end_at, sort_at \
                 ) VALUES ( \
                     $1, $2, $3, 'personal', 'event', 'busy', 'default', 'OneTx', \
                     $4, false, '2037-06-01 10:00:00', 'UTC', 60, \
                     '2037-06-01T10:00:00Z', '2037-06-01T11:00:00Z', '2037-06-01T10:00:00Z' \
                 )",
            )
            .bind(ev_id)
            .bind(w.org)
            .bind(w.host.user_id)
            .bind(&conf)
            .execute(&mut *tx)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO meetings ( \
                     id, org_id, host_org_id, host_user_id, kind, status, title, \
                     calendar_event_id, livekit_room_name \
                 ) VALUES ($1, $2, $2, $3, 'scheduled', 'idle', 'OneTx', $4, $5)",
            )
            .bind(m_id)
            .bind(w.org)
            .bind(w.host.user_id)
            .bind(ev_id)
            .bind(format!("m_{m_id}"))
            .execute(&mut *tx)
            .await
            .unwrap();
        } else {
            sqlx::query(
                "INSERT INTO meetings ( \
                     id, org_id, host_org_id, host_user_id, kind, status, title, \
                     calendar_event_id, livekit_room_name \
                 ) VALUES ($1, $2, $2, $3, 'scheduled', 'idle', 'OneTx', $4, $5)",
            )
            .bind(m_id)
            .bind(w.org)
            .bind(w.host.user_id)
            .bind(ev_id)
            .bind(format!("m_{m_id}"))
            .execute(&mut *tx)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO calendar_events ( \
                     id, org_id, organizer_id, layer, kind, show_as, visibility, title, \
                     conference, is_all_day, start_local, time_zone, duration_minutes, \
                     start_at, end_at, sort_at \
                 ) VALUES ( \
                     $1, $2, $3, 'personal', 'event', 'busy', 'default', 'OneTx', \
                     $4, false, '2037-06-01 10:00:00', 'UTC', 60, \
                     '2037-06-01T10:00:00Z', '2037-06-01T11:00:00Z', '2037-06-01T10:00:00Z' \
                 )",
            )
            .bind(ev_id)
            .bind(w.org)
            .bind(w.host.user_id)
            .bind(&conf)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        tx.commit().await.unwrap();
        created_meetings.push(m_id);
    }

    // Also race `add_occurrence_conference` (provision commits before exception row insert).
    let series = w
        .calendar
        .create(&w.host, daily_series(None, None, &[w.attendee.user_id]))
        .await
        .unwrap();
    let occ = w
        .calendar
        .add_occurrence_conference(&w.host, series.id, Some(KEY1))
        .await
        .unwrap();
    created_meetings.push(meeting_id_of(&occ.conference).unwrap());

    stop_tx.send(true).unwrap();
    repair_task.await.unwrap();

    // Run one final pass after writes stopped.
    let failed = repair_leftover_meetings_once(&db.pool, finder.as_ref(), reader.as_ref())
        .await
        .unwrap();
    assert!(failed.is_empty());

    for mid in created_meetings {
        let row = meeting_row(&db.pool, mid).await;
        assert_eq!(row.status, "idle", "meeting {mid} ended by mistake");
        assert!(!row.cancelled);
    }

    db.finish().await;
}

#[tokio::test]
async fn server_startup_is_not_held_up_by_locked_leftover_meeting_and_stops_on_shutdown() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let (ev, mid) = linked_event(
        &w,
        &w.host,
        timed(
            "Locked Leftover",
            Some("team"),
            Some(team),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    delete_event_without_notice(&db.pool, w.org, ev).await;

    let mut hold_tx = db.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(mid)
        .fetch_one(&mut *hold_tx)
        .await
        .unwrap();

    let port = free_port();
    let started = Instant::now();
    let mut server = spawn_server(db.db_name(), port);
    wait_until_serving(&mut server, port);
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "server /health took {:?} despite 5 s lock wait on repair pass",
        started.elapsed()
    );

    let stop_started = Instant::now();
    let _ = stop_server_sigterm(server);
    assert!(
        stop_started.elapsed() < Duration::from_secs(4),
        "server shutdown took {:?} while repair pass was blocked on lock",
        stop_started.elapsed()
    );

    hold_tx.rollback().await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn empty_result_uses_partial_meeting_index_and_event_org_index() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;

    sqlx::query(
        "WITH ids AS ( \
             SELECT gen_random_uuid() AS ev_id, gen_random_uuid() AS m_id \
             FROM generate_series(1, 500) \
         ), ins_ev AS ( \
             INSERT INTO calendar_events ( \
                 id, org_id, organizer_id, layer, kind, show_as, visibility, title, is_all_day, \
                 start_local, time_zone, duration_minutes, start_at, end_at, sort_at \
             ) \
             SELECT ev_id, $1, $2, 'personal', 'event', 'busy', 'default', 'Standing', false, \
                    '2037-05-01 10:00:00', 'UTC', 60, \
                    '2037-05-01T10:00:00Z', '2037-05-01T11:00:00Z', '2037-05-01T10:00:00Z' \
             FROM ids \
         ) \
         INSERT INTO meetings ( \
             id, org_id, host_org_id, host_user_id, kind, status, title, \
             calendar_event_id, livekit_room_name \
         ) \
         SELECT m_id, $1, $1, $2, 'scheduled', 'idle', 'Standing', ev_id, 'r_' || m_id::text \
         FROM ids",
    )
    .bind(w.org)
    .bind(w.host.user_id)
    .execute(&db.pool)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO meetings ( \
             id, org_id, host_org_id, host_user_id, kind, status, title, livekit_room_name \
         ) \
         SELECT m_id, $1, $1, $2, 'instant', 'idle', 'Instant', 'i_' || m_id::text \
         FROM (SELECT gen_random_uuid() AS m_id FROM generate_series(1, 500)) s",
    )
    .bind(w.org)
    .bind(w.host.user_id)
    .execute(&db.pool)
    .await
    .unwrap();

    sqlx::query("VACUUM ANALYZE meetings")
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query("VACUUM ANALYZE calendar_events")
        .execute(&db.pool)
        .await
        .unwrap();

    let finder = PgLeftoverMeetingFinder::new(db.pool.clone());
    let empty = finder.find_batch(None, 50).await.unwrap();
    assert!(empty.is_empty());

    let plan_rows: Vec<String> = sqlx::query_scalar(
        "EXPLAIN (ANALYZE, BUFFERS) \
         SELECT m.org_id, m.id, m.calendar_event_id \
         FROM meetings m \
         WHERE m.calendar_event_id IS NOT NULL \
           AND m.org_id IS NOT NULL \
           AND m.kind = 'scheduled' \
           AND m.status <> 'ended' \
           AND m.cancelled_at IS NULL \
           AND NOT EXISTS ( \
               SELECT 1 FROM calendar_events e \
               WHERE e.org_id = m.org_id AND e.id = m.calendar_event_id \
           ) \
         ORDER BY m.org_id ASC, m.calendar_event_id ASC \
         LIMIT 50",
    )
    .fetch_all(&db.pool)
    .await
    .unwrap();
    let plan = plan_rows.join("\n");
    assert!(
        plan.contains("uq_meetings_org_id_calendar_event_id"),
        "expected partial index on open calendar meetings in plan:\n{plan}"
    );
    assert!(
        plan.contains("uq_calendar_events_org_id_id") || plan.contains("calendar_events_pkey"),
        "expected indexed lookup on calendar_events in plan:\n{plan}"
    );
    assert!(
        !plan.contains("Seq Scan on meetings"),
        "must not sequentially scan meetings:\n{plan}"
    );

    db.finish().await;
}

/// Inserts a scheduled meeting pointing at `ev_id` without a `calendar_events` row.
async fn insert_meeting_awaiting_event(pool: &PgPool, w: &World, ev_id: Uuid, title: &str) -> Uuid {
    let m_id = meetings_svc(pool)
        .create_meeting(
            &mc(&w.host),
            achilles_meetings::CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: title.to_owned(),
                participant_ids: vec![w.attendee.user_id.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap()
        .meeting
        .id;
    sqlx::query("UPDATE meetings SET calendar_event_id = $2 WHERE id = $1")
        .bind(m_id)
        .bind(ev_id)
        .execute(pool)
        .await
        .unwrap();
    m_id
}

/// Inserts the linking `calendar_events` row for `(ev_id, m_id)` on `conn`.
async fn insert_linking_event_row(
    conn: &mut PgConnection,
    w: &World,
    ev_id: Uuid,
    m_id: Uuid,
    title: &str,
) {
    let conf = serde_json::json!({
        "provider": "achilles",
        "meetingId": m_id.to_string(),
        "joinUrl": format!("{WEB_ORIGIN}/meetings/{m_id}"),
    });
    sqlx::query(
        "INSERT INTO calendar_events ( \
             id, org_id, organizer_id, layer, kind, show_as, visibility, title, conference, \
             is_all_day, start_local, time_zone, duration_minutes, start_at, end_at, sort_at \
         ) VALUES ( \
             $1, $2, $3, 'personal', 'event', 'busy', 'default', $4, $5, false, \
             '2037-06-01 10:00:00', 'UTC', 60, '2037-06-01T10:00:00Z', \
             '2037-06-01T11:00:00Z', '2037-06-01T10:00:00Z' \
         )",
    )
    .bind(ev_id)
    .bind(w.org)
    .bind(w.host.user_id)
    .bind(title)
    .bind(&conf)
    .execute(&mut *conn)
    .await
    .unwrap();
}

/// Wraps `PgLeftoverMeetingFinder`: once it returns a candidate, inserts the
/// linking event row before handing the stale candidate to `settle_on`.
struct InsertEventAfterFind {
    inner: PgLeftoverMeetingFinder,
    pool: PgPool,
    w: World,
    ev_id: Uuid,
    m_id: Uuid,
    inserted: AtomicBool,
}

impl LeftoverMeetingFinder for InsertEventAfterFind {
    fn find_batch<'a>(
        &'a self,
        after: Option<(Uuid, Uuid)>,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<LeftoverMeeting>, ConferenceError>> {
        Box::pin(async move {
            let batch = self.inner.find_batch(after, limit).await?;
            if !batch.is_empty() && !self.inserted.swap(true, Ordering::SeqCst) {
                let mut conn = self.pool.acquire().await.unwrap();
                insert_linking_event_row(&mut conn, &self.w, self.ev_id, self.m_id, "Stale").await;
            }
            Ok(batch)
        })
    }
}

#[tokio::test]
async fn stale_candidate_whose_event_stands_before_settle_is_never_ended() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let ev_id = Uuid::now_v7();
    let m_id = insert_meeting_awaiting_event(&db.pool, &w, ev_id, "Stale").await;

    let finder = InsertEventAfterFind {
        inner: PgLeftoverMeetingFinder::new(db.pool.clone()),
        pool: db.pool.clone(),
        w,
        ev_id,
        m_id,
        inserted: AtomicBool::new(false),
    };
    let reader = PgLinkedMeetingReader::new();
    let failed = repair_leftover_meetings_once(&db.pool, &finder, &reader)
        .await
        .unwrap();
    assert!(failed.is_empty());

    let row = meeting_row(&db.pool, m_id).await;
    assert_eq!(row.status, "idle", "standing event must keep meeting idle");
    assert!(!row.cancelled);
    assert!(!row.has_ended_at);

    db.finish().await;
}

#[tokio::test]
async fn meeting_held_for_share_while_event_insert_uncommitted_is_never_ended() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let ev_id = Uuid::now_v7();
    let m_id = insert_meeting_awaiting_event(&db.pool, &w, ev_id, "Uncommitted").await;

    // Hold FOR SHARE on the meeting while the linking event insert stays uncommitted.
    let mut hold_tx = db.pool.begin().await.unwrap();
    let holder_pid = backend_pid(&mut hold_tx).await;
    sqlx::query("SELECT status FROM meetings WHERE id = $1 AND org_id = $2 FOR SHARE")
        .bind(m_id)
        .bind(w.org)
        .fetch_one(&mut *hold_tx)
        .await
        .unwrap();
    insert_linking_event_row(&mut hold_tx, &w, ev_id, m_id, "Uncommitted").await;

    let pool = db.pool.clone();
    let pass_task = tokio::spawn(async move {
        let finder = PgLeftoverMeetingFinder::new(pool.clone());
        let reader = PgLinkedMeetingReader::new();
        repair_leftover_meetings_once(&pool, &finder, &reader).await
    });

    // Wait until the pass acquires the stale candidate and blocks on `FOR UPDATE`.
    let mut observer = db.pool.acquire().await.unwrap();
    let observer_pid = backend_pid(&mut observer).await;
    wait_for_blocked(&mut observer, holder_pid, &[observer_pid, holder_pid]).await;
    drop(observer);

    hold_tx.commit().await.unwrap();

    let failed = pass_task.await.unwrap().unwrap();
    assert!(failed.is_empty());

    let row = meeting_row(&db.pool, m_id).await;
    assert_eq!(
        row.status, "idle",
        "event committed under FOR SHARE must keep meeting idle"
    );
    assert!(!row.cancelled);
    assert!(!row.has_ended_at);

    db.finish().await;
}
