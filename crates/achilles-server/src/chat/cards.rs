//! Card routes: `POST /v1/conversations/{id}/cards` (route 26) and
//! `POST /v1/conversations/{id}/messages/{messageId}/card-actions` (route 27). Handlers parse the
//! wire shape and map errors; card rules live in `achilles-message`.

use achilles_core::error::{ApiError, FieldError};
use achilles_message::MessageError;
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use serde::Deserialize;
use serde_json::Value;

use super::types::MessageResponse;
use super::{ChatCaller, ChatState, deserialize_value, parse_json_value, parse_path_uuid};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(create_card, card_action),
    components(schemas(CreateCardRequest, CardActionRequest, MessageResponse))
)]
pub(super) struct CardsDoc;

pub(super) fn router() -> Router<ChatState> {
    Router::new()
        .route("/v1/conversations/{id}/cards", post(create_card))
        .route(
            "/v1/conversations/{id}/messages/{messageId}/card-actions",
            post(card_action),
        )
}

/// A `400` field error for a body-shape problem found before the service runs.
fn shape_error(field: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: "invalid".to_owned(),
        message: message.to_owned(),
    }
}

/// Request body for `POST /v1/conversations/{id}/cards`. Fields stay untyped so a wrong type lands
/// on the field pointer.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateCardRequest {
    #[schema(value_type = Option<String>)]
    card_type: Option<Value>,
    #[schema(value_type = Option<Object>)]
    input: Option<Value>,
}

/// Request body for `POST /v1/conversations/{id}/messages/{messageId}/card-actions`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CardActionRequest {
    #[schema(value_type = Option<String>)]
    action_id: Option<Value>,
    #[schema(value_type = Option<Object>)]
    value: Option<Value>,
}

/// Posts a card message of a client-creatable type.
#[utoipa::path(
    post,
    path = "/v1/conversations/{id}/cards",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("Idempotency-Key" = Option<String>, Header, description = "Per-sender key shared with message sends"),
    ),
    request_body = CreateCardRequest,
    responses(
        (status = 201, description = "Card message created", body = MessageResponse),
        (status = 400, description = "Invalid id, body, idempotency key, or cardType", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guest caller, or inactive ext_dm", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found or caller is not a member", body = ErrorEnvelope),
        (status = 409, description = "Idempotency key reused with another request", body = ErrorEnvelope),
        (status = 500, description = "Internal failure", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_card(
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
    if let Err(err) = service.check_conversation_member(&caller, id).await {
        return ApiError::from(err).into_response();
    }
    // Guest and ext_dm rules run before the body is read (docs/chat.md, route 26 steps 3 and 4).
    if let Err(err) = service.check_card_access(&caller, id).await {
        return ApiError::from(err).into_response();
    }

    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: CreateCardRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    // Body shape, the key and the card type are reported together (route 26 step 5).
    let mut pre_errors = Vec::new();
    let card_type = match req.card_type {
        Some(Value::String(card_type)) => card_type,
        _ => {
            pre_errors.push(shape_error("/cardType", "Must be a string."));
            String::new()
        }
    };
    let input = match req.input {
        Some(input) => input,
        None => {
            pre_errors.push(shape_error("/input", "Required."));
            Value::Null
        }
    };
    let idempotency_key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    match service
        .post_card_with_pre_errors(&caller, id, &card_type, input, idempotency_key, pre_errors)
        .await
    {
        Ok(message) => (StatusCode::CREATED, Json(MessageResponse::from(message))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Applies one action to a card message. An action that changes nothing answers with the current
/// message and writes nothing.
#[utoipa::path(
    post,
    path = "/v1/conversations/{id}/messages/{messageId}/card-actions",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("messageId" = String, Path, description = "Card message id"),
    ),
    request_body = CardActionRequest,
    responses(
        (status = 200, description = "Current card message", body = MessageResponse),
        (status = 400, description = "Invalid id, body, actionId, or value", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller may not act on this card, or inactive ext_dm", body = ErrorEnvelope),
        (status = 404, description = "Conversation or message not found, or caller is not a member", body = ErrorEnvelope),
        (status = 409, description = "Message is not a card, has no handler, or the card state refuses the action", body = ErrorEnvelope),
        (status = 500, description = "Internal failure", body = ErrorEnvelope),
    )
)]
pub(crate) async fn card_action(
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
        Ok(message_id) => message_id,
        Err(err) => return err.into_response(),
    };
    // Message, ext_dm and card-type checks run before the body is read (route 27 steps 4 to 6).
    if let Err(err) = service
        .check_card_action_access(&caller, id, message_id)
        .await
    {
        return ApiError::from(err).into_response();
    }

    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: CardActionRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };
    let action_id = match req.action_id {
        Some(Value::String(action_id)) => action_id,
        _ => {
            return ApiError::from(MessageError::field(
                "/actionId",
                "invalid",
                "Must be a string.",
            ))
            .into_response();
        }
    };

    match service
        .card_action(&caller, id, message_id, action_id, req.value)
        .await
    {
        Ok(message) => (StatusCode::OK, Json(MessageResponse::from(message))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
