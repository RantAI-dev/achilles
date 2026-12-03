//! `IntoResponse` for `ApiError`, behind the `axum` feature so crates without HTTP do not pull in
//! `axum-core` and `http`.

use axum_core::body::Body;
use axum_core::response::{IntoResponse, Response};
use http::StatusCode;

use crate::error::ApiError;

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
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;
    use crate::error_codes::ErrorCode;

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
