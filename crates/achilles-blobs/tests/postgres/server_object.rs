//! PostgreSQL integration tests for server-written large objects (`verify_server_object`,
//! `insert_server_object_in_tx`, `register_server_object`, `delete_server_object`, and
//! `download_with_disposition`).

use std::str::FromStr;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

use super::*;

fn mp4_sample() -> Vec<u8> {
    let mut bytes = vec![0u8; 128];
    bytes[4..8].copy_from_slice(b"ftyp");
    bytes[8..12].copy_from_slice(b"isom");
    bytes
}

#[tokio::test]
async fn verify_and_register_server_object_streams_once_and_records_system_audit() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let mp4 = mp4_sample();
    let expected_sha: [u8; 32] = Sha256::digest(&mp4).into();
    let key = format!("egress/{org_id}/rec-1.mp4");
    f.store.put(&key, &mp4, "video/mp4", "rec-1.mp4");

    let verified = f
        .service
        .verify_server_object(&key, "Video/MP4", MAX_SERVER_OBJECT_BYTES)
        .await
        .unwrap();
    assert_eq!(verified.size_bytes, i64::try_from(mp4.len()).unwrap());
    assert_eq!(verified.sha256, expected_sha);
    assert_eq!(verified.content_type, "video/mp4");
    assert_eq!(verified.detected_type, "video/mp4");
    assert_eq!(f.store.s3_calls(), (0, 0, 1));

    let blob = f
        .service
        .register_server_object(org_id, &key, "  meeting.mp4  ", "video/mp4", 1024)
        .await
        .unwrap();
    assert_eq!(f.store.s3_calls(), (0, 0, 2));
    assert_eq!(blob.status, BlobStatus::Ready);
    assert_eq!(blob.filename, "meeting.mp4");
    assert_eq!(blob.content_type, "video/mp4");
    assert_eq!(blob.size_bytes, i64::try_from(mp4.len()).unwrap());
    assert_eq!(blob.sha256, hex::encode(expected_sha));
    assert!(blob.uploaded_at.is_some());

    let (uploaded_by, storage_key, detected_type): (Option<Uuid>, Option<String>, Option<String>) =
        sqlx::query_as("SELECT uploaded_by, storage_key, detected_type FROM blobs WHERE id = $1")
            .bind(blob.id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(uploaded_by, None);
    assert_eq!(storage_key.as_deref(), Some(key.as_str()));
    assert_eq!(detected_type.as_deref(), Some("video/mp4"));

    let (actor_type, audit_org): (String, Option<Uuid>) = sqlx::query_as(
        "SELECT actor_type, org_id FROM audit_logs \
         WHERE object_id = $1 AND action = 'blob.uploaded'",
    )
    .bind(blob.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(actor_type, "system");
    assert_eq!(audit_org, Some(org_id));

    let tuple_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM permission_tuples WHERE object_type = 'blob' AND object_id = $1",
    )
    .bind(blob.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(tuple_count, 0);

    f.finish().await;
}

#[tokio::test]
async fn server_object_enforces_4gib_boundary_nonempty_sniff_missing_and_duplicate_key() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let mp4 = mp4_sample();

    // 4 GiB exact boundary is accepted, 4 GiB + 1 is TooLarge.
    let key_exact = format!("egress/{org_id}/exact-4g.mp4");
    f.store.put(&key_exact, &mp4, "video/mp4", "exact-4g.mp4");
    f.store
        .set_simulated_length(&key_exact, MAX_SERVER_OBJECT_BYTES);
    let exact = f
        .service
        .register_server_object(
            org_id,
            &key_exact,
            "exact-4g.mp4",
            "video/mp4",
            MAX_SERVER_OBJECT_BYTES,
        )
        .await
        .unwrap();
    assert_eq!(
        exact.size_bytes,
        i64::try_from(MAX_SERVER_OBJECT_BYTES).unwrap()
    );

    let key_over = format!("egress/{org_id}/over-4g.mp4");
    f.store.put(&key_over, &mp4, "video/mp4", "over-4g.mp4");
    f.store
        .set_simulated_length(&key_over, MAX_SERVER_OBJECT_BYTES + 1);
    let over_err = f
        .service
        .register_server_object(
            org_id,
            &key_over,
            "over-4g.mp4",
            "video/mp4",
            MAX_SERVER_OBJECT_BYTES,
        )
        .await
        .unwrap_err();
    assert!(matches!(over_err, BlobError::TooLarge), "{over_err:?}");

    // 0-byte object is Invalid(/sizeBytes).
    let key_empty = format!("egress/{org_id}/empty.mp4");
    f.store.put(&key_empty, b"", "video/mp4", "empty.mp4");
    let empty_err = f
        .service
        .register_server_object(org_id, &key_empty, "empty.mp4", "video/mp4", 1024)
        .await
        .unwrap_err();
    assert!(
        matches!(&empty_err, BlobError::Invalid(fs) if fs.iter().any(|e| e.field == "/sizeBytes")),
        "{empty_err:?}"
    );

    // Sniff mismatches (PNG, PDF, plain text) are refused with Invalid(/contentType) and zero rows.
    for (name, bytes) in [
        ("not-mp4.png", b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".as_slice()),
        ("not-mp4.pdf", b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n".as_slice()),
        ("not-mp4.txt", b"plain text bytes not a video".as_slice()),
    ] {
        let key = format!("egress/{org_id}/{name}");
        f.store.put(&key, bytes, "video/mp4", name);
        let err = f
            .service
            .register_server_object(org_id, &key, name, "video/mp4", 1024)
            .await
            .unwrap_err();
        assert!(
            matches!(&err, BlobError::Invalid(fs) if fs.iter().any(|e| e.field == "/contentType")),
            "{name}: {err:?}"
        );
    }

    // Missing object -> NotFound (never Upstream).
    let missing_err = f
        .service
        .register_server_object(
            org_id,
            &format!("egress/{org_id}/absent.mp4"),
            "absent.mp4",
            "video/mp4",
            1024,
        )
        .await
        .unwrap_err();
    assert!(
        matches!(missing_err, BlobError::NotFound),
        "{missing_err:?}"
    );

    // Duplicate storage_key -> Conflict.
    let dup_err = f
        .service
        .register_server_object(
            org_id,
            &key_exact,
            "duplicate.mp4",
            "video/mp4",
            MAX_SERVER_OBJECT_BYTES,
        )
        .await
        .unwrap_err();
    assert!(matches!(dup_err, BlobError::Conflict), "{dup_err:?}");

    // Only the one successful exact-4g row exists in blobs.
    let row_count: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE org_id = $1")
        .bind(org_id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(row_count, 1);

    // insert_server_object_in_tx also rejects size_bytes > MAX_SERVER_OBJECT_BYTES as TooLarge.
    let mut tx = f.db.pool.begin().await.unwrap();
    let tx_over = f
        .service
        .insert_server_object_in_tx(
            &mut tx,
            NewServerObject {
                org_id,
                storage_key: "egress/tx-over.mp4",
                filename: "tx-over.mp4",
                content_type: "video/mp4",
                detected_type: "video/mp4",
                size_bytes: i64::try_from(MAX_SERVER_OBJECT_BYTES).unwrap() + 1,
                sha256: [0u8; 32],
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(tx_over, BlobError::TooLarge), "{tx_over:?}");
    tx.rollback().await.unwrap();

    f.finish().await;
}

#[tokio::test]
async fn server_object_has_no_tuples_and_refuses_general_blob_methods_for_all_roles() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let owner_id = f.create_user(org_id, "owner").await;
    let admin_id = f.create_user(org_id, "admin").await;
    let member_id = f.create_user(org_id, "member").await;
    let guest_id = f.create_user(org_id, "guest").await;

    let key = format!("egress/{org_id}/private.mp4");
    f.store.put(&key, &mp4_sample(), "video/mp4", "private.mp4");
    let blob = f
        .service
        .register_server_object(org_id, &key, "private.mp4", "video/mp4", 1024)
        .await
        .unwrap();

    let tuple_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM permission_tuples WHERE object_id = $1")
            .bind(blob.id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(tuple_count, 0);

    for (uid, is_guest) in [
        (owner_id, false),
        (admin_id, false),
        (member_id, false),
        (guest_id, true),
    ] {
        let who = caller(org_id, uid, is_guest);
        assert!(matches!(
            f.service.get(&who, blob.id).await,
            Err(BlobError::Denied)
        ));
        assert!(matches!(
            f.service.download(&who, blob.id).await,
            Err(BlobError::Denied)
        ));
        assert!(matches!(
            f.service.complete(&who, blob.id).await,
            Err(BlobError::Denied)
        ));
        assert!(matches!(
            f.service.cancel_pending(&who, blob.id).await,
            Err(BlobError::Denied)
        ));
        assert!(matches!(
            f.service.get_owned(&who, blob.id).await,
            Err(BlobError::NotFound)
        ));
    }

    f.finish().await;
}

#[tokio::test]
async fn download_with_disposition_presigns_inline_and_attachment_and_checks_state() {
    let f = Fixture::new().await;
    let org_a = f.create_org("OrgA").await;
    let org_b = f.create_org("OrgB").await;
    let user_a = f.create_user(org_a, "member").await;
    let user_b = f.create_user(org_b, "member").await;
    let c_a = caller(org_a, user_a, false);
    let c_b = caller(org_b, user_b, false);

    let tricky = "Q4 \"Board\" résumé (1).mp4";
    let key = format!("egress/{org_a}/rec.mp4");
    f.store.put(&key, &mp4_sample(), "video/mp4", tricky);
    let ready = f
        .service
        .register_server_object(org_a, &key, tricky, "video/mp4", 1024)
        .await
        .unwrap();

    let inline = f
        .service
        .download_with_disposition(&c_b, org_a, ready.id, ContentDisposition::Inline)
        .await
        .unwrap();
    let (_, inline_q) = parse_query_params(&inline.download.url);
    assert_eq!(
        inline_q.get("response-content-type").map(String::as_str),
        Some("video/mp4")
    );
    assert_eq!(
        inline_q
            .get("response-content-disposition")
            .map(String::as_str),
        Some(
            "inline; filename=\"Q4 _Board_ r_sum_ _1_.mp4\"; filename*=UTF-8''Q4%20%22Board%22%20r%C3%A9sum%C3%A9%20%281%29.mp4"
        )
    );

    let attachment = f
        .service
        .download_with_disposition(&c_a, org_a, ready.id, ContentDisposition::Attachment)
        .await
        .unwrap();
    let (_, att_q) = parse_query_params(&attachment.download.url);
    assert_eq!(
        att_q.get("response-content-type").map(String::as_str),
        Some("video/mp4")
    );
    assert_eq!(
        att_q
            .get("response-content-disposition")
            .map(String::as_str),
        Some(
            "attachment; filename=\"Q4 _Board_ r_sum_ _1_.mp4\"; filename*=UTF-8''Q4%20%22Board%22%20r%C3%A9sum%C3%A9%20%281%29.mp4"
        )
    );

    let audit_orgs: Vec<Uuid> = sqlx::query_scalar(
        "SELECT org_id FROM audit_logs \
         WHERE object_id = $1 AND action = 'blob.download_issued' \
         ORDER BY created_at ASC",
    )
    .bind(ready.id)
    .fetch_all(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(audit_orgs, vec![org_b, org_a]);

    // Pending blob returns Conflict; missing or cross-org blob returns NotFound.
    let pending = f
        .service
        .create(&c_a, new_blob("pending.mp4", "video/mp4", &mp4_sample()))
        .await
        .unwrap();
    assert!(matches!(
        f.service
            .download_with_disposition(&c_a, org_a, pending.blob.id, ContentDisposition::Inline)
            .await,
        Err(BlobError::Conflict)
    ));
    assert!(matches!(
        f.service
            .download_with_disposition(&c_a, org_b, ready.id, ContentDisposition::Inline)
            .await,
        Err(BlobError::NotFound)
    ));
    assert!(matches!(
        f.service
            .download_with_disposition(&c_a, org_a, Uuid::nil(), ContentDisposition::Inline)
            .await,
        Err(BlobError::NotFound)
    ));

    f.finish().await;
}

#[tokio::test]
async fn streaming_verify_and_register_hold_zero_db_connections_or_transactions() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let key1 = format!("egress/{org_id}/stream-1.mp4");
    let key2 = format!("egress/{org_id}/stream-2.mp4");
    let mp4 = mp4_sample();
    f.store.put(&key1, &mp4, "video/mp4", "stream-1.mp4");
    f.store.put(&key2, &mp4, "video/mp4", "stream-2.mp4");

    let url = std::env::var("TEST_DATABASE_URL").unwrap();
    let opts = PgConnectOptions::from_str(&url)
        .unwrap()
        .database(f.db.db_name());

    // 1. Hold the sole connection of a max_connections(1) pool in an open transaction while
    //    verify_server_object runs to completion.
    let single_pool = PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(2))
        .connect_with(opts.clone())
        .await
        .unwrap();
    let single_svc = BlobService::new(
        single_pool.clone(),
        f.perm.clone(),
        f.store.clone(),
        S3Config {
            endpoint: "http://s3.internal:8333".to_owned(),
            public_endpoint: "https://blobs.example.test".to_owned(),
            bucket: "achilles-test".to_owned(),
            region: "us-east-1".to_owned(),
            access_key_id: "test-key".to_owned(),
            secret_access_key: "test-secret".to_owned(),
            timeout: Duration::from_secs(30),
            upload_ttl: Duration::from_secs(900),
            download_ttl: Duration::from_secs(300),
            max_size_bytes: 26_214_400,
        },
    );
    let mut held_tx = single_pool.begin().await.unwrap();
    let _: i32 = sqlx::query_scalar("SELECT 1")
        .fetch_one(&mut *held_tx)
        .await
        .unwrap();
    let verified = tokio::time::timeout(
        Duration::from_secs(2),
        single_svc.verify_server_object(&key1, "video/mp4", 1024),
    )
    .await
    .expect("verify_server_object must not wait for a DB connection")
    .unwrap();
    assert_eq!(verified.content_type, "video/mp4");
    held_tx.rollback().await.unwrap();

    // 2. Pause register_server_object mid-stream at a barrier and assert zero connections/txns
    //    are held while streaming.
    let reg_pool = PgPoolOptions::new()
        .max_connections(2)
        .acquire_timeout(Duration::from_secs(2))
        .connect_with(opts)
        .await
        .unwrap();
    let reg_svc = Arc::new(BlobService::new(
        reg_pool.clone(),
        f.perm.clone(),
        f.store.clone(),
        S3Config {
            endpoint: "http://s3.internal:8333".to_owned(),
            public_endpoint: "https://blobs.example.test".to_owned(),
            bucket: "achilles-test".to_owned(),
            region: "us-east-1".to_owned(),
            access_key_id: "test-key".to_owned(),
            secret_access_key: "test-secret".to_owned(),
            timeout: Duration::from_secs(30),
            upload_ttl: Duration::from_secs(900),
            download_ttl: Duration::from_secs(300),
            max_size_bytes: 26_214_400,
        },
    ));

    let (entered, release) = f.store.arm_read_pause();
    let reg_svc_bg = Arc::clone(&reg_svc);
    let key2_bg = key2.clone();
    let reg_handle = tokio::spawn(async move {
        reg_svc_bg
            .register_server_object(org_id, &key2_bg, "stream-2.mp4", "video/mp4", 1024)
            .await
    });

    entered.notified().await;

    assert_eq!(
        reg_pool.num_idle(),
        usize::try_from(reg_pool.size()).unwrap(),
        "register_server_object must hold zero connections from its pool while streaming"
    );
    let non_idle: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_stat_activity \
         WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'",
    )
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(non_idle, 0);

    // A separate max_connections(1) acquire on single_pool succeeds while streaming is paused.
    let conn = tokio::time::timeout(Duration::from_secs(2), single_pool.acquire())
        .await
        .expect("single_pool acquire must succeed while streaming is paused")
        .unwrap();
    drop(conn);

    release.notify_one();
    let committed = reg_handle.await.unwrap().unwrap();
    assert_eq!(committed.status, BlobStatus::Ready);

    single_pool.close().await;
    reg_pool.close().await;
    f.finish().await;
}

#[tokio::test]
async fn delete_server_object_treats_missing_as_ok_and_preserves_existing_limits() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    // Deleting a non-existent object succeeds when store returns StoreError::Missing.
    f.store.state.lock().unwrap().fail_delete = Some(StoreError::Missing);
    f.service
        .delete_server_object(&format!("egress/{org_id}/gone.mp4"))
        .await
        .unwrap();
    f.store.state.lock().unwrap().fail_delete = None;

    // Normal create limit (26_214_400) remains enforced independently of 4 GiB server objects.
    let over_normal = NewBlob {
        filename: "big.mp4".to_owned(),
        content_type: "video/mp4".to_owned(),
        size_bytes: 26_214_401,
        sha256: "a".repeat(64),
    };
    assert!(matches!(
        f.service.create(&me, over_normal).await,
        Err(BlobError::TooLarge)
    ));

    f.finish().await;
}

#[tokio::test]
async fn server_object_maps_store_timeouts_and_honors_total_budget() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let key = format!("egress/{org_id}/slow.mp4");
    f.store.put(&key, &mp4_sample(), "video/mp4", "slow.mp4");

    // 1. StoreError::Timeout maps to BlobError::Timeout on verify and delete.
    f.store.state.lock().unwrap().fail_read = Some(StoreError::Timeout);
    assert!(matches!(
        f.service
            .verify_server_object(&key, "video/mp4", 1024)
            .await,
        Err(BlobError::Timeout)
    ));
    f.store.state.lock().unwrap().fail_read = None;

    f.store.state.lock().unwrap().fail_delete = Some(StoreError::Timeout);
    assert!(matches!(
        f.service.delete_server_object(&key).await,
        Err(BlobError::Timeout)
    ));
    f.store.state.lock().unwrap().fail_delete = None;

    // 2. Total streaming budget via with_server_object_timeout fires BlobError::Timeout.
    let short_svc = BlobService::new(
        f.db.pool.clone(),
        f.perm.clone(),
        f.store.clone(),
        S3Config {
            endpoint: "http://s3.internal:8333".to_owned(),
            public_endpoint: "https://blobs.example.test".to_owned(),
            bucket: "achilles-test".to_owned(),
            region: "us-east-1".to_owned(),
            access_key_id: "test-key".to_owned(),
            secret_access_key: "test-secret".to_owned(),
            timeout: Duration::from_secs(30),
            upload_ttl: Duration::from_secs(900),
            download_ttl: Duration::from_secs(300),
            max_size_bytes: 26_214_400,
        },
    )
    .with_server_object_timeout(Duration::from_millis(40));

    let (_entered, release) = f.store.arm_read_pause();
    let err = short_svc
        .verify_server_object(&key, "video/mp4", 1024)
        .await
        .unwrap_err();
    assert!(matches!(err, BlobError::Timeout), "{err:?}");
    release.notify_one();

    f.finish().await;
}
