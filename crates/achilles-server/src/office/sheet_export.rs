//! `POST /v1/sheets/{assetId}/exports`: a stored sheet as a file. The office child renders it, and
//! `store_export` judges the caller again before a URL leaves.

use std::sync::Arc;

use achilles_core::asset_kind::AssetKind;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use achilles_office::{OfficeError, OfficeFormat};
use achilles_sheet_files::{EXPORT_CSV, EXPORT_CSV_LIMITS};
use achilles_sheets::project;
use achilles_workspace::{WorkspaceCaller, WorkspaceError};
use axum::body::Body;
use axum::extract::{Extension, Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use bytes::Bytes;
use serde::Deserialize;
use yrs::{Doc, ReadTxn, StateVector, Transact};

use super::exports::{DroppedFeature, ExportServices, OfficeExportView, store_export};
use crate::auth::Session;
use crate::body_limit::MAX_BODY_BYTES;
use crate::crdt::CrdtState;
use crate::crdt::handlers::{parse_asset_id, require_document_access, with_merged_state};
use crate::middleware::ErrorEnvelope;
use crate::workspace::read_json_exact;

/// What a client waits before it asks again when this server cannot export.
const NO_EXPORT_RETRY_SECONDS: u64 = 10;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(create_sheet_export),
    components(schemas(CreateSheetExportRequest, OfficeExportView, DroppedFeature))
)]
struct SheetExportDoc;

pub(super) fn openapi() -> utoipa::openapi::OpenApi {
    <SheetExportDoc as utoipa::OpenApi>::openapi()
}

pub(crate) fn router() -> Router<CrdtState> {
    Router::new()
        .route("/v1/sheets/{assetId}/exports", post(create_sheet_export))
        .layer(axum::extract::DefaultBodyLimit::max(MAX_BODY_BYTES))
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateSheetExportRequest {
    /// `csv`. `xlsx` is not offered yet.
    pub format: String,
    /// The sheet a `csv` holds: required for it, and refused for `xlsx`.
    #[serde(default)]
    pub sheet_id: Option<String>,
}

fn field(pointer: &str, message: &str) -> ApiError {
    ApiError::from(WorkspaceError::field(pointer, "invalid", message))
}

/// The id of the sheet a CSV is asked of.
fn wanted_sheet(request: CreateSheetExportRequest) -> Result<String, ApiError> {
    match (OfficeFormat::parse(&request.format), request.sheet_id) {
        (Some(OfficeFormat::Csv), Some(sheet_id)) => Ok(sheet_id),
        (Some(OfficeFormat::Csv), None) => Err(field("/sheetId", "Name the sheet to export.")),
        (Some(OfficeFormat::Xlsx), Some(_)) => Err(field("/sheetId", "Leave it out for xlsx.")),
        _ => Err(field("/format", "Use csv.")),
    }
}

/// The name of the sheet, and the state the child reads it from.
fn stored_sheet(doc: &Doc, sheet_id: &str) -> Result<(String, Vec<u8>), ApiError> {
    let workbook =
        project(doc).map_err(|error| ApiError::new(ErrorCode::Internal).with_cause(error))?;
    let sheet = workbook
        .sheets
        .into_iter()
        .find(|sheet| sheet.id == sheet_id);
    let Some(sheet) = sheet else {
        return Err(field("/sheetId", "The document has no such sheet."));
    };
    let state = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    Ok((sheet.name, state))
}

fn child_refusal(error: OfficeError) -> ApiError {
    match error {
        // The sheet was found, so what the child refuses is a document this server accepted.
        OfficeError::Invalid => ApiError::new(ErrorCode::Internal)
            .with_cause("the export child refused a stored sheet document"),
        other => other.into(),
    }
}

/// The access check comes first, so nothing is waited for or loaded for a caller without the
/// sheet. The export then has its person's turn and one job slot until the file is stored.
async fn export(
    state: &CrdtState,
    session: &Session,
    request_id: Option<RequestId>,
    raw_asset_id: &str,
    headers: &HeaderMap,
    body: Body,
) -> Result<OfficeExportView, ApiError> {
    let asset_id = parse_asset_id(raw_asset_id)?;
    let sheet_id = wanted_sheet(read_json_exact(headers, body).await?)?;
    if require_document_access(state, &session.ctx, asset_id)
        .await?
        .kind
        != AssetKind::Sheet
    {
        return Err(ApiError::new(ErrorCode::NotFound));
    }
    let off = || ApiError::new(ErrorCode::Unavailable).with_retry_after(NO_EXPORT_RETRY_SECONDS);
    let services: &ExportServices = state.office_exports.as_deref().ok_or_else(off)?;
    let child = services.child.as_deref().ok_or_else(off)?;
    let turn = services.begin_export(session.ctx.user_id).await?;

    let wanted = sheet_id.clone();
    let read = move |doc: &Doc| stored_sheet(doc, &wanted);
    let (_, sheet) = with_merged_state(state, session.ctx.org_id, asset_id, read).await?;
    let (name, stored) = sheet?;
    let csv = child
        .run(
            Arc::clone(&turn),
            EXPORT_CSV,
            &[&sheet_id],
            stored,
            EXPORT_CSV_LIMITS,
        )
        .await
        .map_err(child_refusal)?;
    let caller = WorkspaceCaller::from_session(&session.ctx, request_id);
    let view = store_export(
        &services.blobs,
        &state.workspace,
        &caller,
        asset_id,
        AssetKind::Sheet,
        OfficeFormat::Csv,
        |title| format!("{title} - {name}.csv"),
        Bytes::from(csv),
        Vec::new(),
    )
    .await?;
    drop(turn);
    Ok(view)
}

/// Makes a file from a stored sheet and answers where to download it for 300 seconds.
#[utoipa::path(
    post,
    path = "/v1/sheets/{assetId}/exports",
    params(("assetId" = String, Path, description = "Sheet asset ID (UUID)")),
    request_body = CreateSheetExportRequest,
    responses(
        (status = 201, description = "The stored file and its download URL", body = OfficeExportView),
        (status = 400, description = "Wrong assetId or body, or no sheet with that id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin is not allowed, or the caller was deactivated", body = ErrorEnvelope),
        (status = 404, description = "Not a Sheet, or missing, foreign, trashed or not viewable", body = ErrorEnvelope),
        (status = 413, description = "The file is too large, or takes too much to make", body = ErrorEnvelope),
        (status = 415, description = "The body is not JSON", body = ErrorEnvelope),
        (
            status = 429,
            description = "The caller has another export running, of any format",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
        (
            status = 503,
            description = "The server is busy or has no exports",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn create_sheet_export(
    State(state): State<CrdtState>,
    session: Session,
    request_id: Option<Extension<RequestId>>,
    Path(raw_asset_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let request_id = request_id.map(|Extension(id)| id);
    match export(&state, &session, request_id, &raw_asset_id, &headers, body).await {
        Ok(view) => (
            StatusCode::CREATED,
            [(header::CACHE_CONTROL, "no-store")],
            Json(view),
        )
            .into_response(),
        Err(err) => err.into_response(),
    }
}
