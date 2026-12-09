//! `POST /v1/meetings/{id}/participants`: the host adds people to a meeting
//! (docs/calendar-meetings.md "Meetings").

use achilles_meetings::AddParticipantsInput;
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

use super::types::MeetingDetailResponse;
use super::{MeetingsCaller, MeetingsState, media_unavailable_error};
use crate::chat::{deserialize_value, parse_json_value, parse_path_uuid};
use crate::middleware::ErrorEnvelope;
use achilles_core::error::ApiError;

/// Request body for `POST /v1/meetings/{id}/participants`. A missing or empty list is `invalid_request`
/// at `/userIds`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AddParticipantsRequest {
    #[serde(default)]
    pub user_ids: Vec<String>,
}

/// Adds active members of the caller's organization to a meeting the caller hosts. People already on
/// the roster are skipped; a person who was kicked or denied is invited again.
#[utoipa::path(
    post,
    path = "/v1/meetings/{id}/participants",
    params(
        ("id" = String, Path, description = "Meeting id"),
    ),
    request_body = AddParticipantsRequest,
    responses(
        (status = 200, description = "Roster after the add", body = MeetingDetailResponse),
        (status = 400, description = "Malformed id, invalid body, or a user who is not an active member", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not the meeting host", body = ErrorEnvelope),
        (status = 404, description = "Meeting not found or caller is not on it", body = ErrorEnvelope),
        (status = 409, description = "Meeting ended, a call, managed by a calendar event, or the roster is full", body = ErrorEnvelope),
        (status = 415, description = "Body is not JSON", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn add_participants(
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
    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: AddParticipantsRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };
    let input = AddParticipantsInput {
        user_ids: req.user_ids,
    };
    match state.service().add_participants(&caller, id, input).await {
        Ok(detail) => (StatusCode::OK, Json(MeetingDetailResponse::from(detail))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use serde_json::json;

    use super::AddParticipantsRequest;

    #[test]
    fn body_rejects_unknown_fields_and_defaults_a_missing_list_to_empty() {
        let ok: AddParticipantsRequest =
            serde_json::from_value(json!({ "userIds": ["00000000-0000-7000-8000-000000000001"] }))
                .unwrap();
        assert_eq!(ok.user_ids.len(), 1);

        let missing: AddParticipantsRequest = serde_json::from_value(json!({})).unwrap();
        assert!(missing.user_ids.is_empty());

        assert!(
            serde_json::from_value::<AddParticipantsRequest>(
                json!({ "userIds": [], "participantIds": [] })
            )
            .is_err()
        );
        assert!(
            serde_json::from_value::<AddParticipantsRequest>(json!({ "userIds": "x" })).is_err()
        );
    }
}
