use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;

/// Every failure of the permission engine. None of them ever means "allowed".
#[derive(Debug, thiserror::Error)]
pub enum PermError {
    /// A malformed id, type name or relation name; the text names the rule.
    #[error("invalid permission input: {0}")]
    InvalidInput(&'static str),
    /// `require` found no tuple that grants the relation.
    #[error("permission denied")]
    Denied,
    /// A write would make a guest part of an `org` or a `team`.
    #[error("a guest cannot be granted a relation on an org or a team")]
    GuestNotAllowed,
    /// The store failed; `cause` is for logs only, and `is_retryable` follows the shared
    /// rule ([`achilles_db::is_retryable_error`]) so a caller retrying its whole
    /// transaction can tell a failover from a refusal of the row.
    #[error("permission storage failed: {cause}")]
    Storage { cause: String, is_retryable: bool },
}

impl PermError {
    /// A storage failure from a database error, classified by the shared retry rule.
    #[must_use]
    pub fn storage(err: &sqlx::Error) -> Self {
        Self::Storage {
            cause: err.to_string(),
            is_retryable: achilles_db::is_retryable_error(err),
        }
    }

    /// Whether a fresh transaction may clear this failure.
    #[must_use]
    pub const fn is_retryable(&self) -> bool {
        match self {
            Self::Storage { is_retryable, .. } => *is_retryable,
            Self::InvalidInput(_) | Self::Denied | Self::GuestNotAllowed => false,
        }
    }
}

impl From<PermError> for ApiError {
    fn from(err: PermError) -> Self {
        // A retryable storage failure is a busy server, not a bug: it answers 503 with
        // `Retry-After: 5` so the caller tries again (docs/conventions.md), exactly as a
        // retryable TeamSpace failure does. The flag decides; the internal path keeps
        // the core cause helper's lock/pool-timeout flip, unchanged.
        match err {
            PermError::InvalidInput(_) => Self::new(ErrorCode::InvalidRequest),
            PermError::Denied | PermError::GuestNotAllowed => {
                Self::new(ErrorCode::PermissionDenied)
            }
            storage @ PermError::Storage {
                is_retryable: true, ..
            } => Self::new(ErrorCode::Unavailable)
                .with_cause(storage)
                .with_retry_after(5),
            storage @ PermError::Storage { .. } => {
                Self::new(ErrorCode::Internal).with_cause(storage)
            }
        }
    }
}

impl From<achilles_audit::AuditError> for PermError {
    fn from(err: achilles_audit::AuditError) -> Self {
        match err {
            achilles_audit::AuditError::InvalidInput(rule) => Self::InvalidInput(rule),
            achilles_audit::AuditError::Storage {
                cause,
                is_retryable,
            } => Self::Storage {
                cause,
                is_retryable,
            },
        }
    }
}

impl From<achilles_db::outbox::OutboxError> for PermError {
    fn from(err: achilles_db::outbox::OutboxError) -> Self {
        match err {
            achilles_db::outbox::OutboxError::Db(cause) => Self::storage(&cause),
            other => Self::Storage {
                cause: other.to_string(),
                is_retryable: false,
            },
        }
    }
}
