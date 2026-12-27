//! What a pass gives back and what it writes: references, bytes, reclaim jobs, the audit row, the
//! metrics. Written before the build; do not edit to make a test pass.

use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::events::{Events, Recorded};
use crate::pg::TestDb;
use crate::thinning_hold::Hold;
use crate::thinning_support::{
    DriveFile, assert_no_drift, audits, finished, ledger, pinned, reclaim_jobs, refs, report,
    settle, sized_blob, sized_blob_as, stored, superseded, thin, thin_with, trash,
};
use crate::world::{ROOMY, World, filled};

/// A blob each, in the order of their ids.
async fn blobs<const N: usize>(pool: &PgPool, org: Uuid, sizes: [i64; N]) -> [Uuid; N] {
    let mut ids = [Uuid::nil(); N];
    for (id, size) in ids.iter_mut().zip(sizes) {
        *id = sized_blob(pool, org, size).await;
    }
    ids
}

#[tokio::test]
async fn bytes_that_only_the_deleted_version_used_are_given_back() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let [content, thumbnail] = blobs(pool, file.org, [1_000, 30]).await;
    let old = file.old(pool, 1, "40 days").await;
    stored(pool, old, content, Some(thumbnail)).await;
    file.current(pool, 2).await;
    settle(pool, file.org).await;
    let (before, _) = ledger(pool, file.org).await;

    assert_eq!(thin(pool).await, report(1, 1));

    assert_eq!(ledger(pool, file.org).await, (before - 1_030, 0));
    assert_eq!(refs(pool, file.org, content).await, None);
    assert_eq!(refs(pool, file.org, thumbnail).await, None);
    assert_eq!(reclaim_jobs(pool, file.org).await, [content, thumbnail]);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

/// Another version of the file, then another file, which is what a duplicate is, hold the bytes.
#[tokio::test]
async fn bytes_that_something_else_still_uses_only_lose_a_reference() {
    for other_file in [false, true] {
        let db = TestDb::new().await;
        let pool = &db.pool;
        let file = DriveFile::new(pool).await;
        let [content, thumbnail] = blobs(pool, file.org, [1_000, 30]).await;
        let old = file.old(pool, 1, "40 days").await;
        stored(pool, old, content, Some(thumbnail)).await;
        let current = file.current(pool, 2).await;
        let keeper = if other_file {
            file.beside(pool).await.current(pool, 1).await
        } else {
            current
        };
        stored(pool, keeper, content, Some(thumbnail)).await;
        settle(pool, file.org).await;
        let before = ledger(pool, file.org).await;
        assert_eq!(refs(pool, file.org, content).await, Some((2, 0)));

        assert_eq!(thin(pool).await, report(1, 1), "{other_file}");

        assert_eq!(ledger(pool, file.org).await, before, "{other_file}");
        assert_eq!(refs(pool, file.org, content).await, Some((1, 0)));
        assert_eq!(refs(pool, file.org, thumbnail).await, Some((1, 0)));
        assert_eq!(reclaim_jobs(pool, file.org).await, Vec::<Uuid>::new());
        assert_no_drift(pool, file.org).await;
        db.finish().await;
    }
}

#[tokio::test]
async fn bytes_that_a_file_in_trash_still_uses_move_to_the_trashed_bytes() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let other = file.beside(pool).await;
    let [content] = blobs(pool, file.org, [1_000]).await;
    let old = file.old(pool, 1, "40 days").await;
    stored(pool, old, content, None).await;
    file.current(pool, 2).await;
    let kept = other.current(pool, 1).await;
    stored(pool, kept, content, None).await;
    settle(pool, file.org).await;
    let mut tx = pool.begin().await.unwrap();
    trash(&mut tx, other).await;
    tx.commit().await.unwrap();
    let (active, trashed) = ledger(pool, file.org).await;

    assert_eq!(thin(pool).await, report(1, 1));

    assert_eq!(
        ledger(pool, file.org).await,
        (active - 1_000, trashed + 1_000)
    );
    assert_eq!(refs(pool, file.org, content).await, Some((0, 1)));
    assert_eq!(reclaim_jobs(pool, file.org).await, Vec::<Uuid>::new());
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

/// A registration on a Doc is permission to fetch, not a reference of the ledger: the last version
/// gives the bytes back and schedules the reclaim. The pass itself deletes neither the registration
/// nor the blob. The reclaim drops both after its grace period, unless something refers to the blob.
#[tokio::test]
async fn a_pass_leaves_an_image_registered_on_a_doc_and_its_blob_to_the_reclaim() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let doc = file.beside(pool).await;
    sqlx::query("UPDATE workspace_assets SET kind = 'doc' WHERE id = $1")
        .bind(doc.asset)
        .execute(pool)
        .await
        .unwrap();
    let [content] = blobs(pool, file.org, [1_000]).await;
    let old = file.old(pool, 1, "40 days").await;
    stored(pool, old, content, None).await;
    file.current(pool, 2).await;
    sqlx::query(
        "INSERT INTO workspace_asset_images (org_id, asset_id, blob_id, width, height) \
         VALUES ($1, $2, $3, 10, 10)",
    )
    .bind(file.org)
    .bind(doc.asset)
    .bind(content)
    .execute(pool)
    .await
    .unwrap();
    settle(pool, file.org).await;

    assert_eq!(thin(pool).await, report(1, 1));

    let left: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM blobs WHERE id = $1), \
                (SELECT count(*) FROM workspace_asset_images WHERE blob_id = $1)",
    )
    .bind(content)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(left, (1, 1));
    assert_eq!(reclaim_jobs(pool, file.org).await, [content]);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

/// The upload of bytes the file already holds makes a version on the older blob and has its own
/// blob reclaimed. So the version names two blobs, and only the older one is the pass's to give back.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_uploaded_with_the_bytes_of_an_older_one_gives_their_blob_back_last() {
    let world = World::new(ROOMY).await;
    let pool = &world.pool;
    let bytes = filled(1, 1_000);
    let (asset, older) = world.file(&bytes).await;
    let (uploaded, _) = world.new_version(&world.owner, asset, &bytes).await;
    let versions = world.versions(asset).await;
    superseded(pool, versions[0].id, "40 days").await;

    assert_eq!(thin(pool).await, report(1, 1));
    assert_eq!(world.refs(older).await, Some((1, 0)), "version 2 uses it");
    assert_eq!(world.reclaim_jobs(older).await, 0);
    assert_eq!(world.ledger().await, (1_000, 0, 0));

    world.run_reclaims().await;
    assert_eq!(world.blob_rows(uploaded).await, 0);
    let uploads_own = world.reclaim_jobs(uploaded).await;
    world
        .new_version(&world.owner, asset, &filled(2, 700))
        .await;
    superseded(pool, versions[1].id, "40 days").await;

    assert_eq!(thin(pool).await, report(1, 1));
    assert_eq!(world.refs(older).await, None);
    assert_eq!(world.reclaim_jobs(older).await, 1);
    assert_eq!(world.reclaim_jobs(uploaded).await, uploads_own);
    assert_eq!(world.ledger().await, (700, 0, 0));
    world.run_reclaims().await;
    assert_eq!(world.blob_rows(older).await, 0);
    world.finish().await;
}

#[tokio::test]
async fn a_blob_that_versions_of_one_batch_share_is_given_back_once() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let [content, thumbnail, kept] = blobs(pool, file.org, [500, 30, 700]).await;
    for number in 1..=2 {
        let version = file.old(pool, number, "40 days").await;
        stored(pool, version, content, Some(thumbnail)).await;
        let version = file.old(pool, number + 2, "40 days").await;
        stored(pool, version, kept, None).await;
    }
    let current = file.current(pool, 5).await;
    stored(pool, current, kept, None).await;
    settle(pool, file.org).await;
    let (before, _) = ledger(pool, file.org).await;

    assert_eq!(thin(pool).await, report(1, 4));

    assert_eq!(ledger(pool, file.org).await, (before - 530, 0));
    assert_eq!(refs(pool, file.org, content).await, None);
    assert_eq!(refs(pool, file.org, kept).await, Some((1, 0)));
    assert_eq!(reclaim_jobs(pool, file.org).await, [content, thumbnail]);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn reclaim_jobs_are_scheduled_in_blob_id_order() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let ids: Vec<Uuid> = (1..=6).map(Uuid::from_u128).collect();
    for id in &ids {
        sized_blob_as(pool, file.org, *id, 100).await;
    }
    // The order of the versions, and of blob before thumbnail, is not that of the ids.
    for (number, content, thumbnail) in [(1, 5, 0), (2, 3, 4), (3, 1, 2)] {
        let version = file.old(pool, number, "40 days").await;
        stored(pool, version, ids[content], Some(ids[thumbnail])).await;
    }
    file.current(pool, 4).await;
    settle(pool, file.org).await;

    assert_eq!(thin(pool).await, report(1, 3));

    assert_eq!(reclaim_jobs(pool, file.org).await, ids);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn the_file_keeps_its_updated_at_and_current_version() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    file.old(pool, 1, "40 days").await;
    file.current(pool, 2).await;
    sqlx::query("UPDATE workspace_assets SET updated_at = now() - interval '2 days' WHERE id = $1")
        .bind(file.asset)
        .execute(pool)
        .await
        .unwrap();
    settle(pool, file.org).await;
    let state = || async {
        sqlx::query_as::<_, (String, Uuid)>(
            "SELECT updated_at::text, current_file_version_id FROM workspace_assets \
             WHERE id = $1",
        )
        .bind(file.asset)
        .fetch_one(pool)
        .await
        .unwrap()
    };
    let before = state().await;

    assert_eq!(thin(pool).await, report(1, 1));

    assert_eq!(state().await, before);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn each_transaction_writes_one_audit_row_by_the_system() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    file.many(pool, 1..=30, "40 days").await;
    file.current(pool, 31).await;
    settle(pool, file.org).await;

    assert_eq!(thin(pool).await, report(1, 30));

    let rows = audits(pool, file.org).await;
    let batch = |numbers: std::ops::RangeInclusive<i32>| {
        let count = numbers.clone().count();
        (
            file.asset,
            json!({
                "versionNumbers": numbers.collect::<Vec<_>>(),
                "count": count,
                "freedBytes": count * 200,
            }),
        )
    };
    // Oldest first, 25 a transaction.
    assert_eq!(rows, [batch(1..=25), batch(26..=30)]);
    let written: Vec<(String, Option<Uuid>, String, String)> = sqlx::query_as(
        "SELECT actor_type, actor_id, object_type, outcome FROM audit_logs \
         WHERE org_id = $1 AND action = 'workspace.file_versions_thinned'",
    )
    .bind(file.org)
    .fetch_all(pool)
    .await
    .unwrap();
    let system = (
        "system".to_owned(),
        None,
        "asset".to_owned(),
        "succeeded".to_owned(),
    );
    assert_eq!(written, [system.clone(), system]);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn the_freed_bytes_are_the_ones_that_left_the_ledger() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let [content, thumbnail, kept] = blobs(pool, file.org, [1_000, 30, 700]).await;
    let alone = file.old(pool, 1, "40 days").await;
    stored(pool, alone, content, Some(thumbnail)).await;
    let shared = file.old(pool, 2, "40 days").await;
    stored(pool, shared, kept, None).await;
    let current = file.current(pool, 3).await;
    stored(pool, current, kept, None).await;
    settle(pool, file.org).await;

    assert_eq!(thin(pool).await, report(1, 2));

    assert_eq!(
        audits(pool, file.org).await,
        [(
            file.asset,
            json!({ "versionNumbers": [1, 2], "count": 2, "freedBytes": 1_030 })
        )]
    );
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn a_pass_that_deletes_nothing_writes_no_audit_row() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let held = DriveFile::new(pool).await;
    let kept = held.beside(pool).await;
    held.old(pool, 1, "40 days").await;
    held.current(pool, 2).await;
    let pin = kept.old(pool, 1, "40 days").await;
    pinned(pool, pin).await;
    kept.current(pool, 2).await;
    settle(pool, held.org).await;

    let ran = finished(thin_with(pool, &Hold::on(&[held.asset])).await);

    assert_eq!((ran.held, ran.deleted, ran.failed), (1, 0, 0));
    assert!(audits(pool, held.org).await.is_empty());
    assert!(reclaim_jobs(pool, held.org).await.is_empty());
    assert_no_drift(pool, held.org).await;
    db.finish().await;
}

/// The sum of the `count` fields of the events of `metric`.
fn counted(recorded: &[Recorded], metric: &str) -> u64 {
    recorded
        .iter()
        .filter(|event| event.field("metric").as_deref() == Some(metric))
        .map(|event| {
            event
                .field("count")
                .expect("a count")
                .parse::<u64>()
                .unwrap()
        })
        .sum()
}

#[tokio::test]
async fn both_metrics_carry_their_count() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let first = DriveFile::new(pool).await;
    first.many(pool, 1..=30, "40 days").await;
    first.current(pool, 31).await;
    let second = first.beside(pool).await;
    second.old(pool, 1, "40 days").await;
    second.current(pool, 2).await;
    let mut held = Vec::new();
    for _ in 0..3 {
        let file = first.beside(pool).await;
        file.old(pool, 1, "40 days").await;
        file.current(pool, 2).await;
        held.push(file.asset);
    }
    settle(pool, first.org).await;
    let events = Events::default();

    let guard = events.install();
    let ran = finished(thin_with(pool, &Hold::on(&held)).await);
    drop(guard);

    assert_eq!((ran.files, ran.deleted, ran.held), (2, 31, 3));
    let recorded = events.recorded();
    assert_eq!(counted(&recorded, "workspace_file_versions_thinned"), 31);
    assert_eq!(
        counted(&recorded, "workspace_file_versions_legal_hold_skips"),
        3
    );
    assert_no_drift(pool, first.org).await;
    db.finish().await;
}

#[tokio::test]
async fn no_log_line_names_a_file_or_a_person() {
    const NAMES: [&str; 3] = [
        "Quarterly salary review.xlsx",
        "salaries-final-v7.xlsx",
        "Priya Nandakumar",
    ];
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = DriveFile::new(pool).await;
    let held = file.beside(pool).await;
    let failing = file.beside(pool).await;
    for file in [file, held, failing] {
        file.old(pool, 1, "40 days").await;
        file.current(pool, 2).await;
    }
    for (sql, name) in [
        ("UPDATE workspace_assets SET title = $1", NAMES[0]),
        ("UPDATE blobs SET filename = $1", NAMES[1]),
        ("UPDATE workspace_file_versions SET filename = $1", NAMES[1]),
        ("UPDATE users SET display_name = $1", NAMES[2]),
    ] {
        sqlx::query(sql).bind(name).execute(pool).await.unwrap();
    }
    settle(pool, file.org).await;
    let events = Events::default();
    let mut hold = Hold::on(&[held.asset]);
    hold.fail_from(failing.asset, 2);

    let guard = events.install();
    let ran = finished(thin_with(pool, &hold).await);
    drop(guard);

    assert_eq!((ran.deleted, ran.held, ran.failed), (1, 1, 1));
    let recorded = events.recorded();
    assert_eq!(counted(&recorded, "workspace_file_versions_thinned"), 1);
    for event in &recorded {
        for (field, value) in &event.fields {
            for name in NAMES {
                assert!(
                    !value.contains(name),
                    "{} {field} names {name}: {value}",
                    event.level
                );
            }
        }
    }
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}
