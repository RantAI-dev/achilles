//! Urgent/Buzz HTTP endpoints (docs/chat.md "W2-1 additions (PR3a)", routes 21-24).

use achilles_core::error::{ApiError, FieldError};
use achilles_message::MAX_BUZZ_RECIPIENTS;
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use serde::Deserialize;
use serde_json::Value;

use super::types::{
    BuzzAckResponse, BuzzPageResponse, BuzzRecipientResponse, BuzzRequest, BuzzResponse,
    PendingBuzzPageResponse, PendingBuzzResponse,
};
use super::{
    ChatCaller, ChatState, deserialize_value, parse_json_value, parse_path_uuid, query_param,
};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(buzz_message, list_buzzes, ack_buzz, list_pending_buzzes),
    components(schemas(
        BuzzRequest,
        BuzzRecipientResponse,
        BuzzResponse,
        BuzzPageResponse,
        PendingBuzzResponse,
        PendingBuzzPageResponse,
        BuzzAckResponse,
    ))
)]
pub(super) struct BuzzDoc;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawBuzzRequest {
    recipient_ids: Option<Value>,
    is_all: Option<Value>,
}

pub(super) fn router() -> Router<ChatState> {
    Router::new()
        .route(
            "/v1/conversations/{id}/messages/{messageId}/buzzes",
            post(buzz_message).get(list_buzzes),
        )
        .route(
            "/v1/conversations/{id}/messages/{messageId}/buzzes/ack",
            put(ack_buzz),
        )
        .route("/v1/buzzes", get(list_pending_buzzes))
}

/// Sends an Urgent/Buzz notification for a message (route 21).
#[utoipa::path(
    post,
    path = "/v1/conversations/{id}/messages/{messageId}/buzzes",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("messageId" = String, Path, description = "Message id"),
        ("Idempotency-Key" = String, Header, description = "1-128 chars of [A-Za-z0-9._-] not starting with sys."),
    ),
    request_body = BuzzRequest,
    responses(
        (status = 201, description = "Buzz created or replayed", body = BuzzResponse),
        (status = 400, description = "Invalid path id, body, recipientIds, or Idempotency-Key", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guest, non-author, inactive ext_dm pair, or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation or message not found", body = ErrorEnvelope),
        (status = 409, description = "System message, 0 or >499 recipients, 6th buzz, or Idempotency-Key conflict", body = ErrorEnvelope),
    )
)]
pub(crate) async fn buzz_message(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    Path((raw_id, raw_message_id)): Path<(String, String)>,
    headers: HeaderMap,
    bytes: Bytes,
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
    if let Err(err) = service
        .check_buzz_write_access(&caller, id, message_id)
        .await
    {
        return ApiError::from(err).into_response();
    }

    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: RawBuzzRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    let mut pre_errors = Vec::new();
    let is_all = match req.is_all {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => b,
        Some(_) => {
            pre_errors.push(FieldError {
                field: "/isAll".to_owned(),
                code: "invalid".to_owned(),
                message: "isAll must be a boolean.".to_owned(),
            });
            false
        }
    };
    let has_recipient_ids = matches!(req.recipient_ids, Some(ref v) if !v.is_null());
    let recipient_ids = parse_raw_recipient_ids(req.recipient_ids, &mut pre_errors);

    let idempotency_key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    match service
        .buzz_message_with_pre_errors(
            &caller,
            id,
            message_id,
            recipient_ids,
            has_recipient_ids,
            is_all,
            idempotency_key,
            pre_errors,
        )
        .await
    {
        Ok(buzz) => (StatusCode::CREATED, Json(BuzzResponse::from(buzz))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists buzzes and read/ack receipts on a message (route 22).
#[utoipa::path(
    get,
    path = "/v1/conversations/{id}/messages/{messageId}/buzzes",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("messageId" = String, Path, description = "Message id"),
    ),
    responses(
        (status = 200, description = "Buzz receipts for the message", body = BuzzPageResponse),
        (status = 400, description = "Malformed id or messageId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Conversation, message, or caller buzz access not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_buzzes(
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

    match service.list_buzzes(&caller, id, message_id).await {
        Ok(page) => (StatusCode::OK, Json(BuzzPageResponse::from(page))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Acknowledges every pending buzz for the caller on a message (route 23).
#[utoipa::path(
    put,
    path = "/v1/conversations/{id}/messages/{messageId}/buzzes/ack",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("messageId" = String, Path, description = "Message id"),
    ),
    responses(
        (status = 200, description = "Acknowledgement timestamp", body = BuzzAckResponse),
        (status = 400, description = "Malformed id or messageId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation, message, or buzz recipient row not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn ack_buzz(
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

    match service.ack_buzz(&caller, id, message_id).await {
        Ok(ack) => (StatusCode::OK, Json(BuzzAckResponse::from(ack))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists the caller's unacknowledged buzzes across conversations, newest first (route 24).
#[utoipa::path(
    get,
    path = "/v1/buzzes",
    params(
        ("limit" = Option<String>, Query, description = "Page size (1..=100, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from previous page"),
    ),
    responses(
        (status = 200, description = "Page of pending buzzes", body = PendingBuzzPageResponse),
        (status = 400, description = "Invalid limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_pending_buzzes(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    uri: Uri,
) -> Response {
    let limit = query_param(&uri, "limit");
    let cursor = query_param(&uri, "cursor");

    match state
        .message_service()
        .list_pending_buzzes(&caller, limit.as_deref(), cursor.as_deref())
        .await
    {
        Ok(page) => (StatusCode::OK, Json(PendingBuzzPageResponse::from(page))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

fn parse_raw_recipient_ids(raw: Option<Value>, errors: &mut Vec<FieldError>) -> Vec<String> {
    match raw {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => {
            if items.is_empty() {
                errors.push(FieldError {
                    field: "/recipientIds".to_owned(),
                    code: "invalid".to_owned(),
                    message: "Provide at least 1 recipientId.".to_owned(),
                });
                return Vec::new();
            }
            if items.len() > MAX_BUZZ_RECIPIENTS {
                errors.push(FieldError {
                    field: "/recipientIds".to_owned(),
                    code: "too_many".to_owned(),
                    message: "Buzz at most 499 recipients at once.".to_owned(),
                });
                return Vec::new();
            }
            items
                .into_iter()
                .map(|v| match v {
                    Value::String(s) => s,
                    _ => String::new(),
                })
                .collect()
        }
        Some(_) => {
            errors.push(FieldError {
                field: "/recipientIds".to_owned(),
                code: "invalid".to_owned(),
                message: "recipientIds must be an array of user ids.".to_owned(),
            });
            Vec::new()
        }
    }
}
