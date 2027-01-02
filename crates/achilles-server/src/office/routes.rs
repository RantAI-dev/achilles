//! `POST /v1/office/imports`, `GET /v1/office/imports/{importId}` and its cancel. A job is read
//! and cancelled by the person who started it only.

use std::sync::Arc;
use std::time::Duration;

use achilles_blobs::sniff;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_office::jobs::{NewImport, SourceBlob};
use achilles_office::{OfficeError, OfficeFormat, OfficeImportJob, OfficeImportJobStatus};
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::valid_title;
use achilles_workspace::files::upload_target::UploadTargetRef;
use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::OfficeImports;
use crate::body_limit::MAX_BODY_BYTES;
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};
use crate::workspace::{parse_uuid, read_json_exact, workspace_caller};

/// The first bytes of every ZIP archive that has an entry.
const ZIP_MAGIC: &[u8] = b"PK\x03\x04";
const HEAD_READ_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(start_office_import, get_office_import, cancel_office_import),
    components(schemas(
        StartImportRequest,
        ImportJobResponse,
        ImportJobStatus,
        ImportJobError,
        ImportDroppedFeature,
    ))
)]
struct OfficeDoc;

pub(crate) fn openapi() -> utoipa::openapi::OpenApi {
    <OfficeDoc as utoipa::OpenApi>::openapi()
}

pub(crate) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/office/imports",
            axum::routing::post(start_office_import),
        )
        .route(
            "/v1/office/imports/{importId}",
            axum::routing::get(get_office_import),
        )
        .route(
            "/v1/office/imports/{importId}/cancel",
            axum::routing::post(cancel_office_import),
        )
        .layer(axum::extract::DefaultBodyLimit::max(MAX_BODY_BYTES))
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StartImportRequest {
    pub blob_id: String,
    /// `xlsx`, `csv`, `pptx` or `docx`.
    pub format: String,
    /// Without it the file's name without its ending.
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub space_id: Option<String>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ImportJobStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportJobError {
    pub code: String,
    pub message: String,
    pub request_id: String,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
pub(crate) struct ImportDroppedFeature {
    /// A fixed key the client translates.
    pub feature: String,
    pub count: u64,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportJobResponse {
    pub id: String,
    pub format: String,
    pub status: ImportJobStatus,
    pub title: String,
    #[schema(required)]
    pub space_id: Option<String>,
    #[schema(required)]
    pub result_asset_id: Option<String>,
    pub dropped: Vec<ImportDroppedFeature>,
    #[schema(required)]
    pub error: Option<ImportJobError>,
    pub created_at: String,
    pub updated_at: String,
    #[schema(required)]
    pub started_at: Option<String>,
    #[schema(required)]
    pub finished_at: Option<String>,
}

impl From<achilles_office::OfficeImportJobView> for ImportJobResponse {
    fn from(view: achilles_office::OfficeImportJobView) -> Self {
        Self {
            id: view.id.to_string(),
            format: view.format,
            status: match view.status {
                OfficeImportJobStatus::Queued => ImportJobStatus::Queued,
                OfficeImportJobStatus::Running => ImportJobStatus::Running,
                OfficeImportJobStatus::Succeeded => ImportJobStatus::Succeeded,
                OfficeImportJobStatus::Failed => ImportJobStatus::Failed,
                OfficeImportJobStatus::Cancelled => ImportJobStatus::Cancelled,
            },
            title: view.title,
            space_id: view.space_id.map(|id| id.to_string()),
            result_asset_id: view.result_asset_id.map(|id| id.to_string()),
            dropped: view
                .dropped
                .into_iter()
                .map(|dropped| ImportDroppedFeature {
                    feature: dropped.feature,
                    count: dropped.count,
                })
                .collect(),
            error: view.error.map(|error| ImportJobError {
                code: error.code,
                message: error.message,
                request_id: error.request_id,
            }),
            created_at: view.created_at,
            updated_at: view.updated_at,
            started_at: view.started_at,
            finished_at: view.finished_at,
        }
    }
}

fn job_response(status: StatusCode, view: achilles_office::OfficeImportJobView) -> Response {
    (status, Json(ImportJobResponse::from(view))).into_response()
}

/// Without object storage there is nothing to import from, as for uploads.
fn imports_of(state: &OrgState) -> Result<Arc<OfficeImports>, ApiError> {
    state.office_imports().ok_or_else(|| {
        ApiError::new(ErrorCode::Unavailable)
            .with_retry_after(60)
            .with_cause("S3 object storage is not configured")
    })
}

fn field(pointer: &str, message: &str) -> ApiError {
    ApiError::from(WorkspaceError::field(pointer, "invalid", message))
}

/// The request with every field parsed, before anything is looked up.
struct Wanted {
    blob_id: Uuid,
    format: OfficeFormat,
    title: Option<String>,
    space_id: Option<Uuid>,
}

fn parse(request: StartImportRequest) -> Result<Wanted, ApiError> {
    let blob_id = parse_uuid("/blobId", &request.blob_id)?;
    let format = OfficeFormat::parse(&request.format)
        .ok_or_else(|| field("/format", "Use xlsx, csv, pptx or docx."))?;
    let title = request
        .title
        .map(|raw| valid_title(&raw))
        .transpose()
        .map_err(ApiError::from)?;
    let space_id = request
        .space_id
        .map(|raw| parse_uuid("/spaceId", &raw))
        .transpose()?;
    Ok(Wanted {
        blob_id,
        format,
        title,
        space_id,
    })
}

/// The answer to a request whose source has a job already: that job when the same person asks
/// for the same thing, so an answer lost on the way can be asked for again.
fn repeated(job: &OfficeImportJob, wanted: &Wanted) -> Result<Response, ApiError> {
    let same = job.format == wanted.format.as_str()
        && job.target_space_id == wanted.space_id
        && wanted
            .title
            .as_ref()
            .is_none_or(|title| *title == job.title);
    if !same {
        return Err(ApiError::new(ErrorCode::Conflict)
            .with_message("This upload is imported already with other values."));
    }
    Ok(job_response(StatusCode::OK, job.view()))
}

/// The title a request without one gets: the file's name without its ending.
fn title_of(filename: &str) -> String {
    let stem = match filename.rsplit_once('.') {
        Some((stem, _)) if !stem.is_empty() => stem,
        _ => filename,
    };
    let visible: String = stem.chars().filter(|char| !char.is_control()).collect();
    let title: String = visible.trim().chars().take(255).collect();
    match title.trim_end() {
        "" => "Untitled".to_owned(),
        title => title.to_owned(),
    }
}

/// Refuses a file that its first bytes show is not of the format: every Office format is a ZIP
/// archive, and a CSV is none of the media types that announce themselves.
async fn check_magic(
    imports: &OfficeImports,
    source: &SourceBlob,
    format: OfficeFormat,
) -> Result<(), ApiError> {
    let key = source.storage_key.as_deref().ok_or_else(|| {
        ApiError::new(ErrorCode::Internal).with_cause("the source blob has no object")
    })?;
    let head = tokio::time::timeout(
        HEAD_READ_TIMEOUT,
        imports.store.read_head(key, sniff::SNIFF_PREFIX_BYTES),
    )
    .await
    .map_err(|_| ApiError::new(ErrorCode::Unavailable).with_retry_after(5))?
    .map_err(|error| {
        ApiError::new(ErrorCode::Unavailable)
            .with_retry_after(5)
            .with_cause(error.to_string())
    })?;
    let fits = if format.is_zip() {
        head.starts_with(ZIP_MAGIC)
    } else {
        sniff::detect_file(&head).is_none()
    };
    if fits {
        Ok(())
    } else {
        Err(OfficeError::UnsupportedMediaType.into())
    }
}

async fn start(
    state: &OrgState,
    imports: &OfficeImports,
    caller: OrgCaller,
    request: StartImportRequest,
) -> Result<Response, ApiError> {
    let OrgCaller(caller) = caller;
    let request_id = caller
        .request_id
        .as_ref()
        .map_or_else(|| Uuid::now_v7().to_string(), ToString::to_string);
    let person = workspace_caller(&caller);
    let wanted = parse(request)?;
    // Before the file is looked at: the source of a finished job may be gone. Before the formats
    // too: a job this server cannot run is still the answer to its request.
    if let Some(job) = imports
        .service
        .find_own_job_by_source(person.org_id, person.user_id, wanted.blob_id)
        .await?
    {
        return repeated(&job, &wanted);
    }
    let closed = imports
        .importers
        .get(wanted.format)
        .is_some_and(|importer| imports.workspace.hooks().is_closed(importer.asset_kind()));
    if imports.importers.get(wanted.format).is_none() || closed {
        return Err(field("/format", "This server cannot import that format."));
    }
    let target = wanted
        .space_id
        .map_or(UploadTargetRef::Drive, UploadTargetRef::Space);
    state
        .workspace_service()
        .check_upload_target(&person, &target)
        .await?;
    let source = imports
        .service
        .source_blob(person.org_id, wanted.blob_id)
        .await?
        .filter(|source| source.uploaded_by == Some(person.user_id))
        .ok_or_else(|| ApiError::new(ErrorCode::NotFound))?;
    if !source.ready {
        return Err(
            ApiError::new(ErrorCode::Conflict).with_message("This upload is not ready to use yet.")
        );
    }
    if u64::try_from(source.size_bytes)
        .is_ok_and(|size| size > wanted.format.limits().max_compressed_bytes)
    {
        return Err(OfficeError::PayloadTooLarge.into());
    }
    check_magic(imports, &source, wanted.format).await?;
    let queued = imports
        .service
        .enqueue(&NewImport {
            org_id: person.org_id,
            created_by: person.user_id,
            source_blob_id: wanted.blob_id,
            format: wanted.format,
            target_space_id: wanted.space_id,
            title: wanted
                .title
                .clone()
                .unwrap_or_else(|| title_of(&source.filename)),
            request_id,
        })
        .await;
    match queued {
        Ok(view) => {
            imports.wake.notify_one();
            Ok(job_response(StatusCode::ACCEPTED, view))
        }
        // The same request twice at once: the loser reads the job of the winner.
        Err(OfficeError::Conflict) => {
            match imports
                .service
                .find_own_job_by_source(person.org_id, person.user_id, wanted.blob_id)
                .await?
            {
                Some(job) => repeated(&job, &wanted),
                None => Err(OfficeError::Conflict.into()),
            }
        }
        Err(error) => Err(error.into()),
    }
}

/// The job of `raw_id`, only for the person who started it.
async fn own_job(
    imports: &OfficeImports,
    caller: &OrgCaller,
    raw_id: &str,
) -> Result<OfficeImportJob, ApiError> {
    let job_id = parse_uuid("/importId", raw_id)?;
    imports
        .service
        .find_job(caller.0.org_id, job_id)
        .await?
        .filter(|job| job.created_by == caller.0.user_id)
        .ok_or_else(|| ApiError::new(ErrorCode::NotFound))
}

async fn cancel(
    imports: &OfficeImports,
    caller: &OrgCaller,
    raw_id: &str,
) -> Result<Response, ApiError> {
    let job = own_job(imports, caller, raw_id).await?;
    let finished =
        || ApiError::new(ErrorCode::Conflict).with_message("This import has finished already.");
    if job.status.is_terminal() {
        return Err(finished());
    }
    let view = imports.service.cancel_job(job.org_id, job.id).await?;
    // It may have finished between the read and the lock.
    if view.status != OfficeImportJobStatus::Cancelled {
        return Err(finished());
    }
    Ok(job_response(StatusCode::OK, view))
}

#[utoipa::path(
    post,
    path = "/v1/office/imports",
    request_body = StartImportRequest,
    responses(
        (status = 200, description = "The job this request started before", body = ImportJobResponse),
        (status = 202, description = "Import queued", body = ImportJobResponse),
        (
            status = 400,
            description = "Invalid body or field, or a format this server does not offer",
            body = ErrorEnvelope
        ),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not add there", body = ErrorEnvelope),
        (status = 404, description = "No such upload of the caller, or no such Space", body = ErrorEnvelope),
        (status = 409, description = "Upload not ready, in use, or imported with other values; or the storage quota is full", body = ErrorEnvelope),
        (status = 413, description = "The file is too large", body = ErrorEnvelope),
        (status = 415, description = "The file is not of that format", body = ErrorEnvelope),
        (status = 429, description = "Too many imports waiting", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
        (status = 503, description = "Object storage is not available", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn start_office_import(
    State(state): State<OrgState>,
    caller: OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let imports = match imports_of(&state) {
        Ok(imports) => imports,
        Err(err) => return err.into_response(),
    };
    let request: StartImportRequest = match read_json_exact(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    start(&state, &imports, caller, request)
        .await
        .unwrap_or_else(IntoResponse::into_response)
}

#[utoipa::path(
    get,
    path = "/v1/office/imports/{importId}",
    params(("importId" = String, Path, description = "Import job id")),
    responses(
        (status = 200, description = "The job", body = ImportJobResponse),
        (status = 400, description = "Invalid job id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "No such job of the caller", body = ErrorEnvelope),
        (status = 503, description = "Object storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn get_office_import(
    State(state): State<OrgState>,
    caller: OrgCaller,
    Path(raw_id): Path<String>,
) -> Response {
    let found = match imports_of(&state) {
        Ok(imports) => own_job(&imports, &caller, &raw_id).await,
        Err(err) => Err(err),
    };
    match found {
        Ok(job) => job_response(StatusCode::OK, job.view()),
        Err(err) => err.into_response(),
    }
}

#[utoipa::path(
    post,
    path = "/v1/office/imports/{importId}/cancel",
    params(("importId" = String, Path, description = "Import job id")),
    responses(
        (status = 200, description = "The cancelled job", body = ImportJobResponse),
        (status = 400, description = "Invalid job id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "No such job of the caller", body = ErrorEnvelope),
        (status = 409, description = "The job has finished", body = ErrorEnvelope),
        (status = 503, description = "Object storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn cancel_office_import(
    State(state): State<OrgState>,
    caller: OrgCaller,
    Path(raw_id): Path<String>,
) -> Response {
    let cancelled = match imports_of(&state) {
        Ok(imports) => cancel(&imports, &caller, &raw_id).await,
        Err(err) => Err(err),
    };
    cancelled.unwrap_or_else(IntoResponse::into_response)
}
