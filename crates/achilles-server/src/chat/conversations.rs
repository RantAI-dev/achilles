//! Conversation listing, creation (`channel`, `dm`, `ext_dm`), and single fetch.

use achilles_core::error::{ApiError, FieldError};
use achilles_message::{ConversationOutcome, CreateChannelInput, MessageError};
use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde::Deserialize;
use serde_json::Value;

use super::active_call::ActiveCallSummaryResponse;
use super::types::{
    ConversationKind, ConversationPageResponse, ConversationResponse, CreateConversationRequest,
    PeerResponse,
};
use super::{ChatCaller, ChatState, deserialize_value, parse_path_uuid, query_param};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(list_conversations, create_conversation, get_conversation),
    components(schemas(
        ActiveCallSummaryResponse,
        ConversationKind,
        PeerResponse,
        ConversationResponse,
        ConversationPageResponse,
        CreateConversationRequest,
    ))
)]
pub(super) struct ConversationsDoc;

pub(super) fn router() -> Router<ChatState> {
    Router::new()
        .route(
            "/v1/conversations",
            get(list_conversations).post(create_conversation),
        )
        .route("/v1/conversations/{id}", get(get_conversation))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChannelBody {
    #[expect(dead_code, reason = "disambiguated before deserializing")]
    kind: String,
    name: String,
    description: Option<String>,
    member_ids: Option<Vec<String>>,
    /// Untyped so a non-boolean lands on `/isExternal` rather than a generic body error.
    is_external: Option<Value>,
}

/// Lists the caller's conversations, newest activity first.
#[utoipa::path(
    get,
    path = "/v1/conversations",
    params(
        ("limit" = Option<String>, Query, description = "Page size (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of conversations", body = ConversationPageResponse),
        (status = 400, description = "Invalid limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_conversations(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    uri: Uri,
) -> Response {
    let limit = query_param(&uri, "limit");
    let cursor = query_param(&uri, "cursor");
    match state
        .message_service()
        .list_conversations(&caller, limit.as_deref(), cursor.as_deref())
        .await
    {
        Ok(page) => (StatusCode::OK, Json(ConversationPageResponse::from(page))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Creates a `channel`, or creates/fetches a `dm` or `ext_dm`. A `channel` may carry an
/// `Idempotency-Key`: a repeat from the same creator returns the first channel.
#[utoipa::path(
    post,
    path = "/v1/conversations",
    params(
        ("Idempotency-Key" = Option<String>, Header, description = "Optional, for kind channel only: 1-128 chars of [A-Za-z0-9._-] not starting with sys. The same key from the same creator returns the first channel. Ignored for dm and ext_dm."),
    ),
    request_body = CreateConversationRequest,
    responses(
        (status = 200, description = "Existing DM or ext_dm returned", body = ConversationResponse),
        (status = 201, description = "Conversation created, or the first channel for a repeated Idempotency-Key", body = ConversationResponse),
        (status = 400, description = "Invalid request body, fields, or Idempotency-Key", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is a guest (for channel/ext_dm) or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "DM/ext_dm target not found or ineligible", body = ErrorEnvelope),
        (status = 409, description = "Idempotency-Key reused with another channel request, or a DM/ext_dm conflict", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_conversation(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    headers: HeaderMap,
    Json(value): Json<Value>,
) -> Response {
    let Some(obj) = value.as_object() else {
        return ApiError::from(MessageError::field(
            "/kind",
            "invalid",
            "Request body must be a JSON object.",
        ))
        .into_response();
    };
    let kind = obj.get("kind").and_then(Value::as_str);

    match kind {
        Some("channel") => {
            if caller.is_guest() {
                return ApiError::from(MessageError::PermissionDenied).into_response();
            }
            let body: ChannelBody = match deserialize_value(value) {
                Ok(b) => b,
                Err(err) => return err.into_response(),
            };
            let is_external = match body.is_external {
                None => false,
                Some(Value::Bool(flag)) => flag,
                Some(_) => {
                    return ApiError::from(MessageError::field(
                        "/isExternal",
                        "invalid",
                        "Must be a boolean.",
                    ))
                    .into_response();
                }
            };
            let input = CreateChannelInput {
                name: body.name,
                description: body.description.unwrap_or_default(),
                member_ids: body.member_ids.unwrap_or_default(),
                is_external,
            };
            // Same header read as the message send: a non-text value counts as absent.
            let idempotency_key = headers.get("idempotency-key").and_then(|v| v.to_str().ok());
            match state
                .message_service()
                .create_channel_with_key(&caller, input, idempotency_key)
                .await
            {
                // A repeat answers 201 with the first channel, as a create does.
                Ok(ConversationOutcome::Created(conv) | ConversationOutcome::Existing(conv)) => {
                    (StatusCode::CREATED, Json(ConversationResponse::from(conv))).into_response()
                }
                Err(err) => ApiError::from(err).into_response(),
            }
        }
        Some("dm") => {
            let user_id = match extract_dm_user_id(obj) {
                Ok(id) => id,
                Err(err) => return err.into_response(),
            };
            match state
                .message_service()
                .create_or_get_dm(&caller, Some(user_id))
                .await
            {
                Ok(ConversationOutcome::Created(conv)) => {
                    (StatusCode::CREATED, Json(ConversationResponse::from(conv))).into_response()
                }
                Ok(ConversationOutcome::Existing(conv)) => {
                    (StatusCode::OK, Json(ConversationResponse::from(conv))).into_response()
                }
                Err(err) => ApiError::from(err).into_response(),
            }
        }
        Some("ext_dm") => {
            // Decision 14: guest check before userId validation on ext_dm.
            if caller.is_guest() {
                return ApiError::from(MessageError::PermissionDenied).into_response();
            }
            let user_id = match extract_dm_user_id(obj) {
                Ok(id) => id,
                Err(err) => return err.into_response(),
            };
            match state
                .message_service()
                .create_or_get_ext_dm(&caller, Some(user_id))
                .await
            {
                Ok(ConversationOutcome::Created(conv)) => {
                    (StatusCode::CREATED, Json(ConversationResponse::from(conv))).into_response()
                }
                Ok(ConversationOutcome::Existing(conv)) => {
                    (StatusCode::OK, Json(ConversationResponse::from(conv))).into_response()
                }
                Err(err) => ApiError::from(err).into_response(),
            }
        }
        _ => ApiError::invalid(vec![FieldError {
            field: "/kind".to_owned(),
            code: "invalid".to_owned(),
            message: "kind must be channel, dm, or ext_dm.".to_owned(),
        }])
        .into_response(),
    }
}

/// Returns one conversation visible to the caller.
#[utoipa::path(
    get,
    path = "/v1/conversations/{id}",
    params(("id" = String, Path, description = "Conversation id")),
    responses(
        (status = 200, description = "Conversation details", body = ConversationResponse),
        (status = 400, description = "Malformed conversation id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_conversation(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    Path(raw_id): Path<String>,
) -> Response {
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    match state.message_service().get_conversation(&caller, id).await {
        Ok(conv) => (StatusCode::OK, Json(ConversationResponse::from(conv))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

fn extract_dm_user_id(obj: &serde_json::Map<String, Value>) -> Result<&str, ApiError> {
    for key in obj.keys() {
        if key != "kind" && key != "userId" {
            return Err(ApiError::from(MessageError::field(
                &format!("/{key}"),
                "unknown_field",
                "Unknown request field.",
            )));
        }
    }
    match obj.get("userId").and_then(Value::as_str) {
        Some(id) => Ok(id),
        None => Err(ApiError::from(MessageError::field(
            "/userId",
            "required",
            "Provide userId as a UUID string.",
        ))),
    }
}
