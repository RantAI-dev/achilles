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
    /// Database or internal invariant failure; the cause is for server logs only.
    #[error("message storage failed: {0}")]
    Internal(String),
}

impl MessageError {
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
            MessageError::Audit(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
            MessageError::Internal(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
        }
    }
}

impl From<sqlx::Error> for MessageError {
    fn from(err: sqlx::Error) -> Self {
        Self::Internal(err.to_string())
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
}
