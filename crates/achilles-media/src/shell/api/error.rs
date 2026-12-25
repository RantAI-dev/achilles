//! Why a call of the server API did not do what it was asked, in Twirp's form.

use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::json;

use crate::{ApiError, HostError};

/// Seconds until a caller may try again when the server has no time for it.
const RETRY_AFTER: &str = "2";

/// The kinds of failure of Twirp that occur here, each with the status Twirp gives it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Code {
    Malformed,
    InvalidArgument,
    Unauthenticated,
    /// The room, the person or the track is not there. Our API server takes it as done when it
    /// wanted them gone, so nothing else may ever answer with this one.
    NotFound,
    FailedPrecondition,
    Unimplemented,
    Unavailable,
    Internal,
}

impl Code {
    const fn name(self) -> &'static str {
        match self {
            Self::Malformed => "malformed",
            Self::InvalidArgument => "invalid_argument",
            Self::Unauthenticated => "unauthenticated",
            Self::NotFound => "not_found",
            Self::FailedPrecondition => "failed_precondition",
            Self::Unimplemented => "unimplemented",
            Self::Unavailable => "unavailable",
            Self::Internal => "internal",
        }
    }

    const fn status(self) -> StatusCode {
        match self {
            Self::Malformed | Self::InvalidArgument => StatusCode::BAD_REQUEST,
            Self::Unauthenticated => StatusCode::UNAUTHORIZED,
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::FailedPrecondition => StatusCode::PRECONDITION_FAILED,
            Self::Unimplemented => StatusCode::NOT_IMPLEMENTED,
            Self::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
            Self::Internal => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Failure {
    pub(crate) code: Code,
    /// A fixed text, so it can hold nothing of the request.
    pub(crate) msg: &'static str,
}

impl Failure {
    pub(super) const STOPPING: Self = Self::new(Code::Unavailable, "the server is going away");
    /// Another connection got the place of this one before its token had passed.
    pub(super) const NO_PLACE: Self =
        Self::new(Code::Unavailable, "the server has no room for the call");
    pub(super) const NO_TOKEN: Self = Self::new(Code::Unauthenticated, "invalid token");
    /// LiveKit gives the same answer for a missing right.
    pub(super) const DENIED: Self = Self::new(Code::Unauthenticated, "permissions denied");
    pub(super) const UNKNOWN: Self =
        Self::new(Code::Unimplemented, "this server does not have this method");

    pub(super) const fn new(code: Code, msg: &'static str) -> Self {
        Self { code, msg }
    }

    pub(super) const fn invalid(msg: &'static str) -> Self {
        Self::new(Code::InvalidArgument, msg)
    }
}

impl From<HostError> for Failure {
    fn from(error: HostError) -> Self {
        match error {
            // The engine did not run the command, except in the moment its time ran out. Asking
            // again is safe: a second `CreateRoom` finds the room, a second `DeleteRoom` or
            // `RemoveParticipant` finds nothing, and the others set what they set before. Only
            // data sent with `SendData` can arrive twice.
            HostError::Busy => Self::new(Code::Unavailable, "the server is busy"),
            HostError::Stopped => Self::STOPPING,
            HostError::Api(ApiError::NotFound(what)) => Self::new(Code::NotFound, what),
            HostError::Api(ApiError::FailedPrecondition(what)) => {
                Self::new(Code::FailedPrecondition, what)
            }
            HostError::Attributes => Self::invalid("attributes size exceeds limits"),
            HostError::Api(ApiError::InvalidArgument(_)) => {
                Self::invalid("the engine does not accept the request")
            }
            // They belong to a join.
            _ => Self::new(Code::Internal, "internal error"),
        }
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let body = json!({ "code": self.code.name(), "msg": self.msg });
        let mut response = (self.code.status(), axum::Json(body)).into_response();
        if self.code == Code::Unavailable {
            let after = HeaderValue::from_static(RETRY_AFTER);
            response.headers_mut().insert(header::RETRY_AFTER, after);
        }
        response
    }
}
