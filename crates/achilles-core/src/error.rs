use std::fmt;

use axum_core::body::Body;
use axum_core::response::{IntoResponse, Response};
use http::StatusCode;
use serde::Serialize;

use crate::error_codes::ErrorCode;

/// Validation error for a single request field or parameter.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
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
        self.cause = Some(cause.to_string());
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

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        // Defer JSON rendering to the server layer, which owns the RequestId.
        let status =
            StatusCode::from_u16(self.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let mut response = Response::new(Body::empty());
        *response.status_mut() = status;
        response.extensions_mut().insert(self);
        response
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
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
    fn into_response_attaches_extension_and_status() {
        let err = ApiError::new(ErrorCode::PermissionDenied).with_cause("missing role");
        let response = err.into_response();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let stored = response.extensions().get::<ApiError>().unwrap();
        assert_eq!(stored.code(), ErrorCode::PermissionDenied);
        assert_eq!(stored.cause(), Some("missing role"));
    }
}
