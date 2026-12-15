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
    /// The store failed; the text is for logs only.
    #[error("permission storage failed: {0}")]
    Storage(String),
}

impl From<PermError> for ApiError {
    fn from(err: PermError) -> Self {
        match err {
            PermError::InvalidInput(_) => Self::new(ErrorCode::InvalidRequest),
            PermError::Denied | PermError::GuestNotAllowed => {
                Self::new(ErrorCode::PermissionDenied)
            }
            PermError::Storage(_) => Self::new(ErrorCode::Internal).with_cause(err),
        }
    }
}

impl From<achilles_audit::AuditError> for PermError {
    fn from(err: achilles_audit::AuditError) -> Self {
        match err {
            achilles_audit::AuditError::InvalidInput(rule) => Self::InvalidInput(rule),
            achilles_audit::AuditError::Storage(cause) => Self::Storage(cause),
        }
    }
}

impl From<achilles_db::outbox::OutboxError> for PermError {
    fn from(err: achilles_db::outbox::OutboxError) -> Self {
        Self::Storage(err.to_string())
    }
}
