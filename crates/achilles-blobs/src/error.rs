//! Blob error type and conversion into [`achilles_core::error::ApiError`].

use achilles_audit::AuditError;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_perm::PermError;

/// No moment is known when an upload will end; a 429 must still name a wait.
const TOO_MANY_UPLOADS_RETRY_SECONDS: u64 = 60;

/// Every failure returned by [`crate::BlobService`].
#[derive(Debug, thiserror::Error)]
pub enum BlobError {
    /// Request validation failed on one or more fields.
    #[error("invalid blob request")]
    Invalid(Vec<FieldError>),
    /// Declared size exceeds `ACHILLES_BLOB_MAX_SIZE_BYTES`.
    #[error("blob size exceeds the maximum allowed limit in bytes")]
    TooLarge,
    /// Blob does not exist or belongs to another organization.
    #[error("blob not found")]
    NotFound,
    /// Caller lacks the required permission tuple.
    #[error("permission denied")]
    Denied,
    /// Blob is in the wrong state, expired, or failed verification.
    #[error("blob state conflict")]
    Conflict,
    /// The organization's workspace storage quota is full.
    #[error("organization workspace storage limit reached")]
    StorageLimitReached,
    /// The caller exceeded the ephemeral-export rate limit for this window.
    #[error("export rate limit exceeded")]
    RateLimited {
        /// Seconds until the caller's current rate-limit window ends.
        retry_after_seconds: u64,
    },
    /// The person has as many unfinished uploads in parts as one may have.
    #[error("too many unfinished uploads")]
    TooManyUploads,
    /// S3 returned an unexpected response or suffered a transport failure.
    #[error("object store failed: {0}")]
    Upstream(String),
    /// The shared deadline for the S3 verification sequence elapsed.
    #[error("object store timed out")]
    Timeout,
    /// Database or internal invariant failure; cause is for server logs only.
    #[error("blob storage failed: {0}")]
    Internal(String),
}

impl From<BlobError> for ApiError {
    fn from(err: BlobError) -> Self {
        match err {
            BlobError::Invalid(errors) => Self::invalid(errors),
            BlobError::TooLarge => Self::new(ErrorCode::PayloadTooLarge)
                .with_message("The file exceeds the maximum allowed size in bytes."),
            BlobError::NotFound => Self::new(ErrorCode::NotFound),
            BlobError::Denied => Self::new(ErrorCode::PermissionDenied),
            BlobError::Conflict => Self::new(ErrorCode::Conflict),
            BlobError::StorageLimitReached => Self::new(ErrorCode::WorkspaceStorageLimitReached),
            BlobError::RateLimited {
                retry_after_seconds,
            } => Self::new(ErrorCode::RateLimited).with_retry_after(retry_after_seconds),
            BlobError::TooManyUploads => Self::new(ErrorCode::RateLimited)
                .with_message("Too many unfinished uploads. Cancel one or try again later.")
                .with_retry_after(TOO_MANY_UPLOADS_RETRY_SECONDS),
            BlobError::Upstream(cause) => Self::new(ErrorCode::UpstreamFailed).with_cause(cause),
            BlobError::Timeout => Self::new(ErrorCode::Timeout),
            BlobError::Internal(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
        }
    }
}

impl From<PermError> for BlobError {
    fn from(err: PermError) -> Self {
        match err {
            PermError::Denied | PermError::GuestNotAllowed => Self::Denied,
            PermError::InvalidInput(rule) => Self::Internal(rule.to_owned()),
            PermError::Storage { cause, .. } => Self::Internal(cause),
        }
    }
}

impl From<AuditError> for BlobError {
    fn from(err: AuditError) -> Self {
        Self::Internal(err.to_string())
    }
}

impl From<sqlx::Error> for BlobError {
    fn from(err: sqlx::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn maps_every_variant_to_expected_api_error() {
        let invalid = ApiError::from(BlobError::Invalid(vec![FieldError {
            field: "/filename".to_owned(),
            code: "required".to_owned(),
            message: "Must not be empty.".to_owned(),
        }]));
        assert_eq!(invalid.code(), ErrorCode::InvalidRequest);
        assert_eq!(invalid.status(), 400);
        assert_eq!(invalid.field_errors().len(), 1);

        let too_large = ApiError::from(BlobError::TooLarge);
        assert_eq!(too_large.code(), ErrorCode::PayloadTooLarge);
        assert_eq!(too_large.status(), 413);
        assert!(too_large.public_message().contains("bytes"));

        let not_found = ApiError::from(BlobError::NotFound);
        assert_eq!(not_found.code(), ErrorCode::NotFound);
        assert_eq!(not_found.status(), 404);

        let denied = ApiError::from(BlobError::Denied);
        assert_eq!(denied.code(), ErrorCode::PermissionDenied);
        assert_eq!(denied.status(), 403);

        let conflict = ApiError::from(BlobError::Conflict);
        assert_eq!(conflict.code(), ErrorCode::Conflict);
        assert_eq!(conflict.status(), 409);

        let limit = ApiError::from(BlobError::StorageLimitReached);
        assert_eq!(limit.code(), ErrorCode::WorkspaceStorageLimitReached);
        assert_eq!(limit.code().as_str(), "workspace_storage_limit_reached");
        assert_eq!(limit.status(), 409);

        let limited = ApiError::from(BlobError::RateLimited {
            retry_after_seconds: 42,
        });
        assert_eq!(limited.code(), ErrorCode::RateLimited);
        assert_eq!(limited.code().as_str(), "rate_limited");
        assert_eq!(limited.status(), 429);
        assert_eq!(limited.retry_after(), Some(42));

        let too_many = ApiError::from(BlobError::TooManyUploads);
        assert_eq!(too_many.code(), ErrorCode::RateLimited);
        assert_eq!(too_many.status(), 429);
        assert_eq!(too_many.retry_after(), Some(60));

        let upstream = ApiError::from(BlobError::Upstream("s3 returned 503".to_owned()));
        assert_eq!(upstream.code(), ErrorCode::UpstreamFailed);
        assert_eq!(upstream.status(), 502);
        assert_eq!(
            upstream.public_message(),
            ErrorCode::UpstreamFailed.message()
        );
        assert_eq!(upstream.cause(), Some("s3 returned 503"));

        let timeout = ApiError::from(BlobError::Timeout);
        assert_eq!(timeout.code(), ErrorCode::Timeout);
        assert_eq!(timeout.status(), 504);

        let internal = ApiError::from(BlobError::Internal("pg connection reset".to_owned()));
        assert_eq!(internal.code(), ErrorCode::Internal);
        assert_eq!(internal.status(), 500);
        assert_eq!(internal.public_message(), ErrorCode::Internal.message());
        assert_eq!(internal.cause(), Some("pg connection reset"));
    }

    #[test]
    fn maps_perm_errors_correctly() {
        assert!(matches!(
            BlobError::from(PermError::Denied),
            BlobError::Denied
        ));
        assert!(matches!(
            BlobError::from(PermError::GuestNotAllowed),
            BlobError::Denied
        ));
        assert!(matches!(
            BlobError::from(PermError::Storage {
                cause: "db down".to_owned(),
                retry: achilles_core::error::RetryClass::Refused,
            }),
            BlobError::Internal(_)
        ));
    }
}
