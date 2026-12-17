//! Behaviour 10 of the W4-2c plan (`apply_ref_delta`, every transition with its exact column
//! values), the org row lock of Decision 13, the used-bytes sum of the Notation, and the cascade of
//! an organization delete with ledger rows present.

use std::sync::Arc;
use std::time::Duration;

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::workspace_hooks::StorageQuotaContributor;
use achilles_workspace::WorkspaceError;
use achilles_workspace::storage::{OrgStorage, apply_ref_delta, lock_org_storage, used_bytes};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::support::{self, FixedContributor, TestDb};

/// Applies one reference delta on the caller's connection, holding the org row first as every
/// writer of the ledger does. The org row is locked with plain SQL, so the delta is the only call
/// under test.
async fn delta(
    pool: &PgPool,
    org: Uuid,
    blob: Uuid,
    size: i64,
    live: i32,
    trashed: i32,
) -> Result<i64, WorkspaceError> {
    let mut tx = pool.begin().await.unwrap();
    support::lock_row(&mut tx, org).await;
    let result = apply_ref_delta(&mut tx, org, blob, size, live, trashed).await;
    if result.is_ok() {
        tx.commit().await.unwrap();
    } else {
        tx.rollback().await.unwrap();
    }
    result
}

/// Lets `task` run against a held org row for 300 ms, then releases the row and returns the task's
/// result. Fails when the task returned while the row was held.
async fn lock_waiter_finishes_after_release(
    holder: sqlx::Transaction<'static, sqlx::Postgres>,
    task: tokio::task::JoinHandle<Result<OrgStorage, WorkspaceError>>,
) -> Result<OrgStorage, WorkspaceError> {
    tokio::time::sleep(Duration::from_millis(300)).await;
    let returned_early = task.is_finished();
    holder.commit().await.unwrap();
    let locked = support::join(task).await;
    assert!(
        !returned_early,
        "lock_org_storage returned while another transaction held the org row"
    );
    locked
}

#[tokio::test]
async fn lock_org_storage_creates_the_row_on_first_use_and_returns_zeros() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    assert!(!support::ledger_row_exists(pool, org).await);

    let mut tx = pool.begin().await.unwrap();
    let counters = lock_org_storage(&mut tx, org).await.unwrap();
    tx.commit().await.unwrap();

    assert_eq!(
        counters,
        OrgStorage {
            active_blob_bytes: 0,
            trashed_blob_bytes: 0,
            reserved_bytes: 0,
        }
    );
    assert!(support::ledger_row_exists(pool, org).await);
    db.finish().await;
}

#[tokio::test]
async fn lock_org_storage_waits_for_another_transaction_that_holds_the_row() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let holder = support::hold_org_row(pool, org).await;

    let task = tokio::spawn({
        let pool = pool.clone();
        async move {
            let mut tx = pool.begin().await.unwrap();
            let locked = lock_org_storage(&mut tx, org).await;
            tx.commit().await.unwrap();
            locked
        }
    });
    let locked = lock_waiter_finishes_after_release(holder, task).await;

    assert!(locked.is_ok(), "got {locked:?}");
    db.finish().await;
}

#[tokio::test]
async fn used_bytes_sums_the_ledger_and_every_contributor() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let storage = OrgStorage {
        active_blob_bytes: 10,
        trashed_blob_bytes: 20,
        reserved_bytes: 30,
    };
    let contributors: Vec<Arc<dyn StorageQuotaContributor<PgConnection>>> = vec![
        Arc::new(FixedContributor(1_000)),
        Arc::new(FixedContributor(2_000)),
    ];
    let mut conn = pool.acquire().await.unwrap();

    let used = used_bytes(&mut conn, org, &storage, &contributors)
        .await
        .unwrap();

    assert_eq!(used, 3_060);
    drop(conn); // sqlx pool.close() in finish() waits for every checked-out connection
    db.finish().await;
}

#[tokio::test]
async fn a_new_live_reference_counts_its_bytes_in_active() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::ready_blob(pool, org, 100).await;
    support::seed_ledger(pool, org, 0, 0, 0).await;

    let added = delta(pool, org, blob, 100, 1, 0).await.unwrap();

    assert_eq!(added, 100);
    assert_eq!(support::refs(pool, org, blob).await, Some((100, 1, 0)));
    assert_eq!(support::ledger(pool, org).await, (100, 0, 0));
    db.finish().await;
}

#[tokio::test]
async fn a_live_to_live_reference_adds_no_bytes() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::ready_blob(pool, org, 100).await;
    support::refs_row(pool, org, blob, 100, 1, 0).await;
    support::seed_ledger(pool, org, 100, 0, 0).await;

    let added = delta(pool, org, blob, 100, 1, 0).await.unwrap();

    assert_eq!(added, 0);
    assert_eq!(support::refs(pool, org, blob).await, Some((100, 2, 0)));
    assert_eq!(support::ledger(pool, org).await, (100, 0, 0));
    db.finish().await;
}

#[tokio::test]
async fn a_live_to_trashed_move_moves_the_bytes_from_active_to_trashed() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::ready_blob(pool, org, 100).await;
    support::refs_row(pool, org, blob, 100, 1, 0).await;
    support::seed_ledger(pool, org, 100, 0, 0).await;

    let added = delta(pool, org, blob, 100, -1, 1).await.unwrap();

    assert_eq!(added, 0, "no bytes are newly added to active");
    assert_eq!(support::refs(pool, org, blob).await, Some((100, 0, 1)));
    assert_eq!(support::ledger(pool, org).await, (0, 100, 0));
    db.finish().await;
}

#[tokio::test]
async fn a_trashed_to_live_move_moves_the_bytes_back_to_active() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::ready_blob(pool, org, 100).await;
    support::refs_row(pool, org, blob, 100, 0, 1).await;
    support::seed_ledger(pool, org, 0, 100, 0).await;

    let added = delta(pool, org, blob, 100, 1, -1).await.unwrap();

    assert_eq!(added, 100);
    assert_eq!(support::refs(pool, org, blob).await, Some((100, 1, 0)));
    assert_eq!(support::ledger(pool, org).await, (100, 0, 0));
    db.finish().await;
}

#[tokio::test]
async fn a_trashed_to_trashed_reference_adds_no_bytes() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::ready_blob(pool, org, 100).await;
    support::refs_row(pool, org, blob, 100, 0, 1).await;
    support::seed_ledger(pool, org, 0, 100, 0).await;

    let added = delta(pool, org, blob, 100, 0, 1).await.unwrap();

    assert_eq!(added, 0);
    assert_eq!(support::refs(pool, org, blob).await, Some((100, 0, 2)));
    assert_eq!(support::ledger(pool, org).await, (0, 100, 0));
    db.finish().await;
}

#[tokio::test]
async fn the_last_live_reference_going_away_deletes_the_row_and_schedules_reclaim() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::ready_blob(pool, org, 100).await;
    support::refs_row(pool, org, blob, 100, 1, 0).await;
    support::seed_ledger(pool, org, 100, 0, 0).await;

    let added = delta(pool, org, blob, 100, -1, 0).await.unwrap();

    assert_eq!(added, 0);
    assert_eq!(support::refs(pool, org, blob).await, None);
    assert_eq!(support::ledger(pool, org).await, (0, 0, 0));
    assert_eq!(
        support::reclaim_jobs(pool, org).await,
        vec![blob.to_string()]
    );
    db.finish().await;
}

#[tokio::test]
async fn the_last_trashed_reference_going_away_deletes_the_row_and_schedules_reclaim() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::ready_blob(pool, org, 100).await;
    support::refs_row(pool, org, blob, 100, 0, 1).await;
    support::seed_ledger(pool, org, 0, 100, 0).await;

    let added = delta(pool, org, blob, 100, 0, -1).await.unwrap();

    assert_eq!(added, 0);
    assert_eq!(support::refs(pool, org, blob).await, None);
    assert_eq!(support::ledger(pool, org).await, (0, 0, 0));
    assert_eq!(
        support::reclaim_jobs(pool, org).await,
        vec![blob.to_string()]
    );
    db.finish().await;
}

#[tokio::test]
async fn a_count_below_zero_is_an_internal_error_and_changes_nothing() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let unknown = support::ready_blob(pool, org, 100).await;
    let trashed_only = support::ready_blob(pool, org, 100).await;
    support::refs_row(pool, org, trashed_only, 100, 0, 1).await;
    support::seed_ledger(pool, org, 0, 100, 0).await;

    // No refs row at all: a live reference cannot go below zero.
    let no_row = delta(pool, org, unknown, 100, -1, 0).await;
    // A trashed-only blob has no live reference to remove.
    let no_live = delta(pool, org, trashed_only, 100, -1, 0).await;

    for result in [no_row, no_live] {
        let err = result.expect_err("a count below zero is refused");
        assert_eq!(ApiError::from(err).code(), ErrorCode::Internal);
    }
    assert_eq!(
        support::refs(pool, org, trashed_only).await,
        Some((100, 0, 1))
    );
    assert_eq!(support::refs(pool, org, unknown).await, None);
    assert_eq!(support::ledger(pool, org).await, (0, 100, 0));
    db.finish().await;
}

#[tokio::test]
async fn an_organization_delete_with_ledger_rows_present_succeeds_and_leaves_none() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let _asset = support::asset(pool, org, owner, "file").await;
    let referenced = support::ready_blob(pool, org, 100).await;
    let reserved = support::pending_blob(pool, org, 50).await;
    support::refs_row(pool, org, referenced, 100, 1, 0).await;
    support::reservation(pool, org, reserved, 50, 3_600.0).await;

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(org)
        .execute(pool)
        .await
        .unwrap();

    let left: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM workspace_org_storage WHERE org_id = $1), \
         (SELECT count(*) FROM workspace_blob_refs WHERE org_id = $1), \
         (SELECT count(*) FROM workspace_upload_reservations WHERE org_id = $1)",
    )
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(left, (0, 0, 0));
    db.finish().await;
}
