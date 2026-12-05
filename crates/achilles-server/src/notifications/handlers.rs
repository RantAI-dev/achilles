//! HTTP handlers for `/v1/notifications*` and `/v1/notification-settings`.

use achilles_core::error::{ApiError, FieldError};
use achilles_notify::{ListParams, ParsedInstant};
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde_json::Value;

use super::types::{
    NotificationPageResponse, NotificationResponse, NotificationSettingsResponse,
    NotificationTargetResponse, ReadAllNotificationsRequest, UnreadCountResponse,
    UpdateNotificationSettingsRequest,
};
use super::{NotificationsState, NotifyCaller};
use crate::chat::{deserialize_value, parse_json_value, parse_path_uuid, query_param};
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_notifications,
        unread_count,
        mark_one_read,
        mark_all_read,
        get_settings,
        put_settings,
    ),
    components(schemas(
        NotificationTargetResponse,
        NotificationResponse,
        NotificationPageResponse,
        UnreadCountResponse,
        ReadAllNotificationsRequest,
        NotificationSettingsResponse,
        UpdateNotificationSettingsRequest,
    ))
)]
pub(super) struct NotificationsDoc;

pub(super) fn router() -> Router<NotificationsState> {
    Router::new()
        .route("/v1/notifications", get(list_notifications))
        .route("/v1/notifications/unread-count", get(unread_count))
        .route("/v1/notifications/read-all", post(mark_all_read))
        .route("/v1/notifications/{id}/read", post(mark_one_read))
        .route(
            "/v1/notification-settings",
            get(get_settings).put(put_settings),
        )
}

/// Lists the caller's notifications, newest first.
#[utoipa::path(
    get,
    path = "/v1/notifications",
    params(
        ("limit" = Option<String>, Query, description = "Page size (1..=100, default 30)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
        ("unreadOnly" = Option<String>, Query, description = "When true, return only unread notifications"),
    ),
    responses(
        (status = 200, description = "Page of notifications", body = NotificationPageResponse),
        (status = 400, description = "Invalid limit, cursor, or unreadOnly", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_notifications(
    State(state): State<NotificationsState>,
    NotifyCaller(caller): NotifyCaller,
    uri: Uri,
) -> Response {
    let params = ListParams {
        limit: query_param(&uri, "limit"),
        cursor: query_param(&uri, "cursor"),
        unread_only: query_param(&uri, "unreadOnly"),
    };
    match state.service().list(&caller, &params).await {
        Ok(page) => (StatusCode::OK, Json(NotificationPageResponse::from(page))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Returns the caller's unread notification count. The count follows visibility.
#[utoipa::path(
    get,
    path = "/v1/notifications/unread-count",
    responses(
        (status = 200, description = "Unread notification count", body = UnreadCountResponse),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(crate) async fn unread_count(
    State(state): State<NotificationsState>,
    NotifyCaller(caller): NotifyCaller,
) -> Response {
    match state.service().unread_count(&caller).await {
        Ok(unread_count) => {
            (StatusCode::OK, Json(UnreadCountResponse { unread_count })).into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Marks one notification read (idempotent).
#[utoipa::path(
    post,
    path = "/v1/notifications/{id}/read",
    params(("id" = String, Path, description = "Notification id")),
    responses(
        (status = 204, description = "Notification marked read"),
        (status = 400, description = "Malformed notification id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Notification not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn mark_one_read(
    State(state): State<NotificationsState>,
    NotifyCaller(caller): NotifyCaller,
    Path(raw_id): Path<String>,
) -> Response {
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    match state.service().mark_read(&caller, id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Marks all unread notifications up to `upToOccurredAt` (or all when `null`) as read.
#[utoipa::path(
    post,
    path = "/v1/notifications/read-all",
    request_body = ReadAllNotificationsRequest,
    responses(
        (status = 200, description = "Remaining unread count", body = UnreadCountResponse),
        (status = 400, description = "Invalid body or upToOccurredAt", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin disallowed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn mark_all_read(
    State(state): State<NotificationsState>,
    NotifyCaller(caller): NotifyCaller,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let up_to = match parse_read_all_body(&value) {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    match state
        .service()
        .mark_all_read(&caller, up_to.up_to_occurred_at.as_deref())
        .await
    {
        Ok(unread_count) => {
            (StatusCode::OK, Json(UnreadCountResponse { unread_count })).into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Returns the caller's Do Not Disturb settings.
#[utoipa::path(
    get,
    path = "/v1/notification-settings",
    responses(
        (status = 200, description = "Current DND settings", body = NotificationSettingsResponse),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_settings(
    State(state): State<NotificationsState>,
    NotifyCaller(caller): NotifyCaller,
) -> Response {
    match state.service().get_settings(&caller).await {
        Ok(settings) => (
            StatusCode::OK,
            Json(NotificationSettingsResponse::from(settings)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Updates the caller's Do Not Disturb settings.
#[utoipa::path(
    put,
    path = "/v1/notification-settings",
    request_body = UpdateNotificationSettingsRequest,
    responses(
        (status = 200, description = "Updated DND settings", body = NotificationSettingsResponse),
        (status = 400, description = "Invalid body or dndEndsAt", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin disallowed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn put_settings(
    State(state): State<NotificationsState>,
    NotifyCaller(caller): NotifyCaller,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let (is_dnd_enabled, dnd_ends_at) = match parse_settings_body(&value) {
        Ok(body) => (body.is_dnd_enabled, body.dnd_ends_at),
        Err(err) => return err.into_response(),
    };
    match state
        .service()
        .put_settings(&caller, is_dnd_enabled, dnd_ends_at.as_deref())
        .await
    {
        Ok(settings) => (
            StatusCode::OK,
            Json(NotificationSettingsResponse::from(settings)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

fn collect_unknown_fields(
    obj: &serde_json::Map<String, Value>,
    allowed: &[&str],
    errors: &mut Vec<FieldError>,
) {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            errors.push(FieldError {
                field: format!("/{key}"),
                code: "unknown_field".to_owned(),
                message: "Unknown request field.".to_owned(),
            });
        }
    }
}

/// Raw checks name each field so every error points at it; only after they pass does the body
/// deserialize into the typed request struct, whose fields the handlers then read.
fn parse_read_all_body(value: &Value) -> Result<ReadAllNotificationsRequest, ApiError> {
    let Some(obj) = value.as_object() else {
        return Err(ApiError::invalid(vec![FieldError {
            field: "/upToOccurredAt".to_owned(),
            code: "invalid".to_owned(),
            message: "Request body must be a JSON object.".to_owned(),
        }]));
    };

    let mut errors = Vec::new();
    collect_unknown_fields(obj, &["upToOccurredAt"], &mut errors);

    match obj.get("upToOccurredAt") {
        None => {
            errors.push(FieldError {
                field: "/upToOccurredAt".to_owned(),
                code: "required".to_owned(),
                message: "Provide upToOccurredAt as an RFC 3339 instant or null.".to_owned(),
            });
        }
        Some(Value::Null | Value::String(_)) => {}
        Some(_) => {
            errors.push(FieldError {
                field: "/upToOccurredAt".to_owned(),
                code: "invalid".to_owned(),
                message: "Provide upToOccurredAt as an RFC 3339 instant or null.".to_owned(),
            });
        }
    }

    if errors.is_empty() {
        let body: ReadAllNotificationsRequest = deserialize_value(value.clone())?;
        if let Some(raw) = body.up_to_occurred_at.as_deref()
            && ParsedInstant::parse_rfc3339(raw).is_err()
        {
            errors.push(FieldError {
                field: "/upToOccurredAt".to_owned(),
                code: "invalid".to_owned(),
                message: "Use a valid RFC 3339 instant or null.".to_owned(),
            });
        }
        if errors.is_empty() {
            Ok(body)
        } else {
            Err(ApiError::invalid(errors))
        }
    } else {
        Err(ApiError::invalid(errors))
    }
}

/// Raw checks name each field so every error points at it; only after they pass does the body
/// deserialize into the typed request struct, whose fields the handlers then read.
fn parse_settings_body(value: &Value) -> Result<UpdateNotificationSettingsRequest, ApiError> {
    let Some(obj) = value.as_object() else {
        return Err(ApiError::invalid(vec![FieldError {
            field: "/isDndEnabled".to_owned(),
            code: "invalid".to_owned(),
            message: "Request body must be a JSON object.".to_owned(),
        }]));
    };

    let mut errors = Vec::new();
    collect_unknown_fields(obj, &["isDndEnabled", "dndEndsAt"], &mut errors);

    match obj.get("isDndEnabled") {
        Some(Value::Bool(_)) => {}
        None => {
            errors.push(FieldError {
                field: "/isDndEnabled".to_owned(),
                code: "required".to_owned(),
                message: "Provide isDndEnabled as a boolean.".to_owned(),
            });
        }
        Some(_) => {
            errors.push(FieldError {
                field: "/isDndEnabled".to_owned(),
                code: "invalid".to_owned(),
                message: "isDndEnabled must be a boolean.".to_owned(),
            });
        }
    }

    match obj.get("dndEndsAt") {
        Some(Value::Null | Value::String(_)) => {}
        None => {
            errors.push(FieldError {
                field: "/dndEndsAt".to_owned(),
                code: "required".to_owned(),
                message: "Provide dndEndsAt as an RFC 3339 instant or null.".to_owned(),
            });
        }
        Some(_) => {
            errors.push(FieldError {
                field: "/dndEndsAt".to_owned(),
                code: "invalid".to_owned(),
                message: "Provide dndEndsAt as an RFC 3339 instant or null.".to_owned(),
            });
        }
    }

    if errors.is_empty() {
        deserialize_value(value.clone())
    } else {
        Err(ApiError::invalid(errors))
    }
}
