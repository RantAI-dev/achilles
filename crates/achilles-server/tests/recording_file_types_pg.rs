#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! A finished recording is an MP4 or a WebM video, told by its first bytes, and the signed link to
//! it names that type and a file name that matches. Needs `--features pg-tests`,
//! `TEST_DATABASE_URL` and `TEST_S3_*`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;
use std::time::Duration;

use achilles_blobs::{BlobService, Caller, ContentDisposition, ObjectStore, S3ObjectStore};
use achilles_core::s3_config::S3Config;
use achilles_meetings::{
    NewRecordingBlob, RecordingBlobStore, RecordingFileType, RecordingStoreError,
};
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_server::recordings::BlobServiceRecordingStore;
use bytes::Bytes;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use uuid::Uuid;

use pg::TestDb;

const MAX_BYTES: u64 = 1_048_576;

/// `TEST_S3_*`, or `None` to skip; never a silent skip in CI.
fn real_s3_config() -> Option<S3Config> {
    let value = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
    let found = (
        value("TEST_S3_ENDPOINT"),
        value("TEST_S3_BUCKET"),
        value("TEST_S3_ACCESS_KEY_ID"),
        value("TEST_S3_SECRET_ACCESS_KEY"),
    );
    let (Some(endpoint), Some(bucket), Some(access_key_id), Some(secret_access_key)) = found else {
        assert!(
            value("CI").is_none_or(|v| v == "false"),
            "TEST_S3_* must be set in CI"
        );
        eprintln!("skipping the S3 round trip: TEST_S3_* is not set");
        return None;
    };
    Some(S3Config {
        endpoint: endpoint.clone(),
        public_endpoint: endpoint,
        bucket,
        region: "us-east-1".to_owned(),
        access_key_id,
        secret_access_key,
        timeout: Duration::from_secs(30),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: MAX_BYTES,
    })
}

/// The first bytes of a WebM file whose one track has `track_type` (1 video, 2 audio).
fn webm(track_type: u8) -> Vec<u8> {
    let mut file = vec![0x1A, 0x45, 0xDF, 0xA3, 0x87, 0x42, 0x82, 0x84];
    file.extend_from_slice(b"webm");
    // Segment of unknown size, Tracks, TrackEntry, TrackType.
    file.extend_from_slice(&[0x18, 0x53, 0x80, 0x67, 0xFF]);
    file.extend_from_slice(&[0x16, 0x54, 0xAE, 0x6B, 0x85]);
    file.extend_from_slice(&[0xAE, 0x83, 0x83, 0x81, track_type]);
    file.resize(512, 0);
    file
}

fn mp4() -> Vec<u8> {
    let mut file = vec![0, 0, 0, 0x18];
    file.extend_from_slice(b"ftypisom");
    file.resize(512, 0);
    file
}

/// The status line, the lowercased headers and the body of a `GET` of `url`.
async fn get(url: &str) -> (String, Vec<u8>) {
    let rest = url.strip_prefix("http://").expect("an http test endpoint");
    let (host, path) = rest.split_at(rest.find('/').unwrap());
    let mut stream = TcpStream::connect(host).await.unwrap();
    let request = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8(raw[..end].to_vec()).unwrap();
    (head.to_ascii_lowercase(), raw[end + 4..].to_vec())
}

#[tokio::test]
async fn a_recording_is_played_and_downloaded_as_what_its_bytes_are() {
    let Some(config) = real_s3_config() else {
        return;
    };
    let db = TestDb::new().await;
    let org_id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Harbor Studio')")
        .bind(org_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let viewer_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Maya Lindqvist', '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(viewer_id)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(viewer_id)
    .execute(&db.pool)
    .await
    .unwrap();
    let viewer = Caller {
        org_id,
        user_id: viewer_id,
        is_guest: false,
        request_id: None,
    };
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(db.pool.clone()));
    let store: Arc<dyn ObjectStore> = Arc::new(S3ObjectStore::new(&config).unwrap());
    let blobs = Arc::new(BlobService::new(
        db.pool.clone(),
        perm,
        Arc::clone(&store),
        config,
    ));
    let recordings = BlobServiceRecordingStore::new(Arc::clone(&blobs));

    for (bytes, kind) in [
        (webm(1), RecordingFileType::Webm),
        (mp4(), RecordingFileType::Mp4),
    ] {
        // The key ends in `.mp4` whatever the file is, and the recorder stores it with its type.
        let key = format!("egress/{org_id}/{}.mp4", Uuid::now_v7());
        store
            .put(&key, Bytes::from(bytes.clone()), kind.content_type())
            .await
            .unwrap();
        let verified = recordings.verify(&key, MAX_BYTES).await.unwrap();
        assert_eq!(verified.file_type, kind);

        let filename = format!("recording-2026-12-24-0900.{}", kind.extension());
        let mut tx = db.pool.begin().await.unwrap();
        let blob_id = recordings
            .insert_blob(
                &mut tx,
                NewRecordingBlob {
                    org_id,
                    storage_key: &key,
                    filename: &filename,
                    verified: &verified,
                },
            )
            .await
            .unwrap();
        tx.commit().await.unwrap();

        for (disposition, word) in [
            (ContentDisposition::Inline, "inline"),
            (ContentDisposition::Attachment, "attachment"),
        ] {
            let url = blobs
                .download_with_disposition(&viewer, org_id, blob_id, disposition)
                .await
                .unwrap()
                .download
                .url;
            let signed_type = format!(
                "response-content-type={}",
                kind.content_type().replace('/', "%2F")
            );
            assert!(url.contains(&signed_type), "{word} {kind:?}");
            let signed_name =
                format!("response-content-disposition={word}%3B%20filename%3D%22{filename}%22");
            assert!(url.contains(&signed_name), "{word} {kind:?}");
            // The test store answers with the stored type and takes no override from the link. Its
            // `Content-Disposition` is not asserted, because it answers `inline` whatever is asked.
            let (head, body) = get(&url).await;
            assert!(head.starts_with("http/1.1 200"), "{word} {kind:?}");
            let served = format!("content-type: {}", kind.content_type());
            assert!(head.contains(&served), "{word} {kind:?}");
            assert_eq!(body, bytes, "{word} {kind:?}");
        }
    }

    // Sound only, and a file of another kind.
    for (bytes, stored_as) in [
        (webm(2), "video/webm"),
        (
            b"%PDF-1.7 minutes of the weekly planning".to_vec(),
            "video/mp4",
        ),
    ] {
        let key = format!("egress/{org_id}/{}.mp4", Uuid::now_v7());
        store
            .put(&key, Bytes::from(bytes), stored_as)
            .await
            .unwrap();
        let refused = recordings.verify(&key, MAX_BYTES).await;
        assert!(
            matches!(refused, Err(RecordingStoreError::Invalid(_))),
            "{refused:?}"
        );
    }
    db.finish().await;
}
