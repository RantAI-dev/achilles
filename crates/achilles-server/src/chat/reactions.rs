//! Emoji reaction endpoints (routes 16 and 17).

use achilles_core::error::ApiError;
use achilles_message::MessageError;
use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::put;

use super::types::ReactionSetResponse;
use super::{ChatCaller, ChatState, hex_val, parse_path_uuid};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(add_reaction, remove_reaction),
    components(schemas(ReactionSetResponse))
)]
pub(super) struct ReactionsDoc;

pub(super) fn router() -> Router<ChatState> {
    Router::new().route(
        "/v1/conversations/{id}/messages/{messageId}/reactions/{emoji}",
        put(add_reaction).delete(remove_reaction),
    )
}

/// Adds the caller's reaction emoji to a message (idempotent).
#[utoipa::path(
    put,
    path = "/v1/conversations/{id}/messages/{messageId}/reactions/{emoji}",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("messageId" = String, Path, description = "Message id"),
        ("emoji" = String, Path, description = "Percent-encoded allowlisted emoji"),
    ),
    responses(
        (status = 200, description = "Current reaction set on the message", body = ReactionSetResponse),
        (status = 400, description = "Malformed id, messageId, or unsupported emoji", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "ext_dm pair inactive or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation or message not found", body = ErrorEnvelope),
        (status = 409, description = "Message already has 20 distinct emoji", body = ErrorEnvelope),
    )
)]
pub(crate) async fn add_reaction(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    uri: Uri,
) -> Response {
    handle_reaction(&state, &caller, &uri, true).await
}

/// Removes the caller's reaction emoji from a message (idempotent).
#[utoipa::path(
    delete,
    path = "/v1/conversations/{id}/messages/{messageId}/reactions/{emoji}",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("messageId" = String, Path, description = "Message id"),
        ("emoji" = String, Path, description = "Percent-encoded allowlisted emoji"),
    ),
    responses(
        (status = 200, description = "Current reaction set on the message", body = ReactionSetResponse),
        (status = 400, description = "Malformed id, messageId, or unsupported emoji", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "ext_dm pair inactive or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation or message not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn remove_reaction(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    uri: Uri,
) -> Response {
    handle_reaction(&state, &caller, &uri, false).await
}

/// Extracts raw path segments from `Uri` without Axum's `Path` / `RawPathParams` UTF-8 rejection
/// so bad `%` sequences become `400 invalid_request` on field `emoji` AFTER membership, message
/// existence, and `ext_dm` checks (decision 13a).
async fn handle_reaction(
    state: &ChatState,
    caller: &achilles_message::Caller,
    uri: &Uri,
    is_put: bool,
) -> Response {
    let mut parts = uri.path().trim_start_matches('/').split('/');
    // Path is `/v1/conversations/{id}/messages/{messageId}/reactions/{emoji}`.
    let (
        Some(_v1),
        Some(_convs),
        Some(raw_id),
        Some(_msgs),
        Some(raw_message_id),
        Some(_rxns),
        Some(raw_emoji),
    ) = (
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
    )
    else {
        return invalid_emoji_error().into_response();
    };

    let id = match parse_path_uuid("id", raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let service = state.message_service();
    if let Err(err) = service.check_conversation_member(caller, id).await {
        return ApiError::from(err).into_response();
    }
    let message_id = match parse_path_uuid("messageId", raw_message_id) {
        Ok(mid) => mid,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = service.check_reaction_access(caller, id, message_id).await {
        return ApiError::from(err).into_response();
    }
    let emoji = match decode_emoji_segment(raw_emoji) {
        Ok(e) => e,
        Err(err) => return err.into_response(),
    };

    let result = if is_put {
        service.react(caller, id, message_id, &emoji).await
    } else {
        service.unreact(caller, id, message_id, &emoji).await
    };
    match result {
        Ok(set) => (StatusCode::OK, Json(ReactionSetResponse::from(set))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

fn decode_emoji_segment(raw: &str) -> Result<String, ApiError> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while let Some(&b) = bytes.get(i) {
        if b == b'%' {
            let (Some(&hi), Some(&lo)) = (bytes.get(i + 1), bytes.get(i + 2)) else {
                return Err(invalid_emoji_error());
            };
            let (Some(hi), Some(lo)) = (hex_val(hi), hex_val(lo)) else {
                return Err(invalid_emoji_error());
            };
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(b);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| invalid_emoji_error())
}

fn invalid_emoji_error() -> ApiError {
    ApiError::from(MessageError::field(
        "emoji",
        "invalid",
        "Use a supported reaction emoji.",
    ))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn decode_emoji_segment_decodes_utf8_and_rejects_bad_percent_sequences() {
        assert_eq!(decode_emoji_segment("%F0%9F%91%8D").unwrap(), "👍");
        assert_eq!(decode_emoji_segment("👍").unwrap(), "👍");

        for bad in ["%E0%A4%A", "%ZZ", "%", "%FF"] {
            let err = decode_emoji_segment(bad).unwrap_err();
            assert_eq!(err.status(), 400, "for {bad}");
            assert_eq!(err.field_errors()[0].field, "emoji", "for {bad}");
        }
    }
}
