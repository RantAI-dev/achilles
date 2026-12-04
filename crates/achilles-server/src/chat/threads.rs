//! Single-message fetch and thread reply paging endpoints (routes 14 and 15).

use achilles_core::error::ApiError;
use achilles_message::MessageListParams;
use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;

use super::types::{MessagePageResponse, MessageResponse};
use super::{ChatCaller, ChatState, parse_path_uuid, query_param};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(paths(get_message, list_replies))]
pub(super) struct ThreadsDoc;

pub(super) fn router() -> Router<ChatState> {
    Router::new()
        .route(
            "/v1/conversations/{id}/messages/{messageId}",
            get(get_message),
        )
        .route(
            "/v1/conversations/{id}/messages/{messageId}/replies",
            get(list_replies),
        )
}

/// Fetches a single message in a conversation (route 14).
#[utoipa::path(
    get,
    path = "/v1/conversations/{id}/messages/{messageId}",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("messageId" = String, Path, description = "Message id"),
    ),
    responses(
        (status = 200, description = "Message details", body = MessageResponse),
        (status = 400, description = "Malformed id or messageId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Conversation or message not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_message(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    Path((raw_id, raw_message_id)): Path<(String, String)>,
) -> Response {
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let service = state.message_service();
    if let Err(err) = service.check_conversation_member(&caller, id).await {
        return ApiError::from(err).into_response();
    }
    let message_id = match parse_path_uuid("messageId", &raw_message_id) {
        Ok(mid) => mid,
        Err(err) => return err.into_response(),
    };

    match service.get_message(&caller, id, message_id).await {
        Ok(msg) => (StatusCode::OK, Json(MessageResponse::from(msg))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists replies to a top-level message, ascending by `seq` (route 15).
#[utoipa::path(
    get,
    path = "/v1/conversations/{id}/messages/{messageId}/replies",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("messageId" = String, Path, description = "Top-level root message id"),
        ("afterSeq" = Option<String>, Query, description = "Return replies with seq > N"),
        ("beforeSeq" = Option<String>, Query, description = "Return replies with seq < N"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor bound to this thread"),
        ("limit" = Option<String>, Query, description = "Page size (1..=100, default 50)"),
    ),
    responses(
        (status = 200, description = "Page of replies ascending by seq", body = MessagePageResponse),
        (status = 400, description = "Invalid id, messageId, or query parameters", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Conversation or message not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_replies(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    Path((raw_id, raw_message_id)): Path<(String, String)>,
    uri: Uri,
) -> Response {
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let service = state.message_service();
    if let Err(err) = service.check_conversation_member(&caller, id).await {
        return ApiError::from(err).into_response();
    }
    let message_id = match parse_path_uuid("messageId", &raw_message_id) {
        Ok(mid) => mid,
        Err(err) => return err.into_response(),
    };
    let params = MessageListParams {
        after_seq: query_param(&uri, "afterSeq"),
        before_seq: query_param(&uri, "beforeSeq"),
        cursor: query_param(&uri, "cursor"),
        limit: query_param(&uri, "limit"),
    };

    match service.list_replies(&caller, id, message_id, &params).await {
        Ok(page) => (StatusCode::OK, Json(MessagePageResponse::from(page))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
