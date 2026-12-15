//! The auth error type and its mapping onto the API's error envelope.

use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_core::mail::MailError;
use thiserror::Error;

/// What an auth operation failed with. The server maps this through `ApiError::from` and never
/// builds its own auth responses, so every status and code lives here.
#[derive(Debug, Error)]
pub enum AuthError {
    /// No valid credentials: unknown user, wrong password, or an unusable session.
    #[error("unauthenticated")]
    Unauthenticated,
    /// The caller is rate limited until `retry_after_seconds` from now.
    #[error("rate limited; retry after {retry_after_seconds} seconds")]
    RateLimited { retry_after_seconds: u64 },
    /// The request is shaped wrong: password policy, display name, or token.
    #[error("invalid input")]
    InvalidInput(Vec<FieldError>),
    /// The normalized address already belongs to a user.
    #[error("email already taken")]
    EmailTaken,
    /// The requested user or resource does not exist.
    #[error("not found")]
    NotFound,
    /// Mail delivery failed. The transport's own reason stays out of the response.
    #[error("mail delivery failed: {0}")]
    Mail(MailError),
    /// The database failed. The driver error is carried for server logs only.
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
    /// Writing the invite's permission tuples failed. The cause is for the server log only.
    #[error("permission error: {0}")]
    Perm(#[from] achilles_perm::PermError),
}

impl AuthError {
    /// Whether this failure means the database is temporarily busy (lock or pool timeout).
    #[must_use]
    pub(crate) fn is_busy(&self) -> bool {
        match self {
            Self::Database(err) => {
                let text = err.to_string();
                achilles_core::error::is_lock_timeout(&text)
                    || achilles_core::error::is_pool_timeout(&text)
            }
            _ => false,
        }
    }
}

impl From<AuthError> for ApiError {
    fn from(err: AuthError) -> Self {
        match err {
            AuthError::Unauthenticated => ApiError::new(ErrorCode::Unauthenticated),
            AuthError::RateLimited {
                retry_after_seconds,
            } => ApiError::new(ErrorCode::RateLimited).with_retry_after(retry_after_seconds),
            AuthError::InvalidInput(errors) => ApiError::invalid(errors),
            AuthError::EmailTaken => ApiError::new(ErrorCode::Conflict),
            AuthError::NotFound => ApiError::new(ErrorCode::NotFound),
            // 5xx responses always show the registry message; the cause is for the server log.
            AuthError::Mail(cause) => ApiError::new(ErrorCode::Internal).with_cause(cause),
            AuthError::Database(cause) => ApiError::new(ErrorCode::Internal).with_cause(cause),
            AuthError::Perm(cause) => ApiError::new(ErrorCode::Internal).with_cause(cause),
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn statuses_and_codes_follow_the_plan() {
        let cases: [(AuthError, u16, ErrorCode); 6] = [
            (AuthError::Unauthenticated, 401, ErrorCode::Unauthenticated),
            (
                AuthError::RateLimited {
                    retry_after_seconds: 42,
                },
                429,
                ErrorCode::RateLimited,
            ),
            (AuthError::EmailTaken, 409, ErrorCode::Conflict),
            (AuthError::NotFound, 404, ErrorCode::NotFound),
            (
                AuthError::Mail(MailError("smtp down".to_owned())),
                500,
                ErrorCode::Internal,
            ),
            (
                AuthError::Database(sqlx::Error::ColumnNotFound("x".to_owned())),
                500,
                ErrorCode::Internal,
            ),
        ];
        for (err, status, code) in cases {
            let api = ApiError::from(err);
            assert_eq!(api.status(), status, "{code:?}");
            assert_eq!(api.code(), code);
        }
    }

    #[test]
    fn rate_limited_carries_retry_after_and_invalid_input_carries_fields() {
        let api = ApiError::from(AuthError::RateLimited {
            retry_after_seconds: 900,
        });
        assert_eq!(api.retry_after(), Some(900));

        let api = ApiError::from(AuthError::InvalidInput(vec![FieldError {
            field: "/password".to_owned(),
            code: "too_short".to_owned(),
            message: "Use at least 12 characters.".to_owned(),
        }]));
        assert_eq!(api.field_errors().len(), 1);
        assert_eq!(api.field_errors()[0].field, "/password");
    }

    #[test]
    fn internal_errors_log_causes_but_hide_them_from_clients() {
        let api = ApiError::from(AuthError::Mail(MailError(
            "smtp: 550 relay denied".to_owned(),
        )));
        assert_eq!(api.public_message(), ErrorCode::Internal.message());
        assert!(
            api.cause()
                .is_some_and(|cause| cause.contains("relay denied"))
        );

        let api = ApiError::from(AuthError::Unauthenticated);
        assert_eq!(api.public_message(), ErrorCode::Unauthenticated.message());
        assert_eq!(api.cause(), None);
    }

    #[test]
    fn busy_errors_detect_pool_timeout_and_map_to_503() {
        assert!(achilles_core::error::is_pool_timeout(
            &sqlx::Error::PoolTimedOut.to_string()
        ));
        let busy = AuthError::Database(sqlx::Error::PoolTimedOut);
        assert!(busy.is_busy());
        let api = ApiError::from(busy);
        assert_eq!(api.code(), ErrorCode::Unavailable);
        assert_eq!(api.status(), 503);
        assert_eq!(api.retry_after(), Some(5));

        assert!(!AuthError::Unauthenticated.is_busy());
        assert!(!AuthError::Database(sqlx::Error::RowNotFound).is_busy());
    }
}
