//! Download URL issuing: one path signs the disposition, type and cache headers for every
//! presigned GET the service hands out, so the MIME clamp cannot be bypassed by a new caller.

use super::*;

/// Options for [`BlobService::download_with_options`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DownloadOptions {
    /// Requested disposition, clamped by the detected type before signing.
    pub disposition: ContentDisposition,
    /// Sign the sniffed preview type instead of requiring declared and sniffed to agree.
    pub use_detected_type: bool,
    /// Share link the download was authorised by, recorded in the audit metadata when set.
    pub share_link_id: Option<Uuid>,
    /// Drive asset the blob is served for, recorded in the audit metadata when set: copies
    /// share one stored file, so the blob id alone cannot name what was downloaded.
    pub asset_id: Option<Uuid>,
    /// The name to sign and answer in place of the blob's own, for a file version whose bytes
    /// another upload stored.
    pub filename: Option<String>,
}

impl BlobService {
    /// Issues a presigned GET URL for a ready blob in `blob_org_id` under `options`, without
    /// checking blob permission tuples (the caller authorises first), auditing
    /// `blob.download_issued` in `caller.org_id`.
    pub async fn download_with_options(
        &self,
        caller: &Caller,
        blob_org_id: Uuid,
        blob_id: Uuid,
        options: DownloadOptions,
    ) -> Result<BlobDownload, BlobError> {
        let _ = caller.org()?;
        let row = self.load_row(blob_org_id, blob_id).await?;
        self.issue_download_with_options(caller, row, options).await
    }

    pub(super) async fn issue_download_with_options(
        &self,
        caller: &Caller,
        mut row: StoredBlob,
        options: DownloadOptions,
    ) -> Result<BlobDownload, BlobError> {
        let actor = caller.actor()?;
        if row.status != BlobStatus::Ready {
            return Err(BlobError::Conflict);
        }
        let storage_key = row
            .storage_key
            .clone()
            .ok_or_else(|| BlobError::Internal("ready blob missing storage_key".to_owned()))?;

        let clamped =
            mime_policy::clamp_disposition(options.disposition, row.detected_type.as_deref());
        let response_type = mime_policy::response_content_type(
            &row.content_type,
            row.detected_type.as_deref(),
            options.use_detected_type,
        );
        // A player keeps asking for ranges of the same link, so Drive and shared media get their own.
        let plays_media = clamped == ContentDisposition::Inline
            && (response_type.starts_with("video/") || response_type.starts_with("audio/"))
            && (options.asset_id.is_some() || options.share_link_id.is_some());
        let ttl = if plays_media {
            self.large_files
                .media_download_ttl
                .unwrap_or(self.config.download_ttl)
        } else {
            self.config.download_ttl
        };
        let ttl_secs = i64::try_from(ttl.as_secs())
            .map_err(|_| BlobError::Internal("download ttl overflow".to_owned()))?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let times = sqlx::query(
            "SELECT \
               trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms, \
               trunc(extract(epoch FROM (now() + ($1 * interval '1 second'))) * 1000)::bigint AS expires_ms",
        )
        .bind(ttl_secs)
        .fetch_one(&mut *tx)
        .await?;

        let now_ms: i64 = times.try_get("now_ms")?;
        let expires_ms: i64 = times.try_get("expires_ms")?;

        let metadata = match (options.share_link_id, options.asset_id) {
            (Some(share_link_id), Some(asset_id)) => {
                json!({ "shareLinkId": share_link_id, "assetId": asset_id })
            }
            (Some(share_link_id), None) => json!({ "shareLinkId": share_link_id }),
            (None, Some(asset_id)) => json!({ "assetId": asset_id }),
            (None, None) => json!({}),
        };
        achilles_audit::record(
            &mut tx,
            &AuditEvent {
                org_id: Some(caller.org_id),
                actor,
                request_id: caller.request_id.clone(),
                action: "blob.download_issued".to_owned(),
                object_type: Some("blob".to_owned()),
                object_id: Some(row.id),
                outcome: Outcome::Succeeded,
                metadata,
            },
        )
        .await?;
        tx.commit().await?;

        if let Some(filename) = options.filename {
            row.filename = filename;
        }
        let disposition = content_disposition_for(clamped, &row.filename);
        let path = self.s3_path(&storage_key);
        let url = sigv4::presign_url(
            &self.creds,
            &sigv4::Request {
                method: "GET",
                endpoint: &self.config.public_endpoint,
                path: &path,
                query: &[
                    ("response-content-disposition", &disposition),
                    ("response-content-type", response_type),
                    ("response-cache-control", "private, no-store"),
                ],
                headers: &[],
            },
            ttl,
            system_time_from_epoch_ms(now_ms),
        );

        Ok(BlobDownload {
            blob: row.into_blob()?,
            download: DownloadTarget {
                url,
                expires_at: format_epoch_ms(expires_ms),
            },
        })
    }
}
