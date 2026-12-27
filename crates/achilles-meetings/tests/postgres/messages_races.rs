//! PostgreSQL concurrency and lock-interleaving tests for meeting chat:
//! - Race between send, close (`end_meeting`), and immediate rejoin (`join_meeting`), including an
//!   explicit lock interleaving where close holds `meetings FOR UPDATE`.
//! - Races between send and kick/deny in both commit orders.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_db::outbox::{Fanout, OutboxRouter, RealtimeEvent, process_one_outbox_row};
use achilles_meetings::{
    CreateMeetingInput, MediaPlane, MeetingError, SendMeetingMessageInput,
    UpdateMeetingSettingsInput, register_outbox_handlers,
};
use achilles_message::MessageListParams;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

pub(crate) async fn backend_pid(conn: &mut PgConnection) -> i32 {
    sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *conn)
        .await
        .unwrap()
}

async fn wait_for_blocked(pool: &PgPool, holder_pid: i32) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let blocked: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 FROM pg_stat_activity \
                 WHERE datname = current_database() \
                   AND $1 = ANY(pg_blocking_pids(pid)) \
             )",
        )
        .bind(holder_pid)
        .fetch_one(pool)
        .await
        .unwrap();
        if blocked {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for backend to block on pid {holder_pid}"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

fn send_input(body: &str, key: &str) -> SendMeetingMessageInput {
    SendMeetingMessageInput {
        body: body.to_owned(),
        idempotency_key: Some(key.to_owned()),
    }
}

#[derive(Default, Clone)]
struct RecordingFanout {
    events: Arc<std::sync::Mutex<Vec<(Uuid, Uuid, RealtimeEvent)>>>,
}

impl Fanout for RecordingFanout {
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: RealtimeEvent) {
        self.events.lock().unwrap().push((org_id, user_id, event));
    }
}

#[tokio::test]
async fn race_with_close_and_immediate_rejoin_keeps_sessions_and_seq_strictly_ordered() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = Arc::new(make_service(
        db.pool.clone(),
        Some(media as Arc<dyn MediaPlane>),
    ));
    let host_c = caller(org, host, OrgRole::Member);
    let alice_c = caller(org, alice, OrgRole::Member);

    let mid = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Close Race".to_owned(),
                participant_ids: vec![alice.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap()
        .meeting
        .id;
    svc.join_meeting(&host_c, mid).await.unwrap();

    let stop_pre_close = Arc::new(AtomicBool::new(false));
    let stop_all = Arc::new(AtomicBool::new(false));
    let sent_before_close = Arc::new(AtomicUsize::new(0));

    // Task 1: sends "seen=1:<i>" while session 1 is active, stopping once the close returns.
    let pre_close_sender = {
        let svc = Arc::clone(&svc);
        let c = alice_c.clone();
        let stop = Arc::clone(&stop_pre_close);
        let count = Arc::clone(&sent_before_close);
        tokio::spawn(async move {
            let mut i = 0usize;
            while !stop.load(Ordering::SeqCst) {
                i += 1;
                let res = svc
                    .send_meeting_message(
                        &c,
                        mid,
                        send_input(&format!("seen=1:{i}"), &format!("pre-{i}")),
                    )
                    .await;
                match res {
                    Ok(msg) => {
                        assert_eq!(
                            msg.session_number, 1,
                            "pre-close send landed in session {}",
                            msg.session_number
                        );
                        count.fetch_add(1, Ordering::SeqCst);
                    }
                    Err(MeetingError::MeetingNotLive) => break,
                    Err(other) => panic!("unexpected pre-close error: {other:?}"),
                }
            }
        })
    };

    // Continuous sender racing through session 1, close, rejoin, and session 2.
    let continuous_sender = {
        let svc = Arc::clone(&svc);
        let c = host_c.clone();
        let stop = Arc::clone(&stop_all);
        tokio::spawn(async move {
            let mut i = 0usize;
            while !stop.load(Ordering::SeqCst) {
                i += 1;
                match svc
                    .send_meeting_message(
                        &c,
                        mid,
                        send_input(&format!("cont:{i}"), &format!("cont-{i}")),
                    )
                    .await
                {
                    Ok(_) | Err(MeetingError::MeetingNotLive) => {}
                    Err(other) => panic!("unexpected continuous error: {other:?}"),
                }
            }
        })
    };

    // Wait until at least one pre-close message succeeded before ending session 1.
    for _ in 0..200 {
        if sent_before_close.load(Ordering::SeqCst) > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }

    // Task 2: ends the scheduled meeting while senders are running.
    let end_task = {
        let svc = Arc::clone(&svc);
        let c = host_c.clone();
        tokio::spawn(async move {
            svc.end_meeting(&c, mid).await.unwrap();
        })
    };
    end_task.await.unwrap();
    stop_pre_close.store(true, Ordering::SeqCst);
    pre_close_sender.await.unwrap();

    // Task 3: joins immediately at once to open session 2 while continuous sender is still running.
    let rejoin_task = {
        let svc = Arc::clone(&svc);
        let c = host_c.clone();
        tokio::spawn(async move {
            svc.join_meeting(&c, mid).await.unwrap();
        })
    };
    rejoin_task.await.unwrap();

    // Let session 2 collect messages from continuous_sender and explicit s2 sends.
    for i in 1..=5 {
        svc.send_meeting_message(
            &alice_c,
            mid,
            send_input(&format!("seen=2:{i}"), &format!("s2-{i}")),
        )
        .await
        .unwrap();
    }
    stop_all.store(true, Ordering::SeqCst);
    continuous_sender.await.unwrap();

    let rows: Vec<(i64, i32, String)> = sqlx::query_as(
        "SELECT seq, session_number, body FROM meeting_messages WHERE meeting_id = $1 ORDER BY seq ASC",
    )
    .bind(mid)
    .fetch_all(&db.pool)
    .await
    .unwrap();

    assert!(!rows.is_empty());
    let mut max_s1_seq = 0_i64;
    let mut min_s2_seq = i64::MAX;
    let mut saw_s2 = false;
    for (idx, (seq, session, body)) in rows.iter().enumerate() {
        assert_eq!(*seq, i64::try_from(idx + 1).unwrap());
        if *session == 1 {
            assert!(!body.starts_with("seen=2:"));
            max_s1_seq = max_s1_seq.max(*seq);
        } else if *session == 2 {
            assert!(
                !body.starts_with("seen=1:"),
                "pre-close message {body} landed in session 2 at seq {seq}"
            );
            min_s2_seq = min_s2_seq.min(*seq);
            saw_s2 = true;
        } else {
            panic!("unexpected session_number {session}");
        }
    }
    assert!(saw_s2);
    assert!(
        max_s1_seq < min_s2_seq,
        "session 1 max seq {max_s1_seq} >= session 2 min seq {min_s2_seq}"
    );

    db.finish().await;
}

#[tokio::test]
async fn explicit_interleaving_send_waits_for_close_tx_and_sees_refusal() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = Arc::new(make_service(
        db.pool.clone(),
        Some(media as Arc<dyn MediaPlane>),
    ));
    let host_c = caller(org, host, OrgRole::Member);
    let alice_c = caller(org, alice, OrgRole::Member);

    let mid = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Interleave".to_owned(),
                participant_ids: vec![alice.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap()
        .meeting
        .id;
    svc.join_meeting(&host_c, mid).await.unwrap();

    // Hold the close transaction open on another connection with `FOR UPDATE`.
    let mut close_tx = db.pool.begin().await.unwrap();
    let holder_pid = backend_pid(&mut close_tx).await;
    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(mid)
        .fetch_one(&mut *close_tx)
        .await
        .unwrap();

    let send_task = {
        let svc = Arc::clone(&svc);
        let c = alice_c.clone();
        tokio::spawn(async move {
            svc.send_meeting_message(&c, mid, send_input("during close", "k-interleave"))
                .await
        })
    };

    // Send must wait on the meeting's FOR SHARE lock while close holds FOR UPDATE.
    wait_for_blocked(&db.pool, holder_pid).await;
    assert!(
        !send_task.is_finished(),
        "send returned while close held FOR UPDATE"
    );

    // Commit the close -> scheduled meeting returns to idle.
    sqlx::query(
        "UPDATE meetings SET status = 'idle', started_at = NULL, updated_at = now() WHERE id = $1",
    )
    .bind(mid)
    .execute(&mut *close_tx)
    .await
    .unwrap();
    close_tx.commit().await.unwrap();

    let err = send_task.await.unwrap().unwrap_err();
    assert!(matches!(err, MeetingError::MeetingNotLive), "{err:?}");

    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meeting_messages WHERE meeting_id = $1")
            .bind(mid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(count, 0);

    db.finish().await;
}

#[tokio::test]
async fn kick_and_deny_races_in_both_commit_orders() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let carol = insert_member(&db.pool, org, "Carol", OrgRole::Member).await;
    let dave = insert_member(&db.pool, org, "Dave", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = Arc::new(make_service(
        db.pool.clone(),
        Some(media as Arc<dyn MediaPlane>),
    ));
    let host_c = caller(org, host, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);
    let carol_c = caller(org, carol, OrgRole::Member);
    let dave_c = caller(org, dave, OrgRole::Member);

    let mid = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Kick Deny Race".to_owned(),
                participant_ids: vec![bob.to_string(), carol.to_string(), dave.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap()
        .meeting
        .id;
    svc.join_meeting(&host_c, mid).await.unwrap();

    // 1. Kick commits first (simulated via FOR UPDATE holding meeting while send waits, then kicking):
    //    Send waits and is refused with MeetingRejected.
    {
        let mut lock_tx = db.pool.begin().await.unwrap();
        let holder_pid = backend_pid(&mut lock_tx).await;
        sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
            .bind(mid)
            .fetch_one(&mut *lock_tx)
            .await
            .unwrap();
        let send_task = {
            let svc = Arc::clone(&svc);
            let c = bob_c.clone();
            tokio::spawn(async move {
                svc.send_meeting_message(&c, mid, send_input("bob racing kick", "k-bob-1"))
                    .await
            })
        };
        wait_for_blocked(&db.pool, holder_pid).await;
        assert!(!send_task.is_finished());

        sqlx::query(
            "UPDATE meeting_participants SET admission_state = 'rejected' WHERE meeting_id = $1 AND user_id = $2",
        )
        .bind(mid)
        .bind(bob)
        .execute(&mut *lock_tx)
        .await
        .unwrap();
        lock_tx.commit().await.unwrap();

        let err = send_task.await.unwrap().unwrap_err();
        assert!(matches!(err, MeetingError::MeetingRejected), "{err:?}");
    }

    // 2. Deny commits first -> waiting carol is refused with MeetingRejected.
    svc.update_settings(
        &host_c,
        mid,
        UpdateMeetingSettingsInput {
            is_locked: None,
            is_lobby_enabled: Some(true),
            is_chat_enabled: None,
        },
    )
    .await
    .unwrap();
    assert!(matches!(
        svc.join_meeting(&carol_c, mid).await,
        Err(MeetingError::MeetingNotAdmitted)
    ));
    {
        let mut lock_tx = db.pool.begin().await.unwrap();
        let holder_pid = backend_pid(&mut lock_tx).await;
        sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
            .bind(mid)
            .fetch_one(&mut *lock_tx)
            .await
            .unwrap();
        let send_task = {
            let svc = Arc::clone(&svc);
            let c = carol_c.clone();
            tokio::spawn(async move {
                svc.send_meeting_message(&c, mid, send_input("carol racing deny", "k-carol-1"))
                    .await
            })
        };
        wait_for_blocked(&db.pool, holder_pid).await;
        assert!(!send_task.is_finished());

        sqlx::query(
            "UPDATE meeting_participants SET admission_state = 'rejected' WHERE meeting_id = $1 AND user_id = $2",
        )
        .bind(mid)
        .bind(carol)
        .execute(&mut *lock_tx)
        .await
        .unwrap();
        lock_tx.commit().await.unwrap();

        let err = send_task.await.unwrap().unwrap_err();
        assert!(matches!(err, MeetingError::MeetingRejected), "{err:?}");
    }

    // 3. Send commits first, then host kicks dave:
    //    Hold the counter lock? Better: send commits first (`dave` is admitted), then `kick_participant`
    //    runs before outbox delivery -> message is stored, dave gets NO frame and reads nothing!
    //    Also verify lock order: while send holds FOR SHARE on meeting (via counter lock held by another tx),
    //    kick waits until send commits!
    {
        // Re-admit dave after lobby toggle, insert counter row by sending from host, then lock
        // counter row so dave's send holds `meetings FOR SHARE` and waits on the counter lock
        // while kick tries `meetings FOR UPDATE`.
        svc.admit_participant(&host_c, mid, dave).await.unwrap();
        svc.send_meeting_message(&host_c, mid, send_input("init counter", "k-init"))
            .await
            .unwrap();
        let mut counter_tx = db.pool.begin().await.unwrap();
        let counter_pid = backend_pid(&mut counter_tx).await;
        sqlx::query(
            "SELECT last_seq FROM meeting_message_counters WHERE meeting_id = $1 FOR UPDATE",
        )
        .bind(mid)
        .fetch_one(&mut *counter_tx)
        .await
        .unwrap();

        let dave_send = {
            let svc = Arc::clone(&svc);
            let c = dave_c.clone();
            tokio::spawn(async move {
                svc.send_meeting_message(&c, mid, send_input("dave before kick", "k-dave-1"))
                    .await
            })
        };
        // Wait until dave_send holds `meetings FOR SHARE` and blocks on counter_tx.
        wait_for_blocked(&db.pool, counter_pid).await;
        assert!(!dave_send.is_finished());

        let dave_pid: i32 = sqlx::query_scalar(
            "SELECT pid FROM pg_stat_activity \
             WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))",
        )
        .bind(counter_pid)
        .fetch_one(&db.pool)
        .await
        .unwrap();

        let kick_task = {
            let svc = Arc::clone(&svc);
            let c = host_c.clone();
            tokio::spawn(async move { svc.kick_participant(&c, mid, dave).await })
        };
        wait_for_blocked(&db.pool, dave_pid).await;
        assert!(
            !kick_task.is_finished(),
            "kick must wait while send holds meetings FOR SHARE"
        );

        // Release counter_tx -> dave's send commits first, then kick commits.
        counter_tx.commit().await.unwrap();

        let stored = dave_send.await.unwrap().unwrap();
        assert_eq!(stored.body, "dave before kick");
        kick_task.await.unwrap().unwrap();

        // Outbox delivers: host receives it, dave (now kicked) gets NO frame.
        let router = register_outbox_handlers(OutboxRouter::new()).unwrap();
        let fanout = RecordingFanout::default();
        while process_one_outbox_row(&db.pool, &router, &fanout)
            .await
            .unwrap()
            .progressed()
        {}
        let dave_frames: Vec<_> = fanout
            .events
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, u, evt)| {
                *u == dave
                    && evt.event_type == "meeting.message_created"
                    && evt.data["message"]["id"] == stored.id.hyphenated().to_string()
            })
            .cloned()
            .collect();
        assert!(
            dave_frames.is_empty(),
            "kicked participant must get no frame"
        );

        // Dave reads nothing.
        let dave_read = svc
            .list_meeting_messages(&dave_c, mid, &MessageListParams::default())
            .await
            .unwrap();
        assert!(dave_read.data.is_empty());
    }

    db.finish().await;
}

#[tokio::test]
async fn send_blocked_on_org_members_across_close_and_rejoin_never_lands_in_next_session() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = Arc::new(make_service(
        db.pool.clone(),
        Some(media as Arc<dyn MediaPlane>),
    ));
    let host_c = caller(org, host, OrgRole::Member);
    let alice_c = caller(org, alice, OrgRole::Member);

    let mid = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Session Boundary Race".to_owned(),
                participant_ids: vec![alice.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap()
        .meeting
        .id;

    // 1. Live in session 1 at request start -> closed and rejoined into session 2 while blocked -> MeetingNotLive.
    svc.join_meeting(&host_c, mid).await.unwrap();
    {
        let mut lock_tx = db.pool.begin().await.unwrap();
        let holder_pid = backend_pid(&mut lock_tx).await;
        sqlx::query("SELECT id FROM org_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE")
            .bind(org)
            .bind(alice)
            .fetch_one(&mut *lock_tx)
            .await
            .unwrap();

        let send_task = {
            let svc = Arc::clone(&svc);
            let c = alice_c.clone();
            tokio::spawn(async move {
                svc.send_meeting_message(&c, mid, send_input("from session 1", "k-s1-reopen"))
                    .await
            })
        };

        wait_for_blocked(&db.pool, holder_pid).await;
        assert!(
            !send_task.is_finished(),
            "send returned while sender org_members row was locked FOR UPDATE"
        );

        // Neither end_meeting nor join_meeting locks alice's org_members row.
        svc.end_meeting(&host_c, mid).await.unwrap();
        svc.join_meeting(&host_c, mid).await.unwrap();

        lock_tx.commit().await.unwrap();

        let err = send_task.await.unwrap().unwrap_err();
        assert!(matches!(err, MeetingError::MeetingNotLive), "{err:?}");
    }

    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meeting_messages WHERE meeting_id = $1")
            .bind(mid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(count, 0);

    // Next send succeeds in session 2.
    let s2_msg = svc
        .send_meeting_message(&alice_c, mid, send_input("in session 2", "k-s2-ok"))
        .await
        .unwrap();
    assert_eq!(s2_msg.session_number, 2);
    assert_eq!(s2_msg.seq, 1);

    // 2. Idle at request start -> joined into session 3 while blocked -> MeetingNotLive.
    svc.end_meeting(&host_c, mid).await.unwrap();
    {
        let mut lock_tx = db.pool.begin().await.unwrap();
        let holder_pid = backend_pid(&mut lock_tx).await;
        sqlx::query("SELECT id FROM org_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE")
            .bind(org)
            .bind(alice)
            .fetch_one(&mut *lock_tx)
            .await
            .unwrap();

        let send_task = {
            let svc = Arc::clone(&svc);
            let c = alice_c.clone();
            tokio::spawn(async move {
                svc.send_meeting_message(&c, mid, send_input("started idle", "k-idle-to-s3"))
                    .await
            })
        };

        wait_for_blocked(&db.pool, holder_pid).await;
        svc.join_meeting(&host_c, mid).await.unwrap();
        lock_tx.commit().await.unwrap();

        let err = send_task.await.unwrap().unwrap_err();
        assert!(matches!(err, MeetingError::MeetingNotLive), "{err:?}");
    }

    // 3. Idempotency replay still returns the stored message across close and rejoin.
    {
        let mut lock_tx = db.pool.begin().await.unwrap();
        let holder_pid = backend_pid(&mut lock_tx).await;
        sqlx::query("SELECT id FROM org_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE")
            .bind(org)
            .bind(alice)
            .fetch_one(&mut *lock_tx)
            .await
            .unwrap();

        let replay_task = {
            let svc = Arc::clone(&svc);
            let c = alice_c.clone();
            tokio::spawn(async move {
                svc.send_meeting_message(&c, mid, send_input("in session 2", "k-s2-ok"))
                    .await
            })
        };

        wait_for_blocked(&db.pool, holder_pid).await;
        svc.end_meeting(&host_c, mid).await.unwrap();
        svc.join_meeting(&host_c, mid).await.unwrap();
        lock_tx.commit().await.unwrap();

        let replayed = replay_task.await.unwrap().unwrap();
        assert_eq!(replayed, s2_msg);
    }

    db.finish().await;
}
