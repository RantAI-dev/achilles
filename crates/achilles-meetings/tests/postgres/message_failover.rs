//! A failover that cuts the connection during a message write Meetings makes
//! through chat (the call card post in `start_call`, the call system message
//! in call end) must classify as retryable: `503 unavailable` with
//! `Retry-After: 5`. A database refusal of the row itself (`23514`) stays
//! `500 internal` with no retry hint. Both go through the real services, so
//! dropping the retry class at either mapping site turns its failover test
//! back into a 500.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_meetings::calls::{CallMediaKind, CallService, StartCallInput};
use achilles_meetings::{Caller, MediaPlane, MeetingError};
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

use crate::calls_service::{insert_channel, insert_dm, make_call_service};
use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org};

/// Arms a one-shot trigger that ends the caller's backend when a `messages`
/// insert runs, so the write under test fails on a dead connection for real.
/// The guard is a sequence: its increment is not rolled back with the dying
/// transaction, so a later write runs clean.
async fn arm_message_insert_kill(pool: &PgPool) {
    sqlx::raw_sql(AssertSqlSafe(
        "CREATE SEQUENCE call_kill_seq;
         CREATE FUNCTION call_kill_once() RETURNS trigger AS $fn$
         BEGIN
             IF nextval('call_kill_seq') = 1 THEN
                 PERFORM pg_terminate_backend(pg_backend_pid(), 5000);
             END IF;
             RETURN NEW;
         END $fn$ LANGUAGE plpgsql;
         CREATE TRIGGER kill_call_msg AFTER INSERT ON messages \
         FOR EACH ROW EXECUTE FUNCTION call_kill_once()",
    ))
    .execute(pool)
    .await
    .unwrap();
}

/// Arms a trigger that refuses every `messages` insert with SQLSTATE `23514`
/// (check violation), a refusal of the row itself that no retry clears.
async fn arm_message_insert_refuse(pool: &PgPool) {
    sqlx::raw_sql(AssertSqlSafe(
        "CREATE FUNCTION refuse_call_msg() RETURNS trigger AS $fn$
         BEGIN
             RAISE EXCEPTION 'refused for test' USING ERRCODE = '23514';
         END $fn$ LANGUAGE plpgsql;
         CREATE TRIGGER refuse_call_msg_insert BEFORE INSERT ON messages \
         FOR EACH ROW EXECUTE FUNCTION refuse_call_msg()",
    ))
    .execute(pool)
    .await
    .unwrap();
}

fn assert_unavailable(err: MeetingError) {
    let api = ApiError::from(err);
    assert_eq!(
        api.code(),
        ErrorCode::Unavailable,
        "status {}",
        api.status()
    );
    assert_eq!(api.status(), 503);
    assert_eq!(api.retry_after(), Some(5));
    assert!(
        !api.public_message().contains("terminating connection"),
        "no internal text in the public message: {}",
        api.public_message()
    );
}

fn assert_internal(err: MeetingError) {
    let api = ApiError::from(err);
    assert_eq!(api.code(), ErrorCode::Internal, "status {}", api.status());
    assert_eq!(api.status(), 500);
    assert_eq!(api.retry_after(), None);
    assert!(
        !api.public_message().contains("refused for test"),
        "no internal text in the public message: {}",
        api.public_message()
    );
}

async fn message_count(pool: &PgPool, conversation_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM messages WHERE conversation_id = $1")
        .bind(conversation_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// A channel with 13 active members: over the ringing limit, so starting a
/// call there posts the call card instead of ringing.
async fn large_group(db: &TestDb) -> (CallService, Caller, Uuid) {
    let org = insert_org(&db.pool, "Failover Org").await;
    let mut members = Vec::with_capacity(13);
    for i in 0..13 {
        let uid = insert_member(&db.pool, org, &format!("User{i}"), OrgRole::Member).await;
        members.push((uid, "user"));
    }
    let initiator = members[0].0;
    let channel = insert_channel(&db.pool, org, "all-hands", initiator, &members, false).await;
    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    (svc, caller(org, initiator, OrgRole::Member), channel)
}

/// A ringing direct call, with its initiator's caller and call id.
async fn ringing_dm_call(db: &TestDb) -> (CallService, Caller, Uuid, Uuid) {
    let org = insert_org(&db.pool, "Failover Org").await;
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
    assert!(started.created);
    (svc, alice_c, dm, started.call.snapshot.id)
}

#[tokio::test]
async fn a_connection_cut_during_the_call_card_post_answers_unavailable_with_retry_after() {
    let db = TestDb::new().await;
    let (svc, alice_c, channel) = large_group(&db).await;

    arm_message_insert_kill(&db.pool).await;

    let err = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: channel,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap_err();
    assert_unavailable(err);
    assert_eq!(message_count(&db.pool, channel).await, 0);

    db.finish().await;
}

#[tokio::test]
async fn a_refused_call_card_post_answers_internal_without_a_retry_after() {
    let db = TestDb::new().await;
    let (svc, alice_c, channel) = large_group(&db).await;

    arm_message_insert_refuse(&db.pool).await;

    let err = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: channel,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap_err();
    assert_internal(err);
    assert_eq!(message_count(&db.pool, channel).await, 0);

    db.finish().await;
}

#[tokio::test]
async fn a_connection_cut_during_the_call_end_message_answers_unavailable_with_retry_after() {
    let db = TestDb::new().await;
    let (svc, alice_c, dm, call_id) = ringing_dm_call(&db).await;

    arm_message_insert_kill(&db.pool).await;

    let err = svc.cancel(&alice_c, call_id).await.unwrap_err();
    assert_unavailable(err);
    assert_eq!(message_count(&db.pool, dm).await, 0);

    db.finish().await;
}

#[tokio::test]
async fn a_refused_call_end_message_answers_internal_without_a_retry_after() {
    let db = TestDb::new().await;
    let (svc, alice_c, dm, call_id) = ringing_dm_call(&db).await;

    arm_message_insert_refuse(&db.pool).await;

    let err = svc.cancel(&alice_c, call_id).await.unwrap_err();
    assert_internal(err);
    assert_eq!(message_count(&db.pool, dm).await, 0);

    db.finish().await;
}
