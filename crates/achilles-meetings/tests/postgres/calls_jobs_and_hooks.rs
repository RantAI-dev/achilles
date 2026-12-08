//! PostgreSQL tests for call jobs (ring_timeout, idle_timeout), lifecycle hooks, and reaper.

use std::sync::Arc;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use achilles_meetings::calls::{
    CallEndReason, CallMediaKind, CallParticipantState, CallSnapshot, CallState,
    CallsLifecycleHook, KIND_CONTACT_CLOSED, KIND_MEMBER_DEACTIVATED, StartCallInput,
    register_call_job_handlers,
};
use achilles_meetings::{MediaPlane, register_job_handlers};
use achilles_message::{ConversationCloseReason, ConversationLifecycleHook};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::calls_service::{
    add_conv_member, insert_accepted_contact, insert_channel, insert_dm, insert_ext_dm,
    make_call_service, remove_conv_member,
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

    // Deactivation writes a job and a 15 s follow-up in the deactivated membership's org, and
    // committed() wakes.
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

    let rows = sqlx::query(
        "SELECT org_id, kind, dedupe_key, payload, \
                (extract(epoch FROM run_at - min(run_at) OVER ()) * 1000)::bigint AS delay_ms \
         FROM scheduled_jobs WHERE kind = $1 ORDER BY run_at",
    )
    .bind(KIND_MEMBER_DEACTIVATED)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1].try_get::<i64, _>("delay_ms").unwrap(), 15_000);
    assert_eq!(
        rows[0].try_get::<serde_json::Value, _>("payload").unwrap(),
        rows[1].try_get::<serde_json::Value, _>("payload").unwrap()
    );
    let row = &rows[0];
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
    let mut payload: serde_json::Value = row.try_get("payload").unwrap();
    let closed_at_us = payload["closedAtUs"].take();
    assert!(closed_at_us.as_i64().unwrap() > 0, "{closed_at_us}");
    assert_eq!(
        payload,
        serde_json::json!({
            "a": { "orgId": org_a, "userId": alice },
            "b": { "orgId": org_b, "userId": bob },
            "closedAtUs": null,
        })
    );

    let registry = register_call_job_handlers(JobRegistry::new(), None).unwrap();
    let report = run_due_jobs_for_org(&db.pool, &registry, org_a, Some(KIND_CONTACT_CLOSED), 0, 10)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
}

/// Blocks the contact of `a` with `b`, or removes it, the way the contacts service does: the row
/// changes and the calls hook writes its job in one transaction.
async fn close_contact(pool: &PgPool, a: (Uuid, Uuid), b: (Uuid, Uuid), remove: bool) {
    use achilles_auth::ContactPairHook;
    use achilles_meetings::calls::CallsContactPairHook;

    let mut tx = pool.begin().await.unwrap();
    if remove {
        sqlx::query(
            "DELETE FROM contact_connections \
             WHERE (org_id, user_id, contact_org_id, contact_user_id) \
                   IN (($1, $2, $3, $4), ($3, $4, $1, $2))",
        )
        .bind(a.0)
        .bind(a.1)
        .bind(b.0)
        .bind(b.1)
        .execute(&mut *tx)
        .await
        .unwrap();
    } else {
        sqlx::query(
            "UPDATE contact_connections SET status = 'blocked' \
             WHERE org_id = $1 AND user_id = $2 AND contact_org_id = $3 AND contact_user_id = $4",
        )
        .bind(a.0)
        .bind(a.1)
        .bind(b.0)
        .bind(b.1)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    CallsContactPairHook::default()
        .pair_closed(&mut tx, a, b)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

/// Deactivates `user` in `org` the way the admin route does: the row changes and the membership hook
/// writes `calls.member_deactivated` in one transaction.
async fn deactivate_member(pool: &PgPool, org: Uuid, user: Uuid) {
    use achilles_auth::MembershipHook;
    use achilles_meetings::MeetingsMembershipHook;

    let mut tx = pool.begin().await.unwrap();
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org)
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    MeetingsMembershipHook::default()
        .membership_changed(&mut tx, org, user, false)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

/// Runs the due `kind` jobs of `org` the way the sweeper does and returns how many succeeded.
async fn run_close_jobs(pool: &PgPool, org: Uuid, kind: &str) -> u32 {
    let registry = register_call_job_handlers(JobRegistry::new(), None).unwrap();
    let report = run_due_jobs_for_org(pool, &registry, org, Some(kind), 0, 10)
        .await
        .unwrap();
    assert_eq!(report.failed, 0);
    report.succeeded
}

fn participant_state(snapshot: &CallSnapshot, user_id: Uuid) -> CallParticipantState {
    snapshot
        .participants
        .iter()
        .find(|p| p.user_id == user_id)
        .unwrap()
        .state
}

async fn system_message_count(pool: &PgPool, conversation_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM messages WHERE conversation_id = $1 AND kind = 'system'",
    )
    .bind(conversation_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn outbox_count(pool: &PgPool, event_type: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM outbox_events WHERE event_type = $1")
        .bind(event_type)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn meeting_status(pool: &PgPool, meeting_id: Uuid) -> String {
    sqlx::query_scalar("SELECT status FROM meetings WHERE id = $1")
        .bind(meeting_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn pending_jobs(pool: &PgPool, kind: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM scheduled_jobs WHERE kind = $1 AND status = 'pending'")
        .bind(kind)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// An external channel created in `creator_org`, with members who join from other orgs.
async fn insert_external_channel(
    pool: &PgPool,
    creator_org: Uuid,
    creator: Uuid,
    others: &[(Uuid, Uuid)],
) -> Uuid {
    let conv = insert_channel(
        pool,
        creator_org,
        "shared",
        creator,
        &[(creator, "user")],
        true,
    )
    .await;
    for (org, user) in others {
        add_conv_member(pool, conv, *org, *user, "user").await;
    }
    conv
}

#[tokio::test]
async fn blocking_contact_ends_ringing_ext_dm_call_as_conversation_closed_without_message() {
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

    // Bob blocks Alice. The job belongs to Bob's org, the acting user's org.
    close_contact(&db.pool, (org2, bob), (org1, alice), false).await;
    assert_eq!(run_close_jobs(&db.pool, org2, KIND_CONTACT_CLOSED).await, 1);

    let call = svc.get_call(&alice_c, call_id).await.unwrap().snapshot;
    assert_eq!(call.state, CallState::Ended);
    assert_eq!(call.end_reason, Some(CallEndReason::ConversationClosed));
    assert_eq!(system_message_count(&db.pool, ext_dm).await, 0);
    assert_eq!(outbox_count(&db.pool, "call.missed").await, 0);
    assert!(outbox_count(&db.pool, "call.ring_stopped").await >= 1);
    assert_eq!(meeting_status(&db.pool, call.meeting_id).await, "ended");
}

#[tokio::test]
async fn removing_contact_ends_active_ext_dm_call_as_conversation_closed() {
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

    // Alice removes Bob as a contact. The job belongs to Alice's org.
    close_contact(&db.pool, (org1, alice), (org2, bob), true).await;
    assert_eq!(run_close_jobs(&db.pool, org1, KIND_CONTACT_CLOSED).await, 1);

    let call = svc.get_call(&bob_c, call_id).await.unwrap().snapshot;
    assert_eq!(call.state, CallState::Ended);
    assert_eq!(call.end_reason, Some(CallEndReason::ConversationClosed));
    assert_eq!(system_message_count(&db.pool, ext_dm).await, 0);
}

#[tokio::test]
async fn stale_contact_job_does_nothing_once_the_pair_is_accepted_again() {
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

    // Bob blocks, then accepts again before the job runs: the job must not end the new call.
    close_contact(&db.pool, (org2, bob), (org1, alice), false).await;
    sqlx::query(
        "UPDATE contact_connections SET status = 'accepted' \
         WHERE org_id = $1 AND user_id = $2 AND contact_org_id = $3 AND contact_user_id = $4",
    )
    .bind(org2)
    .bind(bob)
    .bind(org1)
    .bind(alice)
    .execute(&db.pool)
    .await
    .unwrap();
    assert_eq!(run_close_jobs(&db.pool, org2, KIND_CONTACT_CLOSED).await, 1);
    let call = svc.get_call(&alice_c, call_id).await.unwrap().snapshot;
    assert_eq!(call.state, CallState::Ringing);

    // A block that holds when the job runs still closes the call.
    close_contact(&db.pool, (org2, bob), (org1, alice), false).await;
    assert_eq!(run_close_jobs(&db.pool, org2, KIND_CONTACT_CLOSED).await, 1);
    let call = svc.get_call(&alice_c, call_id).await.unwrap().snapshot;
    assert_eq!(call.state, CallState::Ended);
    assert_eq!(call.end_reason, Some(CallEndReason::ConversationClosed));
}

#[tokio::test]
async fn blocking_a_ringing_member_revokes_them_and_cancels_when_none_else_rings() {
    let db = TestDb::new().await;
    let org1 = insert_org(&db.pool, "Org1").await;
    let org2 = insert_org(&db.pool, "Org2").await;
    let alice = insert_member(&db.pool, org1, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org2, "Bob", OrgRole::Member).await;
    let dave = insert_member(&db.pool, org2, "Dave", OrgRole::Member).await;
    insert_accepted_contact(&db.pool, org1, alice, org2, bob).await;
    insert_accepted_contact(&db.pool, org1, alice, org2, dave).await;
    let group = insert_external_channel(&db.pool, org1, alice, &[(org2, bob), (org2, dave)]).await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org1, alice, OrgRole::Member);
    let started = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: group,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let call_id = started.call.snapshot.id;

    // Alice blocks Bob: Bob's ringing row is revoked and the call keeps ringing for Dave.
    close_contact(&db.pool, (org1, alice), (org2, bob), false).await;
    assert_eq!(run_close_jobs(&db.pool, org1, KIND_CONTACT_CLOSED).await, 1);
    let call = svc.get_call(&alice_c, call_id).await.unwrap().snapshot;
    assert_eq!(call.state, CallState::Ringing);
    assert_eq!(participant_state(&call, bob), CallParticipantState::Revoked);
    assert_eq!(
        participant_state(&call, dave),
        CallParticipantState::Ringing
    );

    // Alice blocks Dave, the last ringing callee: the call ends cancelled.
    close_contact(&db.pool, (org1, alice), (org2, dave), false).await;
    assert_eq!(run_close_jobs(&db.pool, org1, KIND_CONTACT_CLOSED).await, 1);
    let call = svc.get_call(&alice_c, call_id).await.unwrap().snapshot;
    assert_eq!(call.state, CallState::Ended);
    assert_eq!(call.end_reason, Some(CallEndReason::Cancelled));
    assert_eq!(
        participant_state(&call, dave),
        CallParticipantState::Revoked
    );
}

#[tokio::test]
async fn late_remove_job_leaves_a_group_call_started_after_the_remove_ringing() {
    let db = TestDb::new().await;
    let org1 = insert_org(&db.pool, "Org1").await;
    let org2 = insert_org(&db.pool, "Org2").await;
    let alice = insert_member(&db.pool, org1, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org2, "Bob", OrgRole::Member).await;
    insert_accepted_contact(&db.pool, org1, alice, org2, bob).await;
    let group = insert_external_channel(&db.pool, org1, alice, &[(org2, bob)]).await;

    // Alice removes Bob; the job has not run yet when she starts a group call that rings him.
    close_contact(&db.pool, (org1, alice), (org2, bob), true).await;
    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org1, alice, OrgRole::Member);
    let started = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: group,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let call_id = started.call.snapshot.id;
    assert_eq!(
        participant_state(&started.call.snapshot, bob),
        CallParticipantState::Ringing
    );

    assert_eq!(run_close_jobs(&db.pool, org1, KIND_CONTACT_CLOSED).await, 1);
    let call = svc.get_call(&alice_c, call_id).await.unwrap().snapshot;
    assert_eq!(call.state, CallState::Ringing);
    assert_eq!(participant_state(&call, bob), CallParticipantState::Ringing);
}

#[tokio::test]
async fn deactivating_member_ends_their_active_ext_dm_call_as_completed() {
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

    deactivate_member(&db.pool, org2, bob).await;
    assert_eq!(
        run_close_jobs(&db.pool, org2, KIND_MEMBER_DEACTIVATED).await,
        1
    );

    let call = svc.get_call(&alice_c, call_id).await.unwrap().snapshot;
    assert_eq!(call.state, CallState::Ended);
    assert_eq!(call.end_reason, Some(CallEndReason::Completed));
}

#[tokio::test]
async fn deactivated_member_with_two_live_calls_ends_both_through_the_continuation_job() {
    let db = TestDb::new().await;
    let org1 = insert_org(&db.pool, "Org1").await;
    let org2 = insert_org(&db.pool, "Org2").await;
    let alice = insert_member(&db.pool, org1, "Alice", OrgRole::Member).await;
    let carol = insert_member(&db.pool, org1, "Carol", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org2, "Bob", OrgRole::Member).await;
    insert_accepted_contact(&db.pool, org1, alice, org2, bob).await;
    insert_accepted_contact(&db.pool, org1, carol, org2, bob).await;
    let dm_alice = insert_ext_dm(&db.pool, org1, alice, org2, bob).await;
    let dm_carol = insert_ext_dm(&db.pool, org1, carol, org2, bob).await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org1, alice, OrgRole::Member);
    let carol_c = caller(org1, carol, OrgRole::Member);
    let bob_c = caller(org2, bob, OrgRole::Member);
    let start = |conversation_id| StartCallInput {
        conversation_id,
        media_kind: CallMediaKind::Audio,
        client_id: Uuid::now_v7(),
    };
    let active = svc
        .start_call(&alice_c, start(dm_alice))
        .await
        .unwrap()
        .call
        .snapshot
        .id;
    svc.accept(&bob_c, active, Uuid::now_v7()).await.unwrap();
    let ringing = svc
        .start_call(&carol_c, start(dm_carol))
        .await
        .unwrap()
        .call
        .snapshot
        .id;

    deactivate_member(&db.pool, org2, bob).await;
    // One sweep handles the first call and queues a continuation job, which handles the second.
    assert_eq!(
        run_close_jobs(&db.pool, org2, KIND_MEMBER_DEACTIVATED).await,
        2
    );
    // Only the 15 s follow-up is left.
    assert_eq!(pending_jobs(&db.pool, KIND_MEMBER_DEACTIVATED).await, 1);

    let active = svc.get_call(&alice_c, active).await.unwrap().snapshot;
    assert_eq!(active.state, CallState::Ended);
    assert_eq!(active.end_reason, Some(CallEndReason::Completed));
    let ringing = svc.get_call(&carol_c, ringing).await.unwrap().snapshot;
    assert_eq!(ringing.state, CallState::Ended);
    assert_eq!(ringing.end_reason, Some(CallEndReason::Cancelled));
}

/// Opens the transaction a block runs in, up to the point before it commits: the exclusive pair
/// lock the contacts service takes, then `a`'s row set to `blocked`.
async fn begin_block(
    pool: &PgPool,
    a: (Uuid, Uuid),
    b: (Uuid, Uuid),
) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT pg_advisory_xact_lock({})",
        achilles_auth::contact_pair_lock_key_sql("$1", "$2")
    )))
    .bind(a.1)
    .bind(b.1)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE contact_connections SET status = 'blocked' \
         WHERE org_id = $1 AND user_id = $2 AND contact_org_id = $3 AND contact_user_id = $4",
    )
    .bind(a.0)
    .bind(a.1)
    .bind(b.0)
    .bind(b.1)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx
}

#[tokio::test]
async fn ext_dm_start_waits_for_a_block_in_flight_and_is_refused() {
    let db = TestDb::new().await;
    let org1 = insert_org(&db.pool, "Org1").await;
    let org2 = insert_org(&db.pool, "Org2").await;
    let alice = insert_member(&db.pool, org1, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org2, "Bob", OrgRole::Member).await;
    insert_accepted_contact(&db.pool, org1, alice, org2, bob).await;
    let ext_dm = insert_ext_dm(&db.pool, org1, alice, org2, bob).await;

    let block = begin_block(&db.pool, (org2, bob), (org1, alice)).await;
    let svc = Arc::new(make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    ));
    let start = tokio::spawn({
        let svc = Arc::clone(&svc);
        let alice_c = caller(org1, alice, OrgRole::Member);
        async move {
            svc.start_call(
                &alice_c,
                StartCallInput {
                    conversation_id: ext_dm,
                    media_kind: CallMediaKind::Audio,
                    client_id: Uuid::now_v7(),
                },
            )
            .await
        }
    });

    // The start reads the pair only once the block commits, so it never rings a blocked peer.
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!start.is_finished(), "start must wait for the block");
    block.commit().await.unwrap();
    let result = start.await.unwrap();
    assert!(
        matches!(
            result,
            Err(achilles_meetings::MeetingError::PermissionDenied)
        ),
        "{result:?}"
    );
    let calls: i64 = sqlx::query_scalar("SELECT count(*) FROM calls")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(calls, 0);
}

#[tokio::test]
async fn group_start_waits_for_a_block_in_flight_and_does_not_ring_the_blocked_member() {
    let db = TestDb::new().await;
    let org1 = insert_org(&db.pool, "Org1").await;
    let org2 = insert_org(&db.pool, "Org2").await;
    let alice = insert_member(&db.pool, org1, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org2, "Bob", OrgRole::Member).await;
    let dave = insert_member(&db.pool, org2, "Dave", OrgRole::Member).await;
    insert_accepted_contact(&db.pool, org1, alice, org2, bob).await;
    let group = insert_external_channel(&db.pool, org1, alice, &[(org2, bob), (org2, dave)]).await;

    let block = begin_block(&db.pool, (org1, alice), (org2, bob)).await;
    let svc = Arc::new(make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    ));
    let start = tokio::spawn({
        let svc = Arc::clone(&svc);
        let alice_c = caller(org1, alice, OrgRole::Member);
        async move {
            svc.start_call(
                &alice_c,
                StartCallInput {
                    conversation_id: group,
                    media_kind: CallMediaKind::Audio,
                    client_id: Uuid::now_v7(),
                },
            )
            .await
        }
    });

    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!start.is_finished(), "start must wait for the block");
    block.commit().await.unwrap();
    let call = start.await.unwrap().unwrap().call.snapshot;
    assert!(call.participants.iter().all(|p| p.user_id != bob));
    assert_eq!(
        participant_state(&call, dave),
        CallParticipantState::Ringing
    );
}

#[tokio::test]
async fn block_job_revokes_a_blocked_ring_whenever_its_group_call_started() {
    let db = TestDb::new().await;
    let org1 = insert_org(&db.pool, "Org1").await;
    let org2 = insert_org(&db.pool, "Org2").await;
    let alice = insert_member(&db.pool, org1, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org2, "Bob", OrgRole::Member).await;
    let dave = insert_member(&db.pool, org2, "Dave", OrgRole::Member).await;
    insert_accepted_contact(&db.pool, org1, alice, org2, bob).await;
    let group = insert_external_channel(&db.pool, org1, alice, &[(org2, bob), (org2, dave)]).await;

    let svc = make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    );
    let alice_c = caller(org1, alice, OrgRole::Member);
    let call_id = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: group,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap()
        .call
        .snapshot
        .id;

    // The block's transaction began before the call did (its `now()` is older than the call), and
    // the call committed first while holding the shared pair lock.
    close_contact(&db.pool, (org1, alice), (org2, bob), false).await;
    sqlx::query(
        "UPDATE scheduled_jobs SET payload = jsonb_set(payload, '{closedAtUs}', '0') WHERE kind = $1",
    )
    .bind(KIND_CONTACT_CLOSED)
    .execute(&db.pool)
    .await
    .unwrap();
    assert_eq!(run_close_jobs(&db.pool, org1, KIND_CONTACT_CLOSED).await, 1);
    let call = svc.get_call(&alice_c, call_id).await.unwrap().snapshot;
    assert_eq!(participant_state(&call, bob), CallParticipantState::Revoked);
    assert_eq!(
        participant_state(&call, dave),
        CallParticipantState::Ringing
    );
}

#[tokio::test]
async fn follow_up_deactivation_job_revokes_a_ring_from_a_start_that_committed_late() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let dave = insert_member(&db.pool, org, "Dave", OrgRole::Member).await;
    let channel = insert_channel(
        &db.pool,
        org,
        "standup",
        alice,
        &[(alice, "user"), (bob, "user"), (dave, "user")],
        false,
    )
    .await;

    // Dave's deactivation commits and its first job runs before a start that read Dave as active
    // commits: replay that by restoring Dave for the start without the hook.
    deactivate_member(&db.pool, org, dave).await;
    assert_eq!(
        run_close_jobs(&db.pool, org, KIND_MEMBER_DEACTIVATED).await,
        1
    );
    let set_deactivated = |at: Option<&'static str>| {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE org_members SET deactivated_at = {} WHERE org_id = $1 AND user_id = $2",
            at.unwrap_or("NULL")
        )))
        .bind(org)
        .bind(dave)
    };
    set_deactivated(None).execute(&db.pool).await.unwrap();
    let svc = make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    );
    let alice_c = caller(org, alice, OrgRole::Member);
    let call_id = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: channel,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap()
        .call
        .snapshot
        .id;
    set_deactivated(Some("now()"))
        .execute(&db.pool)
        .await
        .unwrap();
    let call = svc.get_call(&alice_c, call_id).await.unwrap().snapshot;
    assert_eq!(
        participant_state(&call, dave),
        CallParticipantState::Ringing
    );

    let registry = register_call_job_handlers(JobRegistry::new(), None).unwrap();
    let report = run_due_jobs_for_org(
        &db.pool,
        &registry,
        org,
        Some(KIND_MEMBER_DEACTIVATED),
        20,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.succeeded, 1);
    let call = svc.get_call(&alice_c, call_id).await.unwrap().snapshot;
    assert_eq!(
        participant_state(&call, dave),
        CallParticipantState::Revoked
    );
    assert_eq!(participant_state(&call, bob), CallParticipantState::Ringing);
}

#[tokio::test]
async fn deactivating_a_rung_group_member_revokes_their_ring() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let dave = insert_member(&db.pool, org, "Dave", OrgRole::Member).await;
    let channel = insert_channel(
        &db.pool,
        org,
        "standup",
        alice,
        &[(alice, "user"), (bob, "user"), (dave, "user")],
        false,
    )
    .await;
    let svc = make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    );
    let alice_c = caller(org, alice, OrgRole::Member);
    let call_id = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: channel,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap()
        .call
        .snapshot
        .id;

    deactivate_member(&db.pool, org, dave).await;
    assert_eq!(
        run_close_jobs(&db.pool, org, KIND_MEMBER_DEACTIVATED).await,
        1
    );
    let call = svc.get_call(&alice_c, call_id).await.unwrap().snapshot;
    assert_eq!(
        participant_state(&call, dave),
        CallParticipantState::Revoked
    );
    assert_eq!(participant_state(&call, bob), CallParticipantState::Ringing);
}

#[tokio::test]
async fn group_start_and_a_contact_request_take_pair_then_membership_locks_without_deadlock() {
    let db = TestDb::new().await;
    let org1 = insert_org(&db.pool, "Org1").await;
    let org2 = insert_org(&db.pool, "Org2").await;
    let alice = insert_member(&db.pool, org1, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org2, "Bob", OrgRole::Member).await;
    let group = insert_external_channel(&db.pool, org1, alice, &[(org2, bob)]).await;

    // A contact request between Alice and Bob takes the pair lock, then Alice's membership row,
    // as `ExternalContactService::request_with_ids` does.
    let mut request = db.pool.begin().await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT pg_advisory_xact_lock({})",
        achilles_auth::contact_pair_lock_key_sql("$1", "$2")
    )))
    .bind(alice)
    .bind(bob)
    .execute(&mut *request)
    .await
    .unwrap();

    let svc = Arc::new(make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    ));
    let start = tokio::spawn({
        let svc = Arc::clone(&svc);
        let alice_c = caller(org1, alice, OrgRole::Member);
        async move {
            svc.start_call(
                &alice_c,
                StartCallInput {
                    conversation_id: group,
                    media_kind: CallMediaKind::Audio,
                    client_id: Uuid::now_v7(),
                },
            )
            .await
        }
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!start.is_finished(), "start must wait for the pair lock");

    sqlx::query("SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2 FOR NO KEY UPDATE")
        .bind(org1)
        .bind(alice)
        .execute(&mut *request)
        .await
        .expect("the request must not deadlock with the start");
    request.commit().await.unwrap();

    let call = start.await.unwrap().expect("the start must not deadlock");
    assert_eq!(
        participant_state(&call.call.snapshot, bob),
        CallParticipantState::Ringing
    );
}

#[tokio::test]
async fn start_does_not_deadlock_with_an_admin_route_locking_member_rows() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Owner).await;
    let dave = insert_member(&db.pool, org, "Dave", OrgRole::Owner).await;
    let channel = insert_channel(
        &db.pool,
        org,
        "leads",
        alice,
        &[(alice, "user"), (bob, "user"), (dave, "user")],
        false,
    )
    .await;
    let (first, second) = if bob < dave { (dave, bob) } else { (bob, dave) };

    // An admin route that locks the two owners' rows in the opposite order to the start's.
    let lock_row = |user: Uuid| {
        sqlx::query(
            "SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2 FOR NO KEY UPDATE",
        )
        .bind(org)
        .bind(user)
    };
    let mut admin = db.pool.begin().await.unwrap();
    lock_row(first).execute(&mut *admin).await.unwrap();

    let svc = Arc::new(make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    ));
    let start = tokio::spawn({
        let svc = Arc::clone(&svc);
        let alice_c = caller(org, alice, OrgRole::Member);
        async move {
            svc.start_call(
                &alice_c,
                StartCallInput {
                    conversation_id: channel,
                    media_kind: CallMediaKind::Audio,
                    client_id: Uuid::now_v7(),
                },
            )
            .await
        }
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;

    lock_row(second)
        .execute(&mut *admin)
        .await
        .expect("the admin route must not deadlock with the start");
    admin.commit().await.unwrap();
    let call = start.await.unwrap().expect("the start must not deadlock");
    assert_eq!(
        participant_state(&call.call.snapshot, second),
        CallParticipantState::Ringing
    );
}
