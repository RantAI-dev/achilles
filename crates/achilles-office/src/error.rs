//! Office errors and their mapping onto the standard API error envelope.
//!
//! Client messages are fixed sentences that name the limit or problem; nothing internal (driver
//! text, SQL, archive internals) reaches a client. Causes are attached with
//! [`ApiError::with_cause`] for the server log only.

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;

/// Every failure an Office import/export foundation operation can return.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum OfficeError {
    /// The file is damaged, corrupt, or has an unsafe entry path.
    #[error("invalid office file")]
    Invalid,
    /// The compressed or decompressed size, entry count, or expansion ratio exceeds its limit.
    #[error("office file too large")]
    PayloadTooLarge,
    /// The bytes are not the media type the format requires.
    #[error("unsupported office media type")]
    UnsupportedMediaType,
    /// The XML carries a DOCTYPE or a non-predefined entity reference.
    #[error("unsafe office xml")]
    UnsafeXml,
    /// Every job slot is busy and the queue-wait timeout elapsed.
    #[error("office jobs overloaded")]
    Overloaded {
        /// Seconds the caller should wait before retrying (`Retry-After`).
        retry_after_secs: u64,
    },
    /// No import job with that id exists in the organization.
    #[error("office import job not found")]
    NotFound,
    /// The job is in a state that does not allow the requested change.
    #[error("office import job conflict")]
    Conflict,
    /// The person may not add to the import's target.
    #[error("office import not permitted")]
    PermissionDenied,
    /// The organization's storage limit is reached.
    #[error("office import storage limit reached")]
    StorageLimitReached,
    /// The person has as many imports waiting as one may have.
    #[error("too many office import jobs")]
    TooManyJobs {
        /// Seconds the caller should wait before retrying (`Retry-After`).
        retry_after_secs: u64,
    },
    /// Database or internal invariant failure; the text is for server logs only.
    #[error("office internal failure: {0}")]
    Internal(String),
}

impl OfficeError {
    /// The HTTP status this error maps to.
    #[must_use]
    pub const fn status(&self) -> u16 {
        self.error_code().status()
    }

    /// The registry code this error maps to.
    #[must_use]
    pub const fn error_code(&self) -> ErrorCode {
        match self {
            Self::Invalid | Self::UnsafeXml => ErrorCode::InvalidRequest,
            Self::PayloadTooLarge => ErrorCode::PayloadTooLarge,
            Self::UnsupportedMediaType => ErrorCode::UnsupportedMediaType,
            Self::Overloaded { .. } => ErrorCode::Unavailable,
            Self::NotFound => ErrorCode::NotFound,
            Self::Conflict => ErrorCode::Conflict,
            Self::PermissionDenied => ErrorCode::PermissionDenied,
            Self::StorageLimitReached => ErrorCode::WorkspaceStorageLimitReached,
            Self::TooManyJobs { .. } => ErrorCode::RateLimited,
            Self::Internal(_) => ErrorCode::Internal,
        }
    }

    /// The registry code as sent to clients (`invalid_request`, `payload_too_large`, ...).
    #[must_use]
    pub const fn code(&self) -> &'static str {
        self.error_code().as_str()
    }

    /// The safe client message: fixed text, never internal detail.
    #[must_use]
    pub fn public_message(&self) -> String {
        match self {
            Self::Invalid => "The file is not valid. It may be damaged or incomplete.".to_owned(),
            Self::PayloadTooLarge => {
                "The file exceeds the maximum allowed size for this format.".to_owned()
            }
            Self::UnsupportedMediaType => "This file type is not supported for import.".to_owned(),
            Self::UnsafeXml => "The file contains unsafe XML and cannot be imported.".to_owned(),
            Self::Overloaded { .. }
            | Self::NotFound
            | Self::Conflict
            | Self::PermissionDenied
            | Self::StorageLimitReached
            | Self::TooManyJobs { .. }
            | Self::Internal(_) => self.error_code().message().to_owned(),
        }
    }

    /// The `Retry-After` delay in seconds, for [`Self::Overloaded`] and [`Self::TooManyJobs`].
    #[must_use]
    pub const fn retry_after_secs(&self) -> Option<u64> {
        match self {
            Self::Overloaded { retry_after_secs } | Self::TooManyJobs { retry_after_secs } => {
                Some(*retry_after_secs)
            }
            _ => None,
        }
    }
}

impl From<OfficeError> for ApiError {
    fn from(err: OfficeError) -> Self {
        let retry_after = err.retry_after_secs();
        let api = match &err {
            OfficeError::Invalid
            | OfficeError::PayloadTooLarge
            | OfficeError::UnsupportedMediaType
            | OfficeError::UnsafeXml => {
                ApiError::new(err.error_code()).with_message(err.public_message())
            }
            OfficeError::Overloaded { .. }
            | OfficeError::NotFound
            | OfficeError::Conflict
            | OfficeError::PermissionDenied
            | OfficeError::StorageLimitReached
            | OfficeError::TooManyJobs { .. } => ApiError::new(err.error_code()),
            OfficeError::Internal(cause) => {
                ApiError::new(ErrorCode::Internal).with_cause(cause.clone())
            }
        };
        match retry_after {
            Some(secs) => api.with_retry_after(secs),
            None => api,
        }
    }
}

impl From<sqlx::Error> for OfficeError {
    fn from(err: sqlx::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

impl From<achilles_blobs::BlobError> for OfficeError {
    fn from(err: achilles_blobs::BlobError) -> Self {
        match err {
            achilles_blobs::BlobError::StorageLimitReached => Self::StorageLimitReached,
            other => Self::Internal(other.to_string()),
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn every_variant_maps_to_its_status_and_code() {
        let cases = [
            (OfficeError::Invalid, 400, "invalid_request"),
            (OfficeError::PayloadTooLarge, 413, "payload_too_large"),
            (
                OfficeError::UnsupportedMediaType,
                415,
                "unsupported_media_type",
            ),
            (OfficeError::UnsafeXml, 400, "invalid_request"),
            (
                OfficeError::Overloaded {
                    retry_after_secs: 10,
                },
                503,
                "unavailable",
            ),
            (OfficeError::NotFound, 404, "not_found"),
            (OfficeError::Conflict, 409, "conflict"),
            (OfficeError::PermissionDenied, 403, "permission_denied"),
            (
                OfficeError::StorageLimitReached,
                409,
                "workspace_storage_limit_reached",
            ),
            (
                OfficeError::TooManyJobs {
                    retry_after_secs: 30,
                },
                429,
                "rate_limited",
            ),
            (OfficeError::Internal("pg down".to_owned()), 500, "internal"),
        ];
        for (err, status, code) in cases {
            assert_eq!(err.status(), status, "{err:?}");
            assert_eq!(err.code(), code, "{err:?}");
            let api = ApiError::from(err);
            assert_eq!(api.status(), status);
            assert_eq!(api.code().as_str(), code);
        }
    }

    #[test]
    fn overloaded_carries_retry_after_and_internal_keeps_its_cause_out_of_the_message() {
        let api = ApiError::from(OfficeError::Overloaded {
            retry_after_secs: 10,
        });
        assert_eq!(api.retry_after(), Some(10));

        let internal = ApiError::from(OfficeError::Internal("pg connection reset".to_owned()));
        assert_eq!(internal.cause(), Some("pg connection reset"));
        assert!(!internal.public_message().contains("pg connection"));
    }
}
