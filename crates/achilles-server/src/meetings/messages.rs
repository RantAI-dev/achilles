//! HTTP handlers and wire DTOs for `/v1/meetings/{id}/messages`.

use std::fmt;

use achilles_core::error::ApiError;
use achilles_meetings::{MeetingMessage, Page, SendMeetingMessageInput};
use achilles_message::MessageListParams;
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

use super::{MeetingsCaller, MeetingsState, media_unavailable_error};
use crate::chat::{deserialize_value, parse_json_value, parse_path_uuid, query_param};
use crate::middleware::ErrorEnvelope;

/// Request body for `POST /v1/meetings/{id}/messages`.
#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SendMeetingMessageRequest {
    pub body: String,
}

impl fmt::Debug for SendMeetingMessageRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SendMeetingMessageRequest")
            .field("body", &"<redacted>")
            .finish()
    }
}

/// Chat message returned by meeting send and history endpoints.
#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MeetingMessageResponse {
    pub id: String,
    pub meeting_id: String,
    pub session_number: i32,
    pub seq: i64,
    pub sender_id: String,
    pub body: String,
    pub created_at: String,
}

impl fmt::Debug for MeetingMessageResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MeetingMessageResponse")
            .field("id", &self.id)
            .field("meeting_id", &self.meeting_id)
            .field("session_number", &self.session_number)
            .field("seq", &self.seq)
            .field("sender_id", &self.sender_id)
            .field("body", &"<redacted>")
            .field("created_at", &self.created_at)
            .finish()
    }
}

impl From<MeetingMessage> for MeetingMessageResponse {
    fn from(msg: MeetingMessage) -> Self {
        Self {
            id: msg.id.to_string(),
            meeting_id: msg.meeting_id.to_string(),
            session_number: msg.session_number,
            seq: msg.seq,
            sender_id: msg.sender_id.to_string(),
            body: msg.body,
            created_at: msg.created_at,
        }
    }
}

/// Page of meeting chat messages.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MeetingMessagePageResponse {
    pub data: Vec<MeetingMessageResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

impl From<Page<MeetingMessage>> for MeetingMessagePageResponse {
    fn from(page: Page<MeetingMessage>) -> Self {
        Self {
            data: page
                .data
                .into_iter()
                .map(MeetingMessageResponse::from)
                .collect(),
            next_cursor: page.next_cursor,
        }
    }
}

/// Sends a chat message inside a live meeting with `Idempotency-Key` protection.
#[utoipa::path(
    post,
    path = "/v1/meetings/{id}/messages",
    params(
        ("id" = String, Path, description = "Meeting id"),
        ("Idempotency-Key" = String, Header, description = "1-128 chars of [A-Za-z0-9._-], not starting with sys."),
    ),
    request_body = SendMeetingMessageRequest,
    responses(
        (status = 201, description = "Message created or replayed", body = MeetingMessageResponse),
        (status = 400, description = "Invalid id, body, or Idempotency-Key", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Meeting not found", body = ErrorEnvelope),
        (status = 409, description = "Meeting not live, ended, rejected, not admitted, chat disabled, call conflict, or idempotency conflict", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn send_meeting_message(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let service = state.service();
    if let Err(err) = service.check_message_access(&caller, id).await {
        return ApiError::from(err).into_response();
    }

    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: SendMeetingMessageRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    let idempotency_key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    let input = SendMeetingMessageInput {
        body: req.body,
        idempotency_key,
    };
    match service.send_meeting_message(&caller, id, input).await {
        Ok(msg) => (StatusCode::CREATED, Json(MeetingMessageResponse::from(msg))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists chat messages in a meeting across sessions the caller may read, ascending by `seq`.
#[utoipa::path(
    get,
    path = "/v1/meetings/{id}/messages",
    params(
        ("id" = String, Path, description = "Meeting id"),
        ("afterSeq" = Option<String>, Query, description = "Return messages with seq > N"),
        ("beforeSeq" = Option<String>, Query, description = "Return messages with seq < N"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor bound to this meeting"),
        ("limit" = Option<String>, Query, description = "Page size (1..=100, default 50)"),
    ),
    responses(
        (status = 200, description = "Page of messages ascending by seq", body = MeetingMessagePageResponse),
        (status = 400, description = "Invalid id or query parameters", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Meeting not found", body = ErrorEnvelope),
        (status = 409, description = "Call meetings use their conversation for messages", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_meeting_messages(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path(raw_id): Path<String>,
    uri: Uri,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let params = MessageListParams {
        after_seq: query_param(&uri, "afterSeq"),
        before_seq: query_param(&uri, "beforeSeq"),
        cursor: query_param(&uri, "cursor"),
        limit: query_param(&uri, "limit"),
    };
    match state
        .service()
        .list_meeting_messages(&caller, id, &params)
        .await
    {
        Ok(page) => (StatusCode::OK, Json(MeetingMessagePageResponse::from(page))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
