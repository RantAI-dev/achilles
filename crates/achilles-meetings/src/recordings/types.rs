//! Domain types for meeting recordings (W3-9).

use serde::{Serialize, Serializer};
use sqlx::Row;
use sqlx::postgres::PgRow;
use uuid::Uuid;

use crate::error::MeetingError;
use crate::types::{opt_uuid_string, uuid_string};

/// MIME type for every meeting recording artifact.
pub const RECORDING_CONTENT_TYPE: &str = "video/mp4";

/// Lifecycle status of a meeting recording, as the database stores it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecordingStatus {
    Starting,
    Recording,
    Stopping,
    /// The capture of a `rust` recording ended and its file is being put together from the log.
    Composing,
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
            Self::Composing => "composing",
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
            "composing" => Some(Self::Composing),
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

    /// The status a client is shown. The API has no word for `composing`: to a client the file
    /// is being prepared, which is `processing`.
    #[must_use]
    pub const fn visible(self) -> Self {
        match self {
            Self::Composing => Self::Processing,
            other => other,
        }
    }

    /// Whether the host may delete the recording now. A client sees `processing` for two stored
    /// states and only one of them can be deleted, so it reads this and does not guess.
    #[must_use]
    pub const fn is_deletable(self) -> bool {
        matches!(self, Self::Composing | Self::Ready | Self::Failed)
    }
}

/// Writes the visible status, so no response or event carries a status a client does not know.
impl Serialize for RecordingStatus {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.visible().as_str())
    }
}

/// Which recorder makes a recording. Set at the start and never changed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecorderBackend {
    /// The Egress service records and writes the finished file.
    Egress,
    /// Our own recorder writes a log, and a compose run puts the file together afterwards.
    Rust,
}

impl RecorderBackend {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Egress => "egress",
            Self::Rust => "rust",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "egress" => Some(Self::Egress),
            "rust" => Some(Self::Rust),
            _ => None,
        }
    }

    /// Whether a page offers to take an answer back during the recording. No recorder says yes.
    #[must_use]
    pub const fn enforces_consent(self) -> bool {
        match self {
            Self::Egress | Self::Rust => false,
        }
    }

    /// Whether somebody is in the recording only from their own Stay on. A page then leaves the
    /// devices of a person in the meeting on while the notice is open.
    #[must_use]
    pub const fn is_opt_in(self) -> bool {
        match self {
            Self::Egress => false,
            Self::Rust => true,
        }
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
    /// Whether the host may delete the recording now.
    pub is_deletable: bool,
    /// Whether a compose run of the recording failed once, so the file takes longer than usual.
    pub is_delayed: bool,
    /// When the file of a recording that is being put together is expected. `None` for every other
    /// recording, and while no compose worker is heard from.
    pub expected_ready_at: Option<String>,
    /// Whether the recorder had to leave somebody out of the file.
    pub has_missing_people: bool,
    /// Whether the recorder had to leave somebody's picture out of the file.
    pub has_missing_pictures: bool,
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
    /// See [`RecorderBackend::enforces_consent`].
    pub is_consent_enforced: bool,
    /// See [`RecorderBackend::is_opt_in`].
    pub is_opt_in: bool,
}

pub(crate) fn recording_storage_key(org_id: Uuid, recording_id: Uuid) -> String {
    format!(
        "egress/{}/{}.mp4",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

/// The key one compose run of a `rust` recording uploads its file to: the recording's key with
/// the fence number of the run, ten digits, before `.mp4`. Each run has its own key, so a run that
/// was replaced can not write over the file of the run that replaced it.
/// The key ends in `.mp4` also for a WebM file: the database asks for that ending, and nobody
/// sees the key as a name.
#[must_use]
pub fn recording_output_key(org_id: Uuid, recording_id: Uuid, fence: i64) -> String {
    format!(
        "egress/{}/{}.f{fence:010}.mp4",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

/// Whether `key` is the key of a compose run of this recording, for any fence number.
pub(crate) fn is_recording_output_key(key: &str, org_id: Uuid, recording_id: Uuid) -> bool {
    let prefix = format!(
        "egress/{}/{}.f",
        org_id.hyphenated(),
        recording_id.hyphenated()
    );
    key.strip_prefix(&prefix)
        .and_then(|rest| rest.strip_suffix(".mp4"))
        .is_some_and(|fence| fence.len() == 10 && fence.bytes().all(|b| b.is_ascii_digit()))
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
        // Only a finished file has a blob that knows its type.
        content_type: row
            .try_get::<Option<String>, _>("content_type")?
            .unwrap_or_else(|| RECORDING_CONTENT_TYPE.to_owned()),
        is_deletable: status.is_deletable(),
        is_delayed: row.try_get("is_delayed")?,
        expected_ready_at: None,
        has_missing_people: row.try_get("missing_people")?,
        has_missing_pictures: row.try_get("missing_pictures")?,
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
            RecordingStatus::Composing,
            RecordingStatus::Processing,
            RecordingStatus::Ready,
            RecordingStatus::Failed,
        ] {
            assert_eq!(RecordingStatus::parse(status.as_str()), Some(status));
        }
        assert_eq!(RecordingStatus::parse("unknown"), None);

        for backend in [RecorderBackend::Egress, RecorderBackend::Rust] {
            assert_eq!(RecorderBackend::parse(backend.as_str()), Some(backend));
        }
        assert_eq!(RecorderBackend::parse("unknown"), None);
        assert!(!RecorderBackend::Egress.enforces_consent());
        assert!(!RecorderBackend::Rust.enforces_consent());
        assert!(!RecorderBackend::Egress.is_opt_in());
        assert!(RecorderBackend::Rust.is_opt_in());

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
            is_deletable: true,
            is_delayed: false,
            expected_ready_at: None,
            has_missing_people: false,
            has_missing_pictures: true,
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
                "isDeletable": true,
                "isDelayed": false,
                "expectedReadyAt": null,
                "hasMissingPeople": false,
                "hasMissingPictures": true,
                "createdAt": "2026-11-11T08:30:00.000Z",
                "updatedAt": "2026-11-11T09:00:05.000Z",
            })
        );
    }

    #[test]
    fn a_composing_recording_is_written_as_processing_and_only_some_states_can_be_deleted() {
        for status in [
            RecordingStatus::Starting,
            RecordingStatus::Recording,
            RecordingStatus::Stopping,
            RecordingStatus::Processing,
            RecordingStatus::Ready,
            RecordingStatus::Failed,
        ] {
            assert_eq!(status.visible(), status);
            assert_eq!(
                serde_json::to_value(status).unwrap(),
                serde_json::json!(status.as_str())
            );
        }
        assert_eq!(
            RecordingStatus::Composing.visible(),
            RecordingStatus::Processing
        );
        assert_eq!(
            serde_json::to_value(RecordingStatus::Composing).unwrap(),
            serde_json::json!("processing")
        );
        assert!(!RecordingStatus::Composing.is_active());

        for (status, deletable) in [
            (RecordingStatus::Starting, false),
            (RecordingStatus::Recording, false),
            (RecordingStatus::Stopping, false),
            (RecordingStatus::Composing, true),
            (RecordingStatus::Processing, false),
            (RecordingStatus::Ready, true),
            (RecordingStatus::Failed, true),
        ] {
            assert_eq!(status.is_deletable(), deletable, "{status:?}");
        }
    }

    #[test]
    fn the_key_of_a_compose_run_names_its_recording_and_its_fence() {
        let org = Uuid::from_u128(1);
        let rec = Uuid::from_u128(2);
        let key = recording_output_key(org, rec, 7);
        assert_eq!(
            key,
            "egress/00000000-0000-0000-0000-000000000001/\
             00000000-0000-0000-0000-000000000002.f0000000007.mp4"
        );
        assert!(is_recording_output_key(&key, org, rec));
        assert!(is_recording_output_key(
            &recording_output_key(org, rec, 9_999_999_999),
            org,
            rec
        ));

        assert!(!is_recording_output_key(&key, rec, org));
        assert!(!is_recording_output_key(&key, org, Uuid::from_u128(3)));
        assert!(!is_recording_output_key(
            &recording_storage_key(org, rec),
            org,
            rec
        ));
        for bad in [
            key.replace(".f0000000007", ".f000000007"),
            key.replace(".f0000000007", ".f00000000007"),
            key.replace(".f0000000007", ".f000000000a"),
            key.replace(".mp4", ".webm"),
            format!("{key}.mp4"),
            format!("x/{key}"),
        ] {
            assert!(!is_recording_output_key(&bad, org, rec), "{bad}");
        }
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
            is_consent_enforced: false,
            is_opt_in: true,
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
                "isConsentEnforced": false,
                "isOptIn": true,
            })
        );
    }
}
