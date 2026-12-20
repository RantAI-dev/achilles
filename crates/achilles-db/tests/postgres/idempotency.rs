//! Idempotency key claims, expiry reclaim and pruning against PostgreSQL.

use std::sync::Arc;

use achilles_db::idempotency::{
    IdempotencyClaim, SCOPE_CALENDAR_EVENT_CREATE, SCOPE_TEAM_CREATE, claim_idempotency_key,
    prune_expired_idempotency_keys,
};
use sqlx::PgPool;
use tokio::sync::Barrier;
use uuid::Uuid;

use super::pg::TestDb;

async fn org(pool: &PgPool) -> Uuid {
    let org_id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Idemp Org')")
        .bind(org_id)
        .execute(pool)
        .await
        .unwrap();
    org_id
}

async fn member(pool: &PgPool, org_id: Uuid, role: &str) -> Uuid {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(user_id)
    .bind(role)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(user_id)
        .bind(role)
        .execute(pool)
        .await
        .unwrap();
    user_id
}

#[allow(
    clippy::too_many_arguments,
    reason = "the helper mirrors the claim signature"
)]
async fn claim(
    pool: &PgPool,
    org_id: Uuid,
    actor: Uuid,
    scope: &str,
    key: &str,
    hash: [u8; 32],
    resource: Uuid,
    ttl_secs: i64,
) -> IdempotencyClaim {
    let mut tx = pool.begin().await.unwrap();
    let outcome = claim_idempotency_key(
        &mut tx, org_id, actor, scope, key, &hash, resource, ttl_secs,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    outcome
}

#[tokio::test]
async fn claim_replays_same_hash_and_mismatches_a_different_one() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let actor = member(&db.pool, org_id, "owner").await;
    let resource = Uuid::now_v7();

    let first = claim(
        &db.pool,
        org_id,
        actor,
        SCOPE_CALENDAR_EVENT_CREATE,
        "key-1",
        [1; 32],
        resource,
        3600,
    )
    .await;
    assert_eq!(first, IdempotencyClaim::Claimed);

    let replay = claim(
        &db.pool,
        org_id,
        actor,
        SCOPE_CALENDAR_EVENT_CREATE,
        "key-1",
        [1; 32],
        Uuid::now_v7(),
        3600,
    )
    .await;
    assert_eq!(replay, IdempotencyClaim::Replay(resource));

    let mismatch = claim(
        &db.pool,
        org_id,
        actor,
        SCOPE_CALENDAR_EVENT_CREATE,
        "key-1",
        [2; 32],
        Uuid::now_v7(),
        3600,
    )
    .await;
    assert_eq!(mismatch, IdempotencyClaim::HashMismatch);

    db.finish().await;
}

#[tokio::test]
async fn key_is_scoped_by_org_actor_and_scope() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let actor_a = member(&db.pool, org_id, "owner").await;
    let actor_b = member(&db.pool, org_id, "admin").await;
    let other_org = org(&db.pool).await;
    let actor_c = member(&db.pool, other_org, "owner").await;

    for (org_id, actor, scope) in [
        (org_id, actor_a, SCOPE_CALENDAR_EVENT_CREATE),
        (org_id, actor_a, SCOPE_TEAM_CREATE),
        (org_id, actor_b, SCOPE_CALENDAR_EVENT_CREATE),
        (other_org, actor_c, SCOPE_CALENDAR_EVENT_CREATE),
    ] {
        let outcome = claim(
            &db.pool,
            org_id,
            actor,
            scope,
            "shared-key",
            [7; 32],
            Uuid::now_v7(),
            3600,
        )
        .await;
        assert_eq!(outcome, IdempotencyClaim::Claimed, "{scope}");
    }

    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_claims_leave_one_claim_and_replay_the_rest() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let actor = member(&db.pool, org_id, "owner").await;
    let resource = Uuid::now_v7();
    let barrier = Arc::new(Barrier::new(4));

    let mut handles = Vec::new();
    for _ in 0..4 {
        let pool = db.pool.clone();
        let barrier = barrier.clone();
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            let mut tx = pool.begin().await.unwrap();
            let outcome = claim_idempotency_key(
                &mut tx,
                org_id,
                actor,
                SCOPE_TEAM_CREATE,
                "race-key",
                &[3; 32],
                resource,
                3600,
            )
            .await
            .unwrap();
            tx.commit().await.unwrap();
            outcome
        }));
    }
    let mut outcomes = Vec::new();
    for handle in handles {
        outcomes.push(handle.await.unwrap());
    }
    let claimed = outcomes
        .iter()
        .filter(|o| **o == IdempotencyClaim::Claimed)
        .count();
    let replays = outcomes
        .iter()
        .filter(|o| **o == IdempotencyClaim::Replay(resource))
        .count();
    assert_eq!(claimed, 1);
    assert_eq!(replays, 3);

    db.finish().await;
}

#[tokio::test]
async fn expired_key_is_reclaimed_and_pruned() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let actor = member(&db.pool, org_id, "owner").await;

    let first = claim(
        &db.pool,
        org_id,
        actor,
        SCOPE_TEAM_CREATE,
        "old-key",
        [1; 32],
        Uuid::now_v7(),
        3600,
    )
    .await;
    assert_eq!(first, IdempotencyClaim::Claimed);
    sqlx::query(
        "UPDATE idempotency_keys SET expires_at = now() - interval '1 minute' \
         WHERE org_id = $1 AND request_key = 'old-key'",
    )
    .bind(org_id)
    .execute(&db.pool)
    .await
    .unwrap();

    let second_resource = Uuid::now_v7();
    let second = claim(
        &db.pool,
        org_id,
        actor,
        SCOPE_TEAM_CREATE,
        "old-key",
        [2; 32],
        second_resource,
        3600,
    )
    .await;
    assert_eq!(second, IdempotencyClaim::Claimed);

    // A directly-seeded expired row prunes away; the live claim stays.
    sqlx::query(
        "INSERT INTO idempotency_keys \
             (id, org_id, actor_id, scope, request_key, request_hash, resource_id, expires_at) \
         VALUES ($1, $2, $3, 'team_create', 'stale-key', $4, $5, now() - interval '1 minute')",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(actor)
    .bind(vec![9_u8; 32])
    .bind(Uuid::now_v7())
    .execute(&db.pool)
    .await
    .unwrap();
    let pruned = prune_expired_idempotency_keys(&db.pool).await.unwrap();
    assert_eq!(pruned, 1);
    let remaining: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM idempotency_keys WHERE org_id = $1 AND request_key = 'stale-key'",
    )
    .bind(org_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(remaining, 0);
    let live: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM idempotency_keys WHERE org_id = $1 AND request_key = 'old-key'",
    )
    .bind(org_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(live, 1);

    db.finish().await;
}
