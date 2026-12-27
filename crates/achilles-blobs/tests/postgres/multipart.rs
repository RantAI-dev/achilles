//! The multipart calls against real SeaweedFS, and the link time of played media.

use std::time::{SystemTime, UNIX_EPOCH};

use achilles_blobs::multipart::{PartTarget, presign_part_url};
use achilles_blobs::sigv4::{self, Credentials};
use achilles_blobs::{CompletedPart, DownloadOptions};
use achilles_core::s3_config::LargeFileConfig;
use achilles_core::time::format_epoch_ms;

use super::r2_mock::{parse_amz_date, send};
use super::*;

/// The `TEST_S3_*` store, or `None` to skip locally. Never skipped silently in CI.
pub(super) fn seaweedfs() -> Option<S3Config> {
    let names = [
        "TEST_S3_ENDPOINT",
        "TEST_S3_BUCKET",
        "TEST_S3_ACCESS_KEY_ID",
        "TEST_S3_SECRET_ACCESS_KEY",
    ];
    let values: Vec<String> = names
        .iter()
        .filter_map(|name| std::env::var(name).ok().filter(|v| !v.is_empty()))
        .collect();
    let [endpoint, bucket, access_key_id, secret_access_key] = values.as_slice() else {
        let ci = std::env::var("CI").is_ok_and(|v| !v.is_empty() && v != "false");
        assert!(
            !ci,
            "{} must be set for the SeaweedFS multipart test; run scripts/check.sh --part contract",
            names.join(", ")
        );
        eprintln!("skipping seaweedfs_multipart_lifecycle: missing TEST_S3_*");
        return None;
    };
    Some(S3Config {
        endpoint: endpoint.clone(),
        public_endpoint: endpoint.clone(),
        bucket: bucket.clone(),
        region: "us-east-1".to_owned(),
        access_key_id: access_key_id.clone(),
        secret_access_key: secret_access_key.clone(),
        timeout: Duration::from_secs(30),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    })
}

fn credentials(cfg: &S3Config) -> Credentials {
    Credentials {
        access_key_id: cfg.access_key_id.clone(),
        secret_access_key: cfg.secret_access_key.clone(),
        region: cfg.region.clone(),
    }
}

/// Sends one part as a browser does, through its presigned URL.
pub(super) async fn send_part(
    cfg: &S3Config,
    key: &str,
    upload_id: &str,
    part_number: u32,
    body: &[u8],
) -> CompletedPart {
    let url = presign_part_url(
        &credentials(cfg),
        cfg,
        &PartTarget {
            key,
            upload_id,
            part_number,
            length: body.len() as u64,
        },
        Duration::from_secs(300),
        SystemTime::now(),
    );
    let answer = send("PUT", &url, &[], body).await;
    assert_eq!(answer.status, 200, "part {part_number}: {}", answer.text());
    CompletedPart {
        part_number,
        etag: answer.header("etag").expect("etag").to_owned(),
    }
}

#[tokio::test]
async fn seaweedfs_multipart_lifecycle() {
    let Some(cfg) = seaweedfs() else { return };
    let store = S3ObjectStore::new(&cfg).unwrap();
    let prefix = format!("_multipart/{}/", Uuid::now_v7());
    let key = format!("{prefix}lifecycle.bin");
    let disposition = "attachment; filename=\"a.bin\"; filename*=UTF-8''a.bin";
    let id = store
        .create_multipart(&key, "application/octet-stream", disposition)
        .await
        .unwrap();

    let first: Vec<u8> = (0..5 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
    let (one, two) = tokio::join!(
        send_part(&cfg, &key, &id, 1, &first),
        send_part(&cfg, &key, &id, 2, b"0123456789abcdef"),
    );
    // SeaweedFS dates a part to the second, and lists it once for each time it was sent.
    tokio::time::sleep(Duration::from_millis(1_100)).await;
    let resent = send_part(&cfg, &key, &id, 2, b"fedcba9876543210").await;
    assert_ne!(resent.etag, two.etag);
    let listed: Vec<(u32, String, u64)> = store
        .list_parts(&key, &id)
        .await
        .unwrap()
        .into_iter()
        .map(|part| (part.part_number, part.etag, part.size))
        .collect();
    assert_eq!(
        listed,
        [
            (1, one.etag.clone(), first.len() as u64),
            (2, resent.etag.clone(), 16),
        ]
    );

    let parts = [one, resent];
    store.complete_multipart(&key, &id, &parts).await.unwrap();
    let size = first.len() as u64 + 16;
    assert_eq!(store.head(&key).await, Ok(Some(size)));

    let get = |query: &'static [(&'static str, &'static str)]| {
        sigv4::presign_url(
            &credentials(&cfg),
            &sigv4::Request {
                method: "GET",
                endpoint: &cfg.public_endpoint,
                path: &format!("/{}/{key}", cfg.bucket),
                query,
                headers: &[],
            },
            Duration::from_secs(300),
            SystemTime::now(),
        )
    };
    let range = format!("bytes={}-{}", first.len() - 4, first.len() + 3);
    let answer = send("GET", &get(&[]), &[("range", &range)], b"").await;
    assert_eq!(answer.status, 206);
    let mut across = first[first.len() - 4..].to_vec();
    across.extend_from_slice(b"fedc");
    assert_eq!(answer.body, across);
    assert_eq!(
        answer.header("content-type"),
        Some("application/octet-stream")
    );
    // SeaweedFS 3.97 keeps the create's Content-Type and drops its Content-Disposition, which a
    // single PUT does keep. R2 keeps both.
    assert_eq!(
        answer.header("content-disposition"),
        Some("inline; filename=\"lifecycle.bin\"")
    );

    let overridden = get(&[
        ("response-content-disposition", "inline; filename=\"b.mp4\""),
        ("response-content-type", "video/mp4"),
    ]);
    let answer = send("GET", &overridden, &[("range", "bytes=0-3")], b"").await;
    assert_eq!(answer.status, 206);
    // SeaweedFS 3.97 takes the signed overrides and ignores them; R2 applies them, and staging's
    // SeaweedFS gets them from Caddy (docs/staging.md).
    assert_eq!(
        answer.header("content-type"),
        Some("application/octet-stream")
    );
    assert_eq!(
        answer.header("content-disposition"),
        Some("inline; filename=\"lifecycle.bin\"")
    );

    // SeaweedFS answers a repeated complete with success, R2 with NoSuchUpload.
    let again = store.complete_multipart(&key, &id, &parts).await;
    assert!(
        matches!(again, Ok(()) | Err(StoreError::NoSuchUpload)),
        "{again:?}"
    );
    assert_eq!(store.head(&key).await, Ok(Some(size)));
    store.abort_multipart(&key, &id).await.unwrap();
    store.abort_multipart(&key, &id).await.unwrap();

    let unfinished_key = format!("{prefix}unfinished.bin");
    let unfinished = store
        .create_multipart(&unfinished_key, "application/octet-stream", disposition)
        .await
        .unwrap();
    let listing = async || {
        let page = store.list_multipart_uploads(&prefix, None).await.unwrap();
        assert_eq!(page.next, None);
        page.uploads
    };
    assert!(
        listing()
            .await
            .iter()
            .any(|upload| { upload.key == unfinished_key && upload.upload_id == unfinished })
    );
    store
        .abort_multipart(&unfinished_key, &unfinished)
        .await
        .unwrap();
    assert!(!listing().await.iter().any(|u| u.upload_id == unfinished));
    store
        .abort_multipart(&unfinished_key, "no-such-upload")
        .await
        .unwrap();
    assert_eq!(
        store.list_parts(&unfinished_key, "no-such-upload").await,
        Err(StoreError::NoSuchUpload)
    );

    store.delete(&key).await.unwrap();
    assert_eq!(store.head(&key).await, Ok(None));
}

/// A ready blob of `bytes`, uploaded and completed by `me`.
async fn ready(f: &Fixture, me: &Caller, name: &str, content_type: &str, bytes: &[u8]) -> Uuid {
    let created = f
        .service
        .create(me, new_blob(name, content_type, bytes))
        .await
        .unwrap();
    f.store.put(
        &staging_key(me.org_id, created.blob.id),
        bytes,
        content_type,
        name,
    );
    f.service.complete(me, created.blob.id).await.unwrap();
    created.blob.id
}

#[tokio::test]
async fn media_link_time_applies_to_inline_media_only() {
    let Fixture {
        db,
        perm,
        store,
        service,
    } = Fixture::new().await;
    let service = service.with_large_files(LargeFileConfig {
        media_download_ttl: Some(Duration::from_secs(840)),
        ..LargeFileConfig::default()
    });
    let f = Fixture {
        db,
        perm,
        store,
        service,
    };
    let org_id = f.create_org("Org").await;
    let me = caller(org_id, f.create_user(org_id, "member").await, false);
    let mp4 = b"\x00\x00\x00\x18ftypisom\x00\x00\x00\x00isommp41";
    let video = ready(&f, &me, "clip.mp4", "video/mp4", mp4).await;
    let audio = ready(
        &f,
        &me,
        "song.mp3",
        "audio/mpeg",
        b"ID3\x03\x00\x00\x00\x00\x00\x00",
    )
    .await;
    let image = ready(&f, &me, "dot.png", "image/png", b"\x89PNG\r\n\x1a\n\x00").await;

    use ContentDisposition::{Attachment, Inline};
    let asset = Some(Uuid::now_v7());
    let link = Some(Uuid::now_v7());
    for (blob_id, disposition, asset_id, share_link_id, seconds) in [
        (video, Inline, asset, None, 840),
        (video, Inline, None, link, 840),
        (audio, Inline, asset, None, 840),
        (video, Inline, None, None, 300),
        (video, Attachment, asset, link, 300),
        (image, Inline, asset, link, 300),
    ] {
        let case = format!("{blob_id} {disposition:?} {asset_id:?} {share_link_id:?}");
        let target = f
            .service
            .download_with_options(
                &me,
                org_id,
                blob_id,
                DownloadOptions {
                    disposition,
                    use_detected_type: true,
                    share_link_id,
                    asset_id,
                    filename: None,
                },
            )
            .await
            .unwrap()
            .download;
        assert!(
            target.url.contains(&format!("&X-Amz-Expires={seconds}&")),
            "{case}: {}",
            target.url
        );
        let signed_at = target.url.split("X-Amz-Date=").nth(1).unwrap();
        let signed_at = parse_amz_date(signed_at.split('&').next().unwrap()).unwrap();
        let expires = signed_at.duration_since(UNIX_EPOCH).unwrap().as_secs() + seconds;
        let expected = format_epoch_ms(i64::try_from(expires).unwrap() * 1_000);
        assert_eq!(target.expires_at[..19], expected[..19], "{case}");
    }
    f.finish().await;
}

#[tokio::test]
async fn media_link_time_follows_the_download_time_when_unset() {
    let mut f = Fixture::new().await;
    f.service = BlobService::new(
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
            download_ttl: Duration::from_secs(60),
            max_size_bytes: 26_214_400,
        },
    )
    .with_large_files(LargeFileConfig::default());
    let org_id = f.create_org("Org").await;
    let me = caller(org_id, f.create_user(org_id, "member").await, false);
    let mp4 = b"\x00\x00\x00\x18ftypisom\x00\x00\x00\x00isommp41";
    let video = ready(&f, &me, "clip.mp4", "video/mp4", mp4).await;
    let options = DownloadOptions {
        disposition: ContentDisposition::Inline,
        use_detected_type: true,
        share_link_id: None,
        asset_id: Some(Uuid::now_v7()),
        filename: None,
    };
    let target = f
        .service
        .download_with_options(&me, org_id, video, options)
        .await
        .unwrap()
        .download;
    assert!(target.url.contains("&X-Amz-Expires=60&"), "{}", target.url);
    f.finish().await;
}
