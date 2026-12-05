//! The group setting "new members can see chat history" (`PATCH /v1/conversations/{id}/settings`,
//! W2-13). The body is exactly `{ "historyVisibleToNewMembers": boolean }`. Duplicate keys are
//! refused here, since a plain `Value` would keep the last one.

use std::fmt;

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_message::MessageError;
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::patch;
use serde::de::{MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::Value;

use super::types::ConversationResponse;
use super::{ChatCaller, ChatState, parse_json_value, parse_path_uuid};
use crate::middleware::ErrorEnvelope;

/// The one field the body may carry.
const FIELD: &str = "historyVisibleToNewMembers";

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(update_history_setting),
    components(schemas(HistorySettingRequest))
)]
pub(super) struct HistorySettingDoc;

pub(super) fn router() -> Router<ChatState> {
    Router::new().route(
        "/v1/conversations/{id}/settings",
        patch(update_history_setting),
    )
}

/// `PATCH /v1/conversations/{id}/settings` body.
#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = HistorySettingRequest)]
#[allow(
    dead_code,
    reason = "documents the body for OpenAPI; the parser reads the value by hand"
)]
pub(crate) struct HistorySettingRequest {
    /// `true` shows the full history to everyone; `false` shows a new member only the messages
    /// sent after they joined.
    pub history_visible_to_new_members: bool,
}

/// The body's top-level entries in order, kept with duplicates so a repeated key can be refused.
struct TopLevelEntries(Vec<(String, Value)>);

impl<'de> Deserialize<'de> for TopLevelEntries {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct EntriesVisitor;

        impl<'de> Visitor<'de> for EntriesVisitor {
            type Value = TopLevelEntries;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a JSON object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut entries = Vec::new();
                while let Some((key, value)) = map.next_entry::<String, Value>()? {
                    entries.push((key, value));
                }
                Ok(TopLevelEntries(entries))
            }
        }

        deserializer.deserialize_map(EntriesVisitor)
    }
}

/// Checks the body the way the contract states: an object, no unknown or duplicate key, and a
/// boolean under `historyVisibleToNewMembers`. The first problem found is the one reported.
fn parse_setting_body(bytes: &Bytes) -> Result<bool, ApiError> {
    let not_object = || {
        ApiError::new(ErrorCode::InvalidRequest)
            .with_message("The request body must be a JSON object.")
    };
    let entries = serde_json::from_slice::<TopLevelEntries>(bytes)
        .map_err(|_| not_object())?
        .0;

    let mut seen: Vec<&str> = Vec::with_capacity(entries.len());
    for (key, _) in &entries {
        if seen.contains(&key.as_str()) {
            return Err(MessageError::field(&format!("/{key}"), "invalid", "Repeated key.").into());
        }
        if key != FIELD {
            return Err(
                MessageError::field(&format!("/{key}"), "invalid", "Unknown field.").into(),
            );
        }
        seen.push(key.as_str());
    }

    let value = entries
        .into_iter()
        .find(|(key, _)| key == FIELD)
        .map(|(_, value)| value);
    match value {
        Some(Value::Bool(enabled)) => Ok(enabled),
        _ => Err(MessageError::field(
            &format!("/{FIELD}"),
            "invalid",
            "historyVisibleToNewMembers must be true or false.",
        )
        .into()),
    }
}

/// Turns "new members can see chat history" on or off. Turning it on gives every member the full
/// history; turning it off hides history from members who join afterwards.
#[utoipa::path(
    patch,
    path = "/v1/conversations/{id}/settings",
    params(("id" = String, Path, description = "Conversation id")),
    request_body = HistorySettingRequest,
    responses(
        (status = 200, description = "The caller's view of the conversation", body = ConversationResponse),
        (status = 400, description = "Invalid conversation id or body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only a channel owner or admin may change the setting, or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found", body = ErrorEnvelope),
        (status = 409, description = "dm or ext_dm, or archived", body = ErrorEnvelope),
    )
)]
pub(crate) async fn update_history_setting(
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
    // The content type is checked here, the same as the other JSON routes.
    if let Err(err) = parse_json_value(&headers, &bytes) {
        return err.into_response();
    }
    let enabled = match parse_setting_body(&bytes) {
        Ok(enabled) => enabled,
        Err(err) => return err.into_response(),
    };
    match state
        .message_service()
        .set_history_visibility(&caller, id, enabled)
        .await
    {
        Ok(conv) => (StatusCode::OK, Json(ConversationResponse::from(conv))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    fn code_of(body: &str) -> String {
        let err = parse_setting_body(&Bytes::from(body.to_owned())).expect_err(body);
        err.code().as_str().to_owned()
    }

    #[test]
    fn accepts_exactly_one_boolean() {
        assert!(
            parse_setting_body(&Bytes::from_static(
                b"{\"historyVisibleToNewMembers\":false}"
            ))
            .is_ok_and(|v| !v)
        );
        assert!(
            parse_setting_body(&Bytes::from_static(
                b"{\"historyVisibleToNewMembers\":true}"
            ))
            .is_ok_and(|v| v)
        );
    }

    #[test]
    fn refuses_non_objects_unknown_duplicate_missing_and_non_boolean() {
        for body in ["[]", "7", "\"x\"", "null"] {
            assert_eq!(code_of(body), ErrorCode::InvalidRequest.as_str(), "{body}");
        }
        for body in [
            "{\"historyVisibleToNewMembers\":true,\"other\":1}",
            "{\"historyVisibleToNewMembers\":true,\"historyVisibleToNewMembers\":false}",
            "{}",
            "{\"historyVisibleToNewMembers\":\"yes\"}",
        ] {
            let err = parse_setting_body(&Bytes::from(body.to_owned())).expect_err(body);
            assert_eq!(err.status(), 400, "{body}");
        }
    }
}
