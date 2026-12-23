//! The download audit names the Drive asset: a direct Drive download and a download
//! through a share link each write `assetId` in the `blob.download_issued` metadata,
//! while a download outside Drive (chat attachments, the generic blob download) does
//! not.

use achilles_blobs::DownloadOptions;

use super::*;

const PDF: &[u8] = b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";

/// A ready PDF blob in `org_id`, uploaded and completed by `me`.
async fn ready_pdf(f: &Fixture, org_id: Uuid, me: &Caller) -> Uuid {
    let created = f
        .service
        .create(me, new_blob("report.pdf", "application/pdf", PDF))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_id, created.blob.id),
        PDF,
        "application/pdf",
        "report.pdf",
    );
    f.service.complete(me, created.blob.id).await.unwrap();
    created.blob.id
}

#[tokio::test]
async fn direct_drive_download_writes_the_asset_id_in_the_audit_metadata() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let asset_id = Uuid::now_v7();
    let blob_id = ready_pdf(&f, org_id, &me).await;

    f.service
        .download_with_options(
            &me,
            org_id,
            blob_id,
            DownloadOptions {
                disposition: ContentDisposition::Attachment,
                use_detected_type: true,
                share_link_id: None,
                asset_id: Some(asset_id),
                filename: None,
            },
        )
        .await
        .unwrap();
    let recorded: Option<String> = sqlx::query_scalar(
        "SELECT metadata ->> 'assetId' FROM audit_logs \
         WHERE object_id = $1 AND action = 'blob.download_issued' \
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(blob_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(recorded.as_deref(), Some(asset_id.to_string().as_str()));
    let has_link_key: bool = sqlx::query_scalar(
        "SELECT metadata ? 'shareLinkId' FROM audit_logs \
         WHERE object_id = $1 AND action = 'blob.download_issued' \
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(blob_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert!(!has_link_key);
    f.finish().await;
}

#[tokio::test]
async fn share_link_download_writes_the_asset_id_beside_the_share_link_id() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let asset_id = Uuid::now_v7();
    let share_link_id = Uuid::now_v7();
    let blob_id = ready_pdf(&f, org_id, &me).await;

    f.service
        .download_with_options(
            &me,
            org_id,
            blob_id,
            DownloadOptions {
                disposition: ContentDisposition::Attachment,
                use_detected_type: true,
                share_link_id: Some(share_link_id),
                asset_id: Some(asset_id),
                filename: None,
            },
        )
        .await
        .unwrap();
    let recorded: (Option<String>, Option<String>) = sqlx::query_as(
        "SELECT metadata ->> 'assetId', metadata ->> 'shareLinkId' FROM audit_logs \
         WHERE object_id = $1 AND action = 'blob.download_issued' \
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(blob_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(
        recorded.0.as_deref(),
        Some(asset_id.to_string().as_str()),
        "the asset id is recorded"
    );
    assert_eq!(
        recorded.1.as_deref(),
        Some(share_link_id.to_string().as_str()),
        "the share link id is still recorded"
    );
    f.finish().await;
}

#[tokio::test]
async fn download_outside_drive_writes_empty_audit_metadata() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let blob_id = ready_pdf(&f, org_id, &me).await;

    // The generic download path: chat attachments and /v1/blobs/{id}/download.
    f.service.download(&me, blob_id).await.unwrap();
    let metadata_is_empty: bool = sqlx::query_scalar(
        "SELECT metadata = '{}'::jsonb FROM audit_logs \
         WHERE object_id = $1 AND action = 'blob.download_issued' \
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(blob_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert!(
        metadata_is_empty,
        "a download outside Drive writes no metadata at all"
    );
    f.finish().await;
}
