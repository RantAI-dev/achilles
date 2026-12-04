//! Pinning and pinned-message listing endpoints (routes 18, 19, and 20).

use achilles_core::error::ApiError;
use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};

use super::types::{MessagePageResponse, MessageResponse};
use super::{ChatCaller, ChatState, parse_path_uuid, query_param};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(paths(pin_message, unpin_message, list_pins))]
pub(super) struct PinsDoc;

pub(super) fn router() -> Router<ChatState> {
    Router::new()
        .route(
            "/v1/conversations/{id}/messages/{messageId}/pin",
            put(pin_message).delete(unpin_message),
        )
        .route("/v1/conversations/{id}/pins", get(list_pins))
}

/// Pins a top-level message in a conversation (idempotent; guests forbidden).
#[utoipa::path(
    put,
    path = "/v1/conversations/{id}/messages/{messageId}/pin",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("messageId" = String, Path, description = "Top-level message id"),
    ),
    responses(
        (status = 200, description = "Pinned message", body = MessageResponse),
        (status = 400, description = "Malformed id or messageId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guest, inactive ext_dm pair, or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation or message not found", body = ErrorEnvelope),
        (status = 409, description = "Reply cannot be pinned or 100-pin limit reached", body = ErrorEnvelope),
    )
)]
pub(crate) async fn pin_message(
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

    match service.pin_message(&caller, id, message_id).await {
        Ok(msg) => (StatusCode::OK, Json(MessageResponse::from(msg))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Unpins a message in a conversation (idempotent; guests forbidden).
#[utoipa::path(
    delete,
    path = "/v1/conversations/{id}/messages/{messageId}/pin",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("messageId" = String, Path, description = "Message id"),
    ),
    responses(
        (status = 200, description = "Unpinned message", body = MessageResponse),
        (status = 400, description = "Malformed id or messageId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guest, inactive ext_dm pair, or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation or message not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn unpin_message(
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

    match service.unpin_message(&caller, id, message_id).await {
        Ok(msg) => (StatusCode::OK, Json(MessageResponse::from(msg))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists pinned messages in a conversation, newest pin first.
#[utoipa::path(
    get,
    path = "/v1/conversations/{id}/pins",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("limit" = Option<String>, Query, description = "Page size (1..=100, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor bound to this conversation"),
    ),
    responses(
        (status = 200, description = "Page of pinned messages", body = MessagePageResponse),
        (status = 400, description = "Invalid id, limit, or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_pins(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    Path(raw_id): Path<String>,
    uri: Uri,
) -> Response {
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let limit = query_param(&uri, "limit");
    let cursor = query_param(&uri, "cursor");

    match state
        .message_service()
        .list_pins(&caller, id, limit.as_deref(), cursor.as_deref())
        .await
    {
        Ok(page) => (StatusCode::OK, Json(MessagePageResponse::from(page))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
