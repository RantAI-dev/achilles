//! `GET /v1/docs/{assetId}/markdown`: a Doc as a Markdown file
//! (docs/doc-comments.md "Markdown export").

use achilles_blobs::{ContentDisposition, content_disposition_for};
use achilles_core::asset_kind::AssetKind;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use achilles_docs::export::{MarkdownError, document_markdown};
use achilles_workspace::WorkspaceCaller;
use axum::extract::{Extension, Path, State};
use axum::http::{HeaderValue, header};
use axum::response::{IntoResponse, Response};

use crate::auth::Session;
use crate::crdt::CrdtState;
use crate::crdt::handlers::{parse_asset_id, require_document_access, with_merged_state};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(paths(export_markdown))]
pub(super) struct ExportDoc;

fn refusal(err: MarkdownError) -> ApiError {
    match err {
        MarkdownError::TooLarge => ApiError::new(ErrorCode::PayloadTooLarge)
            .with_message("The document is too large to export as one Markdown file."),
        other => ApiError::new(ErrorCode::Internal).with_cause(other),
    }
}

/// The committed document rendered under a merge slot, then the caller judged again: nothing
/// leaves unless the audit row of this export committed.
async fn export(
    state: &CrdtState,
    session: &Session,
    request_id: Option<RequestId>,
    raw_asset_id: &str,
) -> Result<Response, ApiError> {
    let asset_id = parse_asset_id(raw_asset_id)?;
    // A first look, so nothing is loaded for a caller without the document.
    if require_document_access(state, &session.ctx, asset_id)
        .await?
        .kind
        != AssetKind::Doc
    {
        return Err(ApiError::new(ErrorCode::NotFound));
    }
    let (_, rendered) =
        with_merged_state(state, session.ctx.org_id, asset_id, document_markdown).await?;
    let markdown = rendered.map_err(refusal)?;
    let caller = WorkspaceCaller::from_session(&session.ctx, request_id);
    let title = state.workspace.record_doc_export(&caller, asset_id).await?;
    let name = content_disposition_for(ContentDisposition::Attachment, &format!("{title}.md"));
    let name = HeaderValue::try_from(name)
        .map_err(|err| ApiError::new(ErrorCode::Internal).with_cause(err))?;
    Ok((
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/markdown; charset=utf-8"),
            ),
            (header::CONTENT_DISPOSITION, name),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        markdown,
    )
        .into_response())
}

/// Downloads a Doc as a Markdown file: images are their alt text, comments are left out.
#[utoipa::path(
    get,
    context_path = "/v1/docs",
    path = "/{assetId}/markdown",
    params(("assetId" = String, Path, description = "Document asset ID (UUID)")),
    responses(
        (
            status = 200,
            description = "The document as a Markdown file",
            content_type = "text/markdown",
            headers(
                ("Content-Disposition" = String, description = "attachment, named after the document"),
                ("Cache-Control" = String, description = "no-store")
            )
        ),
        (status = 400, description = "Path assetId is not a valid UUID", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller was deactivated", body = ErrorEnvelope),
        (status = 404, description = "Not a Doc, or missing, foreign, trashed or not viewable", body = ErrorEnvelope),
        (status = 413, description = "The document is too large to export", body = ErrorEnvelope),
        (
            status = 503,
            description = "Too many state merges at once",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn export_markdown(
    State(state): State<CrdtState>,
    session: Session,
    request_id: Option<Extension<RequestId>>,
    Path(raw_asset_id): Path<String>,
) -> Response {
    let request_id = request_id.map(|Extension(id)| id);
    match export(&state, &session, request_id, &raw_asset_id).await {
        Ok(file) => file,
        Err(err) => err.into_response(),
    }
}
