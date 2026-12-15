//! The contacts error type and its mapping onto the API's error envelope.

use achilles_audit::AuditError;
use achilles_auth::{AuthError, ContactPairHookError, MembershipHookError};
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_core::team_events::TeamEventsError;
use achilles_core::team_space::TeamSpaceError;
use achilles_perm::PermError;
use thiserror::Error;

/// What an org, team, directory or contact operation failed with. Every status and code lives in
/// the `From` impl below; handlers never build their own.
#[derive(Debug, Error)]
pub enum ContactsError {
    /// The caller's own membership is gone or no longer qualifies (re-checked inside a write).
    #[error("unauthenticated")]
    Unauthenticated,
    /// The caller is known and not allowed.
    #[error("permission denied")]
    PermissionDenied,
    /// Absent, or in another org: the same answer either way.
    #[error("not found")]
    NotFound,
    /// A duplicate or a wrong state for this action. The text is a client message: one sentence,
    /// no internal detail.
    #[error("conflict: {0}")]
    Conflict(&'static str),
    /// Target user is not awaiting invite acceptance.
    #[error("invite not pending")]
    InviteNotPending,
    /// The file's type is not one this route accepts.
    #[error("unsupported media type")]
    UnsupportedMediaType,
    /// The file is larger than the limit for its kind.
    #[error("payload too large")]
    PayloadTooLarge,
    /// The room already holds the maximum number of photos and videos.
    #[error("room media limit reached")]
    RoomMediaLimitReached,
    /// One entry per bad field.
    #[error("invalid input")]
    Invalid(Vec<FieldError>),
    #[error(transparent)]
    Auth(#[from] AuthError),
    #[error(transparent)]
    Perm(#[from] PermError),
    #[error("audit failed: {0}")]
    Audit(#[from] AuditError),
    /// Downstream contact pair hook failed; the cause is for the server log only.
    #[error("contact pair hook failed: {0}")]
    ContactPairHook(#[from] ContactPairHookError),
    /// Downstream membership hook failed; the cause is for the server log only.
    #[error("membership hook failed: {0}")]
    MembershipHook(#[from] MembershipHookError),
    /// The team-event removal port failed; the cause is for the server log only.
    #[error("team event removal failed: {0}")]
    TeamEvents(#[from] TeamEventsError),
    /// The team's Workspace Space provisioner failed; the cause is for the server log only.
    #[error("team space provisioning failed: {0}")]
    TeamSpace(#[from] TeamSpaceError),
    /// The cause is for the server log only.
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
}

impl ContactsError {
    /// An `invalid_request` with one field error.
    #[must_use]
    pub fn field(field: &str, code: &str, message: &str) -> Self {
        Self::Invalid(vec![FieldError {
            field: field.to_owned(),
            code: code.to_owned(),
            message: message.to_owned(),
        }])
    }
}

impl From<ContactsError> for ApiError {
    fn from(err: ContactsError) -> Self {
        match err {
            ContactsError::Unauthenticated => Self::new(ErrorCode::Unauthenticated),
            ContactsError::PermissionDenied => Self::new(ErrorCode::PermissionDenied),
            ContactsError::NotFound => Self::new(ErrorCode::NotFound),
            ContactsError::Conflict(message) => {
                Self::new(ErrorCode::Conflict).with_message(message)
            }
            ContactsError::InviteNotPending => Self::new(ErrorCode::InviteNotPending),
            ContactsError::UnsupportedMediaType => Self::new(ErrorCode::UnsupportedMediaType),
            ContactsError::PayloadTooLarge => Self::new(ErrorCode::PayloadTooLarge),
            ContactsError::RoomMediaLimitReached => Self::new(ErrorCode::RoomMediaLimitReached),
            ContactsError::Invalid(errors) => Self::invalid(errors),
            ContactsError::Auth(err) => Self::from(err),
            ContactsError::Perm(err) => Self::from(err),
            // 5xx responses always show the registry message; the cause is for the server log.
            ContactsError::Audit(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
            ContactsError::ContactPairHook(cause) => {
                Self::new(ErrorCode::Internal).with_cause(cause)
            }
            ContactsError::MembershipHook(cause) => {
                Self::new(ErrorCode::Internal).with_cause(cause)
            }
            ContactsError::TeamEvents(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
            ContactsError::TeamSpace(cause) => {
                let code = if cause.is_retryable {
                    ErrorCode::Unavailable
                } else {
                    ErrorCode::Internal
                };
                Self::new(code).with_cause(cause)
            }
            ContactsError::Database(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn statuses_and_codes() {
        let cases: [(ContactsError, ErrorCode); 8] = [
            (ContactsError::Unauthenticated, ErrorCode::Unauthenticated),
            (ContactsError::PermissionDenied, ErrorCode::PermissionDenied),
            (ContactsError::NotFound, ErrorCode::NotFound),
            (
                ContactsError::Conflict("The handle is taken."),
                ErrorCode::Conflict,
            ),
            (ContactsError::InviteNotPending, ErrorCode::InviteNotPending),
            (
                ContactsError::field("/handle", "invalid", "Use a valid handle."),
                ErrorCode::InvalidRequest,
            ),
            (
                ContactsError::Perm(PermError::Denied),
                ErrorCode::PermissionDenied,
            ),
            (
                ContactsError::Database(sqlx::Error::ColumnNotFound("x".to_owned())),
                ErrorCode::Internal,
            ),
        ];
        for (err, code) in cases {
            assert_eq!(ApiError::from(err).code(), code);
        }
    }

    #[test]
    fn internal_errors_never_show_their_cause() {
        let api = ApiError::from(ContactsError::Database(sqlx::Error::ColumnNotFound(
            "secret_column".to_owned(),
        )));
        assert!(!api.public_message().contains("secret_column"));

        let hook_api = ApiError::from(ContactsError::MembershipHook(MembershipHookError(
            "secret_hook_detail".to_owned(),
        )));
        assert_eq!(hook_api.code(), ErrorCode::Internal);
        assert_eq!(hook_api.status(), 500);
        assert!(!hook_api.public_message().contains("secret_hook_detail"));
    }

    #[test]
    fn contact_pair_hook_error_maps_to_internal_and_hides_cause() {
        let hook_api = ApiError::from(ContactsError::ContactPairHook(ContactPairHookError(
            "secret_pair_detail".to_owned(),
        )));
        assert_eq!(hook_api.code(), ErrorCode::Internal);
        assert_eq!(hook_api.status(), 500);
        assert!(!hook_api.public_message().contains("secret_pair_detail"));
    }
}
