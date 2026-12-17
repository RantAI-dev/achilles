//! Behaviour 9 of the W4-2c plan and Decision 11: `QuotaAssetCreateGuard` refuses a new or duplicated
//! Doc, Sheet, Slide, Form or Base at `used >= limit`, never refuses a `file`, and reads the ledger
//! without a lock (an absent org row counts as zero bytes).

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{HookActor, StorageHookError};
use achilles_workspace::hooks::{
    AssetCreateGuard, AssetCreateRefusal, AssetCreateRequest, AssetCreateSource,
};
use achilles_workspace::storage::QuotaAssetCreateGuard;
use sqlx::PgPool;
use uuid::Uuid;

use crate::support::{self, TestDb};

const LIMIT: u64 = 1_000;

/// The guard's verdict on one create of `kind` from `source` in `org`.
async fn judge(
    pool: &PgPool,
    guard: &QuotaAssetCreateGuard,
    org: Uuid,
    kind: AssetKind,
    source: AssetCreateSource,
) -> Result<Result<(), AssetCreateRefusal>, StorageHookError> {
    let actor = HookActor::system();
    let request = AssetCreateRequest {
        org_id: org,
        kind,
        space_id: None,
        source,
        actor: &actor,
    };
    let mut conn = pool.acquire().await.unwrap();
    guard.check(&mut conn, &request).await
}

fn new_source() -> AssetCreateSource {
    AssetCreateSource::New
}

fn duplicate_source() -> AssetCreateSource {
    AssetCreateSource::Duplicate {
        source_asset_id: Uuid::now_v7(),
    }
}

#[tokio::test]
async fn a_new_doc_at_the_limit_is_refused() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let guard = QuotaAssetCreateGuard::new(LIMIT, support::contributors(LIMIT));

    let verdict = judge(pool, &guard, org, AssetKind::Doc, new_source()).await;

    assert_eq!(verdict, Ok(Err(AssetCreateRefusal::StorageLimitReached)));
    db.finish().await;
}

#[tokio::test]
async fn a_duplicated_doc_at_the_limit_is_refused() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let guard = QuotaAssetCreateGuard::new(LIMIT, support::contributors(LIMIT));

    let verdict = judge(pool, &guard, org, AssetKind::Doc, duplicate_source()).await;

    assert_eq!(verdict, Ok(Err(AssetCreateRefusal::StorageLimitReached)));
    db.finish().await;
}

#[tokio::test]
async fn a_doc_one_byte_below_the_limit_is_allowed_new_and_duplicated() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let guard = QuotaAssetCreateGuard::new(LIMIT, support::contributors(LIMIT - 1));

    let new = judge(pool, &guard, org, AssetKind::Doc, new_source()).await;
    let duplicate = judge(pool, &guard, org, AssetKind::Doc, duplicate_source()).await;

    assert_eq!(new, Ok(Ok(())));
    assert_eq!(duplicate, Ok(Ok(())));
    db.finish().await;
}

#[tokio::test]
async fn a_file_is_never_refused_even_over_the_limit() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let guard = QuotaAssetCreateGuard::new(LIMIT, support::contributors(LIMIT + 5_000));

    let new = judge(pool, &guard, org, AssetKind::File, new_source()).await;
    let duplicate = judge(pool, &guard, org, AssetKind::File, duplicate_source()).await;

    assert_eq!(
        new,
        Ok(Ok(())),
        "attach checks the quota itself, so a file is never refused here"
    );
    assert_eq!(duplicate, Ok(Ok(())));
    db.finish().await;
}

#[tokio::test]
async fn every_other_kind_is_refused_when_new_or_duplicated_at_the_limit() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let guard = QuotaAssetCreateGuard::new(LIMIT, support::contributors(LIMIT));
    let kinds = AssetKind::ALL
        .into_iter()
        .filter(|kind| *kind != AssetKind::File);

    for kind in kinds {
        let new = judge(pool, &guard, org, kind, new_source()).await;
        let duplicate = judge(pool, &guard, org, kind, duplicate_source()).await;
        assert_eq!(
            new,
            Ok(Err(AssetCreateRefusal::StorageLimitReached)),
            "new {kind:?}"
        );
        assert_eq!(
            duplicate,
            Ok(Err(AssetCreateRefusal::StorageLimitReached)),
            "duplicate {kind:?}"
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn an_org_without_a_ledger_row_counts_as_zero_bytes() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    assert!(!support::ledger_row_exists(pool, org).await);
    let guard = QuotaAssetCreateGuard::new(LIMIT, support::contributors(LIMIT - 1));

    let verdict = judge(pool, &guard, org, AssetKind::Doc, new_source()).await;

    assert_eq!(verdict, Ok(Ok(())), "used is the contributors' sum alone");
    db.finish().await;
}

#[tokio::test]
async fn reserved_and_trashed_bytes_count_toward_the_limit() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    support::seed_ledger(pool, org, 0, 400, 600).await;
    let guard = QuotaAssetCreateGuard::new(LIMIT, support::no_contributors());

    let verdict = judge(pool, &guard, org, AssetKind::Doc, new_source()).await;

    assert_eq!(verdict, Ok(Err(AssetCreateRefusal::StorageLimitReached)));
    db.finish().await;
}
