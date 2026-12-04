//! Archive and unarchive a group chat (`POST /v1/conversations/{id}/archive` and `/unarchive`).
//! The body is empty; the route answers `204` with no body.

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use serde::Deserialize;

use super::{ChatCaller, ChatState, deserialize_value, parse_json_value, parse_path_uuid};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(paths(archive_conversation, unarchive_conversation))]
pub(super) struct ArchiveDoc;

pub(super) fn router() -> Router<ChatState> {
    Router::new()
        .route("/v1/conversations/{id}/archive", post(archive_conversation))
        .route(
            "/v1/conversations/{id}/unarchive",
            post(unarchive_conversation),
        )
}

/// The archive and unarchive bodies take no fields. An empty body and `{}` are the same; any key
/// is `400 invalid_request`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoFields {}

/// Archives a group chat: its messages, reactions, pins, buzzes and membership changes are refused
/// with `409 conversation_archived` until it is unarchived.
#[utoipa::path(
    post,
    path = "/v1/conversations/{id}/archive",
    params(("id" = String, Path, description = "Conversation id")),
    responses(
        (status = 204, description = "Archived, or already archived"),
        (status = 400, description = "Invalid conversation id or body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only a channel owner or admin, or an org admin, may archive, or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found", body = ErrorEnvelope),
        (status = 409, description = "Cannot archive a dm or ext_dm", body = ErrorEnvelope),
    )
)]
pub(crate) async fn archive_conversation(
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
        .archive_conversation(&caller, id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Unarchives a group chat. Refused with `409 conflict` while no eligible member is left.
#[utoipa::path(
    post,
    path = "/v1/conversations/{id}/unarchive",
    params(("id" = String, Path, description = "Conversation id")),
    responses(
        (status = 204, description = "Unarchived, or already active"),
        (status = 400, description = "Invalid conversation id or body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only a channel owner or admin, or an org admin, may unarchive, or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found", body = ErrorEnvelope),
        (status = 409, description = "Cannot unarchive a dm or ext_dm, or no eligible member is left", body = ErrorEnvelope),
    )
)]
pub(crate) async fn unarchive_conversation(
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
        .unarchive_conversation(&caller, id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// An empty body is fine. Otherwise the body must be a JSON object with no keys. serde would
/// read `[]` as an empty struct, so the object check comes first.
pub(super) fn parse_no_fields(headers: &HeaderMap, bytes: &Bytes) -> Result<(), ApiError> {
    if bytes.is_empty() {
        return Ok(());
    }
    let value = parse_json_value(headers, bytes)?;
    if !value.is_object() {
        return Err(ApiError::new(ErrorCode::InvalidRequest)
            .with_message("The request body must be a JSON object."));
    }
    deserialize_value::<NoFields>(value).map(|_| ())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use axum::http::header::CONTENT_TYPE;

    fn json_headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers
    }

    #[test]
    fn empty_body_and_empty_object_are_accepted() {
        assert!(parse_no_fields(&json_headers(), &Bytes::new()).is_ok());
        assert!(parse_no_fields(&json_headers(), &Bytes::from_static(b"{}")).is_ok());
    }

    #[test]
    fn a_body_that_is_not_an_object_is_invalid_request() {
        for body in ["[]", "[1]", "\"archive\"", "7", "null", "true"] {
            let err =
                parse_no_fields(&json_headers(), &Bytes::from(body.to_owned())).expect_err(body);
            assert_eq!(err.code(), ErrorCode::InvalidRequest, "for {body}");
            assert_eq!(err.status(), 400, "for {body}");
        }
    }

    #[test]
    fn an_object_with_a_key_is_invalid_request() {
        let err = parse_no_fields(&json_headers(), &Bytes::from_static(b"{\"reason\":\"x\"}"))
            .unwrap_err();
        assert_eq!(err.code(), ErrorCode::InvalidRequest);
    }
}
