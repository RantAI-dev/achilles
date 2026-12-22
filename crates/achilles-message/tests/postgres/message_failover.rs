//! A failover that cuts the connection during a call system message write (the
//! message write Meetings makes through chat) must classify as retryable:
//! `503 unavailable` with `Retry-After: 5`, and nothing is stored.

use achilles_auth::OrgRole;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_message::{
    CallOutcome, CallSystemMessage, CreateChannelInput, insert_call_system_message,
};
use sqlx::AssertSqlSafe;

use super::{Fixture, caller};

/// Arms a one-shot trigger that ends the caller's backend when a `messages`
/// insert runs, so the write under test fails on a dead connection for real.
/// The guard is a sequence: its increment is not rolled back with the dying
/// transaction, so a later write runs clean.
async fn arm_message_insert_kill(pool: &sqlx::PgPool) {
    sqlx::raw_sql(AssertSqlSafe(
        "CREATE SEQUENCE kill_seq;
         CREATE FUNCTION kill_once() RETURNS trigger AS $fn$
         BEGIN
             IF nextval('kill_seq') = 1 THEN
                 PERFORM pg_terminate_backend(pg_backend_pid(), 5000);
             END IF;
             RETURN NEW;
         END $fn$ LANGUAGE plpgsql;
         CREATE TRIGGER kill_msg AFTER INSERT ON messages \
         FOR EACH ROW EXECUTE FUNCTION kill_once()",
    ))
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn a_connection_cut_during_a_call_message_write_answers_unavailable_with_retry_after() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Failover Org").await;
    let alice = f.create_user(org_id, "member", "Alice").await;
    let bob = f.create_user(org_id, "member", "Bob").await;
    let c_alice = caller(org_id, alice, OrgRole::Member);

    let ch = f
        .service
        .create_channel(
            &c_alice,
            CreateChannelInput {
                is_external: false,
                name: "failover".to_owned(),
                description: String::new(),
                member_ids: vec![bob.to_string()],
            },
        )
        .await
        .unwrap();

    arm_message_insert_kill(&f.db.pool).await;

    let mut tx = f.db.pool.begin().await.unwrap();
    let err = insert_call_system_message(
        &mut tx,
        CallSystemMessage {
            conversation_id: ch.id,
            initiator_org_id: org_id,
            initiator_id: alice,
            media_kind: "audio",
            outcome: CallOutcome::Missed,
        },
    )
    .await
    .unwrap_err();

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

    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM messages WHERE conversation_id = $1")
        .bind(ch.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(count, 0, "the cut write stored nothing");

    // The dead transaction still holds its pool connection; dropping it returns
    // the connection (discarded) before `finish` closes the pool.
    drop(tx);
    f.finish().await;
}
