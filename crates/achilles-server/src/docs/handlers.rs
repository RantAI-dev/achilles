//! HTTP handlers for Docs comments, mentions, and mention candidates.
//! Built without any string literal containing `/v1/docs/` so `rust_reads_test.sh`
//! never treats route patterns as reads of the repository `docs/` directory.

use achilles_core::error::{ApiError, FieldError};
use achilles_core::idempotency::extract_idempotency_header;
use achilles_docs::comments::{
    Anchor, CommentsError, CreateCommentInput, CreateThreadInput, EditCommentInput, MentionScope,
    ThreadFilter,
};
use achilles_workspace::spaces::parse_limit;
use axum::Json;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use uuid::Uuid;

use super::types::{
    AnchorRequest, AnchorResponse, CandidatePageResponse, CandidateResponse, CommentAccessResponse,
    CommentPageResponse, CommentResponse, CreateCommentRequest, CreateThreadRequest,
    NotifyMentionsRequest, PatchCommentRequest, PersonRefResponse, ResolveThreadRequest,
    ThreadAccessResponse, ThreadPageResponse, ThreadResponse,
};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};
use crate::workspace::{query_value, read_json_exact, workspace_caller};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_threads,
        create_thread,
        get_thread,
        resolve_thread,
        list_comments,
        create_comment,
        get_comment,
        edit_comment,
        delete_comment,
        mention_candidates,
        notify_mentions,
    ),
    components(schemas(
        AnchorRequest,
        CreateThreadRequest,
        ResolveThreadRequest,
        CreateCommentRequest,
        PatchCommentRequest,
        NotifyMentionsRequest,
        AnchorResponse,
        PersonRefResponse,
        CommentAccessResponse,
        ThreadAccessResponse,
        CommentResponse,
        ThreadResponse,
        ThreadPageResponse,
        CommentPageResponse,
        CandidateResponse,
        CandidatePageResponse,
    ))
)]
pub(super) struct DocsDoc;

fn parse_path_uuid(field: &str, raw: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw).map_err(|_| {
        ApiError::invalid(vec![FieldError {
            field: field.to_owned(),
            code: "invalid".to_owned(),
            message: "Use a valid UUID.".to_owned(),
        }])
    })
}

fn parse_status(raw: Option<&str>) -> Result<ThreadFilter, ApiError> {
    match raw {
        None => Ok(ThreadFilter::Open),
        Some(text) => ThreadFilter::parse(text).ok_or_else(|| {
            ApiError::invalid(vec![FieldError {
                field: "status".to_owned(),
                code: "invalid".to_owned(),
                message: "Status must be open, resolved or all.".to_owned(),
            }])
        }),
    }
}

fn parse_scope(raw: Option<&str>) -> Result<MentionScope, ApiError> {
    match raw {
        None | Some("") => Ok(MentionScope::Comments),
        Some(text) => MentionScope::parse(text).ok_or_else(|| {
            ApiError::invalid(vec![FieldError {
                field: "scope".to_owned(),
                code: "invalid".to_owned(),
                message: "Scope must be comments or document.".to_owned(),
            }])
        }),
    }
}

/// Lists comment threads on a document, newest first.
#[utoipa::path(
    get,
    context_path = "/v1/docs",
    path = "/{assetId}/comment-threads",
    params(
        ("assetId" = String, Path, description = "Document asset ID (UUID)"),
        ("status" = Option<String>, Query, description = "Filter: open (default), resolved, or all"),
        ("limit" = Option<String>, Query, description = "Page size (default 50, max 100)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of comment threads", body = ThreadPageResponse),
        (status = 400, description = "Invalid assetId, status, limit, or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Viewer cannot read document comments", body = ErrorEnvelope),
        (status = 404, description = "Document not found, trashed, or not viewable", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_threads(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    uri: Uri,
) -> Response {
    let asset_id = match parse_path_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let status = match parse_status(query_value(&uri, "status").as_deref()) {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let limit = match parse_limit(query_value(&uri, "limit").as_deref()) {
        Ok(l) => l,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let cursor = query_value(&uri, "cursor");
    let caller = workspace_caller(&caller);
    match state
        .docs_comments_service()
        .list_threads(&caller, asset_id, status, limit, cursor.as_deref())
        .await
    {
        Ok(page) => (
            StatusCode::OK,
            Json(ThreadPageResponse {
                data: page.data.into_iter().map(ThreadResponse::from).collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Creates a new anchored comment thread on a document.
#[utoipa::path(
    post,
    context_path = "/v1/docs",
    path = "/{assetId}/comment-threads",
    params(
        ("assetId" = String, Path, description = "Document asset ID (UUID)"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional; 1-128 chars of [A-Za-z0-9._-], not starting with sys."),
    ),
    request_body = CreateThreadRequest,
    responses(
        (status = 201, description = "Comment thread created", body = ThreadResponse),
        (status = 400, description = "Invalid path, body, anchor, or mentions", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not a commenter or is deactivated", body = ErrorEnvelope),
        (status = 404, description = "Document not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Document is trashed or Idempotency-Key conflicts", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_thread(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_path_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let req: CreateThreadRequest = match read_json_exact(&headers, body).await {
        Ok(req) => req,
        Err(err) => return err.into_response(),
    };
    let key = extract_idempotency_header(&headers);
    let caller = workspace_caller(&caller);
    let input = CreateThreadInput {
        anchor: Anchor {
            start: req.anchor.start,
            end: req.anchor.end,
        },
        generation: req.generation,
        quoted_text: req.quoted_text,
        body: req.body,
        mention_user_ids: req.mention_user_ids,
    };
    match state
        .docs_comments_service()
        .create_thread(&caller, asset_id, input, key)
        .await
    {
        Ok(thread) => (StatusCode::CREATED, Json(ThreadResponse::from(thread))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Reads one comment thread on a document.
#[utoipa::path(
    get,
    context_path = "/v1/docs",
    path = "/{assetId}/comment-threads/{threadId}",
    params(
        ("assetId" = String, Path, description = "Document asset ID (UUID)"),
        ("threadId" = String, Path, description = "Thread ID (UUID)"),
    ),
    responses(
        (status = 200, description = "Comment thread", body = ThreadResponse),
        (status = 400, description = "Invalid assetId or threadId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Viewer cannot read document comments", body = ErrorEnvelope),
        (status = 404, description = "Document or thread not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_thread(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_thread_id)): Path<(String, String)>,
) -> Response {
    let asset_id = match parse_path_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let thread_id = match parse_path_uuid("/threadId", &raw_thread_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .docs_comments_service()
        .get_thread(&caller, asset_id, thread_id)
        .await
    {
        Ok(thread) => (StatusCode::OK, Json(ThreadResponse::from(thread))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Resolves or reopens a comment thread idempotently.
#[utoipa::path(
    patch,
    context_path = "/v1/docs",
    path = "/{assetId}/comment-threads/{threadId}",
    params(
        ("assetId" = String, Path, description = "Document asset ID (UUID)"),
        ("threadId" = String, Path, description = "Thread ID (UUID)"),
    ),
    request_body = ResolveThreadRequest,
    responses(
        (status = 200, description = "Updated comment thread", body = ThreadResponse),
        (status = 400, description = "Invalid path or body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller may not resolve this thread", body = ErrorEnvelope),
        (status = 404, description = "Document or thread not found", body = ErrorEnvelope),
        (status = 409, description = "Document is trashed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn resolve_thread(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_path_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let thread_id = match parse_path_uuid("/threadId", &raw_thread_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let req: ResolveThreadRequest = match read_json_exact(&headers, body).await {
        Ok(req) => req,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .docs_comments_service()
        .set_thread_resolved(&caller, asset_id, thread_id, req.is_resolved)
        .await
    {
        Ok(thread) => (StatusCode::OK, Json(ThreadResponse::from(thread))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists comments in a thread, oldest first (root comment included).
#[utoipa::path(
    get,
    context_path = "/v1/docs",
    path = "/{assetId}/comment-threads/{threadId}/comments",
    params(
        ("assetId" = String, Path, description = "Document asset ID (UUID)"),
        ("threadId" = String, Path, description = "Thread ID (UUID)"),
        ("limit" = Option<String>, Query, description = "Page size (default 50, max 100)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of comments", body = CommentPageResponse),
        (status = 400, description = "Invalid path, limit, or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Viewer cannot read document comments", body = ErrorEnvelope),
        (status = 404, description = "Document or thread not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_comments(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_thread_id)): Path<(String, String)>,
    uri: Uri,
) -> Response {
    let asset_id = match parse_path_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let thread_id = match parse_path_uuid("/threadId", &raw_thread_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let limit = match parse_limit(query_value(&uri, "limit").as_deref()) {
        Ok(l) => l,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let cursor = query_value(&uri, "cursor");
    let caller = workspace_caller(&caller);
    match state
        .docs_comments_service()
        .list_comments(&caller, asset_id, thread_id, limit, cursor.as_deref())
        .await
    {
        Ok(page) => (
            StatusCode::OK,
            Json(CommentPageResponse {
                data: page.data.into_iter().map(CommentResponse::from).collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Posts a reply comment in a thread, reopening the thread if resolved.
#[utoipa::path(
    post,
    context_path = "/v1/docs",
    path = "/{assetId}/comment-threads/{threadId}/comments",
    params(
        ("assetId" = String, Path, description = "Document asset ID (UUID)"),
        ("threadId" = String, Path, description = "Thread ID (UUID)"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional; 1-128 chars of [A-Za-z0-9._-], not starting with sys."),
    ),
    request_body = CreateCommentRequest,
    responses(
        (status = 201, description = "Reply comment created", body = CommentResponse),
        (status = 400, description = "Invalid path, body, or mentions", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not a commenter or is deactivated", body = ErrorEnvelope),
        (status = 404, description = "Document or thread not found", body = ErrorEnvelope),
        (status = 409, description = "Document is trashed or Idempotency-Key conflicts", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_comment(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_path_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let thread_id = match parse_path_uuid("/threadId", &raw_thread_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let req: CreateCommentRequest = match read_json_exact(&headers, body).await {
        Ok(req) => req,
        Err(err) => return err.into_response(),
    };
    let key = extract_idempotency_header(&headers);
    let caller = workspace_caller(&caller);
    let input = CreateCommentInput {
        body: req.body,
        mention_user_ids: req.mention_user_ids,
    };
    match state
        .docs_comments_service()
        .create_comment(&caller, asset_id, thread_id, input, key)
        .await
    {
        Ok(comment) => (StatusCode::CREATED, Json(CommentResponse::from(comment))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Reads one comment on a document.
#[utoipa::path(
    get,
    context_path = "/v1/docs",
    path = "/{assetId}/comments/{commentId}",
    params(
        ("assetId" = String, Path, description = "Document asset ID (UUID)"),
        ("commentId" = String, Path, description = "Comment ID (UUID)"),
    ),
    responses(
        (status = 200, description = "Comment details", body = CommentResponse),
        (status = 400, description = "Invalid assetId or commentId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Viewer cannot read document comments", body = ErrorEnvelope),
        (status = 404, description = "Document or comment not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_comment(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_comment_id)): Path<(String, String)>,
) -> Response {
    let asset_id = match parse_path_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let comment_id = match parse_path_uuid("/commentId", &raw_comment_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .docs_comments_service()
        .get_comment(&caller, asset_id, comment_id)
        .await
    {
        Ok(comment) => (StatusCode::OK, Json(CommentResponse::from(comment))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Edits a comment's body and optionally replaces its mentions (author only).
#[utoipa::path(
    patch,
    context_path = "/v1/docs",
    path = "/{assetId}/comments/{commentId}",
    params(
        ("assetId" = String, Path, description = "Document asset ID (UUID)"),
        ("commentId" = String, Path, description = "Comment ID (UUID)"),
    ),
    request_body = PatchCommentRequest,
    responses(
        (status = 200, description = "Updated comment", body = CommentResponse),
        (status = 400, description = "Invalid path, body, or mentions", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller may not edit this comment", body = ErrorEnvelope),
        (status = 404, description = "Document or comment not found", body = ErrorEnvelope),
        (status = 409, description = "Document is trashed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn edit_comment(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_comment_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_path_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let comment_id = match parse_path_uuid("/commentId", &raw_comment_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let req: PatchCommentRequest = match read_json_exact(&headers, body).await {
        Ok(req) => req,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    let input = EditCommentInput {
        body: req.body,
        mention_user_ids: req.mention_user_ids,
    };
    match state
        .docs_comments_service()
        .edit_comment(&caller, asset_id, comment_id, input)
        .await
    {
        Ok(comment) => (StatusCode::OK, Json(CommentResponse::from(comment))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Hard-deletes a reply comment, or deletes the entire thread when given its root comment.
#[utoipa::path(
    delete,
    context_path = "/v1/docs",
    path = "/{assetId}/comments/{commentId}",
    params(
        ("assetId" = String, Path, description = "Document asset ID (UUID)"),
        ("commentId" = String, Path, description = "Comment ID (UUID)"),
    ),
    responses(
        (status = 204, description = "Comment or thread deleted"),
        (status = 400, description = "Invalid assetId or commentId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller may not delete this comment", body = ErrorEnvelope),
        (status = 404, description = "Document or comment not found", body = ErrorEnvelope),
        (status = 409, description = "Document is trashed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn delete_comment(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_comment_id)): Path<(String, String)>,
) -> Response {
    let asset_id = match parse_path_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let comment_id = match parse_path_uuid("/commentId", &raw_comment_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .docs_comments_service()
        .delete_comment(&caller, asset_id, comment_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists mention candidates for a document in display name order (up to 10 per page).
#[utoipa::path(
    get,
    context_path = "/v1/docs",
    path = "/{assetId}/mention-candidates",
    params(
        ("assetId" = String, Path, description = "Document asset ID (UUID)"),
        ("scope" = Option<String>, Query, description = "comments (default) or document"),
        ("q" = Option<String>, Query, description = "Case-insensitive display name substring"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of mention candidates", body = CandidatePageResponse),
        (status = 400, description = "Invalid assetId, scope, q, or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller lacks commenter/editor access for this scope", body = ErrorEnvelope),
        (status = 404, description = "Document not found, trashed, or not viewable", body = ErrorEnvelope),
    )
)]
pub(crate) async fn mention_candidates(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    uri: Uri,
) -> Response {
    let asset_id = match parse_path_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let scope = match parse_scope(query_value(&uri, "scope").as_deref()) {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let q = query_value(&uri, "q");
    let cursor = query_value(&uri, "cursor");
    let caller = workspace_caller(&caller);
    match state
        .docs_comments_service()
        .mention_candidates(&caller, asset_id, scope, q.as_deref(), cursor.as_deref())
        .await
    {
        Ok(page) => (
            StatusCode::OK,
            Json(CandidatePageResponse {
                data: page.data.into_iter().map(CandidateResponse::from).collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Notifies users mentioned in the body of a document (editors only).
#[utoipa::path(
    post,
    context_path = "/v1/docs",
    path = "/{assetId}/mentions",
    params(
        ("assetId" = String, Path, description = "Document asset ID (UUID)"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional; 1-128 chars of [A-Za-z0-9._-], not starting with sys."),
    ),
    request_body = NotifyMentionsRequest,
    responses(
        (status = 204, description = "Mentions recorded"),
        (status = 400, description = "Invalid assetId, userIds, or Idempotency-Key", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not a document editor or is deactivated", body = ErrorEnvelope),
        (status = 404, description = "Document not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Document is trashed or Idempotency-Key conflicts", body = ErrorEnvelope),
    )
)]
pub(crate) async fn notify_mentions(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_path_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let req: NotifyMentionsRequest = match read_json_exact(&headers, body).await {
        Ok(req) => req,
        Err(err) => return err.into_response(),
    };
    let key = extract_idempotency_header(&headers);
    let caller = workspace_caller(&caller);
    match state
        .docs_comments_service()
        .notify_mentions(&caller, asset_id, req.user_ids, key)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Ensures `CommentsError` stays referenced for handler error mapping.
#[allow(dead_code, reason = "compile-time check for error mapping")]
fn _assert_error_mapping(err: CommentsError) -> ApiError {
    ApiError::from(err)
}
