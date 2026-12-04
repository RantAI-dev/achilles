//! The internal directory under `/v1/contacts/directory*`.

use achilles_contacts::ContactsError;
use achilles_contacts::PageRequest;
use achilles_contacts::directory::{DirectoryEntry, DirectoryService};
use achilles_core::error::ApiError;
use axum::extract::{Path, State};
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Serialize;
use sqlx::types::Uuid;

use super::profile::WorkingHours;
use super::{OrgCaller, OrgState};
use crate::auth::handlers::OrgRole;
use crate::middleware::ErrorEnvelope;

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(list_directory, get_directory_entry),
    components(schemas(DirectoryEntryResponse, DirectoryPage))
)]
pub(crate) struct DirectoryDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route("/v1/contacts/directory", get(list_directory))
        .route("/v1/contacts/directory/{userId}", get(get_directory_entry))
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DirectoryEntryResponse {
    pub id: String,
    pub display_name: String,
    pub email: String,
    pub role: OrgRole,
    pub manager_id: Option<String>,
    pub team_ids: Vec<String>,
    /// W2-7. `null` when unassigned, and always `null` for a guest caller.
    pub department_id: Option<String>,
    /// W2-7. `""` when unset, and always `""` for a guest caller.
    pub job_title: String,
    /// W2-7. An IANA name, `null` when unset, and always `null` for a guest caller.
    pub time_zone: Option<String>,
    /// W2-7. `null` when unset, and always `null` for a guest caller.
    pub working_hours: Option<WorkingHours>,
}

impl From<DirectoryEntry> for DirectoryEntryResponse {
    fn from(entry: DirectoryEntry) -> Self {
        Self {
            id: entry.id.to_string(),
            display_name: entry.display_name,
            email: entry.email,
            role: OrgRole::from(entry.role),
            manager_id: entry.manager_id.map(|id| id.to_string()),
            team_ids: entry
                .team_ids
                .into_iter()
                .map(|id| id.to_string())
                .collect(),
            department_id: entry.department_id.map(|id| id.to_string()),
            job_title: entry.job_title,
            time_zone: entry.time_zone,
            working_hours: entry.working_hours.map(WorkingHours::from),
        }
    }
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DirectoryPage {
    pub data: Vec<DirectoryEntryResponse>,
    pub next_cursor: Option<String>,
}

/// Lists active members of the caller's organization visible to the caller.
#[utoipa::path(
    get,
    path = "/v1/contacts/directory",
    params(
        ("limit" = Option<u32>, Query, description = "Maximum items per page (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of directory entries", body = DirectoryPage),
        (status = 400, description = "Invalid limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_directory(
    OrgCaller(caller): OrgCaller,
    State(state): State<OrgState>,
    uri: Uri,
) -> Response {
    let (limit, cursor) = super::admin::parse_list_query(&uri);
    let page = match PageRequest::parse(limit.as_deref(), cursor.as_deref()) {
        Ok(page) => page,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = DirectoryService::new(state.pool().clone());
    match service.list(&caller, page).await {
        Ok(page) => {
            let page = page.map(DirectoryEntryResponse::from);
            (
                StatusCode::OK,
                Json(DirectoryPage {
                    data: page.data,
                    next_cursor: page.next_cursor,
                }),
            )
                .into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Returns a single directory entry visible to the caller.
#[utoipa::path(
    get,
    path = "/v1/contacts/directory/{userId}",
    params(("userId" = String, Path, description = "Target user id")),
    responses(
        (status = 200, description = "Directory entry", body = DirectoryEntryResponse),
        (status = 400, description = "Invalid user id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Not visible or not an active member", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_directory_entry(
    OrgCaller(caller): OrgCaller,
    State(state): State<OrgState>,
    Path(raw_user_id): Path<String>,
) -> Response {
    let target_user_id = match raw_user_id.parse::<Uuid>() {
        Ok(id) => id,
        Err(_) => {
            return ApiError::from(ContactsError::field(
                "userId",
                "invalid",
                "Use a valid user id.",
            ))
            .into_response();
        }
    };
    let service = DirectoryService::new(state.pool().clone());
    match service.get(&caller, target_user_id).await {
        Ok(entry) => (StatusCode::OK, Json(DirectoryEntryResponse::from(entry))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
