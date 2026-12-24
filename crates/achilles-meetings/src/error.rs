//! Error types for meetings and mapping onto [`achilles_core::error::ApiError`].

use achilles_audit::AuditError;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_perm::PermError;
use thiserror::Error;

use crate::media::MediaError;

const MEDIA_UNAVAILABLE_RETRY_AFTER_SECS: u64 = 60;
const RECORDING_BUSY_RETRY_AFTER_SECS: u64 = 60;
const RECORDING_QUEUE_FULL_RETRY_AFTER_SECS: u64 = 300;
const RECORDING_MEETING_NOT_LIVE_MESSAGE: &str =
    "This meeting is not running. Join it before you record.";

/// Every failure returned by [`crate::MeetingService`], webhook handling, or seeding.
#[derive(Debug, Error)]
pub enum MeetingError {
    /// Request validation failed on one or more fields or query parameters.
    #[error("invalid meeting request")]
    Invalid(Vec<FieldError>),
    /// Caller is authenticated but forbidden from performing this action (e.g. guest creating).
    #[error("permission denied")]
    PermissionDenied,
    /// Meeting does not exist or is invisible to the caller.
    #[error("not found")]
    NotFound,
    /// An instant meeting or call has ended and cannot be joined again.
    #[error("meeting ended")]
    MeetingEnded,
    /// The host locked the meeting and the caller is not the host.
    #[error("meeting locked")]
    MeetingLocked,
    /// The caller is not admitted to this meeting.
    #[error("meeting not admitted")]
    MeetingNotAdmitted,
    /// The caller was denied or kicked from this meeting.
    #[error("meeting rejected")]
    MeetingRejected,
    /// The meeting is idle and not currently running.
    #[error("meeting not live")]
    MeetingNotLive,
    /// A recording was requested on a meeting that is not running.
    #[error("meeting not live for recording")]
    MeetingNotLiveForRecording,
    /// The host disabled chat in this meeting.
    #[error("meeting chat disabled")]
    MeetingChatDisabled,
    /// Action conflicts with the target participant's role or meeting state.
    #[error("conflict: {0}")]
    Conflict(&'static str),
    /// The call was answered on another device of the same person.
    #[error("call already answered")]
    CallAlreadyAnswered,
    /// The call no longer rings for the caller (or the caller is its initiator).
    #[error("call not ringing")]
    CallNotRinging,
    /// The call has ended.
    #[error("call ended")]
    CallEnded,
    /// The conversation has people from another organization.
    #[error("cross-org call unsupported")]
    CallCrossOrgUnsupported,
    /// The conversation is archived.
    #[error("conversation archived")]
    ConversationArchived,
    /// The meeting is linked to a calendar event, so its roster follows the event's attendees.
    #[error("meeting managed by calendar")]
    ManagedByCalendar,
    /// Adding these people would take the meeting past its 100-row roster cap.
    #[error("meeting participant limit reached")]
    ParticipantLimitReached,
    /// This meeting already has an active recording.
    #[error("recording already active")]
    RecordingAlreadyActive,
    /// Another meeting on this server is currently being recorded.
    #[error("recording busy")]
    RecordingBusy,
    /// Too much earlier recording work is still stored or waiting, so no new one may start.
    #[error("recording queue full")]
    RecordingQueueFull,
    /// The organization has reached its recording storage limit.
    #[error("recording storage limit reached")]
    RecordingStorageLimitReached,
    /// The recording is no longer active.
    #[error("recording not active")]
    RecordingNotActive,
    /// The recorder of this recording cannot take a consent back.
    #[error("recording withdrawal not supported")]
    RecordingWithdrawalNotSupported,
    /// LiveKit returned an error or could not be reached.
    #[error("upstream failed: {0}")]
    UpstreamFailed(String),
    /// LiveKit timed out.
    #[error("upstream timeout: {0}")]
    Timeout(String),
    /// No media plane is configured.
    #[error("media plane unavailable")]
    Unavailable,
    /// Database or internal invariant failure; the cause is for server logs only, and
    /// `retry` is the shared classification of the wrapped failure (`Refused` for an
    /// invariant found by this code).
    #[error("meeting internal failure: {cause}")]
    Internal {
        cause: String,
        retry: achilles_core::error::RetryClass,
    },
}

impl MeetingError {
    /// Meetings host controls never apply to a `call` meeting.
    #[must_use]
    pub fn call_meeting_conflict() -> Self {
        Self::Conflict("Call meetings cannot be controlled through meetings host controls.")
    }

    /// Builds an `invalid_request` error with a single [`FieldError`].
    #[must_use]
    pub fn field(field: &str, code: &str, message: &str) -> Self {
        Self::Invalid(vec![FieldError {
            field: field.to_owned(),
            code: code.to_owned(),
            message: message.to_owned(),
        }])
    }
}

impl From<MeetingError> for ApiError {
    fn from(err: MeetingError) -> Self {
        match err {
            MeetingError::Invalid(errors) => Self::invalid(errors),
            MeetingError::PermissionDenied => Self::new(ErrorCode::PermissionDenied),
            MeetingError::NotFound => Self::new(ErrorCode::NotFound),
            MeetingError::MeetingEnded => Self::new(ErrorCode::MeetingEnded),
            MeetingError::MeetingLocked => Self::new(ErrorCode::MeetingLocked),
            MeetingError::MeetingNotAdmitted => Self::new(ErrorCode::MeetingNotAdmitted),
            MeetingError::MeetingRejected => Self::new(ErrorCode::MeetingRejected),
            MeetingError::MeetingNotLive => Self::new(ErrorCode::MeetingNotLive),
            MeetingError::MeetingNotLiveForRecording => Self::new(ErrorCode::MeetingNotLive)
                .with_message(RECORDING_MEETING_NOT_LIVE_MESSAGE),
            MeetingError::MeetingChatDisabled => Self::new(ErrorCode::MeetingChatDisabled),
            MeetingError::CallAlreadyAnswered => Self::new(ErrorCode::CallAlreadyAnswered),
            MeetingError::CallNotRinging => Self::new(ErrorCode::CallNotRinging),
            MeetingError::CallEnded => Self::new(ErrorCode::CallEnded),
            MeetingError::CallCrossOrgUnsupported => Self::new(ErrorCode::CallCrossOrgUnsupported),
            MeetingError::ConversationArchived => Self::new(ErrorCode::ConversationArchived),
            MeetingError::ManagedByCalendar => Self::new(ErrorCode::MeetingManagedByCalendar),
            MeetingError::ParticipantLimitReached => {
                Self::new(ErrorCode::MeetingParticipantLimitReached)
            }
            MeetingError::RecordingAlreadyActive => Self::new(ErrorCode::RecordingAlreadyActive),
            MeetingError::RecordingBusy => Self::new(ErrorCode::RecordingBusy)
                .with_retry_after(RECORDING_BUSY_RETRY_AFTER_SECS),
            MeetingError::RecordingQueueFull => Self::new(ErrorCode::RecordingQueueFull)
                .with_retry_after(RECORDING_QUEUE_FULL_RETRY_AFTER_SECS),
            MeetingError::RecordingStorageLimitReached => {
                Self::new(ErrorCode::RecordingStorageLimitReached)
            }
            MeetingError::RecordingNotActive => Self::new(ErrorCode::RecordingNotActive),
            MeetingError::RecordingWithdrawalNotSupported => {
                Self::new(ErrorCode::RecordingWithdrawalNotSupported)
            }
            MeetingError::Conflict(msg) => Self::new(ErrorCode::Conflict).with_message(msg),
            MeetingError::UpstreamFailed(cause) => {
                Self::new(ErrorCode::UpstreamFailed).with_cause(cause)
            }
            MeetingError::Timeout(cause) => Self::new(ErrorCode::Timeout).with_cause(cause),
            MeetingError::Unavailable => Self::new(ErrorCode::Unavailable)
                .with_retry_after(MEDIA_UNAVAILABLE_RETRY_AFTER_SECS),
            MeetingError::Internal { cause, retry } if retry.is_retryable() => {
                Self::new(ErrorCode::Unavailable)
                    .with_cause(cause)
                    .with_retry_after(5)
            }
            MeetingError::Internal { cause, .. } => {
                Self::new(ErrorCode::Internal).with_cause(cause)
            }
        }
    }
}

impl From<sqlx::Error> for MeetingError {
    fn from(err: sqlx::Error) -> Self {
        Self::Internal {
            retry: achilles_db::retry_class(&err),
            cause: err.to_string(),
        }
    }
}

impl From<AuditError> for MeetingError {
    fn from(err: AuditError) -> Self {
        Self::Internal {
            retry: err.retry_class(),
            cause: err.to_string(),
        }
    }
}

impl From<PermError> for MeetingError {
    fn from(err: PermError) -> Self {
        match err {
            PermError::Denied => Self::NotFound,
            PermError::GuestNotAllowed => Self::PermissionDenied,
            PermError::InvalidInput(msg) => Self::Internal {
                cause: msg.to_owned(),
                retry: achilles_core::error::RetryClass::Refused,
            },
            PermError::Storage { cause, retry } => Self::Internal { cause, retry },
        }
    }
}

impl From<MediaError> for MeetingError {
    fn from(err: MediaError) -> Self {
        match err {
            MediaError::Timeout => Self::Timeout(err.to_string()),
            MediaError::NotFound | MediaError::Upstream(_) | MediaError::Transport(_) => {
                Self::UpstreamFailed(err.to_string())
            }
        }
    }
}

impl From<achilles_message::MessageError> for MeetingError {
    fn from(err: achilles_message::MessageError) -> Self {
        match err {
            achilles_message::MessageError::Invalid(errors) => Self::Invalid(errors),
            achilles_message::MessageError::Storage { cause, retry } => {
                Self::Internal { cause, retry }
            }
            achilles_message::MessageError::Audit(audit) => Self::Internal {
                cause: audit.to_string(),
                retry: audit.retry_class(),
            },
            achilles_message::MessageError::Lifecycle(lifecycle) => Self::Internal {
                cause: lifecycle.cause,
                retry: lifecycle.retry,
            },
            achilles_message::MessageError::Perm(perm) => Self::Internal {
                cause: perm.to_string(),
                retry: perm.retry_class(),
            },
            other => Self::Internal {
                cause: other.to_string(),
                retry: achilles_core::error::RetryClass::Refused,
            },
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn maps_variants_to_expected_api_errors() {
        let invalid = ApiError::from(MeetingError::field(
            "/title",
            "required",
            "Title is required.",
        ));
        assert_eq!(invalid.code(), ErrorCode::InvalidRequest);
        assert_eq!(invalid.status(), 400);
        assert_eq!(invalid.field_errors().len(), 1);

        assert_eq!(
            ApiError::from(MeetingError::PermissionDenied).code(),
            ErrorCode::PermissionDenied
        );
        assert_eq!(
            ApiError::from(MeetingError::NotFound).code(),
            ErrorCode::NotFound
        );
        assert_eq!(
            ApiError::from(MeetingError::MeetingEnded).code(),
            ErrorCode::MeetingEnded
        );
        assert_eq!(
            ApiError::from(MeetingError::MeetingLocked).code(),
            ErrorCode::MeetingLocked
        );
        assert_eq!(
            ApiError::from(MeetingError::MeetingNotAdmitted).code(),
            ErrorCode::MeetingNotAdmitted
        );
        assert_eq!(
            ApiError::from(MeetingError::MeetingRejected).code(),
            ErrorCode::MeetingRejected
        );
        for (err, code) in [
            (MeetingError::MeetingNotLive, ErrorCode::MeetingNotLive),
            (
                MeetingError::MeetingChatDisabled,
                ErrorCode::MeetingChatDisabled,
            ),
        ] {
            let api = ApiError::from(err);
            assert_eq!(api.code(), code);
            assert_eq!(api.status(), 409);
        }
        for (err, code) in [
            (
                MeetingError::CallAlreadyAnswered,
                ErrorCode::CallAlreadyAnswered,
            ),
            (MeetingError::CallNotRinging, ErrorCode::CallNotRinging),
            (MeetingError::CallEnded, ErrorCode::CallEnded),
            (
                MeetingError::CallCrossOrgUnsupported,
                ErrorCode::CallCrossOrgUnsupported,
            ),
            (
                MeetingError::ConversationArchived,
                ErrorCode::ConversationArchived,
            ),
        ] {
            let api = ApiError::from(err);
            assert_eq!(api.code(), code);
            assert_eq!(api.status(), 409);
        }
        for (err, code) in [
            (
                MeetingError::ManagedByCalendar,
                ErrorCode::MeetingManagedByCalendar,
            ),
            (
                MeetingError::ParticipantLimitReached,
                ErrorCode::MeetingParticipantLimitReached,
            ),
        ] {
            let api = ApiError::from(err);
            assert_eq!(api.code(), code);
            assert_eq!(api.status(), 409);
        }
        let conflict = ApiError::from(MeetingError::Conflict("host cannot be kicked"));
        assert_eq!(conflict.code(), ErrorCode::Conflict);
        assert_eq!(conflict.status(), 409);

        let upstream = ApiError::from(MeetingError::UpstreamFailed("500 from livekit".to_owned()));
        assert_eq!(upstream.code(), ErrorCode::UpstreamFailed);
        assert_eq!(upstream.status(), 502);
        assert!(!upstream.public_message().contains("livekit"));

        let timeout = ApiError::from(MeetingError::Timeout("timed out".to_owned()));
        assert_eq!(timeout.code(), ErrorCode::Timeout);
        assert_eq!(timeout.status(), 504);

        let unavailable = ApiError::from(MeetingError::Unavailable);
        assert_eq!(unavailable.code(), ErrorCode::Unavailable);
        assert_eq!(unavailable.status(), 503);
        assert!(unavailable.retry_after().is_some());

        let internal = ApiError::from(MeetingError::Internal {
            cause: "secret sql".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        });
        assert_eq!(internal.code(), ErrorCode::Internal);
        assert_eq!(internal.status(), 500);
        assert!(!internal.public_message().contains("secret sql"));

        for (err, code) in [
            (
                MeetingError::RecordingAlreadyActive,
                ErrorCode::RecordingAlreadyActive,
            ),
            (
                MeetingError::RecordingStorageLimitReached,
                ErrorCode::RecordingStorageLimitReached,
            ),
            (
                MeetingError::RecordingNotActive,
                ErrorCode::RecordingNotActive,
            ),
            (
                MeetingError::RecordingWithdrawalNotSupported,
                ErrorCode::RecordingWithdrawalNotSupported,
            ),
        ] {
            let api = ApiError::from(err);
            assert_eq!(api.code(), code);
            assert_eq!(api.status(), 409);
            assert_eq!(api.retry_after(), None);
        }

        let busy = ApiError::from(MeetingError::RecordingBusy);
        assert_eq!(busy.code(), ErrorCode::RecordingBusy);
        assert_eq!(busy.status(), 503);
        assert_eq!(busy.retry_after(), Some(60));
    }

    #[test]
    fn a_full_recording_queue_answers_503_with_its_code_and_a_retry_after() {
        let full = ApiError::from(MeetingError::RecordingQueueFull);
        assert_eq!(full.code(), ErrorCode::RecordingQueueFull);
        assert_eq!(full.status(), 503);
        assert_eq!(full.retry_after(), Some(300));
    }

    #[test]
    fn recording_not_live_overrides_message_but_chat_keeps_default() {
        let recording = ApiError::from(MeetingError::MeetingNotLiveForRecording);
        assert_eq!(recording.code(), ErrorCode::MeetingNotLive);
        assert_eq!(recording.status(), 409);
        assert_eq!(
            recording.public_message(),
            "This meeting is not running. Join it before you record."
        );

        let chat = ApiError::from(MeetingError::MeetingNotLive);
        assert_eq!(chat.code(), ErrorCode::MeetingNotLive);
        assert_eq!(chat.status(), 409);
        assert_eq!(
            chat.public_message(),
            "This meeting is not running. Join it to start the chat."
        );
    }

    /// A database error that carries only a SQLSTATE code, as the server reports it.
    #[derive(Debug)]
    struct CodeError(&'static str);

    impl std::fmt::Display for CodeError {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "database error")
        }
    }

    impl std::error::Error for CodeError {}

    impl sqlx::error::DatabaseError for CodeError {
        fn message(&self) -> &str {
            "database error"
        }

        fn code(&self) -> Option<std::borrow::Cow<'_, str>> {
            Some(std::borrow::Cow::Borrowed(self.0))
        }

        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
            self
        }

        fn kind(&self) -> sqlx::error::ErrorKind {
            sqlx::error::ErrorKind::Other
        }
    }

    fn database_error(code: &'static str) -> sqlx::Error {
        sqlx::Error::Database(Box::new(CodeError(code)))
    }

    #[test]
    fn a_message_storage_failover_answers_unavailable_with_retry_after() {
        let failover = MeetingError::from(achilles_message::MessageError::from(database_error(
            "57P01",
        )));
        let api = ApiError::from(failover);
        assert_eq!(api.code(), ErrorCode::Unavailable);
        assert_eq!(api.status(), 503);
        assert_eq!(api.retry_after(), Some(5));
        assert!(!api.public_message().contains("database error"));

        let refused = MeetingError::from(achilles_message::MessageError::from(database_error(
            "23514",
        )));
        let api = ApiError::from(refused);
        assert_eq!(api.code(), ErrorCode::Internal);
        assert_eq!(api.status(), 500);
        assert_eq!(api.retry_after(), None);
    }
}
