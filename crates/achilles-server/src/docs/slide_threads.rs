//! Comment threads on a slide of a deck or one object of it: the wire types of the anchor and the
//! routes under `/v1/slides`, which share the handlers of the Docs ones.

use achilles_core::asset_kind::AssetKind;
use achilles_core::error::{ApiError, FieldError};
use achilles_docs::comments::{CreateThreadInput, MentionScope, SlideAnchor, Thread, ThreadAnchor};
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Uri};
use axum::response::Response;
use axum::routing::get;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::handlers::{self, Surface};
use super::types::{
    CandidatePageResponse, CommentPageResponse, CommentResponse, CreateCommentRequest,
    PatchCommentRequest, PersonRefResponse, ResolveThreadRequest, ThreadAccessResponse,
    wrong_anchor,
};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// A slide, or one object on it, by the ids the deck gives them.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SlideAnchorRequest {
    pub page_id: String,
    #[serde(default)]
    pub element_id: Option<String>,
}

/// Request body for creating a comment thread on a deck.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateSlideThreadRequest {
    pub anchor: SlideAnchorRequest,
    #[serde(default)]
    pub quoted_text: Option<String>,
    pub body: String,
    #[serde(default)]
    #[schema(value_type = Option<Vec<String>>)]
    pub mention_user_ids: Option<Vec<Uuid>>,
}

impl From<CreateSlideThreadRequest> for CreateThreadInput {
    fn from(req: CreateSlideThreadRequest) -> Self {
        Self {
            anchor: ThreadAnchor::Slide {
                object: SlideAnchor {
                    page_id: req.anchor.page_id,
                    element_id: req.anchor.element_id,
                },
                quoted_text: req.quoted_text,
            },
            body: req.body,
            mention_user_ids: req.mention_user_ids,
        }
    }
}

/// The anchor of a deck's thread; `elementId` is null when the thread is on the slide itself.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SlideAnchorResponse {
    pub page_id: String,
    pub element_id: Option<String>,
}

/// One comment thread on a slide of a deck or one object of it.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SlideThreadResponse {
    pub id: String,
    pub asset_id: String,
    pub anchor: SlideAnchorResponse,
    pub quoted_text: Option<String>,
    pub is_resolved: bool,
    pub resolved_at: Option<String>,
    pub resolved_by: Option<PersonRefResponse>,
    pub root_comment: CommentResponse,
    pub reply_count: i64,
    pub last_reply_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub access: ThreadAccessResponse,
}

impl TryFrom<Thread> for SlideThreadResponse {
    type Error = ApiError;

    fn try_from(thread: Thread) -> Result<Self, ApiError> {
        let ThreadAnchor::Slide {
            object,
            quoted_text,
        } = thread.anchor
        else {
            return Err(wrong_anchor());
        };
        Ok(Self {
            id: thread.id.to_string(),
            asset_id: thread.asset_id.to_string(),
            anchor: SlideAnchorResponse {
                page_id: object.page_id,
                element_id: object.element_id,
            },
            quoted_text,
            is_resolved: thread.is_resolved,
            resolved_at: thread.resolved_at,
            resolved_by: thread.resolved_by.map(PersonRefResponse::from),
            root_comment: CommentResponse::from(thread.root_comment),
            reply_count: thread.reply_count,
            last_reply_at: thread.last_reply_at,
            created_at: thread.created_at,
            updated_at: thread.updated_at,
            access: ThreadAccessResponse::from(thread.access),
        })
    }
}

/// Page of a deck's comment threads.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SlideThreadPageResponse {
    pub data: Vec<SlideThreadResponse>,
    pub next_cursor: Option<String>,
}

struct Slides;

impl Surface for Slides {
    const KIND: AssetKind = AssetKind::Slide;
    type NewThread = CreateSlideThreadRequest;
    type Thread = SlideThreadResponse;
    type Page = SlideThreadPageResponse;

    fn page(
        data: Vec<SlideThreadResponse>,
        next_cursor: Option<String>,
    ) -> SlideThreadPageResponse {
        SlideThreadPageResponse { data, next_cursor }
    }

    /// A deck has no body mentions, so it has no `document` scope.
    fn scope(raw: Option<&str>) -> Result<MentionScope, ApiError> {
        match raw {
            None | Some("" | "comments") => Ok(MentionScope::Comments),
            Some(_) => Err(ApiError::invalid(vec![FieldError {
                field: "scope".to_owned(),
                code: "invalid".to_owned(),
                message: "Scope must be comments.".to_owned(),
            }])),
        }
    }
}

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/slides/{assetId}/comment-threads",
            get(list_slide_threads).post(create_slide_thread),
        )
        .route(
            "/v1/slides/{assetId}/comment-threads/{threadId}",
            get(get_slide_thread).patch(resolve_slide_thread),
        )
        .route(
            "/v1/slides/{assetId}/comment-threads/{threadId}/comments",
            get(list_slide_comments).post(create_slide_comment),
        )
        .route(
            "/v1/slides/{assetId}/comments/{commentId}",
            get(get_slide_comment)
                .patch(edit_slide_comment)
                .delete(delete_slide_comment),
        )
        .route(
            "/v1/slides/{assetId}/mention-candidates",
            get(slide_mention_candidates),
        )
}

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_slide_threads,
        create_slide_thread,
        get_slide_thread,
        resolve_slide_thread,
        list_slide_comments,
        create_slide_comment,
        get_slide_comment,
        edit_slide_comment,
        delete_slide_comment,
        slide_mention_candidates,
    ),
    components(schemas(
        SlideAnchorRequest,
        CreateSlideThreadRequest,
        SlideAnchorResponse,
        SlideThreadResponse,
        SlideThreadPageResponse,
    ))
)]
pub(super) struct SlideThreadsDoc;

/// Lists comment threads on a deck, newest first.
#[utoipa::path(
    get,
    context_path = "/v1/slides",
    path = "/{assetId}/comment-threads",
    params(
        ("assetId" = String, Path, description = "Deck asset ID (UUID)"),
        ("status" = Option<String>, Query, description = "Filter: open (default), resolved, or all"),
        ("limit" = Option<String>, Query, description = "Page size (default 50, max 100)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of comment threads", body = SlideThreadPageResponse),
        (status = 400, description = "Invalid assetId, status, limit, or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Viewer cannot read deck comments", body = ErrorEnvelope),
        (status = 404, description = "Deck not found, trashed, or not viewable", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_slide_threads(
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<String>,
    uri: Uri,
) -> Response {
    handlers::list_threads_on::<Slides>(state, caller, path, uri).await
}

/// Creates a comment thread on a slide or an object of a deck.
#[utoipa::path(
    post,
    context_path = "/v1/slides",
    path = "/{assetId}/comment-threads",
    params(
        ("assetId" = String, Path, description = "Deck asset ID (UUID)"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional; 1-128 chars of [A-Za-z0-9._-], not starting with sys."),
    ),
    request_body = CreateSlideThreadRequest,
    responses(
        (status = 201, description = "Comment thread created", body = SlideThreadResponse),
        (status = 400, description = "Invalid path, body, anchor, or mentions", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not a commenter or is deactivated", body = ErrorEnvelope),
        (status = 404, description = "Deck not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Deck is trashed or Idempotency-Key conflicts", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_slide_thread(
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    handlers::create_thread_on::<Slides>(state, caller, path, headers, body).await
}

/// Reads one comment thread on a deck.
#[utoipa::path(
    get,
    context_path = "/v1/slides",
    path = "/{assetId}/comment-threads/{threadId}",
    params(
        ("assetId" = String, Path, description = "Deck asset ID (UUID)"),
        ("threadId" = String, Path, description = "Thread ID (UUID)"),
    ),
    responses(
        (status = 200, description = "Comment thread", body = SlideThreadResponse),
        (status = 400, description = "Invalid assetId or threadId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Viewer cannot read deck comments", body = ErrorEnvelope),
        (status = 404, description = "Deck or thread not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_slide_thread(
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
) -> Response {
    handlers::get_thread_on::<Slides>(state, caller, path).await
}

/// Resolves or reopens a comment thread of a deck idempotently.
#[utoipa::path(
    patch,
    context_path = "/v1/slides",
    path = "/{assetId}/comment-threads/{threadId}",
    params(
        ("assetId" = String, Path, description = "Deck asset ID (UUID)"),
        ("threadId" = String, Path, description = "Thread ID (UUID)"),
    ),
    request_body = ResolveThreadRequest,
    responses(
        (status = 200, description = "Updated comment thread", body = SlideThreadResponse),
        (status = 400, description = "Invalid path or body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller may not resolve this thread", body = ErrorEnvelope),
        (status = 404, description = "Deck or thread not found", body = ErrorEnvelope),
        (status = 409, description = "Deck is trashed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn resolve_slide_thread(
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    handlers::resolve_thread_on::<Slides>(state, caller, path, headers, body).await
}

/// Lists comments in a thread of a deck, oldest first (root comment included).
#[utoipa::path(
    get,
    context_path = "/v1/slides",
    path = "/{assetId}/comment-threads/{threadId}/comments",
    params(
        ("assetId" = String, Path, description = "Deck asset ID (UUID)"),
        ("threadId" = String, Path, description = "Thread ID (UUID)"),
        ("limit" = Option<String>, Query, description = "Page size (default 50, max 100)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of comments", body = CommentPageResponse),
        (status = 400, description = "Invalid path, limit, or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Viewer cannot read deck comments", body = ErrorEnvelope),
        (status = 404, description = "Deck or thread not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_slide_comments(
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
    uri: Uri,
) -> Response {
    handlers::list_comments_on::<Slides>(state, caller, path, uri).await
}

/// Posts a reply comment in a thread of a deck, reopening the thread if resolved.
#[utoipa::path(
    post,
    context_path = "/v1/slides",
    path = "/{assetId}/comment-threads/{threadId}/comments",
    params(
        ("assetId" = String, Path, description = "Deck asset ID (UUID)"),
        ("threadId" = String, Path, description = "Thread ID (UUID)"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional; 1-128 chars of [A-Za-z0-9._-], not starting with sys."),
    ),
    request_body = CreateCommentRequest,
    responses(
        (status = 201, description = "Reply comment created", body = CommentResponse),
        (status = 400, description = "Invalid path, body, or mentions", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not a commenter or is deactivated", body = ErrorEnvelope),
        (status = 404, description = "Deck or thread not found", body = ErrorEnvelope),
        (status = 409, description = "Deck is trashed or Idempotency-Key conflicts", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_slide_comment(
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    handlers::create_comment_on::<Slides>(state, caller, path, headers, body).await
}

/// Reads one comment on a deck.
#[utoipa::path(
    get,
    context_path = "/v1/slides",
    path = "/{assetId}/comments/{commentId}",
    params(
        ("assetId" = String, Path, description = "Deck asset ID (UUID)"),
        ("commentId" = String, Path, description = "Comment ID (UUID)"),
    ),
    responses(
        (status = 200, description = "Comment details", body = CommentResponse),
        (status = 400, description = "Invalid assetId or commentId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Viewer cannot read deck comments", body = ErrorEnvelope),
        (status = 404, description = "Deck or comment not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_slide_comment(
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
) -> Response {
    handlers::get_comment_on::<Slides>(state, caller, path).await
}

/// Edits a comment's body and optionally replaces its mentions (author only).
#[utoipa::path(
    patch,
    context_path = "/v1/slides",
    path = "/{assetId}/comments/{commentId}",
    params(
        ("assetId" = String, Path, description = "Deck asset ID (UUID)"),
        ("commentId" = String, Path, description = "Comment ID (UUID)"),
    ),
    request_body = PatchCommentRequest,
    responses(
        (status = 200, description = "Updated comment", body = CommentResponse),
        (status = 400, description = "Invalid path, body, or mentions", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller may not edit this comment", body = ErrorEnvelope),
        (status = 404, description = "Deck or comment not found", body = ErrorEnvelope),
        (status = 409, description = "Deck is trashed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn edit_slide_comment(
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    handlers::edit_comment_on::<Slides>(state, caller, path, headers, body).await
}

/// Hard-deletes a reply comment, or deletes the entire thread when given its root comment.
#[utoipa::path(
    delete,
    context_path = "/v1/slides",
    path = "/{assetId}/comments/{commentId}",
    params(
        ("assetId" = String, Path, description = "Deck asset ID (UUID)"),
        ("commentId" = String, Path, description = "Comment ID (UUID)"),
    ),
    responses(
        (status = 204, description = "Comment or thread deleted"),
        (status = 400, description = "Invalid assetId or commentId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller may not delete this comment", body = ErrorEnvelope),
        (status = 404, description = "Deck or comment not found", body = ErrorEnvelope),
        (status = 409, description = "Deck is trashed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn delete_slide_comment(
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<(String, String)>,
) -> Response {
    handlers::delete_comment_on::<Slides>(state, caller, path).await
}

/// Lists who may be mentioned on a deck, in display name order (up to 10 per page).
#[utoipa::path(
    get,
    context_path = "/v1/slides",
    path = "/{assetId}/mention-candidates",
    params(
        ("assetId" = String, Path, description = "Deck asset ID (UUID)"),
        ("scope" = Option<String>, Query, description = "comments, the default and only scope"),
        ("q" = Option<String>, Query, description = "Case-insensitive display name substring"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of mention candidates", body = CandidatePageResponse),
        (status = 400, description = "Invalid assetId, scope, q, or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Viewer cannot comment on the deck", body = ErrorEnvelope),
        (status = 404, description = "Deck not found, trashed, or not viewable", body = ErrorEnvelope),
    )
)]
pub(crate) async fn slide_mention_candidates(
    state: State<OrgState>,
    caller: OrgCaller,
    path: Path<String>,
    uri: Uri,
) -> Response {
    handlers::mention_candidates_on::<Slides>(state, caller, path, uri).await
}
