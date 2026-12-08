//! PostgreSQL tests for call jobs (ring_timeout, idle_timeout), lifecycle hooks, and reaper.

use std::sync::Arc;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use achilles_meetings::calls::{
    CallEndReason, CallMediaKind, CallParticipantState, CallState, CallsLifecycleHook,
    StartCallInput, register_call_job_handlers,
};
use achilles_meetings::{MediaPlane, register_job_handlers};
use achilles_message::{ConversationCloseReason, ConversationLifecycleHook};
use sqlx::Row;
use uuid::Uuid;

use crate::calls_service::{
    insert_accepted_contact, insert_channel, insert_dm, insert_ext_dm, make_call_service,
    remove_conv_member,
};
use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

#[tokio::test]
async fn concurrent_ring_timeout_sweepers_end_call_once_with_single_missed_per_callee() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let dm = insert_dm(&db.pool, org, alice, bob).await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media.clone() as Arc<dyn MediaPlane>));
    let alice_c = caller(org, alice, OrgRole::Member);

    let started = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let call_id = started.call.snapshot.id;

    let registry = JobRegistry::new();
    let registry =
        register_job_handlers(registry, Some(media.clone() as Arc<dyn MediaPlane>)).unwrap();
    let registry =
        register_call_job_handlers(registry, Some(media as Arc<dyn MediaPlane>)).unwrap();

    // Advance by 35 s and run two sweepers concurrently over the same due ring_timeout job.
    let (r1, r2) = tokio::join!(
        run_due_jobs_for_org(&db.pool, &registry, org, None, 35, 10),
        run_due_jobs_for_org(&db.pool, &registry, org, None, 35, 10)
    );
    let rep1 = r1.unwrap();
    let rep2 = r2.unwrap();
    assert_eq!(rep1.succeeded + rep2.succeeded, 1);

    let call = svc.get_call(&alice_c, call_id).await.unwrap();
    assert_eq!(call.snapshot.state, CallState::Ended);
    assert_eq!(call.snapshot.end_reason, Some(CallEndReason::Missed));

    let missed_events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'call.missed'",
    )
    .bind(dm)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(missed_events, 1);
}

#[tokio::test]
async fn active_group_ring_timeout_marks_ringing_missed_without_ending_call() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let carol = insert_member(&db.pool, org, "Carol", OrgRole::Member).await;
    let chan = insert_channel(
        &db.pool,
        org,
        "small-group",
        alice,
        &[(alice, "user"), (bob, "user"), (carol, "user")],
        false,
    )
    .await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media.clone() as Arc<dyn MediaPlane>));
    let alice_c = caller(org, alice, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    let started = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: chan,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let call_id = started.call.snapshot.id;

    // Bob accepts; Carol stays ringing.
    svc.accept(&bob_c, call_id, Uuid::now_v7()).await.unwrap();

    let registry = register_call_job_handlers(JobRegistry::new(), None).unwrap();
    run_due_jobs_for_org(&db.pool, &registry, org, None, 35, 10)
        .await
        .unwrap();

    let call = svc.get_call(&alice_c, call_id).await.unwrap();
    assert_eq!(call.snapshot.state, CallState::Active);
    let carol_p = call
        .snapshot
        .participants
        .iter()
        .find(|p| p.user_id == carol)
        .unwrap();
    assert_eq!(carol_p.state, CallParticipantState::Missed);
}

#[tokio::test]
async fn idle_timeout_ends_unconnected_active_call_empty() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let dm = insert_dm(&db.pool, org, alice, bob).await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org, alice, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    let started = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let call_id = started.call.snapshot.id;
    svc.accept(&bob_c, call_id, Uuid::now_v7()).await.unwrap();

    let registry = register_call_job_handlers(JobRegistry::new(), None).unwrap();
    run_due_jobs_for_org(&db.pool, &registry, org, None, 65, 10)
        .await
        .unwrap();

    let call = svc.get_call(&alice_c, call_id).await.unwrap();
    assert_eq!(call.snapshot.state, CallState::Ended);
    assert_eq!(call.snapshot.end_reason, Some(CallEndReason::Empty));
}

#[tokio::test]
async fn lifecycle_hook_member_left_and_conversation_closed() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let carol = insert_member(&db.pool, org, "Carol", OrgRole::Member).await;
    let chan = insert_channel(
        &db.pool,
        org,
        "team",
        alice,
        &[(alice, "user"), (bob, "user"), (carol, "user")],
        false,
    )
    .await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org, alice, OrgRole::Member);

    let started = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: chan,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let call_id = started.call.snapshot.id;
    let meeting_id = started.call.snapshot.meeting_id;

    // Remove Bob -> member_left revokes Bob.
    remove_conv_member(&db.pool, chan, org, bob).await;
    let hook = CallsLifecycleHook;
    let audit = AuditContext {
        actor: Actor::system(),
        request_id: None,
    };
    let mut tx = db.pool.begin().await.unwrap();
    hook.member_left(&mut tx, &audit, chan, org, bob)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let after_left = svc.get_call(&alice_c, call_id).await.unwrap();
    let bob_p = after_left
        .snapshot
        .participants
        .iter()
        .find(|p| p.user_id == bob)
        .unwrap();
    assert_eq!(bob_p.state, CallParticipantState::Revoked);

    // Dissolve conversation -> ends call with conversation_closed and deletes meeting tuples.
    let mut tx = db.pool.begin().await.unwrap();
    hook.conversation_closed(
        &mut tx,
        &audit,
        chan,
        ConversationCloseReason::Dissolved,
        None,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let call_state: String = sqlx::query_scalar("SELECT state FROM calls WHERE id = $1")
        .bind(call_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(call_state, "ended");
    let end_reason: String = sqlx::query_scalar("SELECT end_reason FROM calls WHERE id = $1")
        .bind(call_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(end_reason, "conversation_closed");

    let tuple_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM permission_tuples WHERE object_type = 'meeting' AND object_id = $1",
    )
    .bind(meeting_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(tuple_count, 0);
}

#[tokio::test]
async fn reaper_ends_live_call_meeting_through_shared_call_end() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let dm = insert_dm(&db.pool, org, alice, bob).await;

    let media = FakeMediaPlane::new();
    let call_svc = make_call_service(db.pool.clone(), Some(media.clone() as Arc<dyn MediaPlane>));
    let meet_svc = make_service(db.pool.clone(), Some(media.clone() as Arc<dyn MediaPlane>));
    let alice_c = caller(org, alice, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    let started = call_svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let call_id = started.call.snapshot.id;
    let meeting_id = started.call.snapshot.meeting_id;
    call_svc
        .accept(&bob_c, call_id, Uuid::now_v7())
        .await
        .unwrap();

    // Alice joins the LiveKit room -> meeting becomes live and schedules meetings.reap.
    meet_svc.join_meeting(&alice_c, meeting_id).await.unwrap();

    let registry =
        register_job_handlers(JobRegistry::new(), Some(media as Arc<dyn MediaPlane>)).unwrap();
    run_due_jobs_for_org(&db.pool, &registry, org, None, 65, 10)
        .await
        .unwrap();

    let row = sqlx::query("SELECT state, end_reason FROM calls WHERE id = $1")
        .bind(call_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(row.try_get::<String, _>("state").unwrap(), "ended");
    assert_eq!(row.try_get::<String, _>("end_reason").unwrap(), "empty");
}

#[tokio::test]
async fn member_left_locks_meetings_before_participants_no_deadlock() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let dm = insert_dm(&db.pool, org, alice, bob).await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org, alice, OrgRole::Member);
    let started = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let meeting_id = started.call.snapshot.meeting_id;

    // One connection holds the `meetings` row lock (the webhook/membership order of
    // `meetings` then `meeting_participants`), while the hook removes Bob elsewhere.
    let mut conn_a = sqlx::Acquire::acquire(&db.pool).await.unwrap();
    let mut tx_a = sqlx::Acquire::begin(&mut conn_a).await.unwrap();
    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(meeting_id)
        .fetch_optional(&mut *tx_a)
        .await
        .unwrap()
        .unwrap();

    let pool_b = db.pool.clone();
    let hook_task = tokio::spawn(async move {
        let mut conn_b = sqlx::Acquire::acquire(&pool_b).await.unwrap();
        let mut tx_b = sqlx::Acquire::begin(&mut conn_b).await.unwrap();
        sqlx::query("SET LOCAL lock_timeout = '2s'")
            .execute(&mut *tx_b)
            .await
            .unwrap();
        let audit = AuditContext {
            actor: Actor::system(),
            request_id: None,
        };
        let hook = CallsLifecycleHook;
        let res = hook.member_left(&mut tx_b, &audit, dm, org, bob).await;
        match res {
            Ok(()) => tx_b.commit().await,
            Err(_) => Err(sqlx::Error::Protocol("hook failed".to_owned())),
        }
    });

    // Let the hook start: it takes its pre-check locks (or blocks on `meetings`).
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    // Now lock the participant row for Bob, in the `meetings` then `meeting_participants`
    // order. On the old participants-then-meetings order this closes a deadlock cycle.
    let lock_a = sqlx::query(
        "SELECT id FROM meeting_participants \
         WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3 FOR UPDATE",
    )
    .bind(meeting_id)
    .bind(org)
    .bind(bob)
    .fetch_optional(&mut *tx_a)
    .await;
    tx_a.commit().await.unwrap();

    let hook_res = hook_task.await.unwrap();
    assert!(
        lock_a.is_ok(),
        "deadlock or timeout locking participant after meetings: {:?}",
        lock_a.err()
    );
    assert!(
        hook_res.is_ok(),
        "member removal must commit: {:?}",
        hook_res.err()
    );

    let bob_state: String =
        sqlx::query_scalar("SELECT state FROM call_participants WHERE call_id = (SELECT id FROM calls WHERE meeting_id = $1) AND user_id = $2")
            .bind(meeting_id)
            .bind(bob)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(bob_state, "revoked");
}

#[tokio::test]
async fn member_left_ends_direct_call_and_dissolve_deletes_cross_org_tuples() {
    let db = TestDb::new().await;
    let org1 = insert_org(&db.pool, "Org1").await;
    let org2 = insert_org(&db.pool, "Org2").await;
    let alice = insert_member(&db.pool, org1, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org2, "Bob", OrgRole::Member).await;
    insert_accepted_contact(&db.pool, org1, alice, org2, bob).await;
    let ext_dm = insert_ext_dm(&db.pool, org1, alice, org2, bob).await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org1, alice, OrgRole::Member);
    let bob_c = caller(org2, bob, OrgRole::Member);

    // 1. Active direct call ends as Completed when either side leaves via member_left.
    let started = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: ext_dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let call_id = started.call.snapshot.id;
    svc.accept(&bob_c, call_id, Uuid::now_v7()).await.unwrap();

    let hook = CallsLifecycleHook;
    let audit = AuditContext {
        actor: Actor::system(),
        request_id: None,
    };
    let mut tx = db.pool.begin().await.unwrap();
    hook.member_left(&mut tx, &audit, ext_dm, org2, bob)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let after = svc.get_call(&alice_c, call_id).await.unwrap();
    assert_eq!(after.snapshot.state, CallState::Ended);
    assert_eq!(after.snapshot.end_reason, Some(CallEndReason::Completed));

    // 2. Dissolve deletes meeting tuples in every participant's org.
    let started2 = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: ext_dm,
                media_kind: CallMediaKind::Video,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let meeting2 = started2.call.snapshot.meeting_id;

    let mut tx2 = db.pool.begin().await.unwrap();
    hook.conversation_closed(
        &mut tx2,
        &audit,
        ext_dm,
        ConversationCloseReason::Dissolved,
        None,
    )
    .await
    .unwrap();
    tx2.commit().await.unwrap();

    let remaining_tuples: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM permission_tuples WHERE object_type = 'meeting' AND object_id = $1",
    )
    .bind(meeting2)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(remaining_tuples, 0);
}

#[tokio::test]
async fn deactivating_member_schedules_calls_member_deactivated_job_and_wakes() {
    use achilles_auth::MembershipHook;
    use achilles_meetings::MeetingsMembershipHook;
    use achilles_meetings::calls::KIND_MEMBER_DEACTIVATED;
    use tokio::sync::Notify;

    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;

    let wake = Arc::new(Notify::new());
    let hook = MeetingsMembershipHook::with_wake(Arc::clone(&wake));

    // Reactivation does not schedule a job or wake.
    let mut tx = db.pool.begin().await.unwrap();
    hook.membership_changed(&mut tx, org, alice, true)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM scheduled_jobs WHERE kind = $1")
        .bind(KIND_MEMBER_DEACTIVATED)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(count, 0);

    // Deactivation writes one job in the deactivated membership's org and committed() wakes.
    let mut tx = db.pool.begin().await.unwrap();
    hook.membership_changed(&mut tx, org, alice, false)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let notified = wake.notified();
    hook.committed();
    tokio::time::timeout(std::time::Duration::from_millis(100), notified)
        .await
        .expect("committed should wake");

    let row = sqlx::query(
        "SELECT org_id, kind, dedupe_key, payload \
         FROM scheduled_jobs WHERE kind = $1",
    )
    .bind(KIND_MEMBER_DEACTIVATED)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(row.try_get::<Uuid, _>("org_id").unwrap(), org);
    assert_eq!(
        row.try_get::<Option<String>, _>("dedupe_key").unwrap(),
        None
    );
    let payload: serde_json::Value = row.try_get("payload").unwrap();
    assert_eq!(
        payload,
        serde_json::json!({
            "orgId": org,
            "userId": alice,
        })
    );

    let registry = register_call_job_handlers(JobRegistry::new(), None).unwrap();
    let report = run_due_jobs_for_org(
        &db.pool,
        &registry,
        org,
        Some(KIND_MEMBER_DEACTIVATED),
        0,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.succeeded, 1);
}

#[tokio::test]
async fn calls_contact_pair_hook_schedules_job_in_a_org_and_wakes() {
    use achilles_auth::ContactPairHook;
    use achilles_meetings::calls::{CallsContactPairHook, KIND_CONTACT_CLOSED};
    use tokio::sync::Notify;

    let db = TestDb::new().await;
    let org_a = insert_org(&db.pool, "Org A").await;
    let org_b = insert_org(&db.pool, "Org B").await;
    let alice = insert_member(&db.pool, org_a, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org_b, "Bob", OrgRole::Member).await;

    let wake = Arc::new(Notify::new());
    let hook = CallsContactPairHook::with_wake(Arc::clone(&wake));

    let mut tx = db.pool.begin().await.unwrap();
    hook.pair_closed(&mut tx, (org_a, alice), (org_b, bob))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let notified = wake.notified();
    hook.committed();
    tokio::time::timeout(std::time::Duration::from_millis(100), notified)
        .await
        .expect("committed should wake");

    let row = sqlx::query(
        "SELECT org_id, kind, dedupe_key, payload \
         FROM scheduled_jobs WHERE kind = $1",
    )
    .bind(KIND_CONTACT_CLOSED)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(row.try_get::<Uuid, _>("org_id").unwrap(), org_a);
    assert_eq!(
        row.try_get::<Option<String>, _>("dedupe_key").unwrap(),
        None
    );
    let payload: serde_json::Value = row.try_get("payload").unwrap();
    assert_eq!(
        payload,
        serde_json::json!({
            "a": { "orgId": org_a, "userId": alice },
            "b": { "orgId": org_b, "userId": bob },
        })
    );

    let registry = register_call_job_handlers(JobRegistry::new(), None).unwrap();
    let report = run_due_jobs_for_org(&db.pool, &registry, org_a, Some(KIND_CONTACT_CLOSED), 0, 10)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
}
