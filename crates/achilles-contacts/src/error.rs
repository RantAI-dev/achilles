//! The contacts error type and its mapping onto the API's error envelope.

use achilles_audit::AuditError;
use achilles_auth::{AuthError, ContactPairHookError, MembershipHookError};
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_core::team_events::TeamEventsError;
use achilles_core::team_space::TeamSpaceError;
use achilles_core::team_work::TeamWorkError;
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
    /// Detaching or validating Work references for a team delete failed.
    #[error("team work detach failed: {0}")]
    TeamWork(#[from] TeamWorkError),
    /// The cause is for the server log only.
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
    /// The connection broke while committing, so whether the transaction landed is
    /// unknown: a repeat could double-apply or turn a finished write into a refusal.
    /// Callers must not retry it as a fresh transaction; it answers 503 so the person
    /// can look and try again. The cause is for the server log only.
    #[error("commit outcome unknown: {0}")]
    CommitUnknown(String),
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
            // A retryable storage failure is a busy server, not a bug: 503 so the caller
            // tries again, by the shared retry rule.
            ContactsError::Audit(cause) => storage_error(cause.is_retryable(), cause),
            ContactsError::ContactPairHook(cause) => {
                Self::new(ErrorCode::Internal).with_cause(cause)
            }
            ContactsError::MembershipHook(cause) => {
                Self::new(ErrorCode::Internal).with_cause(cause)
            }
            ContactsError::TeamEvents(cause) => storage_error(cause.is_retryable, cause),
            ContactsError::TeamSpace(cause) => {
                let retryable = cause.is_retryable;
                let code = if retryable {
                    ErrorCode::Unavailable
                } else {
                    ErrorCode::Internal
                };
                let api = Self::new(code).with_cause(cause);
                if retryable {
                    api.with_retry_after(5)
                } else {
                    api
                }
            }
            ContactsError::TeamWork(TeamWorkError::InUse) => {
                Self::new(ErrorCode::TeamHasOpenRequests)
            }
            ContactsError::TeamWork(cause @ TeamWorkError::Failed { .. }) => {
                let retryable = matches!(
                    cause,
                    TeamWorkError::Failed {
                        is_retryable: true,
                        ..
                    }
                );
                storage_error(retryable, cause)
            }
            ContactsError::Database(cause) => {
                storage_error(achilles_db::is_retryable_error(&cause), cause)
            }
            ContactsError::CommitUnknown(cause) => Self::new(ErrorCode::Unavailable)
                .with_cause(cause)
                .with_retry_after(5),
        }
    }
}

/// A storage failure's envelope: `503 unavailable` with `Retry-After: 5` when a fresh
/// transaction may clear it (the flag decides, per docs/conventions.md on a dependency
/// that is down), else `500 internal`. The internal path keeps the core cause helper's
/// lock/pool-timeout flip, unchanged.
fn storage_error(retryable: bool, cause: impl std::fmt::Display) -> ApiError {
    if retryable {
        return ApiError::new(ErrorCode::Unavailable)
            .with_cause(cause)
            .with_retry_after(5);
    }
    ApiError::new(ErrorCode::Internal).with_cause(cause)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use std::borrow::Cow;
    use std::fmt;

    use super::*;

    /// A database error that carries only a SQLSTATE code, as the server reports it.
    #[derive(Debug)]
    struct CodeError(&'static str);

    impl fmt::Display for CodeError {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(f, "database error")
        }
    }

    impl std::error::Error for CodeError {}

    impl sqlx::error::DatabaseError for CodeError {
        fn message(&self) -> &str {
            "database error"
        }

        fn code(&self) -> Option<Cow<'_, str>> {
            Some(Cow::Borrowed(self.0))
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

    fn database_error(code: &'static str) -> ContactsError {
        ContactsError::Database(sqlx::Error::Database(Box::new(CodeError(code))))
    }

    #[test]
    fn statuses_and_codes() {
        let cases: [(ContactsError, ErrorCode); 14] = [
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
            (
                ContactsError::Database(sqlx::Error::PoolTimedOut),
                ErrorCode::Unavailable,
            ),
            (database_error("57P01"), ErrorCode::Unavailable),
            (database_error("23514"), ErrorCode::Internal),
            (
                ContactsError::CommitUnknown("connection lost during commit".to_owned()),
                ErrorCode::Unavailable,
            ),
            (
                ContactsError::TeamEvents(TeamEventsError {
                    message: "failover".to_owned(),
                    is_retryable: true,
                }),
                ErrorCode::Unavailable,
            ),
            (
                ContactsError::Audit(AuditError::storage(&sqlx::Error::PoolTimedOut)),
                ErrorCode::Unavailable,
            ),
        ];
        for (err, code) in cases {
            assert_eq!(ApiError::from(err).code(), code);
        }
    }

    #[test]
    fn retryable_storage_answers_carry_retry_after_from_the_flag() {
        let failover = ApiError::from(database_error("57P01"));
        assert_eq!(failover.code(), ErrorCode::Unavailable);
        assert_eq!(
            failover.retry_after(),
            Some(5),
            "a failover answer carries Retry-After: 5 without reading the cause text"
        );
        let commit = ApiError::from(ContactsError::CommitUnknown(
            "connection lost during commit".to_owned(),
        ));
        assert_eq!(commit.code(), ErrorCode::Unavailable);
        assert_eq!(commit.retry_after(), Some(5));
        let space = ApiError::from(ContactsError::TeamSpace(TeamSpaceError {
            message: "failover".to_owned(),
            is_retryable: true,
        }));
        assert_eq!(space.code(), ErrorCode::Unavailable);
        assert_eq!(space.retry_after(), Some(5));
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

    #[test]
    fn team_work_detach_errors_map_conflict_retryable_and_internal() {
        let in_use = ApiError::from(ContactsError::TeamWork(TeamWorkError::InUse));
        assert_eq!(in_use.status(), 409);
        assert_eq!(in_use.code(), ErrorCode::TeamHasOpenRequests);

        let retryable = ApiError::from(ContactsError::TeamWork(TeamWorkError::Failed {
            message: "deadlock".to_owned(),
            is_retryable: true,
        }));
        assert_eq!(retryable.status(), 503);
        assert_eq!(retryable.code(), ErrorCode::Unavailable);
        assert_eq!(retryable.retry_after(), Some(5));
        assert!(!retryable.public_message().contains("deadlock"));

        let internal = ApiError::from(ContactsError::TeamWork(TeamWorkError::Failed {
            message: "sql_secret_detail".to_owned(),
            is_retryable: false,
        }));
        assert_eq!(internal.status(), 500);
        assert_eq!(internal.code(), ErrorCode::Internal);
        assert!(!internal.public_message().contains("sql_secret_detail"));
    }
}
