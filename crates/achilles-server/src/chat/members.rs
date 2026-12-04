//! Conversation roster listing, member addition, group roles and leaving under
//! `/v1/conversations/{id}/members`, `/leave` and `/transfer-ownership`.

use achilles_core::error::ApiError;
use achilles_message::{parse_assignable_role, parse_user_id_field};
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use uuid::Uuid;

use super::types::{
    AddMembersRequest, ChangeMemberRoleRequest, ConversationResponse, LeaveConversationRequest,
    MemberPageResponse, MemberResponse, TransferOwnershipRequest,
};
use super::{
    ChatCaller, ChatState, deserialize_value, parse_json_value, parse_path_uuid, query_param,
};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_members,
        add_members,
        change_member_role,
        remove_member,
        transfer_ownership,
        leave_conversation
    ),
    components(schemas(
        MemberResponse,
        MemberPageResponse,
        AddMembersRequest,
        ChangeMemberRoleRequest,
        TransferOwnershipRequest,
        LeaveConversationRequest
    ))
)]
pub(super) struct MembersDoc;

pub(super) fn router() -> Router<ChatState> {
    Router::new()
        .route(
            "/v1/conversations/{id}/members",
            get(list_members).post(add_members),
        )
        .route(
            "/v1/conversations/{id}/members/{userId}",
            patch(change_member_role).delete(remove_member),
        )
        .route(
            "/v1/conversations/{id}/transfer-ownership",
            post(transfer_ownership),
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

/// Changes a member's role to `admin` or `member`. Only the owner may change roles.
#[utoipa::path(
    patch,
    path = "/v1/conversations/{id}/members/{userId}",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("userId" = String, Path, description = "Member user id"),
    ),
    request_body = ChangeMemberRoleRequest,
    responses(
        (status = 200, description = "Updated member", body = MemberResponse),
        (status = 400, description = "Invalid id, body, or role", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only the owner may change roles, or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation or member not found", body = ErrorEnvelope),
        (status = 409, description = "Cannot change this member's role, or dm or ext_dm", body = ErrorEnvelope),
    )
)]
pub(crate) async fn change_member_role(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    Path((raw_id, raw_user_id)): Path<(String, String)>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let (id, user_id) = match parse_member_path(&raw_id, &raw_user_id) {
        Ok(ids) => ids,
        Err(err) => return err.into_response(),
    };
    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: ChangeMemberRoleRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };
    let role = match parse_assignable_role(&req.role) {
        Ok(role) => role,
        Err(err) => return ApiError::from(err).into_response(),
    };

    match state
        .message_service()
        .set_member_role(&caller, id, user_id, role)
        .await
    {
        Ok(member) => (StatusCode::OK, Json(MemberResponse::from(member))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Removes a member from a channel. The owner removes anyone else; an admin removes members only.
#[utoipa::path(
    delete,
    path = "/v1/conversations/{id}/members/{userId}",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("userId" = String, Path, description = "Member user id"),
    ),
    responses(
        (status = 204, description = "Member removed"),
        (status = 400, description = "Invalid id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Not allowed to remove this member, or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation or member not found", body = ErrorEnvelope),
        (status = 409, description = "Cannot remove yourself (use leave), or dm or ext_dm", body = ErrorEnvelope),
    )
)]
pub(crate) async fn remove_member(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    Path((raw_id, raw_user_id)): Path<(String, String)>,
) -> Response {
    let (id, user_id) = match parse_member_path(&raw_id, &raw_user_id) {
        Ok(ids) => ids,
        Err(err) => return err.into_response(),
    };

    match state
        .message_service()
        .remove_member(&caller, id, user_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Hands channel ownership to an eligible member. The caller becomes an admin.
#[utoipa::path(
    post,
    path = "/v1/conversations/{id}/transfer-ownership",
    params(("id" = String, Path, description = "Conversation id")),
    request_body = TransferOwnershipRequest,
    responses(
        (status = 204, description = "Ownership transferred"),
        (status = 400, description = "Invalid id or userId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only the owner may transfer ownership, or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation or member not found", body = ErrorEnvelope),
        (status = 409, description = "Target is yourself, a guest, deactivated, or dm or ext_dm", body = ErrorEnvelope),
    )
)]
pub(crate) async fn transfer_ownership(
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
    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: TransferOwnershipRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };
    let user_id = match parse_user_id_field("/userId", &req.user_id) {
        Ok(user_id) => user_id,
        Err(err) => return ApiError::from(err).into_response(),
    };

    match state
        .message_service()
        .transfer_ownership(&caller, id, user_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Removes the caller from a channel, leaving its history intact. An owner who has other eligible
/// members names a successor in the optional body.
#[utoipa::path(
    post,
    path = "/v1/conversations/{id}/leave",
    params(("id" = String, Path, description = "Conversation id")),
    request_body = Option<LeaveConversationRequest>,
    responses(
        (status = 204, description = "Left the channel"),
        (status = 400, description = "Invalid conversation id or transferTo", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only the owner may name a successor, or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation or successor not found", body = ErrorEnvelope),
        (status = 409, description = "Cannot leave dm or ext_dm, or the successor is not eligible, or owner_transfer_required", body = ErrorEnvelope),
    )
)]
pub(crate) async fn leave_conversation(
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
    let transfer_to = match parse_leave_body(&headers, &bytes) {
        Ok(transfer_to) => transfer_to,
        Err(err) => return err.into_response(),
    };

    match state
        .message_service()
        .leave_conversation_with_handover(&caller, id, transfer_to)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Parses the conversation id and member user id of a `/members/{userId}` path.
fn parse_member_path(raw_id: &str, raw_user_id: &str) -> Result<(Uuid, Uuid), ApiError> {
    Ok((
        parse_path_uuid("id", raw_id)?,
        parse_path_uuid("userId", raw_user_id)?,
    ))
}

/// The optional leave body. An empty body means no successor; otherwise it is strict JSON.
fn parse_leave_body(headers: &HeaderMap, bytes: &Bytes) -> Result<Option<Uuid>, ApiError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    let value = parse_json_value(headers, bytes)?;
    let req: LeaveConversationRequest = deserialize_value(value)?;
    req.transfer_to
        .map(|raw| parse_user_id_field("/transferTo", &raw).map_err(ApiError::from))
        .transpose()
}
