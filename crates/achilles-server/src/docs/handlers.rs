//! HTTP handlers for Docs comments, mentions, and mention candidates.
//! Built without any string literal containing `/v1/docs/` so `rust_reads_test.sh`
//! never treats route patterns as reads of the repository `docs/` directory.

use achilles_core::asset_kind::AssetKind;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::idempotency::extract_idempotency_header;
use achilles_docs::comments::{
    CreateCommentInput, CreateThreadInput, EditCommentInput, MentionScope, Thread, ThreadFilter,
};
use achilles_workspace::spaces::parse_limit;
use axum::Json;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use serde::Serialize;

use super::types::{
    AnchorRequest, AnchorResponse, CandidatePageResponse, CandidateResponse, CommentAccessResponse,
    CommentPageResponse, CommentResponse, CreateCommentRequest, CreateThreadRequest,
    NotifyMentionsRequest, PatchCommentRequest, PersonRefResponse, ResolveThreadRequest,
    ThreadAccessResponse, ThreadPageResponse, ThreadResponse,
};
use crate::body_limit::DOCS_BODY_MAX_BYTES;
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};
use crate::workspace::{parse_uuid, query_value, read_json_exact_within, workspace_caller};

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

async fn read_body<T: serde::de::DeserializeOwned>(
    headers: &HeaderMap,
    body: Body,
) -> Result<T, ApiError> {
    read_json_exact_within(headers, body, DOCS_BODY_MAX_BYTES).await
}

/// What differs between the comment routes of a Doc and of a deck: the kind the service serves,
/// the shape of a thread and the scopes of the candidates. Everything else is shared below.
pub(super) trait Surface {
    const KIND: AssetKind;
    type NewThread: serde::de::DeserializeOwned + Into<CreateThreadInput> + Send;
    type Thread: TryFrom<Thread, Error = ApiError> + Serialize;
    type Page: Serialize;

    fn page(data: Vec<Self::Thread>, next_cursor: Option<String>) -> Self::Page;
    fn scope(raw: Option<&str>) -> Result<MentionScope, ApiError>;
}

struct Docs;

impl Surface for Docs {
    const KIND: AssetKind = AssetKind::Doc;
    type NewThread = CreateThreadRequest;
    type Thread = ThreadResponse;
    type Page = ThreadPageResponse;

    fn page(data: Vec<ThreadResponse>, next_cursor: Option<String>) -> ThreadPageResponse {
        ThreadPageResponse { data, next_cursor }
    }

    fn scope(raw: Option<&str>) -> Result<MentionScope, ApiError> {
        parse_scope(raw)
    }
}

fn thread_response<S: Surface>(status: StatusCode, thread: Thread) -> Response {
    match S::Thread::try_from(thread) {
        Ok(thread) => (status, Json(thread)).into_response(),
        Err(err) => err.into_response(),
    }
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
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<String>,
    uri: Uri,
) -> Response {
    list_threads_on::<Docs>(state, caller, path, uri).await
}

pub(super) async fn list_threads_on<S: Surface>(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    uri: Uri,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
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
        .comments_service(S::KIND)
        .list_threads(&caller, asset_id, status, limit, cursor.as_deref())
        .await
    {
        Ok(page) => match page.data.into_iter().map(S::Thread::try_from).collect() {
            Ok(data) => (StatusCode::OK, Json(S::page(data, page.next_cursor))).into_response(),
            Err(err) => ApiError::into_response(err),
        },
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
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    create_thread_on::<Docs>(state, caller, path, headers, body).await
}

pub(super) async fn create_thread_on<S: Surface>(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let req: S::NewThread = match read_body(&headers, body).await {
        Ok(req) => req,
        Err(err) => return err.into_response(),
    };
    let key = extract_idempotency_header(&headers);
    let caller = workspace_caller(&caller);
    let input = req.into();
    match state
        .comments_service(S::KIND)
        .create_thread(&caller, asset_id, input, key)
        .await
    {
        Ok(thread) => thread_response::<S>(StatusCode::CREATED, thread),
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
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
) -> Response {
    get_thread_on::<Docs>(state, caller, path).await
}

pub(super) async fn get_thread_on<S: Surface>(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_thread_id)): Path<(String, String)>,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let thread_id = match parse_uuid("/threadId", &raw_thread_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .comments_service(S::KIND)
        .get_thread(&caller, asset_id, thread_id)
        .await
    {
        Ok(thread) => thread_response::<S>(StatusCode::OK, thread),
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
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    resolve_thread_on::<Docs>(state, caller, path, headers, body).await
}

pub(super) async fn resolve_thread_on<S: Surface>(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let thread_id = match parse_uuid("/threadId", &raw_thread_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let req: ResolveThreadRequest = match read_body(&headers, body).await {
        Ok(req) => req,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .comments_service(S::KIND)
        .set_thread_resolved(&caller, asset_id, thread_id, req.is_resolved)
        .await
    {
        Ok(thread) => thread_response::<S>(StatusCode::OK, thread),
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
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
    uri: Uri,
) -> Response {
    list_comments_on::<Docs>(state, caller, path, uri).await
}

pub(super) async fn list_comments_on<S: Surface>(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_thread_id)): Path<(String, String)>,
    uri: Uri,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let thread_id = match parse_uuid("/threadId", &raw_thread_id) {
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
        .comments_service(S::KIND)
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
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    create_comment_on::<Docs>(state, caller, path, headers, body).await
}

pub(super) async fn create_comment_on<S: Surface>(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let thread_id = match parse_uuid("/threadId", &raw_thread_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let req: CreateCommentRequest = match read_body(&headers, body).await {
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
        .comments_service(S::KIND)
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
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
) -> Response {
    get_comment_on::<Docs>(state, caller, path).await
}

pub(super) async fn get_comment_on<S: Surface>(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_comment_id)): Path<(String, String)>,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let comment_id = match parse_uuid("/commentId", &raw_comment_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .comments_service(S::KIND)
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
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    edit_comment_on::<Docs>(state, caller, path, headers, body).await
}

pub(super) async fn edit_comment_on<S: Surface>(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_comment_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let comment_id = match parse_uuid("/commentId", &raw_comment_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let req: PatchCommentRequest = match read_body(&headers, body).await {
        Ok(req) => req,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    let input = EditCommentInput {
        body: req.body,
        mention_user_ids: req.mention_user_ids,
    };
    match state
        .comments_service(S::KIND)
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
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
) -> Response {
    delete_comment_on::<Docs>(state, caller, path).await
}

pub(super) async fn delete_comment_on<S: Surface>(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_comment_id)): Path<(String, String)>,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let comment_id = match parse_uuid("/commentId", &raw_comment_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .comments_service(S::KIND)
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
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<String>,
    uri: Uri,
) -> Response {
    mention_candidates_on::<Docs>(state, caller, path, uri).await
}

pub(super) async fn mention_candidates_on<S: Surface>(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    uri: Uri,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let scope = match S::scope(query_value(&uri, "scope").as_deref()) {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let q = query_value(&uri, "q");
    let cursor = query_value(&uri, "cursor");
    let caller = workspace_caller(&caller);
    match state
        .comments_service(S::KIND)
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
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let req: NotifyMentionsRequest = match read_body(&headers, body).await {
        Ok(req) => req,
        Err(err) => return err.into_response(),
    };
    let key = extract_idempotency_header(&headers);
    let caller = workspace_caller(&caller);
    match state
        .comments_service(AssetKind::Doc)
        .notify_mentions(&caller, asset_id, req.user_ids, key)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
