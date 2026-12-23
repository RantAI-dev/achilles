//! Reading job rows, and the two locks every job transaction starts from.

use sqlx::postgres::PgRow;
use sqlx::types::Json;
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::model::{OfficeImportJob, OfficeImportJobStatus};
use crate::error::OfficeError;
use crate::payload::Dropped;

pub(super) const JOB_COLUMNS: &str = "id, org_id, created_by, source_blob_id, format, target_space_id, \
    status, result_asset_id, error_code, error_message, error_status, request_id, \
    title, dropped, attempts, \
    trunc(extract(epoch FROM created_at) * 1000)::bigint AS created_ms, \
    trunc(extract(epoch FROM updated_at) * 1000)::bigint AS updated_ms, \
    trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_ms, \
    trunc(extract(epoch FROM finished_at) * 1000)::bigint AS finished_ms, \
    trunc(extract(epoch FROM lease_expires_at) * 1000)::bigint AS lease_ms, \
    claim_id, active_source_blob_id";

pub(super) fn job_from_row(row: PgRow) -> Result<OfficeImportJob, OfficeError> {
    let status_raw: String = row.try_get("status")?;
    let status = OfficeImportJobStatus::parse(&status_raw)
        .ok_or_else(|| OfficeError::Internal("unknown office import job status".to_owned()))?;
    let Json(dropped): Json<Vec<Dropped>> = row.try_get("dropped")?;
    Ok(OfficeImportJob {
        id: row.try_get("id")?,
        org_id: row.try_get("org_id")?,
        created_by: row.try_get("created_by")?,
        source_blob_id: row.try_get("source_blob_id")?,
        format: row.try_get("format")?,
        target_space_id: row.try_get("target_space_id")?,
        title: row.try_get("title")?,
        dropped,
        attempts: row.try_get("attempts")?,
        status,
        result_asset_id: row.try_get("result_asset_id")?,
        error_code: row.try_get("error_code")?,
        error_message: row.try_get("error_message")?,
        error_status: row.try_get("error_status")?,
        request_id: row.try_get("request_id")?,
        created_at_ms: row.try_get("created_ms")?,
        updated_at_ms: row.try_get("updated_ms")?,
        started_at_ms: row.try_get("started_ms")?,
        finished_at_ms: row.try_get("finished_ms")?,
        lease_expires_at_ms: row.try_get("lease_ms")?,
        claim_id: row.try_get("claim_id")?,
        active_source_blob_id: row.try_get("active_source_blob_id")?,
    })
}

/// Locks one job row `FOR UPDATE` in the caller's transaction, org-scoped. Callers take
/// the organization row first.
pub(super) async fn lock_job(
    tx: &mut PgConnection,
    org_id: Uuid,
    job_id: Uuid,
) -> Result<Option<OfficeImportJob>, OfficeError> {
    // The column list is a fixed constant; values stay bound parameters.
    let row = sqlx::query(AssertSqlSafe(format!(
        "SELECT {JOB_COLUMNS} FROM office_import_jobs \
         WHERE org_id = $1 AND id = $2 FOR UPDATE"
    )))
    .bind(org_id)
    .bind(job_id)
    .fetch_optional(&mut *tx)
    .await?;
    row.map(job_from_row).transpose()
}

/// Takes the organization row `FOR KEY SHARE` in the caller's transaction, first, ahead
/// of every job and blob lock. Returns whether the org exists.
pub(super) async fn lock_org_key_share(
    tx: &mut PgConnection,
    org_id: Uuid,
) -> Result<bool, OfficeError> {
    let found: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM organizations WHERE id = $1 FOR KEY SHARE")
            .bind(org_id)
            .fetch_optional(&mut *tx)
            .await?;
    Ok(found.is_some())
}
