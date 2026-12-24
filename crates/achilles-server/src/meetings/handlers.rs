//! HTTP handlers for `/v1/meetings*`.

use achilles_core::error::{ApiError, FieldError};
use achilles_meetings::{CreateMeetingInput, MeetingError};
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};

use super::invite;
use super::messages;
use super::recordings;
use super::types::{
    AdmissionStateResponse, CreateMeetingRequest, EndReasonResponse, JoinMeetingRequest,
    JoinMeetingResponseSchema, MeetingDetailResponse, MeetingKindResponse, MeetingPageResponse,
    MeetingParticipantResponse, MeetingResponse, MeetingScheduleStateResponse,
    MeetingStatusResponse, ParticipantRoleResponse, PatchMeetingRequest,
    parse_patch_meeting_request,
};
use super::{MeetingsCaller, MeetingsState, media_unavailable_error};
use crate::chat::{deserialize_value, parse_json_value, parse_path_uuid, query_param};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        create_meeting,
        list_meetings,
        get_meeting,
        update_meeting_settings,
        join_meeting,
        admit_participant,
        invite::add_participants,
        deny_participant,
        kick_participant,
        mute_participant,
        mute_all,
        end_meeting,
        messages::send_meeting_message,
        messages::list_meeting_messages,
    ),
    components(schemas(
        CreateMeetingRequest,
        invite::AddParticipantsRequest,
        messages::SendMeetingMessageRequest,
        messages::MeetingMessageResponse,
        messages::MeetingMessagePageResponse,
        PatchMeetingRequest,
        JoinMeetingRequest,
        MeetingKindResponse,
        MeetingStatusResponse,
        MeetingScheduleStateResponse,
        EndReasonResponse,
        ParticipantRoleResponse,
        AdmissionStateResponse,
        MeetingResponse,
        MeetingParticipantResponse,
        MeetingDetailResponse,
        MeetingPageResponse,
        JoinMeetingResponseSchema,
    ))
)]
pub(super) struct MeetingsDoc;

pub(super) fn router() -> Router<MeetingsState> {
    Router::new()
        .route("/v1/meetings", get(list_meetings).post(create_meeting))
        .route(
            "/v1/meetings/{id}",
            get(get_meeting).patch(update_meeting_settings),
        )
        .route("/v1/meetings/{id}/join", post(join_meeting))
        .route(
            "/v1/meetings/{id}/participants",
            post(invite::add_participants),
        )
        .route(
            "/v1/meetings/{id}/participants/{userId}/admit",
            post(admit_participant),
        )
        .route(
            "/v1/meetings/{id}/participants/{userId}/deny",
            post(deny_participant),
        )
        .route(
            "/v1/meetings/{id}/participants/{userId}/kick",
            post(kick_participant),
        )
        .route(
            "/v1/meetings/{id}/participants/{userId}/mute",
            post(mute_participant),
        )
        .route("/v1/meetings/{id}/mute-all", post(mute_all))
        .route("/v1/meetings/{id}/end", post(end_meeting))
        .route(
            "/v1/meetings/{id}/messages",
            get(messages::list_meeting_messages).post(messages::send_meeting_message),
        )
        .merge(recordings::router())
}

/// Creates an instant or scheduled meeting in `idle` status.
#[utoipa::path(
    post,
    path = "/v1/meetings",
    request_body = CreateMeetingRequest,
    responses(
        (status = 201, description = "Meeting created", body = MeetingDetailResponse),
        (status = 400, description = "Invalid request body or fields", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is a guest or origin disallowed", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_meeting(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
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
    let req: CreateMeetingRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };
    if matches!(req.is_lobby_enabled, Some(None)) {
        return ApiError::invalid(vec![FieldError {
            field: "/isLobbyEnabled".to_owned(),
            code: "null_not_allowed".to_owned(),
            message: "isLobbyEnabled must be a boolean.".to_owned(),
        }])
        .into_response();
    }
    let input = CreateMeetingInput {
        kind: req.kind,
        title: req.title,
        participant_ids: req.participant_ids,
        is_lobby_enabled: req.is_lobby_enabled.flatten().unwrap_or(false),
    };
    match state.service().create_meeting(&caller, input).await {
        Ok(detail) => (StatusCode::CREATED, Json(state.detail_response(detail))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists the caller's meetings in their organization, newest first.
#[utoipa::path(
    get,
    path = "/v1/meetings",
    params(
        ("limit" = Option<String>, Query, description = "Page size (1..=100, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of meetings", body = MeetingPageResponse),
        (status = 400, description = "Invalid limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_meetings(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    uri: Uri,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let limit = query_param(&uri, "limit");
    let cursor = query_param(&uri, "cursor");
    match state
        .service()
        .list_meetings(&caller, limit.as_deref(), cursor.as_deref())
        .await
    {
        Ok(page) => (StatusCode::OK, Json(MeetingPageResponse::from(page))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Returns one meeting and its participants when the caller is a participant.
#[utoipa::path(
    get,
    path = "/v1/meetings/{id}",
    params(("id" = String, Path, description = "Meeting id")),
    responses(
        (status = 200, description = "Meeting detail", body = MeetingDetailResponse),
        (status = 400, description = "Malformed meeting id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Meeting not found", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_meeting(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path(raw_id): Path<String>,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    match state.service().get_meeting(&caller, id).await {
        Ok(detail) => (StatusCode::OK, Json(state.detail_response(detail))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Joins a meeting and mints a 60 s LiveKit join token.
#[utoipa::path(
    post,
    path = "/v1/meetings/{id}/join",
    params(("id" = String, Path, description = "Meeting id")),
    request_body = Option<JoinMeetingRequest>,
    responses(
        (status = 200, description = "Join token issued", body = JoinMeetingResponseSchema),
        (status = 400, description = "Malformed meeting id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Meeting not found", body = ErrorEnvelope),
        (status = 409, description = "Meeting ended, locked, or caller not admitted", body = ErrorEnvelope),
        (status = 502, description = "Media plane upstream error", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
        (status = 504, description = "Media plane timeout", body = ErrorEnvelope),
    )
)]
pub(crate) async fn join_meeting(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    if let Err(err) = parse_empty_or_unit(&headers, &bytes) {
        return err.into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    match state.service().join_meeting(&caller, id).await {
        Ok(res) => (
            StatusCode::OK,
            Json(JoinMeetingResponseSchema::new(
                res,
                state.recording_egress_enabled(),
            )),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

pub(super) fn parse_empty_or_unit(headers: &HeaderMap, bytes: &Bytes) -> Result<(), ApiError> {
    if !bytes.is_empty() {
        let value = parse_json_value(headers, bytes)?;
        deserialize_value::<JoinMeetingRequest>(value)?;
    }
    Ok(())
}

/// Updates lock and lobby settings on a meeting (host only).
#[utoipa::path(
    patch,
    path = "/v1/meetings/{id}",
    params(("id" = String, Path, description = "Meeting id")),
    request_body = PatchMeetingRequest,
    responses(
        (status = 200, description = "Updated meeting detail", body = MeetingDetailResponse),
        (status = 400, description = "Malformed meeting id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not the meeting host", body = ErrorEnvelope),
        (status = 404, description = "Meeting not found", body = ErrorEnvelope),
        (status = 409, description = "Meeting ended", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn update_meeting_settings(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let input = match parse_patch_meeting_request(value) {
        Ok(i) => i,
        Err(err) => return err.into_response(),
    };
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    match state.service().update_settings(&caller, id, input).await {
        Ok(detail) => (StatusCode::OK, Json(state.detail_response(detail))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Admits a participant from the lobby (host only).
#[utoipa::path(
    post,
    path = "/v1/meetings/{id}/participants/{userId}/admit",
    params(
        ("id" = String, Path, description = "Meeting id"),
        ("userId" = String, Path, description = "Participant user id"),
    ),
    request_body = Option<JoinMeetingRequest>,
    responses(
        (status = 200, description = "Participant admitted", body = MeetingDetailResponse),
        (status = 400, description = "Malformed id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not the meeting host", body = ErrorEnvelope),
        (status = 404, description = "Meeting or participant not found", body = ErrorEnvelope),
        (status = 409, description = "Meeting ended or target is the host", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn admit_participant(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path((raw_id, raw_user_id)): Path<(String, String)>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    if let Err(err) = parse_empty_or_unit(&headers, &bytes) {
        return err.into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let user_id = match parse_path_uuid("userId", &raw_user_id) {
        Ok(uid) => uid,
        Err(err) => return err.into_response(),
    };
    match state
        .service()
        .admit_participant(&caller, id, user_id)
        .await
    {
        Ok(detail) => (StatusCode::OK, Json(state.detail_response(detail))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Denies a waiting or pending participant (host only).
#[utoipa::path(
    post,
    path = "/v1/meetings/{id}/participants/{userId}/deny",
    params(
        ("id" = String, Path, description = "Meeting id"),
        ("userId" = String, Path, description = "Participant user id"),
    ),
    request_body = Option<JoinMeetingRequest>,
    responses(
        (status = 200, description = "Participant denied", body = MeetingDetailResponse),
        (status = 400, description = "Malformed id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not the meeting host", body = ErrorEnvelope),
        (status = 404, description = "Meeting or participant not found", body = ErrorEnvelope),
        (status = 409, description = "Meeting ended, target is host, or already admitted", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn deny_participant(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path((raw_id, raw_user_id)): Path<(String, String)>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    if let Err(err) = parse_empty_or_unit(&headers, &bytes) {
        return err.into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let user_id = match parse_path_uuid("userId", &raw_user_id) {
        Ok(uid) => uid,
        Err(err) => return err.into_response(),
    };
    match state.service().deny_participant(&caller, id, user_id).await {
        Ok(detail) => (StatusCode::OK, Json(state.detail_response(detail))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Kicks a participant out of the meeting (host only).
#[utoipa::path(
    post,
    path = "/v1/meetings/{id}/participants/{userId}/kick",
    params(
        ("id" = String, Path, description = "Meeting id"),
        ("userId" = String, Path, description = "Participant user id"),
    ),
    request_body = Option<JoinMeetingRequest>,
    responses(
        (status = 200, description = "Participant kicked", body = MeetingDetailResponse),
        (status = 400, description = "Malformed id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not the meeting host", body = ErrorEnvelope),
        (status = 404, description = "Meeting or participant not found", body = ErrorEnvelope),
        (status = 409, description = "Meeting ended or target is the host", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn kick_participant(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path((raw_id, raw_user_id)): Path<(String, String)>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    if let Err(err) = parse_empty_or_unit(&headers, &bytes) {
        return err.into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let user_id = match parse_path_uuid("userId", &raw_user_id) {
        Ok(uid) => uid,
        Err(err) => return err.into_response(),
    };
    match state.service().kick_participant(&caller, id, user_id).await {
        Ok(detail) => (StatusCode::OK, Json(state.detail_response(detail))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Mutes one participant's microphone tracks in a live meeting (host only).
#[utoipa::path(
    post,
    path = "/v1/meetings/{id}/participants/{userId}/mute",
    params(
        ("id" = String, Path, description = "Meeting id"),
        ("userId" = String, Path, description = "Participant user id"),
    ),
    request_body = Option<JoinMeetingRequest>,
    responses(
        (status = 204, description = "Participant muted"),
        (status = 400, description = "Malformed id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not the meeting host", body = ErrorEnvelope),
        (status = 404, description = "Meeting or participant not found", body = ErrorEnvelope),
        (status = 409, description = "Meeting ended or not live", body = ErrorEnvelope),
        (status = 502, description = "Media plane upstream error", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
        (status = 504, description = "Media plane timeout", body = ErrorEnvelope),
    )
)]
pub(crate) async fn mute_participant(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path((raw_id, raw_user_id)): Path<(String, String)>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    if let Err(err) = parse_empty_or_unit(&headers, &bytes) {
        return err.into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let user_id = match parse_path_uuid("userId", &raw_user_id) {
        Ok(uid) => uid,
        Err(err) => return err.into_response(),
    };
    match state.service().mute_participant(&caller, id, user_id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Mutes every non-host participant in a live meeting (host only).
#[utoipa::path(
    post,
    path = "/v1/meetings/{id}/mute-all",
    params(("id" = String, Path, description = "Meeting id")),
    request_body = Option<JoinMeetingRequest>,
    responses(
        (status = 204, description = "All non-host participants muted"),
        (status = 400, description = "Malformed id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not the meeting host", body = ErrorEnvelope),
        (status = 404, description = "Meeting not found", body = ErrorEnvelope),
        (status = 409, description = "Meeting ended or not live", body = ErrorEnvelope),
        (status = 502, description = "Media plane upstream error", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
        (status = 504, description = "Media plane timeout", body = ErrorEnvelope),
    )
)]
pub(crate) async fn mute_all(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    if let Err(err) = parse_empty_or_unit(&headers, &bytes) {
        return err.into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    match state.service().mute_all(&caller, id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Ends a meeting session (host only).
#[utoipa::path(
    post,
    path = "/v1/meetings/{id}/end",
    params(("id" = String, Path, description = "Meeting id")),
    request_body = Option<JoinMeetingRequest>,
    responses(
        (status = 200, description = "Meeting ended or reset to idle", body = MeetingDetailResponse),
        (status = 400, description = "Malformed id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not the meeting host", body = ErrorEnvelope),
        (status = 404, description = "Meeting not found", body = ErrorEnvelope),
        (status = 503, description = "Media plane not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn end_meeting(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    if let Err(err) = parse_empty_or_unit(&headers, &bytes) {
        return err.into_response();
    }
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    match state.service().end_meeting(&caller, id).await {
        Ok(detail) => (StatusCode::OK, Json(state.detail_response(detail))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
