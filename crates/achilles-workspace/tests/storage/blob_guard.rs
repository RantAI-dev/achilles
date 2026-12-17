//! Behaviour 3 to 6 of the W4-2c plan: the blob quota guard (reserve, release, extend) and the
//! releaser CRDT compaction calls (`release_pinned`), with the lock rules: a release with no
//! reservation takes no lock on `workspace_org_storage`, and one with a reservation waits for it.

use std::sync::Arc;
use std::time::Duration;

use achilles_blobs::{BlobError, BlobQuotaGuard};
use achilles_core::workspace_hooks::UploadReservationReleaser;
use achilles_workspace::storage::{PgBlobQuotaGuard, PgUploadReservationReleaser};
use sqlx::PgPool;
use uuid::Uuid;

use crate::support::{self, TTL, TestDb};

/// How long a call that must not wait gets before the test calls it blocked.
const NO_WAIT: Duration = Duration::from_secs(5);

/// Reserves `blob` in its own transaction, committing on success as a real upload does.
async fn reserve(
    pool: &PgPool,
    guard: &PgBlobQuotaGuard,
    org: Uuid,
    blob: Uuid,
    size: i64,
) -> Result<(), BlobError> {
    let mut tx = pool.begin().await.unwrap();
    let result = guard.reserve(&mut tx, org, blob, size, TTL).await;
    if result.is_ok() {
        tx.commit().await.unwrap();
    } else {
        tx.rollback().await.unwrap();
    }
    result
}

#[tokio::test]
async fn reserve_up_to_exactly_the_limit_succeeds() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let guard = PgBlobQuotaGuard::new(1_000, support::no_contributors());
    let first = support::pending_blob(pool, org, 600).await;
    let second = support::pending_blob(pool, org, 400).await;

    reserve(pool, &guard, org, first, 600).await.unwrap();
    reserve(pool, &guard, org, second, 400).await.unwrap();

    assert_eq!(support::ledger(pool, org).await, (0, 0, 1_000));
    db.finish().await;
}

#[tokio::test]
async fn reserve_one_byte_more_than_the_limit_is_storage_limit_reached_and_writes_nothing() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let guard = PgBlobQuotaGuard::new(1_000, support::no_contributors());
    let first = support::pending_blob(pool, org, 600).await;
    let over = support::pending_blob(pool, org, 401).await;

    reserve(pool, &guard, org, first, 600).await.unwrap();
    let refused = reserve(pool, &guard, org, over, 401).await;

    assert!(
        matches!(refused, Err(BlobError::StorageLimitReached)),
        "got {refused:?}"
    );
    assert_eq!(
        support::reservations(pool, org).await,
        vec![(first, 600)],
        "a refused reserve leaves no reservation"
    );
    assert_eq!(support::ledger(pool, org).await, (0, 0, 600));
    db.finish().await;
}

#[tokio::test]
async fn reserve_counts_the_bytes_of_every_contributor() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    // A contributor holds 900 of the 1,000 bytes, so 100 fits and one more byte does not.
    let guard = PgBlobQuotaGuard::new(1_000, support::contributors(900));
    let fits = support::pending_blob(pool, org, 100).await;
    let one_more = support::pending_blob(pool, org, 1).await;

    reserve(pool, &guard, org, fits, 100).await.unwrap();
    let refused = reserve(pool, &guard, org, one_more, 1).await;

    assert!(
        matches!(refused, Err(BlobError::StorageLimitReached)),
        "got {refused:?}"
    );
    db.finish().await;
}

#[tokio::test]
async fn reserve_sets_expires_at_to_now_plus_the_ttl() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let guard = PgBlobQuotaGuard::new(1_000, support::no_contributors());
    let blob = support::pending_blob(pool, org, 100).await;

    reserve(pool, &guard, org, blob, 100).await.unwrap();

    // The ttl is one hour; a minute either way covers the clock between the two statements.
    let within: bool = sqlx::query_scalar(
        "SELECT abs(extract(epoch FROM (expires_at - now())) - 3600) < 60 \
         FROM workspace_upload_reservations WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org)
    .bind(blob)
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(within, "expires_at is not now() plus one hour");
    db.finish().await;
}

#[tokio::test]
async fn release_without_a_reservation_does_not_wait_for_the_org_row() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::pending_blob(pool, org, 100).await;
    let holder = support::hold_org_row(pool, org).await;
    let guard = Arc::new(PgBlobQuotaGuard::new(1_000, support::no_contributors()));

    let task = tokio::spawn({
        let (guard, pool) = (guard.clone(), pool.clone());
        async move {
            let mut conn = pool.acquire().await.unwrap();
            guard.release(&mut conn, org, blob).await
        }
    });
    let outcome = tokio::time::timeout(NO_WAIT, support::join(task)).await;
    holder.rollback().await.unwrap();

    let released = outcome.expect("release waited for workspace_org_storage without a reservation");
    released.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn release_with_a_reservation_waits_for_the_org_row() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::pending_blob(pool, org, 100).await;
    support::reservation(pool, org, blob, 100, 3_600.0).await;
    let holder = support::hold_org_row(pool, org).await;
    let guard = Arc::new(PgBlobQuotaGuard::new(1_000, support::no_contributors()));

    let task = tokio::spawn({
        let (guard, pool) = (guard.clone(), pool.clone());
        async move {
            let mut conn = pool.acquire().await.unwrap();
            guard.release(&mut conn, org, blob).await
        }
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    let returned_early = task.is_finished();
    holder.commit().await.unwrap();
    let released = support::join(task).await;

    assert!(
        !returned_early,
        "release returned while another transaction held the org row"
    );
    released.unwrap();
    assert!(support::reservations(pool, org).await.is_empty());
    assert_eq!(support::ledger(pool, org).await, (0, 0, 0));
    db.finish().await;
}

#[tokio::test]
async fn release_twice_subtracts_the_reservation_once() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let released_blob = support::pending_blob(pool, org, 100).await;
    let kept_blob = support::pending_blob(pool, org, 200).await;
    support::reservation(pool, org, released_blob, 100, 3_600.0).await;
    support::reservation(pool, org, kept_blob, 200, 3_600.0).await;
    let guard = PgBlobQuotaGuard::new(1_000, support::no_contributors());

    let mut conn = pool.acquire().await.unwrap();
    guard.release(&mut conn, org, released_blob).await.unwrap();
    assert_eq!(support::ledger(pool, org).await, (0, 0, 200));
    guard.release(&mut conn, org, released_blob).await.unwrap();

    assert_eq!(
        support::ledger(pool, org).await,
        (0, 0, 200),
        "the second release subtracts nothing"
    );
    assert_eq!(
        support::reservations(pool, org).await,
        vec![(kept_blob, 200)]
    );
    drop(conn); // sqlx pool.close() in finish() waits for every checked-out connection
    db.finish().await;
}

#[tokio::test]
async fn extend_sets_expires_at_to_at_least_one_hour_from_now() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::pending_blob(pool, org, 100).await;
    support::reservation(pool, org, blob, 100, 60.0).await;
    let guard = PgBlobQuotaGuard::new(1_000, support::no_contributors());

    let mut conn = pool.acquire().await.unwrap();
    guard.extend(&mut conn, org, blob).await.unwrap();

    let at_least_an_hour: bool = sqlx::query_scalar(
        "SELECT expires_at >= now() + interval '59 minutes' FROM workspace_upload_reservations \
         WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org)
    .bind(blob)
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(
        at_least_an_hour,
        "extend did not move expires_at to now() + 1 hour"
    );
    assert_eq!(
        support::ledger(pool, org).await,
        (0, 0, 100),
        "extend changes no byte counter"
    );
    drop(conn); // sqlx pool.close() in finish() waits for every checked-out connection
    db.finish().await;
}

#[tokio::test]
async fn extend_never_lowers_expires_at() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::pending_blob(pool, org, 100).await;
    support::reservation(pool, org, blob, 100, 3.0 * 3_600.0).await;
    let before = expires_at(pool, org, blob).await;
    let guard = PgBlobQuotaGuard::new(1_000, support::no_contributors());

    let mut conn = pool.acquire().await.unwrap();
    guard.extend(&mut conn, org, blob).await.unwrap();

    assert_eq!(
        expires_at(pool, org, blob).await,
        before,
        "extend lowered expires_at"
    );
    drop(conn); // sqlx pool.close() in finish() waits for every checked-out connection
    db.finish().await;
}

/// The reservation's `expires_at` as the database text, compared for equality only.
async fn expires_at(pool: &PgPool, org: Uuid, blob: Uuid) -> String {
    sqlx::query_scalar::<_, String>(
        "SELECT expires_at::text FROM workspace_upload_reservations WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org)
    .bind(blob)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn release_pinned_without_a_reservation_returns_zero_and_does_not_wait_for_the_org_row() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::ready_blob(pool, org, 100).await;
    let holder = support::hold_org_row(pool, org).await;

    let task = tokio::spawn({
        let pool = pool.clone();
        async move {
            let mut conn = pool.acquire().await.unwrap();
            PgUploadReservationReleaser
                .release_pinned(&mut *conn, org, &[blob])
                .await
        }
    });
    let outcome = tokio::time::timeout(NO_WAIT, support::join(task)).await;
    holder.rollback().await.unwrap();

    let released =
        outcome.expect("release_pinned waited for workspace_org_storage without a reservation");
    assert_eq!(released.unwrap(), 0);
    db.finish().await;
}

#[tokio::test]
async fn release_pinned_releases_the_reserved_ids_and_returns_their_sum() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let first = support::ready_blob(pool, org, 100).await;
    let second = support::ready_blob(pool, org, 200).await;
    let unreserved = support::ready_blob(pool, org, 400).await;
    support::reservation(pool, org, first, 100, 3_600.0).await;
    support::reservation(pool, org, second, 200, 3_600.0).await;
    let mut conn = pool.acquire().await.unwrap();

    let released = PgUploadReservationReleaser
        .release_pinned(&mut *conn, org, &[first, second, unreserved])
        .await
        .unwrap();

    assert_eq!(released, 300);
    assert_eq!(support::ledger(pool, org).await, (0, 0, 0));
    assert!(support::reservations(pool, org).await.is_empty());
    let again = PgUploadReservationReleaser
        .release_pinned(&mut *conn, org, &[first, second])
        .await
        .unwrap();
    assert_eq!(again, 0, "a second release finds nothing to release");
    drop(conn); // sqlx pool.close() in finish() waits for every checked-out connection
    db.finish().await;
}

#[tokio::test]
async fn release_pinned_with_a_reservation_waits_for_the_org_row() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::ready_blob(pool, org, 100).await;
    support::reservation(pool, org, blob, 100, 3_600.0).await;
    let holder = support::hold_org_row(pool, org).await;

    let task = tokio::spawn({
        let pool = pool.clone();
        async move {
            let mut conn = pool.acquire().await.unwrap();
            PgUploadReservationReleaser
                .release_pinned(&mut *conn, org, &[blob])
                .await
        }
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    let returned_early = task.is_finished();
    holder.commit().await.unwrap();
    let released = support::join(task).await;

    assert!(
        !returned_early,
        "release_pinned returned while another transaction held the org row"
    );
    assert_eq!(released.unwrap(), 100);
    assert_eq!(support::ledger(pool, org).await, (0, 0, 0));
    db.finish().await;
}

#[tokio::test]
async fn twenty_concurrent_reserves_never_take_the_org_above_its_limit() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let guard = Arc::new(PgBlobQuotaGuard::new(1_000, support::no_contributors()));
    let mut blobs = Vec::new();
    for _ in 0..20 {
        blobs.push(support::pending_blob(pool, org, 100).await);
    }

    let tasks: Vec<_> = blobs
        .iter()
        .map(|&blob| {
            let (guard, pool) = (guard.clone(), pool.clone());
            tokio::spawn(async move { reserve(&pool, &guard, org, blob, 100).await })
        })
        .collect();
    let mut succeeded = 0;
    for task in tasks {
        match support::join(task).await {
            Ok(()) => succeeded += 1,
            Err(err) => assert!(
                matches!(err, BlobError::StorageLimitReached),
                "a losing reserve fails only on the limit, got {err:?}"
            ),
        }
    }

    // 1,000 bytes fit exactly ten 100-byte reservations; the other ten are refused.
    assert_eq!(succeeded, 10);
    let (active, trashed, reserved) = support::ledger(pool, org).await;
    assert_eq!(reserved, 1_000);
    assert!(
        active + trashed + reserved <= 1_000,
        "used bytes exceed the limit"
    );
    assert_eq!(support::reservations(pool, org).await.len(), 10);
    db.finish().await;
}
