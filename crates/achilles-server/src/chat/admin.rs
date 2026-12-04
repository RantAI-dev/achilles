//! The org-admin Chats routes (W2-11, docs/chat.md "W2-11 additions"): the list of channels by state,
//! restore of a dissolved channel, and assign-owner. They sit beside the chat routes because the chat
//! service owns the rules. Every route is for org owners and admins only.

use achilles_core::error::ApiError;
use achilles_message::{AdminChatRow, AdminChatState, Page, parse_user_id_field};
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::{Deserialize, Serialize};

use super::archive::parse_no_fields;
use super::{
    ChatCaller, ChatState, deserialize_value, parse_json_value, parse_path_uuid, query_param,
};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(list_admin_conversations, restore_conversation, assign_owner),
    components(schemas(
        AdminChatStateResponse,
        AdminConversationResponse,
        AdminConversationPageResponse,
        AssignOwnerRequest,
    ))
)]
pub(super) struct AdminDoc;

pub(super) fn router() -> Router<ChatState> {
    Router::new()
        .route("/v1/admin/conversations", get(list_admin_conversations))
        .route(
            "/v1/admin/conversations/{id}/restore",
            post(restore_conversation),
        )
        .route(
            "/v1/admin/conversations/{id}/assign-owner",
            post(assign_owner),
        )
}

/// The state filter on the wire.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AdminChatStateResponse {
    Orphaned,
    Archived,
    Dissolved,
}

impl From<AdminChatState> for AdminChatStateResponse {
    fn from(state: AdminChatState) -> Self {
        match state {
            AdminChatState::Orphaned => Self::Orphaned,
            AdminChatState::Archived => Self::Archived,
            AdminChatState::Dissolved => Self::Dissolved,
        }
    }
}

/// One channel in the admin list. Metadata only: never a message body, a preview or a description.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AdminConversationResponse {
    pub id: String,
    pub name: Option<String>,
    pub state: AdminChatStateResponse,
    pub member_count: i64,
    pub owner_id: Option<String>,
    pub is_orphaned: bool,
    pub created_by: String,
    pub created_at: String,
    pub archived_at: Option<String>,
    pub archived_by: Option<String>,
    pub dissolved_at: Option<String>,
    pub dissolved_by: Option<String>,
}

impl From<AdminChatRow> for AdminConversationResponse {
    fn from(row: AdminChatRow) -> Self {
        Self {
            id: row.id.hyphenated().to_string(),
            name: row.name,
            state: row.state.into(),
            member_count: row.member_count,
            owner_id: row.owner_id.map(|id| id.hyphenated().to_string()),
            is_orphaned: row.is_orphaned,
            created_by: row.created_by.hyphenated().to_string(),
            created_at: row.created_at,
            archived_at: row.archived_at,
            archived_by: row.archived_by.map(|id| id.hyphenated().to_string()),
            dissolved_at: row.dissolved_at,
            dissolved_by: row.dissolved_by.map(|id| id.hyphenated().to_string()),
        }
    }
}

/// Page of the admin Chats list.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AdminConversationPageResponse {
    pub data: Vec<AdminConversationResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

impl From<Page<AdminChatRow>> for AdminConversationPageResponse {
    fn from(page: Page<AdminChatRow>) -> Self {
        Self {
            data: page
                .data
                .into_iter()
                .map(AdminConversationResponse::from)
                .collect(),
            next_cursor: page.next_cursor,
        }
    }
}

/// Body of `POST /v1/admin/conversations/{id}/assign-owner`. Unknown fields are refused.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AssignOwnerRequest {
    /// The active internal member who becomes the owner. The admin may name themselves.
    pub user_id: String,
}

/// Lists the channels of the caller's org in one state, newest first. `state` is required:
/// `orphaned`, `archived` or `dissolved`. `limit` defaults to 50 and is capped at 200.
#[utoipa::path(
    get,
    path = "/v1/admin/conversations",
    params(
        ("state" = String, Query, description = "orphaned, archived or dissolved"),
        ("limit" = Option<String>, Query, description = "Page size (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page of the same state"),
    ),
    responses(
        (status = 200, description = "Page of channels", body = AdminConversationPageResponse),
        (status = 400, description = "Invalid state, limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Owner or admin role required", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_admin_conversations(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    uri: Uri,
) -> Response {
    let request = match achilles_message::parse_admin_chat_query(
        query_param(&uri, "state").as_deref(),
        query_param(&uri, "limit").as_deref(),
        query_param(&uri, "cursor").as_deref(),
    ) {
        Ok(request) => request,
        Err(err) => return ApiError::from(err).into_response(),
    };
    match state
        .message_service()
        .list_admin_conversations(&caller, request)
        .await
    {
        Ok(page) => (
            StatusCode::OK,
            Json(AdminConversationPageResponse::from(page)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Restores a dissolved channel. It comes back archived with no members, so it is also orphaned until
/// an owner is assigned or someone is added. A channel that is not dissolved is a no-op.
#[utoipa::path(
    post,
    path = "/v1/admin/conversations/{id}/restore",
    params(("id" = String, Path, description = "Conversation id")),
    responses(
        (status = 204, description = "Restored, or not dissolved so nothing changed"),
        (status = 400, description = "Invalid conversation id or body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Owner or admin role required, or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Channel not found in the caller's org", body = ErrorEnvelope),
    )
)]
pub(crate) async fn restore_conversation(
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
        .restore_conversation(&caller, id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Makes a member the owner of a channel whose owner cannot run it: no owner, or an owner who is a
/// guest, deactivated or inactive. Refused while the channel has an eligible owner.
#[utoipa::path(
    post,
    path = "/v1/admin/conversations/{id}/assign-owner",
    params(("id" = String, Path, description = "Conversation id")),
    request_body = AssignOwnerRequest,
    responses(
        (status = 204, description = "Owner assigned, or the user already owns the channel"),
        (status = 400, description = "Invalid conversation id or body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Owner or admin role required, or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Channel or user not found in the caller's org", body = ErrorEnvelope),
        (status = 409, description = "Dissolved, the channel has an eligible owner, or the target is not an active internal member", body = ErrorEnvelope),
    )
)]
pub(crate) async fn assign_owner(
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
    let req: AssignOwnerRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };
    let user_id = match parse_user_id_field("/userId", &req.user_id) {
        Ok(user_id) => user_id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    match state
        .message_service()
        .assign_owner(&caller, id, user_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
