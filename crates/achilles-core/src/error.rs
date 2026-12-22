use std::fmt;

use serde::Serialize;

use crate::error_codes::ErrorCode;

/// How a storage failure may be retried, classified once where the database error is
/// known (`achilles_db::retry_class`) and carried by error types that wrap storage
/// failures in a string. `TimedOut` is retryable for a caller with a time limit or
/// backoff, and final for a caller without one; `Refused` is final for everyone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RetryClass {
    /// The data itself was refused, or the failure is a bug in this code: a retry
    /// meets it identically.
    Refused,
    /// A fresh attempt may clear it (a failover, a deadlock, a lost connection).
    Retryable,
    /// It already waited out its budget (lock timeout, statement timeout, exhausted
    /// pool): retryable only under a time limit or backoff.
    TimedOut,
}

impl RetryClass {
    /// Whether a bounded retry may clear this failure.
    #[must_use]
    pub const fn is_retryable(self) -> bool {
        matches!(self, Self::Retryable | Self::TimedOut)
    }

    /// Whether this attempt already waited out its budget.
    #[must_use]
    pub const fn is_timed_out(self) -> bool {
        matches!(self, Self::TimedOut)
    }
}

/// Says whether an internal cause text is a PostgreSQL lock timeout. Matched on the server's
/// text because many error types pass the cause on as a string.
#[must_use]
pub fn is_lock_timeout(cause: &str) -> bool {
    cause.contains("canceling statement due to lock timeout")
}

/// Says whether an internal cause text is an SQLx connection pool acquire timeout. Matched on the
/// cause text because many error types pass the cause on as a string.
#[must_use]
pub fn is_pool_timeout(cause: &str) -> bool {
    cause.contains("pool timed out while waiting for an open connection")
}

/// Validation error for a single request field or parameter.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "camelCase")]
pub struct FieldError {
    pub field: String,
    pub code: String,
    pub message: String,
}

/// Domain/handler error converted to a standard JSON envelope by the server middleware.
#[derive(Clone, Debug)]
pub struct ApiError {
    code: ErrorCode,
    message: Option<String>,
    cause: Option<String>,
    field_errors: Vec<FieldError>,
    retry_after: Option<u64>,
}

impl ApiError {
    /// Creates an error with the registry's default status and message for `code`.
    #[must_use]
    pub fn new(code: ErrorCode) -> Self {
        Self {
            code,
            message: None,
            cause: None,
            field_errors: Vec::new(),
            retry_after: None,
        }
    }

    /// Creates an `invalid_request` error carrying per-field details.
    #[must_use]
    pub fn invalid(errors: Vec<FieldError>) -> Self {
        Self {
            code: ErrorCode::InvalidRequest,
            message: None,
            cause: None,
            field_errors: errors,
            retry_after: None,
        }
    }

    /// Sets a caller-facing message (suppressed for 5xx errors by `public_message`).
    #[must_use]
    pub fn with_message(mut self, message: impl Into<String>) -> Self {
        self.message = Some(message.into());
        self
    }

    /// Attaches an internal cause for server logs; never included in response bodies.
    #[must_use]
    pub fn with_cause(mut self, cause: impl fmt::Display) -> Self {
        let text = cause.to_string();
        // A lock timeout or pool acquire timeout is a busy server, not a bug, so it answers 503;
        // a server with a translated lc_messages answers 500 for lock timeouts.
        if self.code == ErrorCode::Internal && (is_lock_timeout(&text) || is_pool_timeout(&text)) {
            self.code = ErrorCode::Unavailable;
            self.retry_after = Some(5);
        }
        self.cause = Some(text);
        self
    }

    /// Attaches a `Retry-After` delay in seconds.
    #[must_use]
    pub fn with_retry_after(mut self, seconds: u64) -> Self {
        self.retry_after = Some(seconds);
        self
    }

    #[must_use]
    pub const fn code(&self) -> ErrorCode {
        self.code
    }

    #[must_use]
    pub const fn status(&self) -> u16 {
        self.code.status()
    }

    /// Returns the safe client message: always the registry text for 5xx, otherwise any custom message.
    #[must_use]
    pub fn public_message(&self) -> &str {
        if self.status() >= 500 {
            self.code.message()
        } else {
            self.message
                .as_deref()
                .unwrap_or_else(|| self.code.message())
        }
    }

    #[must_use]
    pub fn cause(&self) -> Option<&str> {
        self.cause.as_deref()
    }

    #[must_use]
    pub fn field_errors(&self) -> &[FieldError] {
        &self.field_errors
    }

    #[must_use]
    pub const fn retry_after(&self) -> Option<u64> {
        self.retry_after
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.public_message())
    }
}

impl std::error::Error for ApiError {}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn public_message_hides_custom_text_on_5xx_and_keeps_on_4xx() {
        let client_err = ApiError::new(ErrorCode::Conflict).with_message("Version 3 is stale.");
        assert_eq!(client_err.public_message(), "Version 3 is stale.");

        let default_4xx = ApiError::new(ErrorCode::NotFound);
        assert_eq!(default_4xx.public_message(), ErrorCode::NotFound.message());

        for code in [
            ErrorCode::Internal,
            ErrorCode::UpstreamFailed,
            ErrorCode::Unavailable,
            ErrorCode::Timeout,
        ] {
            let err = ApiError::new(code)
                .with_message("sqlx: password mismatch")
                .with_cause("raw driver error");
            assert_eq!(err.public_message(), code.message());
            assert_eq!(err.cause(), Some("raw driver error"));
        }
    }

    #[test]
    fn invalid_and_retry_after_populate_fields() {
        let err = ApiError::invalid(vec![FieldError {
            field: "/title".to_owned(),
            code: "required".to_owned(),
            message: "Must not be empty.".to_owned(),
        }]);
        assert_eq!(err.code(), ErrorCode::InvalidRequest);
        assert_eq!(err.status(), 400);
        assert_eq!(err.field_errors().len(), 1);
        assert_eq!(err.retry_after(), None);

        let limited = ApiError::new(ErrorCode::RateLimited).with_retry_after(12);
        assert_eq!(limited.retry_after(), Some(12));
    }

    #[test]
    fn an_internal_lock_timeout_becomes_unavailable_and_keeps_its_cause() {
        for text in [
            "error returned from database: canceling statement due to lock timeout",
            "error returned from database: canceling statement due to lock timeout at line 12",
            "permission storage failed: error returned from database: canceling statement due to lock timeout",
        ] {
            let err = ApiError::new(ErrorCode::Internal).with_cause(text);
            assert_eq!(err.code(), ErrorCode::Unavailable, "{text}");
            assert_eq!(err.status(), 503, "{text}");
            assert_eq!(err.retry_after(), Some(5), "{text}");
            assert_eq!(err.cause(), Some(text), "{text}");
            assert_eq!(err.public_message(), ErrorCode::Unavailable.message());
        }
    }

    #[test]
    fn other_database_failures_stay_internal_without_a_retry_after() {
        for text in [
            "error returned from database: canceling statement due to statement timeout",
            "error returned from database: deadlock detected",
            "error returned from database: could not obtain lock on row in relation \"users\"",
        ] {
            let err = ApiError::new(ErrorCode::Internal).with_cause(text);
            assert_eq!(err.code(), ErrorCode::Internal, "{text}");
            assert_eq!(err.status(), 500, "{text}");
            assert_eq!(err.retry_after(), None, "{text}");
            assert_eq!(err.cause(), Some(text), "{text}");
        }
    }

    #[test]
    fn is_lock_timeout_matches_only_the_lock_timeout_text() {
        assert!(is_lock_timeout(
            "error returned from database: canceling statement due to lock timeout"
        ));
        assert!(!is_lock_timeout(
            "error returned from database: canceling statement due to statement timeout"
        ));
        assert!(!is_lock_timeout("deadlock detected"));
        assert!(!is_lock_timeout(""));
    }

    #[test]
    fn a_non_internal_code_keeps_its_code_on_a_lock_timeout_cause() {
        let text = "error returned from database: canceling statement due to lock timeout";
        let err = ApiError::new(ErrorCode::Conflict).with_cause(text);
        assert_eq!(err.code(), ErrorCode::Conflict);
        assert_eq!(err.status(), 409);
        assert_eq!(err.retry_after(), None);
        assert_eq!(err.cause(), Some(text));
    }

    #[test]
    fn an_internal_pool_timeout_becomes_unavailable_and_keeps_its_cause() {
        for text in [
            "pool timed out while waiting for an open connection",
            "permission storage failed: pool timed out while waiting for an open connection",
        ] {
            let err = ApiError::new(ErrorCode::Internal).with_cause(text);
            assert_eq!(err.code(), ErrorCode::Unavailable, "{text}");
            assert_eq!(err.status(), 503, "{text}");
            assert_eq!(err.retry_after(), Some(5), "{text}");
            assert_eq!(err.cause(), Some(text), "{text}");
            assert_eq!(err.public_message(), ErrorCode::Unavailable.message());
        }
    }

    #[test]
    fn is_pool_timeout_matches_only_the_pool_timeout_text() {
        assert!(is_pool_timeout(
            "pool timed out while waiting for an open connection"
        ));
        assert!(!is_pool_timeout(
            "error returned from database: canceling statement due to statement timeout"
        ));
        assert!(!is_pool_timeout(
            "error returned from database: canceling statement due to lock timeout"
        ));
        assert!(!is_pool_timeout("deadlock detected"));
        assert!(!is_pool_timeout(""));
    }

    #[test]
    fn a_non_internal_code_keeps_its_code_on_a_pool_timeout_cause() {
        let text = "pool timed out while waiting for an open connection";
        let err = ApiError::new(ErrorCode::Conflict).with_cause(text);
        assert_eq!(err.code(), ErrorCode::Conflict);
        assert_eq!(err.status(), 409);
        assert_eq!(err.retry_after(), None);
        assert_eq!(err.cause(), Some(text));
    }
}
