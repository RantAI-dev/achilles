//! HTTP handlers for `/v1/calls*`.

use achilles_core::error::{ApiError, FieldError};
use achilles_meetings::MeetingError;
use achilles_meetings::calls::{CallMediaKind, StartCallInput};
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};

use super::types::{
    AcceptCallRequest, ActiveCallListResponse, CallEndReasonSchema, CallMediaKindSchema,
    CallParticipantResponse, CallParticipantStateSchema, CallResponse, CallScopeSchema,
    CallStateSchema, EmptyCallActionRequest, StartCallRequest,
};
use super::{CallsCaller, CallsState, media_unavailable_error};
use crate::chat::{deserialize_value, parse_json_value, parse_path_uuid};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        start_call,
        list_active_calls,
        get_call,
        accept_call,
        decline_call,
        cancel_call,
        leave_call,
    ),
    components(schemas(
        CallMediaKindSchema,
        CallScopeSchema,
        CallStateSchema,
        CallEndReasonSchema,
        CallParticipantStateSchema,
        StartCallRequest,
        AcceptCallRequest,
        EmptyCallActionRequest,
        CallParticipantResponse,
        CallResponse,
        ActiveCallListResponse,
    ))
)]
pub(super) struct CallsDoc;

pub(super) fn router() -> Router<CallsState> {
    Router::new()
        .route("/v1/calls", post(start_call))
        .route("/v1/calls/active", get(list_active_calls))
        .route("/v1/calls/{id}", get(get_call))
        .route("/v1/calls/{id}/accept", post(accept_call))
        .route("/v1/calls/{id}/decline", post(decline_call))
        .route("/v1/calls/{id}/cancel", post(cancel_call))
        .route("/v1/calls/{id}/leave", post(leave_call))
}

fn parse_empty_or_unit(headers: &HeaderMap, bytes: &Bytes) -> Result<(), ApiError> {
    if !bytes.is_empty() {
        let value = parse_json_value(headers, bytes)?;
        deserialize_value::<EmptyCallActionRequest>(value)?;
    }
    Ok(())
}

/// Starts a call on a conversation, or joins its live call.
#[utoipa::path(
    post,
    path = "/v1/calls",
    request_body = StartCallRequest,
    responses(
        (status = 200, description = "Joined the conversation's live call", body = CallResponse),
        (status = 201, description = "Call started", body = CallResponse),
        (status = 400, description = "Invalid request body or fields", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is a guest or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found", body = ErrorEnvelope),
        (status = 409, description = "Conversation archived, or the DM or ext_dm peer inactive", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn start_call(
    State(state): State<CallsState>,
    CallsCaller(caller): CallsCaller,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    if caller.is_guest() {
        return ApiError::from(MeetingError::PermissionDenied).into_response();
    }
    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: StartCallRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };
    if req.conversation_id.is_nil() {
        return ApiError::invalid(vec![FieldError {
            field: "/conversationId".to_owned(),
            code: "invalid_value".to_owned(),
            message: "conversationId must not be nil.".to_owned(),
        }])
        .into_response();
    }
    if req.client_id.is_nil() {
        return ApiError::invalid(vec![FieldError {
            field: "/clientId".to_owned(),
            code: "invalid_value".to_owned(),
            message: "clientId must not be nil.".to_owned(),
        }])
        .into_response();
    }
    let input = StartCallInput {
        conversation_id: req.conversation_id,
        media_kind: CallMediaKind::from(req.media_kind),
        client_id: req.client_id,
    };
    match state.service().start_call(&caller, input).await {
        Ok(started) => {
            let status = if started.created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            (status, Json(CallResponse::from(started.call))).into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists all live calls in the caller's organization on conversations they are a member of.
/// Without a media plane no call can be live, so the list is empty rather than 503: clients poll it
/// after a reload whether or not calls are enabled.
#[utoipa::path(
    get,
    path = "/v1/calls/active",
    responses(
        (status = 200, description = "Active calls; empty without a media plane", body = ActiveCallListResponse),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_active_calls(
    State(state): State<CallsState>,
    CallsCaller(caller): CallsCaller,
) -> Response {
    match state.service().list_active(&caller).await {
        Ok(calls) => (
            StatusCode::OK,
            Json(ActiveCallListResponse {
                data: calls.into_iter().map(CallResponse::from).collect(),
                next_cursor: None,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Fetches a single call.
#[utoipa::path(
    get,
    path = "/v1/calls/{id}",
    params(("id" = String, Path, description = "Call id")),
    responses(
        (status = 200, description = "Call", body = CallResponse),
        (status = 400, description = "Malformed call id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Call not found", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_call(
    State(state): State<CallsState>,
    CallsCaller(caller): CallsCaller,
    Path(raw_id): Path<String>,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    match state.service().get_call(&caller, id).await {
        Ok(call) => (StatusCode::OK, Json(CallResponse::from(call))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Accepts or joins a live call.
#[utoipa::path(
    post,
    path = "/v1/calls/{id}/accept",
    params(("id" = String, Path, description = "Call id")),
    request_body = AcceptCallRequest,
    responses(
        (status = 200, description = "Call accepted", body = CallResponse),
        (status = 400, description = "Malformed call id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Call not found", body = ErrorEnvelope),
        (status = 409, description = "Call ended or answered on another device", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn accept_call(
    State(state): State<CallsState>,
    CallsCaller(caller): CallsCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: AcceptCallRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };
    if req.client_id.is_nil() {
        return ApiError::invalid(vec![FieldError {
            field: "/clientId".to_owned(),
            code: "invalid_value".to_owned(),
            message: "clientId must not be nil.".to_owned(),
        }])
        .into_response();
    }
    match state.service().accept(&caller, id, req.client_id).await {
        Ok(call) => (StatusCode::OK, Json(CallResponse::from(call))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Declines a ringing call.
#[utoipa::path(
    post,
    path = "/v1/calls/{id}/decline",
    params(("id" = String, Path, description = "Call id")),
    request_body = Option<EmptyCallActionRequest>,
    responses(
        (status = 200, description = "Call declined", body = CallResponse),
        (status = 400, description = "Malformed call id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Call not found", body = ErrorEnvelope),
        (status = 409, description = "Call ended or not ringing", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn decline_call(
    State(state): State<CallsState>,
    CallsCaller(caller): CallsCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = parse_empty_or_unit(&headers, &bytes) {
        return err.into_response();
    }
    match state.service().decline(&caller, id).await {
        Ok(call) => (StatusCode::OK, Json(CallResponse::from(call))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Cancels a ringing call (initiator only).
#[utoipa::path(
    post,
    path = "/v1/calls/{id}/cancel",
    params(("id" = String, Path, description = "Call id")),
    request_body = Option<EmptyCallActionRequest>,
    responses(
        (status = 200, description = "Call cancelled", body = CallResponse),
        (status = 400, description = "Malformed call id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not the initiator", body = ErrorEnvelope),
        (status = 404, description = "Call not found", body = ErrorEnvelope),
        (status = 409, description = "Call ended or not ringing", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn cancel_call(
    State(state): State<CallsState>,
    CallsCaller(caller): CallsCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = parse_empty_or_unit(&headers, &bytes) {
        return err.into_response();
    }
    match state.service().cancel(&caller, id).await {
        Ok(call) => (StatusCode::OK, Json(CallResponse::from(call))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Leaves a call.
#[utoipa::path(
    post,
    path = "/v1/calls/{id}/leave",
    params(("id" = String, Path, description = "Call id")),
    request_body = Option<EmptyCallActionRequest>,
    responses(
        (status = 200, description = "Call left", body = CallResponse),
        (status = 400, description = "Malformed call id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Call not found", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn leave_call(
    State(state): State<CallsState>,
    CallsCaller(caller): CallsCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = parse_empty_or_unit(&headers, &bytes) {
        return err.into_response();
    }
    match state.service().leave(&caller, id).await {
        Ok(call) => (StatusCode::OK, Json(CallResponse::from(call))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
