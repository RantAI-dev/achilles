//! `POST /v1/docs/{assetId}/exports`: a Doc as a Word file, behind a download link.

use std::collections::BTreeSet;
use std::sync::Arc;

use achilles_core::asset_kind::AssetKind;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use achilles_doc_codec::{PmNode, blob_refs};
use achilles_docs::comments::service::DocsCommentsService;
use achilles_docs::export::{MarkdownError, document_content};
use achilles_office::docx::{
    EXPORT_DOCX, EXPORT_DOCX_LIMITS, InputPicture, MAX_DOCX_BYTES, export_input, xml_bound,
};
use achilles_office::format::OfficeFormat;
use achilles_office::{ImportPayload, OfficeError};
use achilles_workspace::WorkspaceCaller;
use axum::Json;
use axum::body::Body;
use axum::extract::{Extension, Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

use crate::auth::Session;
use crate::crdt::CrdtState;
use crate::crdt::handlers::{parse_asset_id, require_document_access, with_merged_state};
use crate::middleware::ErrorEnvelope;
use crate::office::exports::{DroppedFeature, ExportServices, OfficeExportView, store_export};
use crate::office::pictures::{ExportPicture, export_pictures};
use crate::workspace::read_json_exact;

/// What a client waits before it asks again when this server cannot export.
const NO_EXPORT_RETRY_SECONDS: u64 = 10;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(export_docx),
    components(schemas(DocExportRequest, OfficeExportView, DroppedFeature))
)]
pub(super) struct ExportDocx;

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct DocExportRequest {
    /// `docx`.
    #[schema(value_type = String, required = true)]
    format: Option<Value>,
}

fn check_format(request: &DocExportRequest) -> Result<(), ApiError> {
    if request.format.as_ref().and_then(Value::as_str) == Some("docx") {
        return Ok(());
    }
    Err(ApiError::invalid(vec![FieldError {
        field: "/format".to_owned(),
        code: "invalid".to_owned(),
        message: "Use docx.".to_owned(),
    }]))
}

fn read_refusal(err: MarkdownError) -> ApiError {
    match err {
        MarkdownError::TooLarge => too_large(),
        other => ApiError::new(ErrorCode::Internal).with_cause(other),
    }
}

fn too_large() -> ApiError {
    ApiError::new(ErrorCode::PayloadTooLarge)
        .with_message("The document is too large to export as one Word file.")
}

/// The child's input is ours, so a file it calls invalid is our fault.
fn child_refusal(err: OfficeError) -> ApiError {
    match err {
        OfficeError::PayloadTooLarge => too_large(),
        OfficeError::Overloaded { .. } => err.into(),
        other => ApiError::new(ErrorCode::Internal).with_cause(other),
    }
}

/// What the Doc says as nodes, the blobs its pictures name and how large its XML can get.
struct Read {
    doc: PmNode,
    blobs: Vec<Uuid>,
    xml_bytes: u64,
}

async fn read_doc(state: &CrdtState, org_id: Uuid, asset_id: Uuid) -> Result<Read, ApiError> {
    let (_, read) = with_merged_state(state, org_id, asset_id, |doc| {
        document_content(doc).map(|doc| Read {
            blobs: blob_refs(&doc)
                .iter()
                .filter_map(|id| id.parse().ok())
                .collect::<BTreeSet<Uuid>>()
                .into_iter()
                .collect(),
            xml_bytes: xml_bound(&doc),
            doc,
        })
    })
    .await?;
    read.map_err(read_refusal)
}

fn input_picture(picture: ExportPicture) -> InputPicture {
    InputPicture {
        src: format!("/v1/blobs/{}", picture.blob_id),
        width: picture.width,
        height: picture.height,
        data: picture.bytes,
    }
}

/// The access check comes first, so nothing is loaded for a caller without the Doc. The export
/// then has its person's turn and one job slot until the file is stored. The pictures are judged against this Doc only, and
/// [`store_export`] judges the caller again before and after the store.
async fn export(
    state: &CrdtState,
    session: &Session,
    request_id: Option<RequestId>,
    asset_id: Uuid,
) -> Result<OfficeExportView, ApiError> {
    if require_document_access(state, &session.ctx, asset_id)
        .await?
        .kind
        != AssetKind::Doc
    {
        return Err(ApiError::new(ErrorCode::NotFound));
    }
    let off = || ApiError::new(ErrorCode::Unavailable).with_retry_after(NO_EXPORT_RETRY_SECONDS);
    let services: &ExportServices = state.office_exports.as_deref().ok_or_else(off)?;
    let child = services.child.as_deref().ok_or_else(off)?;
    let turn = services.begin_export(session.ctx.user_id).await?;

    let caller = WorkspaceCaller::from_session(&session.ctx, request_id);
    let read = read_doc(state, caller.org_id, asset_id).await?;
    let comments = DocsCommentsService::new(
        services.pool.clone(),
        Arc::clone(&services.perm),
        state.workspace.clone(),
        AssetKind::Doc,
    )
    .count_readable(&caller, asset_id)
    .await?;

    let room = MAX_DOCX_BYTES
        .checked_sub(read.xml_bytes)
        .ok_or_else(too_large)?;
    let pictures = export_pictures(
        &state.workspace,
        services.store.as_ref(),
        &caller,
        asset_id,
        AssetKind::Doc,
        &read.blobs,
        room,
    )
    .await?;
    let input = export_input(&read.doc, pictures.into_iter().map(input_picture).collect())
        .map_err(child_refusal)?;
    let answer = child
        .run(
            Arc::clone(&turn),
            EXPORT_DOCX,
            &[],
            input,
            EXPORT_DOCX_LIMITS,
        )
        .await
        .and_then(ImportPayload::decode)
        .map_err(child_refusal)?;

    let dropped = std::iter::once(("comments".to_owned(), comments))
        .filter(|(_, count)| *count > 0)
        .chain(answer.dropped.into_iter().map(|d| (d.feature, d.count)))
        .map(|(feature, count)| DroppedFeature { feature, count })
        .collect();
    let view = store_export(
        &services.blobs,
        &state.workspace,
        &caller,
        asset_id,
        AssetKind::Doc,
        OfficeFormat::Docx,
        |title| format!("{title}.docx"),
        Bytes::from(answer.payload),
        dropped,
    )
    .await?;
    drop(turn);
    Ok(view)
}

/// Writes a Doc as a Word file and answers where to fetch it for 300 seconds. What the file does
/// not hold is in `dropped`: `comments`, `images`, `internalLinks`.
#[utoipa::path(
    post,
    context_path = "/v1/docs",
    path = "/{assetId}/exports",
    params(("assetId" = String, Path, description = "Document asset ID (UUID)")),
    request_body = DocExportRequest,
    responses(
        (status = 201, description = "The stored file", body = OfficeExportView),
        (status = 400, description = "Path assetId is not a UUID, `format` is not `docx` or the body has another field", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller was deactivated, or the request origin is not allowed", body = ErrorEnvelope),
        (status = 404, description = "Not a Doc, or missing, foreign, trashed or not viewable", body = ErrorEnvelope),
        (status = 413, description = "The document with its pictures is over 100 MiB", body = ErrorEnvelope),
        (status = 415, description = "The body is not JSON", body = ErrorEnvelope),
        (
            status = 429,
            description = "Too many exports",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
        (
            status = 503,
            description = "No job slot free, object storage not answering, or no export on this server",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn export_docx(
    State(state): State<CrdtState>,
    session: Session,
    request_id: Option<Extension<RequestId>>,
    Path(raw_asset_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let request_id = request_id.map(|Extension(id)| id);
    let answer = async {
        let asset_id = parse_asset_id(&raw_asset_id)?;
        check_format(&read_json_exact(&headers, body).await?)?;
        export(&state, &session, request_id, asset_id).await
    };
    match answer.await {
        Ok(view) => (
            StatusCode::CREATED,
            [(header::CACHE_CONTROL, "no-store")],
            Json(view),
        )
            .into_response(),
        Err(err) => err.into_response(),
    }
}
