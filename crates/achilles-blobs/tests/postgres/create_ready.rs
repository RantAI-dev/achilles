//! `create_ready`, the trusted write seed-dev uses: an existing ready blob is returned, a blob in
//! another state is a conflict, a row that appears mid-write wins, and a declared type the bytes
//! do not announce is refused before anything is stored.

use super::*;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01";

async fn audit_count(f: &Fixture, id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE object_id = $1 AND action = 'blob.uploaded'",
    )
    .bind(id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

async fn blob_rows(f: &Fixture, id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1")
        .bind(id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn an_existing_ready_blob_is_returned_without_a_second_write() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let id = Uuid::now_v7();

    let first = f
        .service
        .create_ready(
            &me,
            id,
            "first.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await
        .unwrap();
    let keys = f.store.keys();
    assert_eq!(keys.len(), 1);

    let again = f
        .service
        .create_ready(
            &me,
            id,
            "second.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await
        .unwrap();
    assert_eq!(again.id, first.id);
    assert_eq!(
        again.filename, "first.png",
        "the stored row is returned, not the new name"
    );
    assert_eq!(again.status, BlobStatus::Ready);
    assert_eq!(f.store.keys(), keys, "no new object is written");
    assert_eq!(
        audit_count(&f, id).await,
        1,
        "one upload audit row, from the first write"
    );
    f.finish().await;
}

#[tokio::test]
async fn a_pending_blob_with_the_same_id_is_a_conflict() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let pending = f
        .service
        .create(&me, new_blob("pending.png", "image/png", PNG))
        .await
        .unwrap();

    let result = f
        .service
        .create_ready(
            &me,
            pending.blob.id,
            "pending.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await;
    assert!(matches!(result, Err(BlobError::Conflict)), "{result:?}");
    assert!(
        f.store.keys().is_empty(),
        "nothing is written for a conflict"
    );
    assert_eq!(audit_count(&f, pending.blob.id).await, 0);
    f.finish().await;
}

#[tokio::test]
async fn a_row_that_appears_during_the_write_wins_and_the_copy_is_deleted() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let id = Uuid::now_v7();
    f.store.arm_put_race(RaceRow {
        pool: f.db.pool.clone(),
        org_id,
        id,
        user_id,
        filename: "raced.png",
        bytes: PNG,
    });

    let blob = f
        .service
        .create_ready(
            &me,
            id,
            "mine.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await
        .unwrap();
    assert_eq!(
        blob.filename, "raced.png",
        "the row that won the race is returned"
    );
    assert_eq!(f.store.deletes().len(), 1, "this write's copy is removed");
    assert_eq!(
        audit_count(&f, id).await,
        0,
        "the losing write writes no audit row"
    );
    assert_eq!(blob_rows(&f, id).await, 1);
    f.finish().await;
}

#[tokio::test]
async fn a_declared_type_the_bytes_do_not_announce_is_refused_before_any_write() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let id = Uuid::now_v7();
    let pdf = b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";

    let result = f
        .service
        .create_ready(
            &me,
            id,
            "fake.png",
            "image/png",
            bytes::Bytes::from_static(pdf),
        )
        .await;
    assert!(
        matches!(&result, Err(BlobError::Invalid(errors)) if errors[0].field == "/contentType"),
        "{result:?}"
    );
    assert!(f.store.keys().is_empty(), "no object is stored");
    assert_eq!(blob_rows(&f, id).await, 0, "no row is written");
    assert_eq!(audit_count(&f, id).await, 0);
    f.finish().await;
}

#[tokio::test]
async fn a_nil_id_is_refused_before_any_object_is_written() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let result = f
        .service
        .create_ready(
            &me,
            Uuid::nil(),
            "first.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await;
    assert!(matches!(&result, Err(BlobError::Internal(_))), "{result:?}");
    assert!(
        f.store.keys().is_empty(),
        "a refused id leaves no object behind: {:?}",
        f.store.keys()
    );
    // The check runs before any upload, so nothing is uploaded and then deleted.
    assert!(
        f.store.deletes().is_empty(),
        "nothing is uploaded and then deleted: {:?}",
        f.store.deletes()
    );
    assert_eq!(blob_rows(&f, Uuid::nil()).await, 0, "no row is written");
    f.finish().await;
}
