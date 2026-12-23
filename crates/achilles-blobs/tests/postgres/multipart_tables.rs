//! `blob_multipart_uploads` and `blob_multipart_parts`: what the CHECKs refuse, what the delete
//! trigger queues, and what the orphan drain reads before it deletes.

use achilles_blobs::{BlobCleanupConfig, OrphanDrainReport, drain_orphan_keys};
use sqlx::AssertSqlSafe;

use super::orphan_keys::{deps, enqueue, queued_keys};
use super::unready::{Unready, unready_blob};
use super::unready_blobs::upload_in;
use super::*;

const STATES: [&str; 6] = [
    "open",
    "completing",
    "verifying",
    "ready",
    "failed",
    "aborted",
];
const RUNNING: [&str; 3] = ["open", "completing", "verifying"];

async fn org_with_member(f: &Fixture) -> (Uuid, Uuid) {
    let org = f.create_org("Multipart Org").await;
    let user = f.create_user(org, "member").await;
    (org, user)
}

/// The known upload id and the seconds from now until the key's next try.
async fn queued(f: &Fixture, key: &str) -> (Option<String>, f64) {
    sqlx::query_as(
        "SELECT upload_id, extract(epoch FROM next_attempt_at - now())::float8 \
         FROM blob_orphan_keys WHERE storage_key = $1",
    )
    .bind(key)
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

fn assert_in(seconds: f64, minutes: f64) {
    let expected = minutes * 60.0;
    assert!(
        seconds > expected - 30.0 && seconds <= expected,
        "next try in {seconds}s, expected about {expected}s"
    );
}

async fn run(f: &Fixture, sql: &str, id: Uuid) -> Result<(), sqlx::Error> {
    sqlx::query(AssertSqlSafe(sql))
        .bind(id)
        .execute(&f.db.pool)
        .await
        .map(|_| ())
}

#[tokio::test]
async fn the_new_checks_refuse_what_they_should() {
    let f = Fixture::new().await;
    let (org, user) = org_with_member(&f).await;
    let single = unready_blob(&f.db.pool, org, user, Unready::SinglePending).await;
    let multipart = unready_blob(&f.db.pool, org, user, Unready::Pending).await;

    let set = "UPDATE blobs SET";
    let upload = "UPDATE blob_multipart_uploads SET";
    let part = "INSERT INTO blob_multipart_parts (org_id, blob_id, part_number, etag, size_bytes) \
                SELECT org_id, blob_id, 1,";
    let from = "FROM blob_multipart_uploads WHERE blob_id = $1";
    let numbered = |number: i32, size: i32| {
        format!(
            "INSERT INTO blob_multipart_parts (org_id, blob_id, part_number, etag, size_bytes) \
             SELECT org_id, blob_id, {number}, 'aa', {size} {from}"
        )
    };
    let refused = [
        (
            single,
            format!("{set} status = 'verifying' WHERE id = $1"),
            "ck_blobs_multipart_status",
        ),
        (
            single,
            format!("{set} status = 'failed' WHERE id = $1"),
            "ck_blobs_multipart_status",
        ),
        (
            multipart,
            format!("{set} status = 'aborted' WHERE id = $1"),
            "ck_blobs_status",
        ),
        (
            single,
            format!("{set} upload_kind = 'chunked' WHERE id = $1"),
            "ck_blobs_upload_kind",
        ),
        (
            single,
            format!("{set} sha256 = NULL WHERE id = $1"),
            "ck_blobs_sha256_present",
        ),
        (
            multipart,
            format!(
                "{set} status = 'ready', storage_key = 'blobs/x', uploaded_at = now() \
                 WHERE id = $1"
            ),
            "ck_blobs_sha256_present",
        ),
        (
            multipart,
            format!("{upload} state = 'done' WHERE blob_id = $1"),
            "ck_blob_multipart_uploads_state",
        ),
        (
            multipart,
            format!("{upload} state = 'completing' WHERE blob_id = $1"),
            "ck_blob_multipart_uploads_next_verify_at",
        ),
        (
            multipart,
            format!("{upload} state = 'verifying' WHERE blob_id = $1"),
            "ck_blob_multipart_uploads_next_verify_at",
        ),
        (
            multipart,
            format!("{upload} expected_parts = 0 WHERE blob_id = $1"),
            "ck_blob_multipart_uploads_expected_parts",
        ),
        (
            multipart,
            format!("{upload} expected_parts = 10001 WHERE blob_id = $1"),
            "ck_blob_multipart_uploads_expected_parts",
        ),
        (
            multipart,
            format!("{upload} upload_id = '' WHERE blob_id = $1"),
            "ck_blob_multipart_uploads_upload_id",
        ),
        (
            multipart,
            format!("{upload} upload_id = repeat('é', 1025) WHERE blob_id = $1"),
            "ck_blob_multipart_uploads_upload_id",
        ),
        (
            multipart,
            format!("{upload} part_size_bytes = 0 WHERE blob_id = $1"),
            "ck_blob_multipart_uploads_part_size_bytes",
        ),
        (
            single,
            "INSERT INTO blob_multipart_uploads (org_id, blob_id, storage_key, upload_id, \
             part_size_bytes, expected_parts, state, expires_at) \
             SELECT org_id, id, 'blobs/y', 'upload-2', 1, 1, 'open', now() FROM blobs \
             WHERE id = $1"
                .to_owned(),
            "ck_blob_multipart_uploads_kind",
        ),
        (
            multipart,
            numbered(0, 1),
            "ck_blob_multipart_parts_part_number",
        ),
        (
            multipart,
            numbered(10_001, 1),
            "ck_blob_multipart_parts_part_number",
        ),
        (
            multipart,
            numbered(1, 0),
            "ck_blob_multipart_parts_size_bytes",
        ),
        (
            multipart,
            format!("{part} 'abc def', 1 {from}"),
            "ck_blob_multipart_parts_etag",
        ),
        (
            multipart,
            format!("{part} repeat('a', 129), 1 {from}"),
            "ck_blob_multipart_parts_etag",
        ),
    ];
    for (id, sql, constraint) in refused {
        let error = run(&f, &sql, id).await.expect_err(&sql);
        assert!(error.to_string().contains(constraint), "{sql}: {error}");
    }

    let parts = "SELECT count(*) FROM blob_multipart_parts";
    run(&f, &format!("{part} '\"0aF9-2\"', 1 {from}"), multipart)
        .await
        .unwrap();
    run(
        &f,
        "DELETE FROM blob_multipart_uploads WHERE blob_id = $1",
        multipart,
    )
    .await
    .unwrap();
    let left: i64 = sqlx::query_scalar(parts)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(left, 0, "a part goes with its upload");
    f.finish().await;
}

#[tokio::test]
async fn deleting_an_organization_queues_unfinished_uploads() {
    let f = Fixture::new().await;
    let (org, user) = org_with_member(&f).await;
    let mut keys = Vec::new();
    for state in STATES {
        keys.push(upload_in(&f, org, user, state).await.1);
    }
    // upload_in empties the queue, so nothing but the delete fills it.
    assert!(queued_keys(&f.db.pool).await.is_empty());

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(org)
        .execute(&f.db.pool)
        .await
        .unwrap();

    let mut running = keys[..3].to_vec();
    running.sort();
    assert_eq!(queued_keys(&f.db.pool).await, running);
    for (state, key) in STATES.iter().zip(&keys).take(3) {
        let (upload_id, seconds) = queued(&f, key).await;
        assert_eq!(upload_id.as_deref(), Some("upload-1"));
        assert_in(seconds, if *state == "open" { 16.0 } else { 60.0 });
    }
    f.finish().await;
}

#[tokio::test]
async fn deleting_a_failed_row_queues_nothing() {
    let f = Fixture::new().await;
    let (org, user) = org_with_member(&f).await;
    for state in ["failed", "aborted", "ready"] {
        // By itself, as the clean-up of old rows does, and by the cascade from its blob.
        let (id, _) = upload_in(&f, org, user, state).await;
        run(
            &f,
            "DELETE FROM blob_multipart_uploads WHERE blob_id = $1",
            id,
        )
        .await
        .unwrap();
        assert!(queued_keys(&f.db.pool).await.is_empty(), "{state}");
        let (id, _) = upload_in(&f, org, user, state).await;
        run(&f, "DELETE FROM blobs WHERE id = $1", id)
            .await
            .unwrap();
        assert!(queued_keys(&f.db.pool).await.is_empty(), "{state}");
    }
    f.finish().await;
}

#[tokio::test]
async fn the_trigger_keeps_the_later_time() {
    let f = Fixture::new().await;
    let (org, user) = org_with_member(&f).await;

    // A later time already queued stays, and the upload id is filled in.
    let (id, key) = upload_in(&f, org, user, "open").await;
    enqueue(&f.db.pool, &key, None, Duration::from_secs(7200)).await;
    run(&f, "DELETE FROM blobs WHERE id = $1", id)
        .await
        .unwrap();
    let (upload_id, seconds) = queued(&f, &key).await;
    assert_eq!(upload_id.as_deref(), Some("upload-1"));
    assert_in(seconds, 120.0);

    // An earlier time moves to the trigger's.
    let (id, key) = upload_in(&f, org, user, "verifying").await;
    enqueue(&f.db.pool, &key, Some("older"), Duration::ZERO).await;
    run(&f, "DELETE FROM blobs WHERE id = $1", id)
        .await
        .unwrap();
    let (upload_id, seconds) = queued(&f, &key).await;
    assert_eq!(upload_id.as_deref(), Some("upload-1"));
    assert_in(seconds, 60.0);
    f.finish().await;
}

#[tokio::test]
async fn the_drain_keeps_the_key_of_a_running_upload() {
    let f = Fixture::new().await;
    let (org, user) = org_with_member(&f).await;
    let mut keys = Vec::new();
    for state in ["open", "completing", "verifying", "failed", "aborted"] {
        keys.push(upload_in(&f, org, user, state).await.1);
    }
    for key in &keys {
        f.store.put(key, b"parts", "image/png", "photo.png");
        enqueue(&f.db.pool, key, None, Duration::ZERO).await;
    }

    let report = drain_orphan_keys(&deps(&f, f.store.clone()), BlobCleanupConfig::DEFAULT)
        .await
        .unwrap();

    assert_eq!(
        report,
        OrphanDrainReport {
            claimed: 5,
            dropped_named: RUNNING.len(),
            deleted: 2,
            ..Default::default()
        }
    );
    let mut running = keys[..3].to_vec();
    running.sort();
    assert_eq!(f.store.keys(), running);
    assert!(queued_keys(&f.db.pool).await.is_empty());
    f.finish().await;
}

/// An upload turns `ready` while the drain is between its claim and its answer. With one read per
/// table, the read of `blobs` comes too early to see the key and the read of the uploads too late.
#[tokio::test]
async fn the_live_row_check_reads_both_tables_in_one_statement() {
    let f = Fixture::new().await;
    let (org, user) = org_with_member(&f).await;
    let (id, key) = upload_in(&f, org, user, "verifying").await;
    f.store.put(&key, b"joined", "image/png", "photo.png");
    enqueue(&f.db.pool, &key, None, Duration::ZERO).await;

    let mut ready = f.db.pool.begin().await.unwrap();
    for sql in [
        "LOCK TABLE blob_multipart_uploads IN ACCESS EXCLUSIVE MODE",
        "UPDATE blob_multipart_uploads SET state = 'ready'",
    ] {
        sqlx::query(sql).execute(&mut *ready).await.unwrap();
    }
    sqlx::query(
        "UPDATE blobs SET status = 'ready', sha256 = $2, storage_key = $3, uploaded_at = now() \
         WHERE id = $1",
    )
    .bind(id)
    .bind(vec![7_u8; 32])
    .bind(&key)
    .execute(&mut *ready)
    .await
    .unwrap();

    let drain_deps = deps(&f, f.store.clone());
    let drain =
        tokio::spawn(
            async move { drain_orphan_keys(&drain_deps, BlobCleanupConfig::DEFAULT).await },
        );
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid \
             WHERE NOT l.granted AND a.datname = current_database())",
        )
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
        if waiting {
            break;
        }
        assert!(!drain.is_finished(), "the drain did not reach the uploads");
        assert!(Instant::now() < deadline, "the drain did not wait");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    ready.commit().await.unwrap();

    let report = drain.await.unwrap().unwrap();
    assert_eq!((report.dropped_named, report.deleted), (1, 0));
    assert_eq!(f.store.keys(), [key]);
    assert!(f.store.deletes().is_empty());
    f.finish().await;
}
