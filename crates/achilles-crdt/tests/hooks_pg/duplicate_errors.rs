//! Duplicate hook error and org-delete race tests using plain SQL rows.

use std::time::Duration;

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::AssetDuplicateHook;
use achilles_crdt::CrdtDuplicateHook;
use uuid::Uuid;

use crate::duplicate::{SourceRows, seed_source_with_snapshot_and_updates};
use crate::support::{self, HeadSeed, Snap, TestDb};
use crate::support_rows::{self, dup_of, duplicate, open_duplicate};

#[tokio::test]
async fn a_missing_organization_is_refused() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    let dup = dup_of(org, Uuid::now_v7(), Uuid::now_v7(), AssetKind::Doc);
    let mut tx = achilles_db::begin_request(&db.pool).await.unwrap();
    let err = CrdtDuplicateHook::default()
        .duplicate(&mut *tx, &dup)
        .await
        .expect_err("missing organization is refused");
    tx.rollback().await.unwrap();
    assert!(!err.is_retryable, "{err}");
    assert_eq!(support::rows(&db.pool, "crdt_heads", org).await, 0);
    assert_eq!(support::rows(&db.pool, "workspace_assets", org).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn a_mismatched_size_or_hash_is_refused_and_nothing_is_written() {
    let db = TestDb::new().await;
    let pool = &db.pool;

    for (label, size_delta, corrupt_hash) in [("size", 1_i64, false), ("hash", 0_i64, true)] {
        let org = support::org(pool).await;
        let owner = support::member(pool, org).await;
        let source = support::asset(pool, org, owner, "doc").await;
        let body = b"real-body-bytes".to_vec();
        let mut snap = Snap::new(org, source, "checkpoint", 1).with_bytes(&body);
        snap.size_bytes += size_delta;
        if corrupt_hash {
            snap.sha256[0] ^= 0xff;
        }
        let snap_id = support::insert_snapshot(pool, &snap).await;
        support::insert_payload(pool, org, source, snap_id, &body).await;
        support::insert_head(
            pool,
            org,
            source,
            HeadSeed {
                current: Some(snap_id),
                ..HeadSeed::empty()
            },
        )
        .await;
        let before = SourceRows::read(pool, source).await;

        let err = duplicate(pool, &CrdtDuplicateHook::default(), org, source)
            .await
            .expect_err(&format!("{label} mismatch must be refused"));
        assert!(!err.is_retryable, "{label}: {err}");
        assert_eq!(SourceRows::read(pool, source).await, before, "{label}");
        assert_eq!(
            support::rows(pool, "workspace_assets", org).await,
            1,
            "{label}"
        );
        assert_eq!(support::rows(pool, "crdt_heads", org).await, 1, "{label}");
        assert_eq!(
            support::rows(pool, "crdt_snapshots", org).await,
            1,
            "{label}"
        );
        assert_eq!(
            support::rows(pool, "crdt_snapshot_payloads", org).await,
            1,
            "{label}"
        );
        assert!(
            support_rows::content_updated_rows(pool, org)
                .await
                .is_empty(),
            "{label}"
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn an_s3_snapshot_is_refused_and_nothing_is_written() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let source = support::asset(pool, org, owner, "doc").await;
    let snapshot = Snap::new(org, source, "checkpoint", 100).in_s3();
    let snapshot_id = support::insert_snapshot(pool, &snapshot).await;
    support::insert_head(
        pool,
        org,
        source,
        HeadSeed {
            current: Some(snapshot_id),
            ..HeadSeed::empty()
        },
    )
    .await;
    let before = SourceRows::read(pool, source).await;

    let err = duplicate(pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .expect_err("an s3 snapshot is refused by the pg store");
    assert!(!err.is_retryable, "{err}");
    assert_eq!(SourceRows::read(pool, source).await, before);
    assert_eq!(support::rows(pool, "workspace_assets", org).await, 1);
    assert_eq!(support::rows(pool, "crdt_heads", org).await, 1);
    assert_eq!(support::rows(pool, "crdt_snapshots", org).await, 1);
    assert_eq!(support::rows(pool, "crdt_snapshot_payloads", org).await, 0);
    assert!(
        support_rows::content_updated_rows(pool, org)
            .await
            .is_empty()
    );
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn organization_delete_and_duplicate_never_deadlock() {
    let db = TestDb::new().await;
    let pool = &db.pool;

    // Order A: organization delete holds the org lock before duplicate runs.
    {
        let (org, source, _, _, _) = seed_source_with_snapshot_and_updates(pool, "doc").await;
        let dup_pool = support::server_pool(&db, "dup-after-del", 2).await;

        let mut del_tx = pool.begin().await.unwrap();
        let deleted = sqlx::query("DELETE FROM organizations WHERE id = $1")
            .bind(org)
            .execute(&mut *del_tx)
            .await
            .unwrap();
        assert_eq!(deleted.rows_affected(), 1);

        let dup_task = tokio::spawn({
            let dup_pool = dup_pool.clone();
            async move {
                let mut tx = achilles_db::begin_request(&dup_pool).await.unwrap();
                let res = CrdtDuplicateHook::default()
                    .duplicate(
                        &mut *tx,
                        &dup_of(org, source, Uuid::now_v7(), AssetKind::Doc),
                    )
                    .await;
                let _ = tx.rollback().await;
                res
            }
        });
        support::wait_for_app_lock_wait(pool, "dup-after-del").await;
        del_tx.commit().await.unwrap();

        let err = tokio::time::timeout(Duration::from_secs(5), dup_task)
            .await
            .unwrap()
            .unwrap()
            .expect_err("duplicate after org delete is refused");
        assert!(
            !err.is_retryable,
            "expected non-retryable missing org, got {err}"
        );
        assert_eq!(support::rows(pool, "crdt_heads", org).await, 0);
        assert_eq!(support::rows(pool, "crdt_snapshots", org).await, 0);
        dup_pool.close().await;
    }

    // Order B: duplicate holds the org and source head locks before organization delete starts.
    {
        let (org, source, _, _, _) = seed_source_with_snapshot_and_updates(pool, "doc").await;
        let del_pool = support::server_pool(&db, "del-after-dup", 2).await;

        let (mut dup_tx, copy, kind) = open_duplicate(pool, org, source).await;
        CrdtDuplicateHook::default()
            .duplicate(&mut *dup_tx, &dup_of(org, source, copy, kind))
            .await
            .unwrap();

        let del_task = tokio::spawn({
            let del_pool = del_pool.clone();
            async move {
                sqlx::query("DELETE FROM organizations WHERE id = $1")
                    .bind(org)
                    .execute(&del_pool)
                    .await
                    .map(|r| r.rows_affected())
            }
        });
        support::wait_for_app_lock_wait(pool, "del-after-dup").await;
        dup_tx.commit().await.unwrap();

        let rows = tokio::time::timeout(Duration::from_secs(5), del_task)
            .await
            .unwrap()
            .unwrap()
            .expect("org delete after duplicate finishes with no 40P01");
        assert_eq!(rows, 1);
        for table in [
            "crdt_heads",
            "crdt_updates",
            "crdt_snapshots",
            "crdt_snapshot_payloads",
            "crdt_snapshot_blob_pins",
        ] {
            assert_eq!(support::rows(pool, table, org).await, 0, "{table}");
        }
        del_pool.close().await;
    }
    db.finish().await;
}
