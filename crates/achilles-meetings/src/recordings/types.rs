//! Domain types for meeting recordings (W3-9).

use serde::Serialize;
use sqlx::Row;
use sqlx::postgres::PgRow;
use uuid::Uuid;

use crate::error::MeetingError;
use crate::types::{opt_uuid_string, uuid_string};

/// MIME type for every meeting recording artifact.
pub const RECORDING_CONTENT_TYPE: &str = "video/mp4";

/// Lifecycle status of a meeting recording.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordingStatus {
    Starting,
    Recording,
    Stopping,
    Processing,
    Ready,
    Failed,
}

impl RecordingStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Recording => "recording",
            Self::Stopping => "stopping",
            Self::Processing => "processing",
            Self::Ready => "ready",
            Self::Failed => "failed",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "starting" => Some(Self::Starting),
            "recording" => Some(Self::Recording),
            "stopping" => Some(Self::Stopping),
            "processing" => Some(Self::Processing),
            "ready" => Some(Self::Ready),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }

    #[must_use]
    pub const fn is_active(self) -> bool {
        matches!(self, Self::Starting | Self::Recording | Self::Stopping)
    }
}

/// Reason a meeting recording stopped or failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordingEndReason {
    HostStopped,
    MeetingEnded,
    MaxDuration,
    MaxSize,
    EgressInterrupted,
    EgressLost,
    StartTimeout,
    StartFailed,
    ProcessingFailed,
}

impl RecordingEndReason {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::HostStopped => "host_stopped",
            Self::MeetingEnded => "meeting_ended",
            Self::MaxDuration => "max_duration",
            Self::MaxSize => "max_size",
            Self::EgressInterrupted => "egress_interrupted",
            Self::EgressLost => "egress_lost",
            Self::StartTimeout => "start_timeout",
            Self::StartFailed => "start_failed",
            Self::ProcessingFailed => "processing_failed",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "host_stopped" => Some(Self::HostStopped),
            "meeting_ended" => Some(Self::MeetingEnded),
            "max_duration" => Some(Self::MaxDuration),
            "max_size" => Some(Self::MaxSize),
            "egress_interrupted" => Some(Self::EgressInterrupted),
            "egress_lost" => Some(Self::EgressLost),
            "start_timeout" => Some(Self::StartTimeout),
            "start_failed" => Some(Self::StartFailed),
            "processing_failed" => Some(Self::ProcessingFailed),
            _ => None,
        }
    }
}

/// API and realtime response representation of a meeting recording (`MeetingRecordingResponse`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingRecording {
    #[serde(serialize_with = "uuid_string")]
    pub id: Uuid,
    #[serde(serialize_with = "uuid_string")]
    pub meeting_id: Uuid,
    pub session_number: i32,
    pub status: RecordingStatus,
    #[serde(serialize_with = "opt_uuid_string")]
    pub started_by: Option<Uuid>,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub end_reason: Option<RecordingEndReason>,
    pub duration_seconds: Option<i32>,
    pub size_bytes: Option<i64>,
    pub content_type: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Active recording summary embedded on `Meeting` and `JoinMeetingResponse` (`ActiveRecordingResponse`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveRecording {
    #[serde(serialize_with = "uuid_string")]
    pub id: Uuid,
    pub session_number: i32,
    pub status: RecordingStatus,
    #[serde(serialize_with = "opt_uuid_string")]
    pub started_by: Option<Uuid>,
    pub started_at: String,
    pub updated_at: String,
}

pub(crate) fn recording_storage_key(org_id: Uuid, recording_id: Uuid) -> String {
    format!(
        "egress/{}/{}.mp4",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

pub(crate) fn parse_meeting_recording_row(row: &PgRow) -> Result<MeetingRecording, MeetingError> {
    let status_str: String = row.try_get("status")?;
    let end_reason_str: Option<String> = row.try_get("end_reason")?;

    let status = RecordingStatus::parse(&status_str).ok_or_else(|| MeetingError::Internal {
        cause: format!("unknown recording status: {status_str}"),
        retry: achilles_core::error::RetryClass::Refused,
    })?;
    let end_reason = end_reason_str
        .map(|s| {
            RecordingEndReason::parse(&s).ok_or_else(|| MeetingError::Internal {
                cause: format!("unknown recording end_reason: {s}"),
                retry: achilles_core::error::RetryClass::Refused,
            })
        })
        .transpose()?;

    Ok(MeetingRecording {
        id: row.try_get("id")?,
        meeting_id: row.try_get("meeting_id")?,
        session_number: row.try_get("session_number")?,
        status,
        started_by: row.try_get("started_by")?,
        started_at: row.try_get("started_at")?,
        ended_at: row.try_get("ended_at")?,
        end_reason,
        duration_seconds: row.try_get("duration_seconds")?,
        size_bytes: row.try_get("size_bytes")?,
        content_type: RECORDING_CONTENT_TYPE.to_owned(),
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn status_and_end_reason_round_trip() {
        for status in [
            RecordingStatus::Starting,
            RecordingStatus::Recording,
            RecordingStatus::Stopping,
            RecordingStatus::Processing,
            RecordingStatus::Ready,
            RecordingStatus::Failed,
        ] {
            assert_eq!(RecordingStatus::parse(status.as_str()), Some(status));
        }
        assert_eq!(RecordingStatus::parse("unknown"), None);

        for reason in [
            RecordingEndReason::HostStopped,
            RecordingEndReason::MeetingEnded,
            RecordingEndReason::MaxDuration,
            RecordingEndReason::MaxSize,
            RecordingEndReason::EgressInterrupted,
            RecordingEndReason::EgressLost,
            RecordingEndReason::StartTimeout,
            RecordingEndReason::StartFailed,
            RecordingEndReason::ProcessingFailed,
        ] {
            assert_eq!(RecordingEndReason::parse(reason.as_str()), Some(reason));
        }
        assert_eq!(RecordingEndReason::parse("unknown"), None);
    }

    #[test]
    fn meeting_recording_serializes_in_frozen_camel_case_shape() {
        let rec = MeetingRecording {
            id: Uuid::nil(),
            meeting_id: Uuid::nil(),
            session_number: 2,
            status: RecordingStatus::Ready,
            started_by: None,
            started_at: "2026-11-11T08:30:00.000Z".to_owned(),
            ended_at: Some("2026-11-11T09:00:00.000Z".to_owned()),
            end_reason: Some(RecordingEndReason::HostStopped),
            duration_seconds: Some(1800),
            size_bytes: Some(1024),
            content_type: RECORDING_CONTENT_TYPE.to_owned(),
            created_at: "2026-11-11T08:30:00.000Z".to_owned(),
            updated_at: "2026-11-11T09:00:05.000Z".to_owned(),
        };
        let value = serde_json::to_value(&rec).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "id": "00000000-0000-0000-0000-000000000000",
                "meetingId": "00000000-0000-0000-0000-000000000000",
                "sessionNumber": 2,
                "status": "ready",
                "startedBy": null,
                "startedAt": "2026-11-11T08:30:00.000Z",
                "endedAt": "2026-11-11T09:00:00.000Z",
                "endReason": "host_stopped",
                "durationSeconds": 1800,
                "sizeBytes": 1024,
                "contentType": "video/mp4",
                "createdAt": "2026-11-11T08:30:00.000Z",
                "updatedAt": "2026-11-11T09:00:05.000Z",
            })
        );
    }

    #[test]
    fn active_recording_serializes_in_frozen_camel_case_shape() {
        let active = ActiveRecording {
            id: Uuid::nil(),
            session_number: 1,
            status: RecordingStatus::Recording,
            started_by: Some(Uuid::nil()),
            started_at: "2026-11-11T08:30:00.000Z".to_owned(),
            updated_at: "2026-11-11T08:31:00.000Z".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(&active).unwrap(),
            serde_json::json!({
                "id": "00000000-0000-0000-0000-000000000000",
                "sessionNumber": 1,
                "status": "recording",
                "startedBy": "00000000-0000-0000-0000-000000000000",
                "startedAt": "2026-11-11T08:30:00.000Z",
                "updatedAt": "2026-11-11T08:31:00.000Z",
            })
        );
    }
}
