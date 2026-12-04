//! Dissolve a group chat (`POST /v1/conversations/{id}/dissolve`, docs/chat.md "W2-11 additions").
//! The body is empty or `{}`; the route answers `204` with no body. The rules live in `achilles-message`.

use achilles_core::error::ApiError;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;

use super::archive::parse_no_fields;
use super::{ChatCaller, ChatState, parse_path_uuid};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(paths(dissolve_conversation))]
pub(super) struct DissolveDoc;

pub(super) fn router() -> Router<ChatState> {
    Router::new().route(
        "/v1/conversations/{id}/dissolve",
        post(dissolve_conversation),
    )
}

/// Dissolves a group chat: every member loses it at once, and nobody can write to it or read it until
/// an org admin restores it. The former members get `conversation.left` with reason `dissolved`.
#[utoipa::path(
    post,
    path = "/v1/conversations/{id}/dissolve",
    params(("id" = String, Path, description = "Conversation id")),
    responses(
        (status = 204, description = "Dissolved"),
        (status = 400, description = "Invalid conversation id or body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only the channel owner or an org admin of its org may dissolve, or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found or already dissolved", body = ErrorEnvelope),
        (status = 409, description = "Cannot dissolve a dm or ext_dm", body = ErrorEnvelope),
    )
)]
pub(crate) async fn dissolve_conversation(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = parse_no_fields(&headers, &bytes) {
        return err.into_response();
    }
    match state
        .message_service()
        .dissolve_conversation(&caller, id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
