//! HTTP handlers and wire DTOs for `/v1/meetings/{id}/recordings*`.

use achilles_blobs::ContentDisposition;
use achilles_core::error::{ApiError, FieldError};
use achilles_meetings::{
    ActiveRecording, MeetingRecording, Page, RecordingEndReason as DomainEndReason,
    RecordingStatus as DomainStatus,
};
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use serde::Serialize;

use super::handlers::parse_empty_or_unit;
use super::recording_consent::{
    PutRecordingConsentRequest, RecordingConsentDecision, RecordingConsentResponse,
    StartRecordingRequest, parse_start_request, put_recording_consent,
};
use super::types::JoinMeetingRequest;
use super::{MeetingsCaller, MeetingsState, media_unavailable_error, unavailable_error};
use crate::blobs::handlers::DownloadTarget;
use crate::chat::{parse_path_uuid, query_param};
use crate::middleware::ErrorEnvelope;

/// Lifecycle status of a meeting recording.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RecordingStatus {
    Starting,
    Recording,
    Stopping,
    Processing,
    Ready,
    Failed,
}

impl From<DomainStatus> for RecordingStatus {
    fn from(status: DomainStatus) -> Self {
        match status {
            DomainStatus::Starting => Self::Starting,
            DomainStatus::Recording => Self::Recording,
            DomainStatus::Stopping => Self::Stopping,
            // A client sees one wait between the end of a recording and its file.
            DomainStatus::Composing | DomainStatus::Processing => Self::Processing,
            DomainStatus::Ready => Self::Ready,
            DomainStatus::Failed => Self::Failed,
        }
    }
}

/// Active lifecycle status for [`ActiveRecordingResponse`].
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ActiveRecordingStatus {
    Starting,
    Recording,
    Stopping,
}

impl From<DomainStatus> for ActiveRecordingStatus {
    fn from(status: DomainStatus) -> Self {
        match status {
            DomainStatus::Recording => Self::Recording,
            DomainStatus::Stopping => Self::Stopping,
            // Active-recording SQL filter only yields starting|recording|stopping.
            DomainStatus::Starting
            | DomainStatus::Composing
            | DomainStatus::Processing
            | DomainStatus::Ready
            | DomainStatus::Failed => Self::Starting,
        }
    }
}

/// Reason a meeting recording stopped or failed.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RecordingEndReason {
    HostStopped,
    MeetingEnded,
    MaxDuration,
    MaxSize,
    EgressInterrupted,
    EgressLost,
    StartTimeout,
    StartFailed,
    ProcessingFailed,
}

impl From<DomainEndReason> for RecordingEndReason {
    fn from(reason: DomainEndReason) -> Self {
        match reason {
            DomainEndReason::HostStopped => Self::HostStopped,
            DomainEndReason::MeetingEnded => Self::MeetingEnded,
            DomainEndReason::MaxDuration => Self::MaxDuration,
            DomainEndReason::MaxSize => Self::MaxSize,
            DomainEndReason::EgressInterrupted => Self::EgressInterrupted,
            DomainEndReason::EgressLost => Self::EgressLost,
            DomainEndReason::StartTimeout => Self::StartTimeout,
            DomainEndReason::StartFailed => Self::StartFailed,
            DomainEndReason::ProcessingFailed => Self::ProcessingFailed,
        }
    }
}

/// Active recording summary embedded on meeting and join responses.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActiveRecordingResponse {
    pub id: String,
    pub session_number: i32,
    #[schema(inline)]
    pub status: ActiveRecordingStatus,
    #[schema(required = true)]
    pub started_by: Option<String>,
    pub started_at: String,
    pub updated_at: String,
    /// Whether a page offers to take an answer back during the recording. `false` for every recording on this server; an
    /// earlier version can have sent `true`.
    pub is_consent_enforced: bool,
    /// A person is in this recording only after they chose Stay, so a page may leave the devices of somebody in the
    /// meeting on while the recording notice is open. With `false`, or without the value, a page turns them off until Stay.
    /// Whoever joins is asked before a device is on, with either value.
    pub is_opt_in: bool,
}

impl From<ActiveRecording> for ActiveRecordingResponse {
    fn from(r: ActiveRecording) -> Self {
        Self {
            id: r.id.to_string(),
            session_number: r.session_number,
            status: ActiveRecordingStatus::from(r.status),
            started_by: r.started_by.map(|id| id.to_string()),
            started_at: r.started_at,
            updated_at: r.updated_at,
            is_consent_enforced: r.is_consent_enforced,
            is_opt_in: r.is_opt_in,
        }
    }
}

/// Recording summary returned by recording lifecycle and library endpoints.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MeetingRecordingResponse {
    pub id: String,
    pub meeting_id: String,
    pub session_number: i32,
    pub status: RecordingStatus,
    #[schema(required = true)]
    pub started_by: Option<String>,
    pub started_at: String,
    #[schema(required = true)]
    pub ended_at: Option<String>,
    #[schema(required = true)]
    pub end_reason: Option<RecordingEndReason>,
    #[schema(required = true)]
    pub duration_seconds: Option<i32>,
    #[schema(required = true)]
    pub size_bytes: Option<i64>,
    pub content_type: String,
    /// Whether the host may delete the recording now.
    pub is_deletable: bool,
    /// Whether making the file failed once, so it takes longer than usual.
    pub is_delayed: bool,
    /// When the file is expected, if that is known.
    #[schema(required = true)]
    pub expected_ready_at: Option<String>,
    /// Whether the recorder had to leave somebody out of the file.
    pub has_missing_people: bool,
    /// Whether the recorder had to leave somebody's picture out of the file.
    pub has_missing_pictures: bool,
    pub created_at: String,
    pub updated_at: String,
}

impl From<MeetingRecording> for MeetingRecordingResponse {
    fn from(r: MeetingRecording) -> Self {
        Self {
            id: r.id.to_string(),
            meeting_id: r.meeting_id.to_string(),
            session_number: r.session_number,
            status: RecordingStatus::from(r.status),
            started_by: r.started_by.map(|id| id.to_string()),
            started_at: r.started_at,
            ended_at: r.ended_at,
            end_reason: r.end_reason.map(RecordingEndReason::from),
            duration_seconds: r.duration_seconds,
            size_bytes: r.size_bytes,
            content_type: r.content_type,
            is_deletable: r.is_deletable,
            is_delayed: r.is_delayed,
            expected_ready_at: r.expected_ready_at,
            has_missing_people: r.has_missing_people,
            has_missing_pictures: r.has_missing_pictures,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

/// Keyset-paginated list of recordings for a meeting.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MeetingRecordingPageResponse {
    pub data: Vec<MeetingRecordingResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

impl From<Page<MeetingRecording>> for MeetingRecordingPageResponse {
    fn from(page: Page<MeetingRecording>) -> Self {
        Self {
            data: page
                .data
                .into_iter()
                .map(MeetingRecordingResponse::from)
                .collect(),
            next_cursor: page.next_cursor,
        }
    }
}

/// Response body for `GET /v1/meetings/{id}/recordings/{recordingId}/download`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadRecordingResponse {
    pub recording: MeetingRecordingResponse,
    pub download: DownloadTarget,
}

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        start_recording,
        stop_recording,
        list_recordings,
        download_recording,
        delete_recording,
        super::recording_consent::put_recording_consent,
    ),
    components(schemas(
        RecordingStatus,
        RecordingEndReason,
        ActiveRecordingResponse,
        MeetingRecordingResponse,
        MeetingRecordingPageResponse,
        DownloadRecordingResponse,
        StartRecordingRequest,
        PutRecordingConsentRequest,
        RecordingConsentDecision,
        RecordingConsentResponse,
    ))
)]
pub(super) struct RecordingsDoc;

pub(super) fn router() -> Router<MeetingsState> {
    Router::new()
        .route(
            "/v1/meetings/{id}/recordings",
            post(start_recording).get(list_recordings),
        )
        .route(
            "/v1/meetings/{id}/recordings/{recordingId}/stop",
            post(stop_recording),
        )
        .route(
            "/v1/meetings/{id}/recordings/{recordingId}/download",
            get(download_recording),
        )
        .route(
            "/v1/meetings/{id}/recordings/{recordingId}",
            delete(delete_recording),
        )
        .route(
            "/v1/meetings/{id}/recordings/{recordingId}/consent",
            put(put_recording_consent),
        )
}

fn parse_disposition(uri: &Uri) -> Result<ContentDisposition, ApiError> {
    match query_param(uri, "disposition").as_deref() {
        None | Some("inline") => Ok(ContentDisposition::Inline),
        Some("attachment") => Ok(ContentDisposition::Attachment),
        Some(_) => Err(ApiError::invalid(vec![FieldError {
            field: "disposition".to_owned(),
            code: "invalid_enum".to_owned(),
            message: "Disposition must be \"inline\" or \"attachment\".".to_owned(),
        }])),
    }
}

/// Starts recording a live meeting (host only).
#[utoipa::path(
    post,
    path = "/v1/meetings/{id}/recordings",
    params(("id" = String, Path, description = "Meeting id")),
    request_body = Option<StartRecordingRequest>,
    responses(
        (status = 201, description = "Recording started", body = MeetingRecordingResponse),
        (status = 400, description = "Malformed meeting id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not the meeting host or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Meeting not found", body = ErrorEnvelope),
        (status = 409, description = "Call conflict, meeting ended, not live, already active, or quota reached", body = ErrorEnvelope),
        (status = 502, description = "LiveKit Egress failed", body = ErrorEnvelope),
        (
            status = 503,
            description = "Recording unavailable, earlier recordings still being prepared, or server busy",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
        (status = 504, description = "LiveKit Egress timed out", body = ErrorEnvelope),
    )
)]
pub(crate) async fn start_recording(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    if state.recording_blobs().is_none() {
        return unavailable_error("object storage is not configured").into_response();
    }
    if !state.can_start_recordings() {
        return unavailable_error("recording is not enabled").into_response();
    }
    let body = match parse_start_request(&headers, &bytes) {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    let meeting_id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    match state
        .recording_service()
        .start_from_connection(&caller, meeting_id, body.connection_id.as_deref())
        .await
    {
        Ok(recording) => (
            StatusCode::CREATED,
            Json(MeetingRecordingResponse::from(recording)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Stops an active recording on a meeting (host only; idempotent while `stopping`).
#[utoipa::path(
    post,
    path = "/v1/meetings/{id}/recordings/{recordingId}/stop",
    params(
        ("id" = String, Path, description = "Meeting id"),
        ("recordingId" = String, Path, description = "Recording id"),
    ),
    request_body = Option<JoinMeetingRequest>,
    responses(
        (status = 200, description = "Recording stopping", body = MeetingRecordingResponse),
        (status = 400, description = "Malformed id or invalid body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not the meeting host or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Meeting or recording not found", body = ErrorEnvelope),
        (status = 409, description = "Call conflict or recording not active", body = ErrorEnvelope),
        (status = 502, description = "LiveKit Egress failed", body = ErrorEnvelope),
        (
            status = 503,
            description = "Media plane not configured",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
        (status = 504, description = "LiveKit Egress timed out", body = ErrorEnvelope),
    )
)]
pub(crate) async fn stop_recording(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path((raw_id, raw_rec_id)): Path<(String, String)>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    if let Err(err) = parse_empty_or_unit(&headers, &bytes) {
        return err.into_response();
    }
    let meeting_id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let recording_id = match parse_path_uuid("recordingId", &raw_rec_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    match state
        .recording_service()
        .stop(&caller, meeting_id, recording_id)
        .await
    {
        Ok(recording) => (
            StatusCode::OK,
            Json(MeetingRecordingResponse::from(recording)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists recordings of `id` visible to the caller, newest first.
#[utoipa::path(
    get,
    path = "/v1/meetings/{id}/recordings",
    params(
        ("id" = String, Path, description = "Meeting id"),
        ("limit" = Option<String>, Query, description = "Page size (1..=100, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of recordings", body = MeetingRecordingPageResponse),
        (status = 400, description = "Malformed id, limit, or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Meeting not found", body = ErrorEnvelope),
        (status = 409, description = "Call meetings have no recordings", body = ErrorEnvelope),
        (
            status = 503,
            description = "Media plane not configured",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn list_recordings(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path(raw_id): Path<String>,
    uri: Uri,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let meeting_id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let limit = query_param(&uri, "limit");
    let cursor = query_param(&uri, "cursor");
    match state
        .recording_service()
        .list(&caller, meeting_id, limit, cursor)
        .await
    {
        Ok(page) => (
            StatusCode::OK,
            Json(MeetingRecordingPageResponse::from(page)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Issues a presigned download URL for a `ready` recording visible to the caller.
#[utoipa::path(
    get,
    path = "/v1/meetings/{id}/recordings/{recordingId}/download",
    params(
        ("id" = String, Path, description = "Meeting id"),
        ("recordingId" = String, Path, description = "Recording id"),
        ("disposition" = Option<String>, Query, description = "Content disposition: inline (default) or attachment"),
    ),
    responses(
        (
            status = 200,
            description = "Presigned download URL",
            body = DownloadRecordingResponse,
            headers(("Cache-Control" = String, description = "no-store"))
        ),
        (status = 400, description = "Malformed id or invalid disposition", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Meeting, recording, or blob not found", body = ErrorEnvelope),
        (status = 409, description = "Call conflict or recording not ready", body = ErrorEnvelope),
        (
            status = 503,
            description = "Media plane or object storage not configured",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn download_recording(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path((raw_id, raw_rec_id)): Path<(String, String)>,
    uri: Uri,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let Some(blobs) = state.recording_blobs() else {
        return unavailable_error("object storage is not configured").into_response();
    };
    let meeting_id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let recording_id = match parse_path_uuid("recordingId", &raw_rec_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let disposition = match parse_disposition(&uri) {
        Ok(d) => d,
        Err(err) => return err.into_response(),
    };

    let (recording, blob_id) = match state
        .recording_service()
        .find_for_download(&caller, meeting_id, recording_id)
        .await
    {
        Ok(found) => found,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let blob_caller = achilles_blobs::Caller {
        org_id: caller.org_id,
        user_id: caller.user_id,
        is_guest: caller.is_guest(),
        request_id: caller.request_id,
    };
    match blobs
        .download_with_disposition(&blob_caller, caller.org_id, blob_id, disposition)
        .await
    {
        Ok(downloaded) => (
            StatusCode::OK,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(DownloadRecordingResponse {
                recording: MeetingRecordingResponse::from(recording),
                download: DownloadTarget {
                    method: "GET",
                    url: downloaded.download.url,
                    expires_at: downloaded.download.expires_at,
                },
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Deletes a `ready` or `failed` recording of a meeting (host only).
#[utoipa::path(
    delete,
    path = "/v1/meetings/{id}/recordings/{recordingId}",
    params(
        ("id" = String, Path, description = "Meeting id"),
        ("recordingId" = String, Path, description = "Recording id"),
    ),
    responses(
        (status = 204, description = "Recording deleted"),
        (status = 400, description = "Malformed id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not the meeting host or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Meeting or recording not found", body = ErrorEnvelope),
        (status = 409, description = "Call conflict or recording cannot be deleted in its current status", body = ErrorEnvelope),
        (
            status = 503,
            description = "Media plane not configured",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn delete_recording(
    State(state): State<MeetingsState>,
    MeetingsCaller(caller): MeetingsCaller,
    Path((raw_id, raw_rec_id)): Path<(String, String)>,
) -> Response {
    if !state.has_media() {
        return media_unavailable_error().into_response();
    }
    let meeting_id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let recording_id = match parse_path_uuid("recordingId", &raw_rec_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    match state
        .recording_service()
        .delete(&caller, meeting_id, recording_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
