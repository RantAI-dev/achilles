//! `PUT /v1/meetings/{id}/recordings/{recordingId}/consent`, and the body of a start that names
//! the host's connection.

use achilles_core::error::ApiError;
use achilles_meetings::{ConsentDecision as DomainDecision, ConsentInput, RecordingConsent};
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

use super::{MeetingsCaller, MeetingsState, media_unavailable_error};
use crate::chat::{deserialize_value, parse_json_value, parse_path_uuid};
use crate::middleware::ErrorEnvelope;

/// A person's answer to being recorded.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RecordingConsentDecision {
    Stay,
    Withdraw,
}

impl From<RecordingConsentDecision> for DomainDecision {
    fn from(decision: RecordingConsentDecision) -> Self {
        match decision {
            RecordingConsentDecision::Stay => Self::Stay,
            RecordingConsentDecision::Withdraw => Self::Withdraw,
        }
    }
}

impl From<DomainDecision> for RecordingConsentDecision {
    fn from(decision: DomainDecision) -> Self {
        match decision {
            DomainDecision::Stay => Self::Stay,
            DomainDecision::Withdraw => Self::Withdraw,
        }
    }
}

/// Request body for `POST /v1/meetings/{id}/recordings`.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StartRecordingRequest {
    /// The media session id of the host's own connection. With it, the start stores that the
    /// host stays.
    #[schema(min_length = 1, max_length = 128, pattern = "^[A-Za-z0-9_-]+$")]
    pub connection_id: Option<String>,
}

/// Request body for `PUT /v1/meetings/{id}/recordings/{recordingId}/consent`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PutRecordingConsentRequest {
    /// The media session id of the caller's connection.
    #[schema(min_length = 1, max_length = 128, pattern = "^[A-Za-z0-9_-]+$")]
    pub connection_id: String,
    pub decision: RecordingConsentDecision,
    /// Counted by the client for each connection, starting at 1. A `stay` may use at most
    /// 1000000, so a higher one is always left for a `withdraw`.
    #[schema(minimum = 1)]
    pub revision: i32,
}

/// The newest stored answer of one connection.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecordingConsentResponse {
    pub connection_id: String,
    pub decision: RecordingConsentDecision,
    pub revision: i32,
    pub decided_at: String,
}

impl From<RecordingConsent> for RecordingConsentResponse {
    fn from(c: RecordingConsent) -> Self {
        Self {
            connection_id: c.connection_id,
            decision: c.decision.into(),
            revision: c.revision,
            decided_at: c.decided_at,
        }
    }
}

/// Reads the body of a start. No body means the same as `{}`.
pub(super) fn parse_start_request(
    headers: &HeaderMap,
    bytes: &Bytes,
) -> Result<StartRecordingRequest, ApiError> {
    if bytes.is_empty() {
        return Ok(StartRecordingRequest::default());
    }
    deserialize_value(parse_json_value(headers, bytes)?)
}

/// Stores the caller's own answer to a recording for one of their connections.
#[utoipa::path(
    put,
    path = "/v1/meetings/{id}/recordings/{recordingId}/consent",
    params(
        ("id" = String, Path, description = "Meeting id"),
        ("recordingId" = String, Path, description = "Recording id"),
    ),
    request_body = PutRecordingConsentRequest,
    responses(
        (status = 200, description = "The newest stored answer of that connection", body = RecordingConsentResponse),
        (status = 400, description = "Malformed id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Meeting or recording not found, or the caller is not admitted", body = ErrorEnvelope),
        (status = 409, description = "Call conflict, recording not active, withdrawal not supported, or too many answers", body = ErrorEnvelope),
        (
            status = 503,
            description = "Media plane not configured or server busy",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn put_recording_consent(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path((raw_id, raw_rec_id)): Path<(String, String)>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let body: PutRecordingConsentRequest =
        match parse_json_value(&headers, &bytes).and_then(deserialize_value) {
            Ok(body) => body,
            Err(err) => return err.into_response(),
        };
    let meeting_id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let recording_id = match parse_path_uuid("recordingId", &raw_rec_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let input = ConsentInput {
        connection_id: body.connection_id,
        decision: body.decision.into(),
        revision: body.revision,
    };
    match state
        .recording_service()
        .store_consent(&caller, meeting_id, recording_id, &input)
        .await
    {
        Ok(consent) => (
            StatusCode::OK,
            Json(RecordingConsentResponse::from(consent)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
