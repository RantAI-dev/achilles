//! Error types and mapping onto [`achilles_core::error::ApiError`].

use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use thiserror::Error;

/// Every failure returned by [`crate::NotificationService`].
#[derive(Debug, Error)]
pub enum NotifyError {
    /// Request validation failed on one or more fields or query parameters.
    #[error("invalid notification request")]
    Invalid(Vec<FieldError>),
    /// Notification does not exist or belongs to another user or organization.
    #[error("not found")]
    NotFound,
    /// Transient unavailability (for example repeated visibility churn); caller may retry.
    #[error("temporarily unavailable")]
    Unavailable,
    /// Database, source visibility, or internal invariant failure; cause is for server logs only.
    #[error("notification storage failed: {0}")]
    Internal(String),
}

impl NotifyError {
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

impl From<NotifyError> for ApiError {
    fn from(err: NotifyError) -> Self {
        match err {
            NotifyError::Invalid(errors) => Self::invalid(errors),
            NotifyError::NotFound => Self::new(ErrorCode::NotFound),
            NotifyError::Unavailable => Self::new(ErrorCode::Unavailable).with_retry_after(5),
            NotifyError::Internal(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
        }
    }
}

impl From<sqlx::Error> for NotifyError {
    fn from(err: sqlx::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn maps_variants_to_expected_api_errors() {
        let invalid = ApiError::from(NotifyError::field(
            "limit",
            "invalid",
            "Use a whole number of at least 1.",
        ));
        assert_eq!(invalid.code(), ErrorCode::InvalidRequest);
        assert_eq!(invalid.status(), 400);
        assert_eq!(invalid.field_errors().len(), 1);

        let not_found = ApiError::from(NotifyError::NotFound);
        assert_eq!(not_found.code(), ErrorCode::NotFound);
        assert_eq!(not_found.status(), 404);

        let internal = ApiError::from(NotifyError::Internal("secret sql details".to_owned()));
        assert_eq!(internal.code(), ErrorCode::Internal);
        assert_eq!(internal.status(), 500);
        assert!(!internal.public_message().contains("secret sql details"));

        let unavailable = ApiError::from(NotifyError::Unavailable);
        assert_eq!(unavailable.code(), ErrorCode::Unavailable);
        assert_eq!(unavailable.status(), 503);
        assert_eq!(unavailable.retry_after(), Some(5));

        let pool_timeout = ApiError::from(NotifyError::from(sqlx::Error::PoolTimedOut));
        assert_eq!(pool_timeout.code(), ErrorCode::Unavailable);
        assert_eq!(pool_timeout.status(), 503);
        assert_eq!(pool_timeout.retry_after(), Some(5));
    }
}
