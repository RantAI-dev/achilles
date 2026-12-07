//! Wire DTOs and OpenAPI schemas for `/v1/meetings*`.

use achilles_meetings::{
    AdmissionState, EndReason, JoinMeetingResponse, Meeting, MeetingDetail, MeetingKind,
    MeetingParticipant, MeetingStatus, Page, ParticipantRole,
};
use serde::{Deserialize, Serialize};

/// Request body for `POST /v1/meetings`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateMeetingRequest {
    pub kind: String,
    pub title: String,
    pub participant_ids: Vec<String>,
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
}

impl From<EndReason> for EndReasonResponse {
    fn from(reason: EndReason) -> Self {
        match reason {
            EndReason::Empty => Self::Empty,
            EndReason::MaxDuration => Self::MaxDuration,
            EndReason::HostEnded => Self::HostEnded,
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
    Waiting,
    Rejected,
}

impl From<AdmissionState> for AdmissionStateResponse {
    fn from(state: AdmissionState) -> Self {
        match state {
            AdmissionState::Admitted => Self::Admitted,
            AdmissionState::Waiting => Self::Waiting,
            AdmissionState::Rejected => Self::Rejected,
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
    #[schema(required = true)]
    pub started_at: Option<String>,
    #[schema(required = true)]
    pub ended_at: Option<String>,
    #[schema(required = true)]
    pub end_reason: Option<EndReasonResponse>,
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
            started_at: m.started_at,
            ended_at: m.ended_at,
            end_reason: m.end_reason.map(EndReasonResponse::from),
            created_at: m.created_at,
            updated_at: m.updated_at,
        }
    }
}

/// One participant on a meeting detail response.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MeetingParticipantResponse {
    pub user_id: String,
    pub role: ParticipantRoleResponse,
    pub admission_state: AdmissionStateResponse,
    pub is_connected: bool,
}

impl From<MeetingParticipant> for MeetingParticipantResponse {
    fn from(p: MeetingParticipant) -> Self {
        Self {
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
    #[schema(required = true)]
    pub started_at: Option<String>,
    #[schema(required = true)]
    pub ended_at: Option<String>,
    #[schema(required = true)]
    pub end_reason: Option<EndReasonResponse>,
    pub created_at: String,
    pub updated_at: String,
    pub participants: Vec<MeetingParticipantResponse>,
}

impl From<MeetingDetail> for MeetingDetailResponse {
    fn from(d: MeetingDetail) -> Self {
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
            started_at: m.started_at,
            ended_at: m.ended_at,
            end_reason: m.end_reason.map(EndReasonResponse::from),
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
}

impl From<JoinMeetingResponse> for JoinMeetingResponseSchema {
    fn from(res: JoinMeetingResponse) -> Self {
        Self {
            token: res.token,
            server_url: res.server_url,
            room_name: res.room_name,
            identity: res.identity,
            expires_at: res.expires_at,
        }
    }
}
