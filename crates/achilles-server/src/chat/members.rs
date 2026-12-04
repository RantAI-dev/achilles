//! Conversation roster listing and member addition under `/v1/conversations/{id}/members`.

use achilles_core::error::ApiError;
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};

use super::types::{AddMembersRequest, ConversationResponse, MemberPageResponse, MemberResponse};
use super::{
    ChatCaller, ChatState, deserialize_value, parse_json_value, parse_path_uuid, query_param,
};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(list_members, add_members, leave_conversation),
    components(schemas(MemberResponse, MemberPageResponse, AddMembersRequest))
)]
pub(super) struct MembersDoc;

pub(super) fn router() -> Router<ChatState> {
    Router::new()
        .route(
            "/v1/conversations/{id}/members",
            get(list_members).post(add_members),
        )
        .route("/v1/conversations/{id}/leave", post(leave_conversation))
}

/// Lists every roster member of a conversation (including deactivated members).
#[utoipa::path(
    get,
    path = "/v1/conversations/{id}/members",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("limit" = Option<String>, Query, description = "Page size (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor bound to this conversation"),
    ),
    responses(
        (status = 200, description = "Conversation roster page", body = MemberPageResponse),
        (status = 400, description = "Invalid id, limit, or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_members(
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
        .list_members(&caller, id, limit.as_deref(), cursor.as_deref())
        .await
    {
        Ok(page) => (StatusCode::OK, Json(MemberPageResponse::from(page))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Adds active org members to a channel.
#[utoipa::path(
    post,
    path = "/v1/conversations/{id}/members",
    params(("id" = String, Path, description = "Conversation id")),
    request_body = AddMembersRequest,
    responses(
        (status = 200, description = "Updated conversation", body = ConversationResponse),
        (status = 400, description = "Invalid id or userIds", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot add members or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found", body = ErrorEnvelope),
        (status = 409, description = "Cannot add members to dm or ext_dm", body = ErrorEnvelope),
    )
)]
pub(crate) async fn add_members(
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

    let service = state.message_service();
    // Decision 14: guest refusal -> PermissionService::check -> kind check BEFORE body validation.
    if let Err(err) = service.check_add_members_access(&caller, id).await {
        return ApiError::from(err).into_response();
    }

    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: AddMembersRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    match service.add_members(&caller, id, &req.user_ids).await {
        Ok(conv) => (StatusCode::OK, Json(ConversationResponse::from(conv))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Removes the caller from a channel conversation, leaving its history intact.
#[utoipa::path(
    post,
    path = "/v1/conversations/{id}/leave",
    params(("id" = String, Path, description = "Conversation id")),
    responses(
        (status = 204, description = "Left the channel"),
        (status = 400, description = "Invalid conversation id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found", body = ErrorEnvelope),
        (status = 409, description = "Cannot leave dm or ext_dm", body = ErrorEnvelope),
    )
)]
pub(crate) async fn leave_conversation(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    Path(raw_id): Path<String>,
) -> Response {
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };

    match state
        .message_service()
        .leave_conversation(&caller, id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
