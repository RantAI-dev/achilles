//! Error types and mapping onto [`achilles_core::error::ApiError`].

use achilles_audit::AuditError;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_perm::PermError;
use thiserror::Error;

/// Every failure returned by [`crate::MessageService`].
#[derive(Debug, Error)]
pub enum MessageError {
    /// Request validation failed on one or more fields or query parameters.
    #[error("invalid chat request")]
    Invalid(Vec<FieldError>),
    /// Caller is authenticated but forbidden from performing this action.
    #[error("permission denied")]
    PermissionDenied,
    /// Conversation, target, or attachment does not exist or is invisible to the caller.
    #[error("not found")]
    NotFound,
    /// Idempotency key conflict or wrong conversation kind for the requested operation.
    #[error("conflict: {0}")]
    Conflict(&'static str),
    /// An owner tried to leave a channel that has another eligible member, without naming one.
    #[error("owner transfer required")]
    OwnerTransferRequired,
    /// A write reached a group that is archived. Reads and governance stay allowed.
    #[error("conversation archived")]
    ConversationArchived,
    #[error(transparent)]
    Perm(#[from] PermError),
    #[error("audit failed: {0}")]
    Audit(#[from] AuditError),
    #[error(transparent)]
    Lifecycle(#[from] crate::lifecycle::LifecycleHookError),
    /// The store failed; `cause` is for logs only, and `retry` is the shared
    /// classification ([`achilles_db::retry_class`]) computed where the database
    /// error was known, so a caller retrying its whole transaction can tell a
    /// failover from a refusal of the row and from a wait already spent.
    #[error("message storage failed: {cause}")]
    Storage {
        cause: String,
        retry: achilles_core::error::RetryClass,
    },
    /// Internal invariant failure; the cause is for server logs only.
    #[error("message storage failed: {0}")]
    Internal(String),
}

impl MessageError {
    /// A storage failure from a database error, classified by the shared retry rule.
    #[must_use]
    pub fn storage(err: &sqlx::Error) -> Self {
        Self::Storage {
            cause: err.to_string(),
            retry: achilles_db::retry_class(err),
        }
    }

    /// Whether a bounded fresh transaction may clear this failure.
    #[must_use]
    pub const fn is_retryable(&self) -> bool {
        self.retry_class().is_retryable()
    }

    /// How a fresh transaction may clear this failure.
    #[must_use]
    pub const fn retry_class(&self) -> achilles_core::error::RetryClass {
        match self {
            Self::Storage { retry, .. } => *retry,
            Self::Audit(err) => err.retry_class(),
            Self::Perm(err) => err.retry_class(),
            Self::Lifecycle(err) => err.retry,
            Self::Invalid(_)
            | Self::PermissionDenied
            | Self::NotFound
            | Self::Conflict(_)
            | Self::OwnerTransferRequired
            | Self::ConversationArchived
            | Self::Internal(_) => achilles_core::error::RetryClass::Refused,
        }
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

impl From<MessageError> for ApiError {
    fn from(err: MessageError) -> Self {
        match err {
            MessageError::Invalid(errors) => Self::invalid(errors),
            MessageError::PermissionDenied => Self::new(ErrorCode::PermissionDenied),
            MessageError::NotFound => Self::new(ErrorCode::NotFound),
            MessageError::Conflict(message) => Self::new(ErrorCode::Conflict).with_message(message),
            MessageError::OwnerTransferRequired => Self::new(ErrorCode::OwnerTransferRequired),
            MessageError::ConversationArchived => Self::new(ErrorCode::ConversationArchived),
            MessageError::Perm(err) => Self::from(err),
            // A retryable storage failure is a busy server, not a bug: it answers 503 with
            // `Retry-After: 5` so the caller tries again (docs/conventions.md), exactly as a
            // retryable permission storage failure does. The class decides; the internal
            // cause text never reaches the response body on 5xx.
            storage @ MessageError::Storage { retry, .. } if retry.is_retryable() => {
                Self::new(ErrorCode::Unavailable)
                    .with_cause(storage)
                    .with_retry_after(5)
            }
            audit @ MessageError::Audit(_) if audit.retry_class().is_retryable() => {
                Self::new(ErrorCode::Unavailable)
                    .with_cause(audit)
                    .with_retry_after(5)
            }
            lifecycle @ MessageError::Lifecycle(_) if lifecycle.retry_class().is_retryable() => {
                Self::new(ErrorCode::Unavailable)
                    .with_cause(lifecycle)
                    .with_retry_after(5)
            }
            MessageError::Storage { cause, .. } => Self::new(ErrorCode::Internal).with_cause(cause),
            MessageError::Audit(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
            MessageError::Lifecycle(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
            MessageError::Internal(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
        }
    }
}

impl From<sqlx::Error> for MessageError {
    fn from(err: sqlx::Error) -> Self {
        Self::storage(&err)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn maps_variants_to_expected_api_errors() {
        let invalid = ApiError::from(MessageError::field(
            "/body",
            "invalid",
            "Must not be empty.",
        ));
        assert_eq!(invalid.code(), ErrorCode::InvalidRequest);
        assert_eq!(invalid.status(), 400);
        assert_eq!(invalid.field_errors().len(), 1);

        let denied = ApiError::from(MessageError::PermissionDenied);
        assert_eq!(denied.code(), ErrorCode::PermissionDenied);
        assert_eq!(denied.status(), 403);

        let not_found = ApiError::from(MessageError::NotFound);
        assert_eq!(not_found.code(), ErrorCode::NotFound);
        assert_eq!(not_found.status(), 404);

        let conflict = ApiError::from(MessageError::Conflict("Already exists."));
        assert_eq!(conflict.code(), ErrorCode::Conflict);
        assert_eq!(conflict.status(), 409);

        let owner = ApiError::from(MessageError::OwnerTransferRequired);
        assert_eq!(owner.code(), ErrorCode::OwnerTransferRequired);
        assert_eq!(owner.status(), 409);

        let archived = ApiError::from(MessageError::ConversationArchived);
        assert_eq!(archived.code(), ErrorCode::ConversationArchived);
        assert_eq!(archived.status(), 409);

        let internal = ApiError::from(MessageError::Internal("secret sql details".to_owned()));
        assert_eq!(internal.code(), ErrorCode::Internal);
        assert_eq!(internal.status(), 500);
        assert!(!internal.public_message().contains("secret sql details"));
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
    fn a_failover_storage_error_answers_unavailable_with_retry_after() {
        let api = ApiError::from(MessageError::from(database_error("57P01")));
        assert_eq!(api.code(), ErrorCode::Unavailable);
        assert_eq!(api.status(), 503);
        assert_eq!(api.retry_after(), Some(5));
        assert!(!api.public_message().contains("database error"));
    }

    #[test]
    fn a_refused_storage_error_stays_internal_without_a_retry_after() {
        let api = ApiError::from(MessageError::from(database_error("23514")));
        assert_eq!(api.code(), ErrorCode::Internal);
        assert_eq!(api.status(), 500);
        assert_eq!(api.retry_after(), None);
        assert!(!api.public_message().contains("database error"));
    }
}
