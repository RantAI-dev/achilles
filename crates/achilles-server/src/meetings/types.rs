//! Wire DTOs and OpenAPI schemas for `/v1/meetings*`.

use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_meetings::{
    AdmissionState, EndReason, JoinMeetingResponse, Meeting, MeetingDetail, MeetingKind,
    MeetingParticipant, MeetingScheduleState, MeetingStatus, Page, ParticipantRole,
    UpdateMeetingSettingsInput,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::hold_devices::hold_devices_after_reconnect;
use super::recordings::ActiveRecordingResponse;

/// Request body for `POST /v1/meetings`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateMeetingRequest {
    pub kind: String,
    pub title: String,
    pub participant_ids: Vec<String>,
    #[serde(default, deserialize_with = "deserialize_nullable_field")]
    #[schema(value_type = bool, required = false)]
    pub is_lobby_enabled: Option<Option<bool>>,
}

/// Request body for `PATCH /v1/meetings/{id}`. Explicit `null` on any field is rejected with `400`.
#[derive(utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
#[allow(
    dead_code,
    reason = "OpenAPI schema only; body parsed by parse_patch_meeting_request"
)]
pub(crate) struct PatchMeetingRequest {
    #[schema(value_type = bool, required = false)]
    pub is_locked: Option<bool>,
    #[schema(value_type = bool, required = false)]
    pub is_lobby_enabled: Option<bool>,
    #[schema(value_type = bool, required = false)]
    pub is_chat_enabled: Option<bool>,
}

/// Preserves the difference between an omitted field (`None`) and an explicit `null` (`Some(None)`).
fn deserialize_nullable_field<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Validates a `PATCH /v1/meetings/{id}` JSON body, collecting one [`FieldError`] per invalid field.
pub(crate) fn parse_patch_meeting_request(
    value: Value,
) -> Result<UpdateMeetingSettingsInput, ApiError> {
    let Value::Object(map) = value else {
        return Err(ApiError::new(ErrorCode::InvalidRequest)
            .with_message("The request body must be a JSON object."));
    };
    if map.is_empty() {
        return Err(ApiError::new(ErrorCode::InvalidRequest)
            .with_message("At least one setting must be provided."));
    }

    let mut errors = Vec::new();
    let mut is_locked = None;
    let mut is_lobby_enabled = None;
    let mut is_chat_enabled = None;

    for (key, val) in &map {
        match key.as_str() {
            "isLocked" => match val.as_bool() {
                Some(b) => is_locked = Some(b),
                None => errors.push(FieldError {
                    field: "/isLocked".to_owned(),
                    code: if val.is_null() {
                        "null_not_allowed"
                    } else {
                        "invalid_type"
                    }
                    .to_owned(),
                    message: "isLocked must be a boolean.".to_owned(),
                }),
            },
            "isLobbyEnabled" => match val.as_bool() {
                Some(b) => is_lobby_enabled = Some(b),
                None => errors.push(FieldError {
                    field: "/isLobbyEnabled".to_owned(),
                    code: if val.is_null() {
                        "null_not_allowed"
                    } else {
                        "invalid_type"
                    }
                    .to_owned(),
                    message: "isLobbyEnabled must be a boolean.".to_owned(),
                }),
            },
            "isChatEnabled" => match val.as_bool() {
                Some(b) => is_chat_enabled = Some(b),
                None => errors.push(FieldError {
                    field: "/isChatEnabled".to_owned(),
                    code: if val.is_null() {
                        "null_not_allowed"
                    } else {
                        "invalid_type"
                    }
                    .to_owned(),
                    message: "isChatEnabled must be a boolean.".to_owned(),
                }),
            },
            other => errors.push(FieldError {
                field: format!("/{other}"),
                code: "unknown_field".to_owned(),
                message: "Unknown field.".to_owned(),
            }),
        }
    }

    if !errors.is_empty() {
        return Err(ApiError::invalid(errors));
    }

    Ok(UpdateMeetingSettingsInput {
        is_locked,
        is_lobby_enabled,
        is_chat_enabled,
    })
}

/// Request body for `POST /v1/meetings/{id}/join`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct JoinMeetingRequest {}

/// Kind of meeting.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MeetingKindResponse {
    Scheduled,
    Instant,
    Call,
}

impl From<MeetingKind> for MeetingKindResponse {
    fn from(kind: MeetingKind) -> Self {
        match kind {
            MeetingKind::Scheduled => Self::Scheduled,
            MeetingKind::Instant => Self::Instant,
            MeetingKind::Call => Self::Call,
        }
    }
}

/// Lifecycle status of a meeting.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MeetingStatusResponse {
    Idle,
    Live,
    Ended,
}

impl From<MeetingStatus> for MeetingStatusResponse {
    fn from(status: MeetingStatus) -> Self {
        match status {
            MeetingStatus::Idle => Self::Idle,
            MeetingStatus::Live => Self::Live,
            MeetingStatus::Ended => Self::Ended,
        }
    }
}

/// Reason a meeting session ended.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum EndReasonResponse {
    Empty,
    MaxDuration,
    HostEnded,
    EventCancelled,
}

impl From<EndReason> for EndReasonResponse {
    fn from(reason: EndReason) -> Self {
        match reason {
            EndReason::Empty => Self::Empty,
            EndReason::MaxDuration => Self::MaxDuration,
            EndReason::HostEnded => Self::HostEnded,
            EndReason::EventCancelled => Self::EventCancelled,
        }
    }
}

/// Role of a participant in a meeting.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ParticipantRoleResponse {
    Host,
    Participant,
}

impl From<ParticipantRole> for ParticipantRoleResponse {
    fn from(role: ParticipantRole) -> Self {
        match role {
            ParticipantRole::Host => Self::Host,
            ParticipantRole::Participant => Self::Participant,
        }
    }
}

/// Lobby admission state of a participant.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AdmissionStateResponse {
    Admitted,
    Pending,
    Waiting,
    Rejected,
}

impl From<AdmissionState> for AdmissionStateResponse {
    fn from(state: AdmissionState) -> Self {
        match state {
            AdmissionState::Admitted => Self::Admitted,
            AdmissionState::Pending => Self::Pending,
            AdmissionState::Waiting => Self::Waiting,
            AdmissionState::Rejected => Self::Rejected,
        }
    }
}

/// Schedule-derived lifecycle state for a scheduled, calendar-backed meeting.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MeetingScheduleStateResponse {
    Upcoming,
    Grace,
    Expired,
}

impl From<MeetingScheduleState> for MeetingScheduleStateResponse {
    fn from(state: MeetingScheduleState) -> Self {
        match state {
            MeetingScheduleState::Upcoming => Self::Upcoming,
            MeetingScheduleState::Grace => Self::Grace,
            MeetingScheduleState::Expired => Self::Expired,
        }
    }
}

/// Summary of a meeting returned by list endpoints.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MeetingResponse {
    pub id: String,
    pub kind: MeetingKindResponse,
    pub status: MeetingStatusResponse,
    pub title: String,
    pub host_id: String,
    #[schema(required = true)]
    pub calendar_event_id: Option<String>,
    #[schema(required = true)]
    pub conversation_id: Option<String>,
    pub is_lobby_enabled: bool,
    pub is_locked: bool,
    pub is_chat_enabled: bool,
    #[schema(required = true)]
    pub started_at: Option<String>,
    #[schema(required = true)]
    pub ended_at: Option<String>,
    #[schema(required = true)]
    pub end_reason: Option<EndReasonResponse>,
    pub schedule_state: Option<MeetingScheduleStateResponse>,
    pub expires_at: Option<String>,
    #[schema(required = true)]
    pub active_recording: Option<ActiveRecordingResponse>,
    pub created_at: String,
    pub updated_at: String,
}

impl From<Meeting> for MeetingResponse {
    fn from(m: Meeting) -> Self {
        Self {
            id: m.id.to_string(),
            kind: MeetingKindResponse::from(m.kind),
            status: MeetingStatusResponse::from(m.status),
            title: m.title,
            host_id: m.host_id.to_string(),
            calendar_event_id: m.calendar_event_id.map(|id| id.to_string()),
            conversation_id: m.conversation_id.map(|id| id.to_string()),
            is_lobby_enabled: m.is_lobby_enabled,
            is_locked: m.is_locked,
            is_chat_enabled: m.is_chat_enabled,
            started_at: m.started_at,
            ended_at: m.ended_at,
            end_reason: m.end_reason.map(EndReasonResponse::from),
            schedule_state: m.schedule_state.map(MeetingScheduleStateResponse::from),
            expires_at: m.expires_at,
            active_recording: m.active_recording.map(ActiveRecordingResponse::from),
            created_at: m.created_at,
            updated_at: m.updated_at,
        }
    }
}

/// One participant on a meeting detail response.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MeetingParticipantResponse {
    pub participant_id: String,
    pub user_id: String,
    pub role: ParticipantRoleResponse,
    pub admission_state: AdmissionStateResponse,
    pub is_connected: bool,
}

impl From<MeetingParticipant> for MeetingParticipantResponse {
    fn from(p: MeetingParticipant) -> Self {
        Self {
            participant_id: p.participant_id.to_string(),
            user_id: p.user_id.to_string(),
            role: ParticipantRoleResponse::from(p.role),
            admission_state: AdmissionStateResponse::from(p.admission_state),
            is_connected: p.is_connected,
        }
    }
}

/// Full meeting representation including its participants (host first, then by `userId`).
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MeetingDetailResponse {
    pub id: String,
    pub kind: MeetingKindResponse,
    pub status: MeetingStatusResponse,
    pub title: String,
    pub host_id: String,
    #[schema(required = true)]
    pub calendar_event_id: Option<String>,
    #[schema(required = true)]
    pub conversation_id: Option<String>,
    pub is_lobby_enabled: bool,
    pub is_locked: bool,
    pub is_chat_enabled: bool,
    #[schema(required = true)]
    pub started_at: Option<String>,
    #[schema(required = true)]
    pub ended_at: Option<String>,
    #[schema(required = true)]
    pub end_reason: Option<EndReasonResponse>,
    pub schedule_state: Option<MeetingScheduleStateResponse>,
    pub expires_at: Option<String>,
    #[schema(required = true)]
    pub active_recording: Option<ActiveRecordingResponse>,
    /// Whether the page keeps its devices off after a reconnect until it has asked again.
    pub hold_devices_after_reconnect: bool,
    pub created_at: String,
    pub updated_at: String,
    pub participants: Vec<MeetingParticipantResponse>,
}

impl MeetingDetailResponse {
    pub(crate) fn new(d: MeetingDetail, recording_switched_on: bool) -> Self {
        let m = d.meeting;
        Self {
            id: m.id.to_string(),
            kind: MeetingKindResponse::from(m.kind),
            status: MeetingStatusResponse::from(m.status),
            title: m.title,
            host_id: m.host_id.to_string(),
            calendar_event_id: m.calendar_event_id.map(|id| id.to_string()),
            conversation_id: m.conversation_id.map(|id| id.to_string()),
            is_lobby_enabled: m.is_lobby_enabled,
            is_locked: m.is_locked,
            is_chat_enabled: m.is_chat_enabled,
            started_at: m.started_at,
            ended_at: m.ended_at,
            end_reason: m.end_reason.map(EndReasonResponse::from),
            schedule_state: m.schedule_state.map(MeetingScheduleStateResponse::from),
            expires_at: m.expires_at,
            hold_devices_after_reconnect: hold_devices_after_reconnect(
                recording_switched_on,
                m.active_recording.is_some(),
            ),
            active_recording: m.active_recording.map(ActiveRecordingResponse::from),
            created_at: m.created_at,
            updated_at: m.updated_at,
            participants: d
                .participants
                .into_iter()
                .map(MeetingParticipantResponse::from)
                .collect(),
        }
    }
}

/// Keyset-paginated list of meetings.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MeetingPageResponse {
    pub data: Vec<MeetingResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

impl From<Page<Meeting>> for MeetingPageResponse {
    fn from(page: Page<Meeting>) -> Self {
        Self {
            data: page.data.into_iter().map(MeetingResponse::from).collect(),
            next_cursor: page.next_cursor,
        }
    }
}

/// Response returned by `POST /v1/meetings/{id}/join`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JoinMeetingResponseSchema {
    pub token: String,
    pub server_url: String,
    pub room_name: String,
    pub identity: String,
    pub expires_at: String,
    #[schema(required = true)]
    pub active_recording: Option<ActiveRecordingResponse>,
    /// Whether the page keeps its devices off after a reconnect until it has asked again.
    pub hold_devices_after_reconnect: bool,
}

impl JoinMeetingResponseSchema {
    pub(crate) fn new(res: JoinMeetingResponse, recording_switched_on: bool) -> Self {
        Self {
            token: res.token,
            server_url: res.server_url,
            room_name: res.room_name,
            identity: res.identity,
            expires_at: res.expires_at,
            hold_devices_after_reconnect: hold_devices_after_reconnect(
                recording_switched_on,
                res.active_recording.is_some(),
            ),
            active_recording: res.active_recording.map(ActiveRecordingResponse::from),
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use uuid::Uuid;

    use super::*;

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct OlderClientMeeting {
        id: String,
        title: String,
    }

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct OlderClientMeetingDetail {
        id: String,
        title: String,
        participants: Vec<Value>,
    }

    fn assert_schema_has_optional_nullable_schedule_fields(schema: &Value, name: &str) {
        let required = schema
            .get("required")
            .and_then(Value::as_array)
            .expect("required array present");
        let req_names: Vec<&str> = required.iter().filter_map(Value::as_str).collect();
        assert!(
            !req_names.contains(&"scheduleState"),
            "{name} must not require scheduleState for rolling-deploy compatibility"
        );
        assert!(
            !req_names.contains(&"expiresAt"),
            "{name} must not require expiresAt for rolling-deploy compatibility"
        );

        let props = schema.get("properties").expect("properties present");
        let state_prop = props.get("scheduleState").expect("scheduleState present");
        let one_of = state_prop
            .get("oneOf")
            .and_then(Value::as_array)
            .expect("scheduleState should allow null or enum ref");
        assert!(
            one_of
                .iter()
                .any(|v| v.get("type").and_then(Value::as_str) == Some("null")),
            "{name}.scheduleState must be nullable: {state_prop}"
        );
        assert!(
            one_of.iter().any(|v| v
                .get("$ref")
                .and_then(Value::as_str)
                .is_some_and(|r| r.ends_with("/MeetingScheduleStateResponse"))),
            "{name}.scheduleState must reference MeetingScheduleStateResponse: {state_prop}"
        );

        let exp_prop = props.get("expiresAt").expect("expiresAt present");
        let exp_types = exp_prop
            .get("type")
            .and_then(Value::as_array)
            .expect("expiresAt should be nullable string");
        assert!(
            exp_types.contains(&Value::String("string".to_owned()))
                && exp_types.contains(&Value::String("null".to_owned())),
            "{name}.expiresAt must be nullable string: {exp_prop}"
        );
    }

    #[test]
    fn openapi_schemas_mark_schedule_fields_optional_and_nullable() {
        let doc = serde_json::to_value(super::super::openapi()).unwrap();
        let schemas = doc
            .get("components")
            .and_then(|c| c.get("schemas"))
            .expect("schemas present");
        assert_schema_has_optional_nullable_schedule_fields(
            schemas.get("MeetingResponse").expect("MeetingResponse"),
            "MeetingResponse",
        );
        assert_schema_has_optional_nullable_schedule_fields(
            schemas
                .get("MeetingDetailResponse")
                .expect("MeetingDetailResponse"),
            "MeetingDetailResponse",
        );
        let enum_vals = schemas
            .get("MeetingScheduleStateResponse")
            .and_then(|s| s.get("enum"))
            .and_then(Value::as_array)
            .unwrap();
        assert_eq!(
            enum_vals,
            &vec![
                Value::String("upcoming".to_owned()),
                Value::String("grace".to_owned()),
                Value::String("expired".to_owned()),
            ]
        );
    }

    #[test]
    fn older_clients_deserialize_meeting_responses_ignoring_schedule_fields() {
        let meeting = Meeting {
            id: Uuid::nil(),
            kind: MeetingKind::Scheduled,
            status: MeetingStatus::Idle,
            title: "Standup".to_owned(),
            host_id: Uuid::nil(),
            calendar_event_id: Some(Uuid::nil()),
            conversation_id: None,
            is_lobby_enabled: false,
            is_locked: false,
            is_chat_enabled: true,
            started_at: None,
            ended_at: None,
            end_reason: None,
            schedule_state: Some(MeetingScheduleState::Grace),
            expires_at: Some("2026-02-01T00:00:00.000Z".to_owned()),
            active_recording: None,
            created_at: "2026-01-01T00:00:00.000Z".to_owned(),
            updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
        };
        let list_json = serde_json::to_value(MeetingResponse::from(meeting.clone())).unwrap();
        assert_eq!(
            list_json.get("scheduleState").and_then(Value::as_str),
            Some("grace")
        );
        assert_eq!(
            list_json.get("expiresAt").and_then(Value::as_str),
            Some("2026-02-01T00:00:00.000Z")
        );
        let parsed_list: OlderClientMeeting = serde_json::from_value(list_json).unwrap();
        assert_eq!(parsed_list.id, Uuid::nil().to_string());
        assert_eq!(parsed_list.title, "Standup");

        let detail_json = serde_json::to_value(MeetingDetailResponse::new(
            MeetingDetail {
                meeting: Meeting {
                    schedule_state: None,
                    expires_at: None,
                    ..meeting
                },
                participants: Vec::new(),
            },
            false,
        ))
        .unwrap();
        assert!(detail_json.get("scheduleState").is_some_and(Value::is_null));
        assert!(detail_json.get("expiresAt").is_some_and(Value::is_null));
        let parsed_detail: OlderClientMeetingDetail = serde_json::from_value(detail_json).unwrap();
        assert_eq!(parsed_detail.id, Uuid::nil().to_string());
        assert_eq!(parsed_detail.title, "Standup");
        assert!(parsed_detail.participants.is_empty());
    }
}
