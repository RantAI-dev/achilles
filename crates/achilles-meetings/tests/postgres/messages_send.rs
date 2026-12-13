//! PostgreSQL tests for sending meeting messages: idempotency, contiguous seq, outbox order,
//! and uncounted live session repair.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use achilles_auth::OrgRole;
use achilles_db::outbox::{Fanout, OutboxRouter, RealtimeEvent, process_one_outbox_row};
use achilles_meetings::{
    CreateMeetingInput, MediaPlane, MeetingError, SendMeetingMessageInput,
    UpdateMeetingSettingsInput, register_outbox_handlers,
};
use tokio::sync::{Barrier, Notify};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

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
async fn idempotency_replay_across_states_conflicts_scopes_and_concurrency() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let wake = Arc::new(Notify::new());
    let wake_count = Arc::new(AtomicUsize::new(0));
    let wake_watch = {
        let wake = Arc::clone(&wake);
        let wake_count = Arc::clone(&wake_count);
        tokio::spawn(async move {
            loop {
                wake.notified().await;
                wake_count.fetch_add(1, Ordering::SeqCst);
            }
        })
    };
    tokio::task::yield_now().await;

    let media = FakeMediaPlane::new();
    let svc = Arc::new(
        make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>))
            .with_outbox_wake(Arc::clone(&wake)),
    );
    let host_c = caller(org, host, OrgRole::Member);
    let alice_c = caller(org, alice, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    let m1 = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Sched".to_owned(),
                participant_ids: vec![alice.to_string(), bob.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap()
        .meeting
        .id;
    let m2 = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Inst".to_owned(),
                participant_ids: vec![alice.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap()
        .meeting
        .id;

    svc.join_meeting(&host_c, m1).await.unwrap();
    svc.join_meeting(&host_c, m2).await.unwrap();
    tokio::task::yield_now().await;
    let wakes_before = wake_count.load(Ordering::SeqCst);

    // Caller need not be connected to LiveKit to send.
    let first = svc
        .send_meeting_message(&alice_c, m1, send_input("  hello world  ", "k-same"))
        .await
        .unwrap();
    assert_eq!(first.seq, 1);
    assert_eq!(first.session_number, 1);
    assert_eq!(first.body, "hello world");
    tokio::task::yield_now().await;
    assert_eq!(wake_count.load(Ordering::SeqCst), wakes_before + 1);

    // Same key from another sender in the same meeting creates a new message.
    let from_bob = svc
        .send_meeting_message(&bob_c, m1, send_input("bob says hi", "k-same"))
        .await
        .unwrap();
    assert_eq!(from_bob.seq, 2);
    assert_ne!(from_bob.id, first.id);

    // Same key from the same sender in another meeting creates a new message.
    let in_m2 = svc
        .send_meeting_message(&alice_c, m2, send_input("hello world", "k-same"))
        .await
        .unwrap();
    assert_eq!(in_m2.seq, 1);
    assert_ne!(in_m2.id, first.id);

    // Replay with switch off, while sent back to pending, between sessions (idle), and after end.
    svc.update_settings(
        &host_c,
        m1,
        UpdateMeetingSettingsInput {
            is_locked: None,
            is_lobby_enabled: Some(true),
            is_chat_enabled: Some(false),
        },
    )
    .await
    .unwrap();
    tokio::task::yield_now().await;
    let outbox_before_replays: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events WHERE event_type = 'meeting.message_created'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    let wakes_before_replays = wake_count.load(Ordering::SeqCst);

    // Sent back to pending AND switch is off -> replay still returns the first message.
    let r_pending_off = svc
        .send_meeting_message(&alice_c, m1, send_input("hello world", "k-same"))
        .await
        .unwrap();
    assert_eq!(r_pending_off, first);

    // Different text with same key -> 409 conflict (before switch/admission/live checks).
    let conflict = svc
        .send_meeting_message(&alice_c, m1, send_input("changed body", "k-same"))
        .await
        .unwrap_err();
    assert!(
        matches!(conflict, MeetingError::Conflict(_)),
        "{conflict:?}"
    );

    // Between sessions (scheduled -> idle).
    svc.end_meeting(&host_c, m1).await.unwrap();
    let r_idle = svc
        .send_meeting_message(&alice_c, m1, send_input("hello world", "k-same"))
        .await
        .unwrap();
    assert_eq!(r_idle, first);

    // After end (instant -> ended).
    svc.end_meeting(&host_c, m2).await.unwrap();
    let r_ended = svc
        .send_meeting_message(&alice_c, m2, send_input("hello world", "k-same"))
        .await
        .unwrap();
    assert_eq!(r_ended, in_m2);

    // Replays and conflict wrote no message_created outbox row and woke nobody.
    let outbox_after_replays: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events WHERE event_type = 'meeting.message_created'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(outbox_after_replays, outbox_before_replays);
    // Note: `update_settings` and `end_meeting` woke the outbox; check only replay/conflict on m2.
    let wakes_before_m2_replay = wake_count.load(Ordering::SeqCst);
    let r_ended2 = svc
        .send_meeting_message(&alice_c, m2, send_input("hello world", "k-same"))
        .await
        .unwrap();
    assert_eq!(r_ended2, in_m2);
    let conflict2 = svc
        .send_meeting_message(&alice_c, m2, send_input("other", "k-same"))
        .await
        .unwrap_err();
    assert!(matches!(conflict2, MeetingError::Conflict(_)));
    tokio::task::yield_now().await;
    assert_eq!(wake_count.load(Ordering::SeqCst), wakes_before_m2_replay);
    let _ = wakes_before_replays;

    // Two concurrent sends with one key give one message (released together after meetings FOR UPDATE
    // so both enter the replay/counter path simultaneously).
    svc.join_meeting(&host_c, m1).await.unwrap();
    let mut gate_tx = db.pool.begin().await.unwrap();
    let gate_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *gate_tx)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(m1)
        .fetch_one(&mut *gate_tx)
        .await
        .unwrap();

    let mut handles = Vec::new();
    for _ in 0..2 {
        let svc = Arc::clone(&svc);
        let c = host_c.clone();
        handles.push(tokio::spawn(async move {
            svc.send_meeting_message(&c, m1, send_input("concurrent once", "k-race"))
                .await
        }));
    }
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let blocked_count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))",
        )
        .bind(gate_pid)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        if blocked_count == 2 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for both sends to block on gate_tx (saw {blocked_count})"
        );
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    gate_tx.commit().await.unwrap();
    let res1 = handles.remove(0).await.unwrap().unwrap();
    let res2 = handles.remove(0).await.unwrap().unwrap();
    assert_eq!(res1, res2);
    let count_for_key: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM meeting_messages WHERE meeting_id = $1 AND client_msg_id = 'k-race'",
    )
    .bind(m1)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(count_for_key, 1);

    wake_watch.abort();
    db.finish().await;
}

#[tokio::test]
async fn twenty_concurrent_senders_produce_contiguous_seq_and_ordered_outbox_ids_across_sessions() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let mut senders = Vec::new();
    let mut sender_strs = Vec::new();
    for i in 0..20 {
        let u = insert_member(&db.pool, org, &format!("User{i}"), OrgRole::Member).await;
        senders.push(u);
        sender_strs.push(u.to_string());
    }

    let media = FakeMediaPlane::new();
    let svc = Arc::new(make_service(
        db.pool.clone(),
        Some(media as Arc<dyn MediaPlane>),
    ));
    let host_c = caller(org, host, OrgRole::Member);

    let mid = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Concurrent".to_owned(),
                participant_ids: sender_strs,
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap()
        .meeting
        .id;

    // Session 1: 20 concurrent senders.
    svc.join_meeting(&host_c, mid).await.unwrap();
    let b1 = Arc::new(Barrier::new(20));
    let mut h1 = Vec::new();
    for (idx, uid) in senders.iter().copied().enumerate() {
        let svc = Arc::clone(&svc);
        let c = caller(org, uid, OrgRole::Member);
        let b = Arc::clone(&b1);
        h1.push(tokio::spawn(async move {
            b.wait().await;
            svc.send_meeting_message(
                &c,
                mid,
                send_input(&format!("s1-{idx}"), &format!("k1-{idx}")),
            )
            .await
            .unwrap()
        }));
    }
    for h in h1 {
        let msg = h.await.unwrap();
        assert_eq!(msg.session_number, 1);
    }

    // End session 1 and start session 2: 20 more concurrent senders.
    svc.end_meeting(&host_c, mid).await.unwrap();
    svc.join_meeting(&host_c, mid).await.unwrap();
    let b2 = Arc::new(Barrier::new(20));
    let mut h2 = Vec::new();
    for (idx, uid) in senders.iter().copied().enumerate() {
        let svc = Arc::clone(&svc);
        let c = caller(org, uid, OrgRole::Member);
        let b = Arc::clone(&b2);
        h2.push(tokio::spawn(async move {
            b.wait().await;
            svc.send_meeting_message(
                &c,
                mid,
                send_input(&format!("s2-{idx}"), &format!("k2-{idx}")),
            )
            .await
            .unwrap()
        }));
    }
    for h in h2 {
        let msg = h.await.unwrap();
        assert_eq!(msg.session_number, 2);
    }

    let seqs: Vec<(i64, i32, Uuid)> = sqlx::query_as(
        "SELECT seq, session_number, id FROM meeting_messages WHERE meeting_id = $1 ORDER BY seq ASC",
    )
    .bind(mid)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(seqs.len(), 40);
    for (idx, (seq, session, _)) in seqs.iter().enumerate() {
        assert_eq!(*seq, i64::try_from(idx + 1).unwrap());
        if idx < 20 {
            assert_eq!(*session, 1);
        } else {
            assert_eq!(*session, 2);
        }
    }

    // Outbox event ids for `meeting.message_created` are strictly increasing in `seq` order.
    let outbox_rows: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT oe.id, mm.seq \
         FROM outbox_events oe \
         JOIN meeting_messages mm ON mm.id = (oe.payload->>'messageId')::uuid \
         WHERE oe.event_type = 'meeting.message_created' AND oe.aggregate_id = $1 \
         ORDER BY oe.id ASC",
    )
    .bind(mid)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(outbox_rows.len(), 40);
    for (idx, (_, seq)) in outbox_rows.iter().enumerate() {
        assert_eq!(*seq, i64::try_from(idx + 1).unwrap());
    }

    db.finish().await;
}

#[tokio::test]
async fn uncounted_live_session_is_counted_by_first_send_and_delivers_to_participants() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let alice_c = caller(org, alice, OrgRole::Member);

    let mid = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Legacy Live".to_owned(),
                participant_ids: vec![alice.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap()
        .meeting
        .id;

    // Simulate a previous server version starting the meeting without counting session_number or
    // populating meeting_participant_sessions.
    sqlx::query(
        "UPDATE meetings \
         SET status = 'live', started_at = now(), session_number = 0, session_opened_at = NULL \
         WHERE id = $1",
    )
    .bind(mid)
    .execute(&db.pool)
    .await
    .unwrap();

    let sent = svc
        .send_meeting_message(&alice_c, mid, send_input("after upgrade", "k-repair"))
        .await
        .unwrap();
    assert_eq!(sent.session_number, 1);
    assert_eq!(sent.seq, 1);

    let (session_num, opened_at_matches): (i32, bool) = sqlx::query_as(
        "SELECT session_number, session_opened_at = started_at FROM meetings WHERE id = $1",
    )
    .bind(mid)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(session_num, 1);
    assert!(opened_at_matches);

    // Outbox delivery sees the repaired participant session record for alice.
    let router = register_outbox_handlers(OutboxRouter::new()).unwrap();
    let fanout = RecordingFanout::default();
    while process_one_outbox_row(&db.pool, &router, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    let recipients: Vec<Uuid> = fanout
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, _, evt)| evt.event_type == "meeting.message_created")
        .map(|(_, u, _)| *u)
        .collect();
    assert!(recipients.contains(&host));
    assert!(recipients.contains(&alice));

    db.finish().await;
}
