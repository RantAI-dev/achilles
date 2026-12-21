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
    // One locked HEAD re-check inside insert_server_object_in_tx on top of the streamed GET.
    assert_eq!(f.store.s3_calls(), (1, 0, 2));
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
async fn insert_verified_object_in_tx_inserts_without_head_and_conflicts_on_duplicate() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let mp4 = mp4_sample();
    let expected_sha: [u8; 32] = Sha256::digest(&mp4).into();
    let key = format!("egress/{org_id}/verified-no-head.mp4");
    f.store.put(&key, &mp4, "video/mp4", "verified-no-head.mp4");
    // A HEAD would report the wrong size and conflict; the verified insert must not HEAD at all.
    f.store.set_simulated_length(&key, 9999);

    let mut tx = f.db.pool.begin().await.unwrap();
    let blob = f
        .service
        .insert_verified_object_in_tx(
            &mut tx,
            NewServerObject {
                org_id,
                storage_key: &key,
                filename: "verified-no-head.mp4",
                content_type: "video/mp4",
                detected_type: "video/mp4",
                size_bytes: i64::try_from(mp4.len()).unwrap(),
                sha256: expected_sha,
            },
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(f.store.s3_calls(), (0, 0, 0));
    assert_eq!(blob.status, BlobStatus::Ready);
    assert_eq!(blob.size_bytes, i64::try_from(mp4.len()).unwrap());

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

    let mut tx2 = f.db.pool.begin().await.unwrap();
    let dup_err = f
        .service
        .insert_verified_object_in_tx(
            &mut tx2,
            NewServerObject {
                org_id,
                storage_key: &key,
                filename: "verified-no-head.mp4",
                content_type: "video/mp4",
                detected_type: "video/mp4",
                size_bytes: i64::try_from(mp4.len()).unwrap(),
                sha256: expected_sha,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(dup_err, BlobError::Conflict), "{dup_err:?}");
    let _ = tx2.rollback().await;
    assert_eq!(f.store.s3_calls(), (0, 0, 0));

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
    let key_changed = format!("egress/{org_id}/size-changed.mp4");
    f.store.put(&key_changed, &mp4, "video/mp4", "changed.mp4");
    let tx_changed = f
        .service
        .insert_server_object_in_tx(
            &mut tx,
            NewServerObject {
                org_id,
                storage_key: &key_changed,
                filename: "changed.mp4",
                content_type: "video/mp4",
                detected_type: "video/mp4",
                size_bytes: i64::try_from(mp4.len()).unwrap() + 1,
                sha256: [0u8; 32],
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(tx_changed, BlobError::Conflict), "{tx_changed:?}");
    assert_eq!(
        sqlx::query_scalar::<_, i32>("SELECT 1")
            .fetch_one(&mut *tx)
            .await
            .unwrap(),
        1
    );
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
            f.service.cancel(&who, blob.id).await,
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
    // Non-client backends (autovacuum workers) are not connections the service can hold.
    type NonIdleRow = (i32, String, Option<String>, String, Option<String>);
    let non_idle: Vec<NonIdleRow> = sqlx::query_as(
        "SELECT pid, backend_type, state, application_name, query FROM pg_stat_activity \
             WHERE datname = current_database() AND pid <> pg_backend_pid() \
             AND state <> 'idle' AND backend_type = 'client backend'",
    )
    .fetch_all(&f.db.pool)
    .await
    .unwrap();
    assert!(
        non_idle.is_empty(),
        "non-idle client backends: {non_idle:?}"
    );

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

    // 3. Per-frame idle timeout via with_server_object_frame_idle_timeout fires before total budget.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ep = format!("http://{}", listener.local_addr().unwrap());
    let srv = tokio::spawn(async move {
        if let Ok((mut s, _)) = listener.accept().await {
            let _ = s.read(&mut [0u8; 1024]).await;
            let _ = s
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 128\r\n\r\n\x00\x00\x00\x18ftypisom",
                )
                .await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    });
    let cfg = S3Config {
        endpoint: ep.clone(),
        public_endpoint: ep,
        bucket: "achilles-test".to_owned(),
        region: "us-east-1".to_owned(),
        access_key_id: "k".to_owned(),
        secret_access_key: "s".to_owned(),
        timeout: Duration::from_secs(30),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    };
    let idle_svc = BlobService::new(
        f.db.pool.clone(),
        f.perm.clone(),
        Arc::new(S3ObjectStore::new(&cfg).unwrap()),
        cfg,
    )
    .with_server_object_timeout(Duration::from_secs(10))
    .with_server_object_frame_idle_timeout(Duration::from_millis(80));
    assert!(matches!(
        idle_svc.verify_server_object(&key, "video/mp4", 1024).await,
        Err(BlobError::Timeout)
    ));
    srv.abort();

    f.finish().await;
}

fn response_header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

fn decode_chunked_body(body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut rest = body;
    loop {
        let line_end = rest
            .windows(2)
            .position(|w| w == b"\r\n")
            .expect("chunk size line");
        let size_str = std::str::from_utf8(&rest[..line_end]).expect("chunk size is ASCII");
        let size = usize::from_str_radix(size_str.trim(), 16).expect("chunk size parses");
        rest = &rest[line_end + 2..];
        if size == 0 {
            break;
        }
        out.extend_from_slice(&rest[..size]);
        rest = &rest[size + 2..];
    }
    out
}

fn parse_http_response(raw: &[u8]) -> (u16, Vec<(String, String)>, Vec<u8>) {
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("HTTP response headers");
    let head = std::str::from_utf8(&raw[..header_end]).expect("HTTP response head is ASCII");
    let mut lines = head.split("\r\n");
    let status: u16 = lines
        .next()
        .expect("status line")
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse()
        .expect("status code parses");
    let mut headers = Vec::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_owned(), value.trim().to_owned()));
        }
    }
    let body = &raw[header_end + 4..];
    if response_header(&headers, "transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"))
    {
        return (status, headers, decode_chunked_body(body));
    }
    (status, headers, body.to_vec())
}

/// Real HTTP/1.1 GET with a `Range` header against a presigned URL. The test endpoint is
/// plain HTTP, so a raw socket is enough and proves SeaweedFS serves the presigned range.
async fn http_get_with_range(url: &str, range: &str) -> (u16, Vec<(String, String)>, Vec<u8>) {
    let rest = url
        .strip_prefix("http://")
        .expect("presigned URL must use http in this test");
    let (host, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let mut stream = TcpStream::connect(host)
        .await
        .expect("connect to SeaweedFS");
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}\r\nRange: {range}\r\nAccept: */*\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();
    let mut raw = Vec::new();
    tokio::time::timeout(Duration::from_secs(30), stream.read_to_end(&mut raw))
        .await
        .expect("SeaweedFS response must complete")
        .unwrap();
    parse_http_response(&raw)
}

#[tokio::test]
async fn server_object_round_trips_through_real_seaweedfs_s3() {
    // Same TEST_S3_* gate as the room-photo test in seed_dev_chat_pg.rs: skip locally
    // when unset, but never skip silently in CI.
    let missing: Vec<&str> = [
        "TEST_S3_ENDPOINT",
        "TEST_S3_BUCKET",
        "TEST_S3_ACCESS_KEY_ID",
        "TEST_S3_SECRET_ACCESS_KEY",
    ]
    .iter()
    .copied()
    .filter(|name| std::env::var(name).map_or(true, |v| v.is_empty()))
    .collect();
    if !missing.is_empty() {
        let ci = std::env::var("CI").is_ok_and(|v| !v.is_empty() && v != "false");
        if ci {
            panic!(
                "{} must be set for the SeaweedFS server-object test; run scripts/check.sh --part contract",
                missing.join(", ")
            );
        }
        eprintln!(
            "skipping server_object_round_trips_through_real_seaweedfs_s3: missing {}",
            missing.join(", ")
        );
        return;
    }
    let env_var = |name: &str| std::env::var(name).expect("checked present above");
    let endpoint = env_var("TEST_S3_ENDPOINT");
    let cfg = S3Config {
        endpoint: endpoint.clone(),
        public_endpoint: endpoint,
        bucket: env_var("TEST_S3_BUCKET"),
        region: "us-east-1".to_owned(),
        access_key_id: env_var("TEST_S3_ACCESS_KEY_ID"),
        secret_access_key: env_var("TEST_S3_SECRET_ACCESS_KEY"),
        timeout: Duration::from_secs(30),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    };

    let db = TestDb::new().await;
    let org_id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(org_id)
        .bind("Seaweed Org")
        .execute(&db.pool)
        .await
        .unwrap();
    let viewer_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) VALUES ($1, 'Viewer', '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(viewer_id)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(viewer_id)
        .bind("member")
        .execute(&db.pool)
        .await
        .unwrap();
    let viewer = caller(org_id, viewer_id, false);

    let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let store: Arc<dyn ObjectStore> = Arc::new(S3ObjectStore::new(&cfg).unwrap());
    let service = BlobService::new(db.pool.clone(), perm, Arc::clone(&store), cfg);

    // 4 KiB with a valid ftypisom header and distinct non-zero bytes after it, so the
    // 64-byte range body below cannot match by accident.
    let mut payload = vec![0u8; 4096];
    for (i, byte) in payload.iter_mut().enumerate() {
        *byte = ((i % 251) + 1) as u8;
    }
    payload[0..4].copy_from_slice(&[0, 0, 0, 0x18]);
    payload[4..8].copy_from_slice(b"ftyp");
    payload[8..12].copy_from_slice(b"isom");
    payload[12..16].copy_from_slice(&[0, 0, 0, 0]);

    let rec_id = Uuid::now_v7();
    let key = format!("egress/{org_id}/{rec_id}.mp4");
    store
        .put(&key, bytes::Bytes::from(payload.clone()), "video/mp4")
        .await
        .unwrap();

    // 1. A key SeaweedFS has never seen is NotFound, never Upstream.
    let missing_key = format!("egress/{org_id}/missing-{}.mp4", Uuid::now_v7());
    let missing_err = service
        .verify_server_object(&missing_key, "video/mp4", MAX_SERVER_OBJECT_BYTES)
        .await
        .unwrap_err();
    assert!(
        matches!(missing_err, BlobError::NotFound),
        "{missing_err:?}"
    );

    // 2. Registration records the exact size and digest with no permission tuples.
    let blob = service
        .register_server_object(
            org_id,
            &key,
            "Q4 \"Board\" résumé (1).mp4",
            "video/mp4",
            MAX_SERVER_OBJECT_BYTES,
        )
        .await
        .unwrap();
    assert_eq!(blob.size_bytes, payload.len() as i64);
    assert_eq!(blob.sha256, hex::encode(Sha256::digest(&payload)));
    assert_eq!(blob.status, BlobStatus::Ready);
    let tuple_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM permission_tuples WHERE object_type = 'blob' AND object_id = $1",
    )
    .bind(blob.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(tuple_count, 0);

    // 3 and 4. Real range GETs against both presigned dispositions. BlobService mints the
    // exact response-content-disposition override, but SeaweedFS ignores that query
    // parameter and serves `inline; filename="<key basename>"` for both modes.
    let expected_served = format!("inline; filename=\"{rec_id}.mp4\"");
    for (disposition, expected_override) in [
        (
            ContentDisposition::Inline,
            "inline; filename=\"Q4 _Board_ r_sum_ _1_.mp4\"; filename*=UTF-8''Q4%20%22Board%22%20r%C3%A9sum%C3%A9%20%281%29.mp4",
        ),
        (
            ContentDisposition::Attachment,
            "attachment; filename=\"Q4 _Board_ r_sum_ _1_.mp4\"; filename*=UTF-8''Q4%20%22Board%22%20r%C3%A9sum%C3%A9%20%281%29.mp4",
        ),
    ] {
        let issued = service
            .download_with_disposition(&viewer, org_id, blob.id, disposition)
            .await
            .unwrap();
        let (_, query) = parse_query_params(&issued.download.url);
        assert_eq!(
            query
                .get("response-content-disposition")
                .map(String::as_str),
            Some(expected_override)
        );
        let (status, headers, body) = http_get_with_range(&issued.download.url, "bytes=0-63").await;
        assert_eq!(status, 206, "range GET must be Partial Content");
        let content_type = response_header(&headers, "content-type").unwrap_or_default();
        assert!(
            content_type.starts_with("video/mp4"),
            "Content-Type: {content_type}"
        );
        let content_range = response_header(&headers, "content-range").unwrap_or_default();
        assert!(
            content_range.starts_with("bytes 0-63/"),
            "Content-Range: {content_range}"
        );
        assert_eq!(
            response_header(&headers, "content-disposition"),
            Some(expected_served.as_str())
        );
        assert_eq!(body.as_slice(), &payload[..64]);
    }

    // 5. Listing the prefix finds the object with its real size and timestamp.
    let page = store
        .list_prefix(&format!("egress/{org_id}/"), None)
        .await
        .unwrap();
    let listed = page
        .objects
        .iter()
        .find(|object| object.key == key)
        .expect("SeaweedFS list must contain the uploaded key");
    assert_eq!(listed.size, payload.len() as u64);
    assert!(
        listed.last_modified_ms > 0,
        "last_modified_ms must be positive, got {}",
        listed.last_modified_ms
    );

    // 6. Cleanup from SeaweedFS, and deleting again is still Ok.
    service.delete_server_object(&key).await.unwrap();
    service.delete_server_object(&key).await.unwrap();

    // 7. Release the per-test database.
    db.finish().await;
}
