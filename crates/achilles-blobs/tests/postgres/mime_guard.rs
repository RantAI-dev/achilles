//! W4-12 slice 1 proofs: upload neutralisation signs and stores `application/octet-stream`
//! for a `text/html` declaration yet completes, a PDF requested inline is clamped to
//! attachment with `application/pdf` signed, a share link id lands in the download audit
//! row, and `create_ready` accepts a GIF while refusing an oversized PNG header.

use achilles_blobs::DownloadOptions;

use super::*;

const PDF: &[u8] = b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";
const GIF: &[u8] = b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00";

fn stored_content_type(f: &Fixture, key_fragment: &str) -> Option<String> {
    let guard = f.store.state.lock().unwrap();
    let key = guard
        .objects
        .keys()
        .find(|key| key.contains(key_fragment))?;
    guard
        .objects
        .get(key)
        .and_then(|object| object.content_type.clone())
}

#[tokio::test]
async fn html_upload_is_signed_and_stored_as_octet_stream_and_still_completes() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let data = b"<html><body>hello</body></html>";

    let created = f
        .service
        .create(&me, new_blob("report.html", "text/html", data))
        .await
        .unwrap();
    assert_eq!(
        created.blob.content_type, "text/html",
        "declared type is kept in the row"
    );
    let signed_type = created
        .upload
        .headers
        .iter()
        .find(|(name, _)| name == "Content-Type")
        .map(|(_, value)| value.as_str());
    assert_eq!(signed_type, Some("application/octet-stream"));
    let (_, upload_params) = parse_query_params(&created.upload.url);
    assert!(
        upload_params
            .get("X-Amz-SignedHeaders")
            .is_some_and(|signed| signed.contains("content-type")),
        "{upload_params:?}"
    );

    // The browser PUTs with the signed (neutralised) type, and complete accepts it.
    f.store.put(
        &staging_key(org_id, created.blob.id),
        data,
        "application/octet-stream",
        "report.html",
    );
    let ready = f.service.complete(&me, created.blob.id).await.unwrap();
    assert_eq!(ready.status, BlobStatus::Ready);
    assert_eq!(ready.content_type, "text/html");
    assert_eq!(
        stored_content_type(&f, &created.blob.id.to_string()).as_deref(),
        Some("application/octet-stream"),
        "the copied final object carries the stored type"
    );
    f.finish().await;
}

#[tokio::test]
async fn pdf_inline_download_clamps_to_attachment_and_signs_the_pdf_type() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let created = f
        .service
        .create(&me, new_blob("report.pdf", "application/pdf", PDF))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_id, created.blob.id),
        PDF,
        "application/pdf",
        "report.pdf",
    );
    f.service.complete(&me, created.blob.id).await.unwrap();
    let owned = f.service.get_owned(&me, created.blob.id).await.unwrap();
    assert_eq!(owned.detected_type.as_deref(), Some("application/pdf"));

    let downloaded = f
        .service
        .download_with_options(
            &me,
            org_id,
            created.blob.id,
            DownloadOptions {
                disposition: ContentDisposition::Inline,
                use_detected_type: false,
                share_link_id: None,
                asset_id: None,
                filename: None,
            },
        )
        .await
        .unwrap();
    let (_, params) = parse_query_params(&downloaded.download.url);
    let disposition = params
        .get("response-content-disposition")
        .map(String::as_str)
        .unwrap_or_default();
    assert!(
        disposition.starts_with("attachment;"),
        "PDF must never render inline: {disposition}"
    );
    assert_eq!(
        params.get("response-content-type").map(String::as_str),
        Some("application/pdf")
    );
    assert_eq!(
        params.get("response-cache-control").map(String::as_str),
        Some("private, no-store")
    );
    f.finish().await;
}

#[tokio::test]
async fn share_link_id_lands_in_the_download_audit_row() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let share_link_id = Uuid::now_v7();

    let created = f
        .service
        .create(&me, new_blob("report.pdf", "application/pdf", PDF))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_id, created.blob.id),
        PDF,
        "application/pdf",
        "report.pdf",
    );
    f.service.complete(&me, created.blob.id).await.unwrap();

    // A plain download writes no shareLinkId key.
    f.service.download(&me, created.blob.id).await.unwrap();
    let plain_key: bool = sqlx::query_scalar(
        "SELECT metadata ? 'shareLinkId' FROM audit_logs \
         WHERE object_id = $1 AND action = 'blob.download_issued' \
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(created.blob.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert!(!plain_key);

    f.service
        .download_with_options(
            &me,
            org_id,
            created.blob.id,
            DownloadOptions {
                disposition: ContentDisposition::Attachment,
                use_detected_type: false,
                share_link_id: Some(share_link_id),
                asset_id: None,
                filename: None,
            },
        )
        .await
        .unwrap();
    let recorded: Option<String> = sqlx::query_scalar(
        "SELECT metadata ->> 'shareLinkId' FROM audit_logs \
         WHERE object_id = $1 AND action = 'blob.download_issued' \
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(created.blob.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(
        recorded.as_deref(),
        Some(share_link_id.to_string().as_str())
    );
    f.finish().await;
}

#[tokio::test]
async fn create_ready_accepts_a_gif_rejects_a_huge_png_header_and_stores_zip_as_octet_stream() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let gif = f
        .service
        .create_ready(
            &me,
            Uuid::now_v7(),
            "pixel.gif",
            "image/gif",
            bytes::Bytes::from_static(GIF),
        )
        .await
        .unwrap();
    assert_eq!(gif.status, BlobStatus::Ready);
    assert_eq!(gif.content_type, "image/gif");
    assert_eq!(
        stored_content_type(&f, &gif.id.to_string()).as_deref(),
        Some("image/gif")
    );

    let mut huge_png = Vec::new();
    huge_png.extend_from_slice(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR");
    huge_png.extend_from_slice(&20_000u32.to_be_bytes());
    huge_png.extend_from_slice(&20_000u32.to_be_bytes());
    let huge_id = Uuid::now_v7();
    let result = f
        .service
        .create_ready(
            &me,
            huge_id,
            "huge.png",
            "image/png",
            bytes::Bytes::from(huge_png),
        )
        .await;
    assert!(
        matches!(&result, Err(BlobError::Invalid(errors))
            if errors.len() == 1 && errors[0].field == "/bytes" && errors[0].code == "invalid_format"),
        "{result:?}"
    );
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1")
        .bind(huge_id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(rows, 0, "nothing is stored for an oversized header");
    assert_eq!(f.store.keys().len(), 1, "only the GIF object exists");

    let zip = f
        .service
        .create_ready(
            &me,
            Uuid::now_v7(),
            "bundle.zip",
            "application/zip",
            bytes::Bytes::from_static(b"PK\x03\x04\x14\x00\x00\x00\x08\x00"),
        )
        .await
        .unwrap();
    assert_eq!(zip.status, BlobStatus::Ready);
    assert_eq!(
        stored_content_type(&f, &zip.id.to_string()).as_deref(),
        Some("application/octet-stream"),
        "ZIP is accepted as detected but stored neutralised"
    );
    f.finish().await;
}

#[tokio::test]
async fn every_presigned_get_signs_no_store_and_a_clamped_type() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let html = b"<html><body>hello</body></html>";

    let created = f
        .service
        .create(&me, new_blob("page.html", "text/html", html))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_id, created.blob.id),
        html,
        "application/octet-stream",
        "page.html",
    );
    f.service.complete(&me, created.blob.id).await.unwrap();

    // Four entry points: the permission-checked download, the attachment helper, the
    // disposition helper and the options helper with Drive-preview type selection.
    let urls = [
        f.service
            .download(&me, created.blob.id)
            .await
            .unwrap()
            .download
            .url,
        f.service
            .download_attachment(&me, org_id, created.blob.id)
            .await
            .unwrap()
            .download
            .url,
        f.service
            .download_with_disposition(&me, org_id, created.blob.id, ContentDisposition::Inline)
            .await
            .unwrap()
            .download
            .url,
        f.service
            .download_with_options(
                &me,
                org_id,
                created.blob.id,
                DownloadOptions {
                    disposition: ContentDisposition::Inline,
                    use_detected_type: true,
                    share_link_id: None,
                    asset_id: None,
                    filename: None,
                },
            )
            .await
            .unwrap()
            .download
            .url,
    ];
    for url in urls {
        let (_, params) = parse_query_params(&url);
        assert_eq!(
            params.get("response-cache-control").map(String::as_str),
            Some("private, no-store"),
            "{url}"
        );
        // HTML is not sniffed as any type, so the type is octet-stream and the inline request is
        // clamped to attachment.
        assert_eq!(
            params.get("response-content-type").map(String::as_str),
            Some("application/octet-stream"),
            "{url}"
        );
        let disposition = params
            .get("response-content-disposition")
            .map(String::as_str)
            .unwrap_or_default();
        assert!(disposition.starts_with("attachment;"), "{disposition}");
    }
    f.finish().await;
}
