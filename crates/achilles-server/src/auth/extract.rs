//! Extractors that carry the session cookie into the handlers.

use achilles_auth::SessionContext;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use axum::extract::{FromRef, FromRequestParts};
use axum::http::request::Parts;

use super::AuthState;
use super::cookie;

/// An authenticated session, resolved from the `achilles_session` cookie.
///
/// Every failure — no cookie, unknown, revoked, expired, idle session, or a user who is no longer
/// an active member — is the same 401, exactly like an absent cookie.
pub struct Session {
    pub ctx: SessionContext,
}

impl<S> FromRequestParts<S> for Session
where
    AuthState: FromRef<S>,
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let auth = AuthState::from_ref(state);
        let Some(token) = cookie::session_token(&parts.headers) else {
            return Err(ApiError::new(ErrorCode::Unauthenticated));
        };
        let ctx = auth
            .service
            .authenticate(token)
            .await
            .map_err(ApiError::from)?;
        // The request span declares these fields empty (crate::middleware), so every log line
        // written while the request is handled names the actor and the tenant.
        let span = tracing::Span::current();
        span.record("user_id", tracing::field::display(ctx.user_id));
        span.record("tenant_id", tracing::field::display(ctx.org_id));
        Ok(Self { ctx })
    }
}

/// The raw `achilles_session` cookie value, or `None` without one. Never rejects: signing out is
/// defined for requests without a session too.
pub struct SessionCookie(pub Option<String>);

impl<S> FromRequestParts<S> for SessionCookie
where
    S: Send + Sync,
{
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        Ok(Self(
            cookie::session_token(&parts.headers).map(str::to_owned),
        ))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    /// The session extractor's span recording cannot run without a live auth service; the
    /// behaviour is proven by the contract suite (behaviours 15 to 19). What is proven here is the
    /// cookie plumbing both extractors share.
    #[test]
    fn session_cookie_wraps_the_value_or_none() {
        let with = SessionCookie(Some("t".to_owned()));
        let without = SessionCookie(None);
        assert_eq!(with.0.as_deref(), Some("t"));
        assert_eq!(without.0, None);
    }
}
