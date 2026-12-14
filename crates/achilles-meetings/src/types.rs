//! Domain types for meetings, participants, join responses, pagination, and inputs.

use achilles_auth::OrgRole;
use serde::{Serialize, Serializer};
use uuid::Uuid;

/// Kind of meeting.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MeetingKind {
    Scheduled,
    Instant,
    Call,
}

impl MeetingKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Scheduled => "scheduled",
            Self::Instant => "instant",
            Self::Call => "call",
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw {
            "scheduled" => Some(Self::Scheduled),
            "instant" => Some(Self::Instant),
            "call" => Some(Self::Call),
            _ => None,
        }
    }
}

/// Lifecycle status of a meeting.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MeetingStatus {
    Idle,
    Live,
    Ended,
}

impl MeetingStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Live => "live",
            Self::Ended => "ended",
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw {
            "idle" => Some(Self::Idle),
            "live" => Some(Self::Live),
            "ended" => Some(Self::Ended),
            _ => None,
        }
    }
}

/// Reason a meeting session ended. `EventCancelled` is derived on read, never stored:
/// the stored column keeps `host_ended` for a meeting that never ran, so a server version
/// that knows only the other three values can still read the row.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EndReason {
    Empty,
    MaxDuration,
    HostEnded,
    EventCancelled,
}

impl EndReason {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Empty => "empty",
            Self::MaxDuration => "max_duration",
            Self::HostEnded => "host_ended",
            Self::EventCancelled => "event_cancelled",
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw {
            "empty" => Some(Self::Empty),
            "max_duration" => Some(Self::MaxDuration),
            "host_ended" => Some(Self::HostEnded),
            "event_cancelled" => Some(Self::EventCancelled),
            _ => None,
        }
    }
}

/// Role of a participant in a meeting.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ParticipantRole {
    Host,
    Participant,
}

impl ParticipantRole {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Host => "host",
            Self::Participant => "participant",
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw {
            "host" => Some(Self::Host),
            "participant" => Some(Self::Participant),
            _ => None,
        }
    }
}

/// Lobby admission state of a participant.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AdmissionState {
    Admitted,
    Pending,
    Waiting,
    Rejected,
}

impl AdmissionState {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Admitted => "admitted",
            Self::Pending => "pending",
            Self::Waiting => "waiting",
            Self::Rejected => "rejected",
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw {
            "admitted" => Some(Self::Admitted),
            "pending" => Some(Self::Pending),
            "waiting" => Some(Self::Waiting),
            "rejected" => Some(Self::Rejected),
            _ => None,
        }
    }
}

/// Schedule-derived lifecycle label for a scheduled, calendar-backed meeting.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MeetingScheduleState {
    Upcoming,
    Grace,
    Expired,
}

/// Summary of a meeting returned by list endpoints.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Meeting {
    #[serde(serialize_with = "uuid_string")]
    pub id: Uuid,
    pub kind: MeetingKind,
    pub status: MeetingStatus,
    pub title: String,
    #[serde(serialize_with = "uuid_string")]
    pub host_id: Uuid,
    #[serde(serialize_with = "opt_uuid_string")]
    pub calendar_event_id: Option<Uuid>,
    #[serde(serialize_with = "opt_uuid_string")]
    pub conversation_id: Option<Uuid>,
    pub is_lobby_enabled: bool,
    pub is_locked: bool,
    pub is_chat_enabled: bool,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub end_reason: Option<EndReason>,
    pub schedule_state: Option<MeetingScheduleState>,
    pub expires_at: Option<String>,
    pub active_recording: Option<crate::recordings::ActiveRecording>,
    pub created_at: String,
    pub updated_at: String,
}

/// One participant on a meeting detail response.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingParticipant {
    /// The `meeting_participants.id` row id; also the LiveKit identity from the join token.
    #[serde(serialize_with = "uuid_string")]
    pub participant_id: Uuid,
    #[serde(serialize_with = "uuid_string")]
    pub user_id: Uuid,
    pub role: ParticipantRole,
    pub admission_state: AdmissionState,
    pub is_connected: bool,
}

/// Full meeting representation including its participants (host first, then by `user_id`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingDetail {
    #[serde(flatten)]
    pub meeting: Meeting,
    pub participants: Vec<MeetingParticipant>,
}

/// Response returned by `join_meeting`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinMeetingResponse {
    pub token: String,
    pub server_url: String,
    pub room_name: String,
    pub identity: String,
    pub expires_at: String,
    pub active_recording: Option<crate::recordings::ActiveRecording>,
}

/// Keyset-paginated list response.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page<T> {
    pub data: Vec<T>,
    pub next_cursor: Option<String>,
}

/// Unvalidated input for creating a meeting.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateMeetingInput {
    pub kind: String,
    pub title: String,
    pub participant_ids: Vec<String>,
    pub is_lobby_enabled: bool,
}

/// Input for updating a meeting's lock, lobby, and chat settings.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct UpdateMeetingSettingsInput {
    pub is_locked: Option<bool>,
    pub is_lobby_enabled: Option<bool>,
    pub is_chat_enabled: Option<bool>,
}

/// One invited participant for [`crate::MeetingService::seed_meeting_in_tx`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SeedMeetingParticipant {
    pub id: Uuid,
    pub user_id: Uuid,
    pub role: OrgRole,
}

/// Fixed-id input for [`crate::MeetingService::seed_meeting_in_tx`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SeedMeetingInput {
    pub id: Uuid,
    pub host_participant_id: Uuid,
    pub kind: MeetingKind,
    pub title: String,
    pub participants: Vec<SeedMeetingParticipant>,
}

pub(crate) fn uuid_string<S: Serializer>(id: &Uuid, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.collect_str(id)
}

pub(crate) fn opt_uuid_string<S: Serializer>(
    id: &Option<Uuid>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match id {
        Some(id) => serializer.collect_str(id),
        None => serializer.serialize_none(),
    }
}
