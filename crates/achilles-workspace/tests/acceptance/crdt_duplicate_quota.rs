//! The duplicate races of `crdt_duplicate` with the real storage quota registered: the
//! `QuotaAssetCreateGuard` runs inside a duplicate before the CRDT hook, and a compaction that
//! pins a reserved blob releases its reservation through `PgUploadReservationReleaser`, locking
//! `workspace_org_storage` while it holds the source head. Neither race may deadlock (40P01).

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{CompactKind, CompactOutcome, CrdtDuplicateHook, CrdtStore};
use achilles_workspace::WorkspaceHooks;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::storage::{
    Contributors, PgUploadReservationReleaser, QuotaAssetCreateGuard,
};
use sqlx::PgPool;
use tokio::sync::Barrier;
use tokio::time::sleep;
use uuid::Uuid;

use crate::crdt_duplicate::{
    Writer, append, body, crdt_store, create_asset,
    duplicate_and_delete_when_the_duplicate_waits_on_its_space, expect_delete, expect_duplicate,
    fresh_org, join, replay, rows,
};
use crate::support::Env;

/// The hooks of both quota races: both duplicate hooks, the real quota guard under a limit no
/// test reaches with no contributors, and the real reservation releaser.
fn quota_hooks() -> WorkspaceHooks {
    let contributors: Contributors = Arc::from(Vec::new());
    WorkspaceHooks::builder()
        .with_duplicate_hook(Arc::new(CrdtDuplicateHook::default()))
        .with_duplicate_hook(Arc::new(DriveDuplicateHook))
        .with_asset_create_guard(Arc::new(QuotaAssetCreateGuard::new(u64::MAX, contributors)))
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .build()
        .unwrap()
}

/// The CRDT store of the quota races: the test extractors, plus the real reservation releaser a
/// compaction runs when it pins a reserved blob.
fn quota_store(pool: &PgPool) -> CrdtStore {
    crdt_store(pool).with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
}

/// A `ready` blob of `size` bytes in `org`, seeded by plain SQL.
async fn ready_blob(pool: &PgPool, org: Uuid, size: i64) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, storage_key, \
         expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, 'image/png', 'picture.png', 'ready', $5, \
         now() + interval '1 hour', now())",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(size)
    .bind(format!("blobs/{org}/{id}"))
    .execute(pool)
    .await
    .unwrap();
    id
}

/// A live reservation of `blob` for `size` bytes, with the org's `reserved_bytes` raised to match,
/// as the upload guard would leave them. Creates the org's storage row when absent.
async fn reserve(pool: &PgPool, org: Uuid, blob: Uuid, size: i64) {
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + interval '1 hour')",
    )
    .bind(org)
    .bind(blob)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, $2) \
         ON CONFLICT (org_id) DO UPDATE \
         SET reserved_bytes = workspace_org_storage.reserved_bytes + EXCLUDED.reserved_bytes",
    )
    .bind(org)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
}

/// How many reservation rows name `blob` in `org`.
async fn reservations_of(pool: &PgPool, org: Uuid, blob: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM workspace_upload_reservations WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org)
    .bind(blob)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Deterministic form of the organization delete race with the storage quota live: the duplicate
/// waits inside its transaction on the Space row the helper holds, holding the organization
/// `FOR KEY SHARE`, so the delete that starts then waits on the duplicate. Once the Space row is
/// released the duplicate runs the quota guard and the CRDT hook and returns Ok, and only then
/// does the delete cascade through the storage row and the reservation.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn organization_delete_waits_for_a_duplicate_that_passed_the_storage_quota_never_deadlock() {
    let env = Env::with_hooks(quota_hooks()).await;
    let pool = env.pool().clone();
    let store = quota_store(&pool);
    let fixture = fresh_org(&env, &store, 0).await;
    let blob = ready_blob(&pool, fixture.org, 100).await;
    reserve(&pool, fixture.org, blob, 100).await;

    let (duplicate, delete) = duplicate_and_delete_when_the_duplicate_waits_on_its_space(
        &pool,
        &env.ws,
        &fixture.editor,
        fixture.source,
        fixture.space,
        fixture.org,
    )
    .await;
    let copy = match duplicate {
        Ok(copy) => copy,
        Err(err) => panic!("the duplicate must copy once the Space row is released: {err:?}"),
    };
    assert_ne!(copy.id, fixture.source);
    expect_delete(0, delete);
    assert_eq!(
        rows(&pool, "workspace_assets", fixture.org).await,
        0,
        "the delete leaves no asset"
    );
    assert_eq!(
        rows(&pool, "crdt_heads", fixture.org).await,
        0,
        "the delete leaves no head"
    );
    assert_eq!(
        rows(&pool, "workspace_org_storage", fixture.org).await,
        0,
        "the delete leaves no storage row"
    );
    assert_eq!(
        rows(&pool, "workspace_upload_reservations", fixture.org).await,
        0,
        "the delete leaves no reservation"
    );
    env.finish().await;
}

/// 200 races between a duplicate and a compaction of the same doc, with the storage quota live on
/// both sides. The guard reads the ledger without a lock before the duplicate hook takes the
/// source head; the compaction pins a reserved ready blob, so its releaser locks
/// `workspace_org_storage` while the compaction holds the head. Both must return Ok, the
/// compaction must compact and release the reservation, and the copy must replay to the source's
/// text.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn duplicate_and_compaction_never_deadlock_with_the_storage_quota() {
    let env = Env::with_hooks(quota_hooks()).await;
    let pool = env.pool().clone();
    let store = Arc::new(quota_store(&pool));
    let owner = env.person(OrgRole::Member).await;
    let caller = env.caller(&owner);
    for race in 0..200 {
        let source = create_asset(&env.ws, &caller, AssetKind::Doc, None)
            .await
            .id;
        let mut writer = Writer::default();
        append(&store, env.org, source, &[writer.text("one")]).await;
        store.compact(source, CompactKind::Working).await.unwrap();
        let blob = ready_blob(&pool, env.org, 100).await;
        reserve(&pool, env.org, blob, 100).await;
        append(
            &store,
            env.org,
            source,
            &[writer.text(" two"), writer.blob_entry("picture", blob)],
        )
        .await;

        let barrier = Arc::new(Barrier::new(2));
        let duplicating = tokio::spawn({
            let (ws, caller) = (env.ws.clone(), caller.clone());
            let barrier = barrier.clone();
            async move {
                barrier.wait().await;
                ws.duplicate_asset(&caller, source, None).await
            }
        });
        let compacting = tokio::spawn({
            let store = store.clone();
            let barrier = barrier.clone();
            async move {
                barrier.wait().await;
                store.compact(source, CompactKind::Working).await
            }
        });
        let copy = match join(duplicating).await {
            Ok(copy) => copy,
            Err(err) => panic!("race {race}: the duplicate failed: {err:?}"),
        };
        let outcome = join(compacting).await;
        assert!(
            matches!(outcome, Ok(CompactOutcome::Compacted { .. })),
            "race {race}: the compaction did not compact: {outcome:?}"
        );
        assert_eq!(
            reservations_of(&pool, env.org, blob).await,
            0,
            "race {race}: the compaction released the reservation"
        );

        let original = replay(&store.load_state(env.org, source).await.unwrap());
        let copied = replay(&store.load_state(env.org, copy.id).await.unwrap());
        assert_eq!(body(&copied), body(&original), "race {race}");
    }
    env.finish().await;
}

/// 100 races between a duplicate and the delete of its organization, with the storage quota live.
/// Each organization has a `workspace_org_storage` row and one live upload reservation, so the
/// delete cascades through them while the guard reads the ledger. The delete is delayed by 1 ms
/// per race number, from none to 99 ms, so early races let the delete win and late ones let the
/// duplicate win; at least 10 duplicates must copy. Neither side may fail with 40P01, and the
/// delete leaves no row behind.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn organization_delete_and_duplicate_never_deadlock_with_the_storage_quota() {
    let env = Env::with_hooks(quota_hooks()).await;
    let pool = env.pool().clone();
    let store = quota_store(&pool);
    let mut copied = 0;
    let mut not_found = 0;
    for race in 0..100 {
        let fixture = fresh_org(&env, &store, race).await;
        let blob = ready_blob(&pool, fixture.org, 100).await;
        reserve(&pool, fixture.org, blob, 100).await;
        let barrier = Arc::new(Barrier::new(2));
        let duplicating = tokio::spawn({
            let (ws, caller, source) = (env.ws.clone(), fixture.editor.clone(), fixture.source);
            let barrier = barrier.clone();
            async move {
                barrier.wait().await;
                ws.duplicate_asset(&caller, source, None).await
            }
        });
        let deleting = tokio::spawn({
            let (pool, org) = (pool.clone(), fixture.org);
            let barrier = barrier.clone();
            let delay = Duration::from_millis(race as u64);
            async move {
                barrier.wait().await;
                sleep(delay).await;
                sqlx::query("DELETE FROM organizations WHERE id = $1")
                    .bind(org)
                    .execute(&pool)
                    .await
                    .map(|done| done.rows_affected())
            }
        });
        if expect_duplicate(race, join(duplicating).await) {
            copied += 1;
        } else {
            not_found += 1;
        }
        expect_delete(race, join(deleting).await);
        assert_eq!(
            rows(&pool, "workspace_assets", fixture.org).await,
            0,
            "race {race}"
        );
        assert_eq!(
            rows(&pool, "crdt_heads", fixture.org).await,
            0,
            "race {race}"
        );
        assert_eq!(
            rows(&pool, "workspace_org_storage", fixture.org).await,
            0,
            "race {race}"
        );
        assert_eq!(
            rows(&pool, "workspace_upload_reservations", fixture.org).await,
            0,
            "race {race}"
        );
    }
    println!(
        "organization delete races with the storage quota: {copied} duplicates copied, {not_found} not found"
    );
    assert!(copied >= 10, "only {copied} of 100 duplicates copied");
    env.finish().await;
}
