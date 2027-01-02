//! Assets under `/v1/workspace/assets*`: My Drive and Space files, lists and stars.

use achilles_core::asset_kind::AssetKind;
use achilles_core::error::ApiError;
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::lists::query::{AssetListQuery, AssetSort, AssetSortKey, View};
use achilles_workspace::spaces::parse_limit;
use achilles_workspace::storage::retry_after_prune;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::Deserialize;
use uuid::Uuid;

use super::{
    AssetAccessResponse, AssetOwnerResponse, AssetPageResponse, AssetResponse, AssetSpaceResponse,
    FileSummaryResponse, field_error, parse_uuid, query_value, read_json, read_json_exact,
    workspace_caller,
};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_assets,
        create_asset,
        get_asset,
        rename_asset,
        duplicate_asset,
        move_asset,
        star_asset,
        unstar_asset,
        trash_asset,
        restore_asset,
        update_asset_ai_exclusion,
        purge_asset,
        empty_trash,
    ),
    components(schemas(
        EmptyTrashResponse,
        CreateAssetRequest,
        PatchAssetRequest,
        UpdateAiExclusionRequest,
        DuplicateAssetRequest,
        MoveAssetRequest,
        AssetResponse,
        AssetPageResponse,
        AssetOwnerResponse,
        AssetSpaceResponse,
        AssetAccessResponse,
        FileSummaryResponse,
    ))
)]
pub(super) struct AssetsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/workspace/assets",
            axum::routing::get(list_assets).post(create_asset),
        )
        .route(
            "/v1/workspace/assets/{assetId}",
            axum::routing::get(get_asset)
                .patch(rename_asset)
                .delete(purge_asset),
        )
        .route(
            "/v1/workspace/trash/empty",
            axum::routing::post(empty_trash),
        )
        .route(
            "/v1/workspace/assets/{assetId}/duplicate",
            axum::routing::post(duplicate_asset),
        )
        .route(
            "/v1/workspace/assets/{assetId}/move",
            axum::routing::post(move_asset),
        )
        .route(
            "/v1/workspace/assets/{assetId}/star",
            axum::routing::put(star_asset).delete(unstar_asset),
        )
        .route(
            "/v1/workspace/assets/{assetId}/trash",
            axum::routing::post(trash_asset),
        )
        .route(
            "/v1/workspace/assets/{assetId}/restore",
            axum::routing::post(restore_asset),
        )
        .route(
            "/v1/workspace/assets/{assetId}/ai-exclusion",
            axum::routing::patch(update_asset_ai_exclusion),
        )
}

/// Request body to create an asset. No `spaceId` means the caller's My Drive.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateAssetRequest {
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub space_id: Option<String>,
}

/// Request body to rename an asset.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchAssetRequest {
    #[serde(default)]
    pub title: Option<String>,
}

/// Request body to duplicate an asset. No title copies as `Copy of <title>`.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DuplicateAssetRequest {
    #[serde(default)]
    pub title: Option<String>,
}

/// Request body to set one asset's per-file AI exclusion. The flag is required and
/// must be a boolean: a missing, null, or non-boolean value is `400 invalid_request`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UpdateAiExclusionRequest {
    pub ai_excluded: bool,
}

/// Request body to move an asset: a Space id, or explicit `null` for My Drive.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MoveAssetRequest {
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = true)]
    pub space_id: Option<Option<String>>,
}

fn parse_sort(raw: Option<&str>) -> Result<AssetSort, WorkspaceError> {
    match raw {
        None => Ok(AssetSort::default()),
        Some(text) => {
            let (descending, key) = match text.strip_prefix('-') {
                Some(rest) => (true, rest),
                None => (false, text),
            };
            let key = match key {
                "updatedAt" => AssetSortKey::UpdatedAt,
                "title" => AssetSortKey::Title,
                "owner" => AssetSortKey::Owner,
                "kind" => AssetSortKey::Kind,
                "space" => AssetSortKey::Space,
                _ => {
                    return Err(field_error(
                        "/sort",
                        "Sort must be updatedAt, title, owner, kind or space, each with an optional - prefix.",
                    ));
                }
            };
            Ok(AssetSort { key, descending })
        }
    }
}

fn parse_list_query(uri: &Uri) -> Result<(AssetListQuery, Option<String>), WorkspaceError> {
    let view = match query_value(uri, "view").as_deref() {
        Some("my_drive") => View::MyDrive,
        Some("shared_with_me") => View::SharedWithMe,
        Some("starred") => View::Starred,
        Some("space") => View::Space,
        Some("trash") => View::Trash,
        _ => {
            return Err(field_error(
                "/view",
                "View must be my_drive, shared_with_me, starred, space or trash.",
            ));
        }
    };
    let space_id = match query_value(uri, "spaceId").as_deref() {
        None => None,
        Some(raw) => {
            Some(Uuid::parse_str(raw).map_err(|_| field_error("/spaceId", "Use a valid UUID."))?)
        }
    };
    let q = match query_value(uri, "q") {
        Some(text) if text.is_empty() => None,
        Some(text) if text.chars().count() > 200 => {
            return Err(field_error(
                "/q",
                "Search text must be at most 200 characters.",
            ));
        }
        // PostgreSQL text cannot hold a NUL character, so an ILIKE with one fails as a 500.
        Some(text) if text.chars().any(char::is_control) => {
            return Err(field_error(
                "/q",
                "Search text cannot contain a control character.",
            ));
        }
        other => other,
    };
    let kinds = match query_value(uri, "kind").as_deref() {
        None | Some("") => Vec::new(),
        Some(raw) => raw
            .split(',')
            .map(|part| {
                AssetKind::parse(part.trim()).ok_or_else(|| {
                    field_error(
                        "/kind",
                        "Kind must be file, doc, sheet, slide, form or base.",
                    )
                })
            })
            .collect::<Result<Vec<_>, _>>()?,
    };
    let owner_id = match query_value(uri, "ownerId").as_deref() {
        None => None,
        Some(raw) => {
            Some(Uuid::parse_str(raw).map_err(|_| field_error("/ownerId", "Use a valid UUID."))?)
        }
    };
    let sort = parse_sort(query_value(uri, "sort").as_deref())?;
    let limit = parse_limit(query_value(uri, "limit").as_deref())?;
    let cursor = query_value(uri, "cursor");
    Ok((
        AssetListQuery {
            view,
            space_id,
            q,
            kinds,
            owner_id,
            sort,
            limit,
        },
        cursor,
    ))
}

/// Lists the caller's assets in one view, keyset paged.
#[utoipa::path(
    get,
    path = "/v1/workspace/assets",
    params(
        ("view" = String, Query, description = "my_drive, shared_with_me, starred, space or trash (newest trashedAt first)"),
        ("spaceId" = Option<String>, Query, description = "Space filter; required for the space view"),
        ("q" = Option<String>, Query, description = "Case-insensitive title contains search"),
        ("kind" = Option<String>, Query, description = "Comma-separated asset kinds"),
        ("ownerId" = Option<String>, Query, description = "Owner filter"),
        ("sort" = Option<String>, Query, description = "updatedAt (default -updatedAt), title, owner, kind or space, with an optional - prefix"),
        ("limit" = Option<String>, Query, description = "Page size (default 50, maximum 100)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of assets", body = AssetPageResponse),
        (status = 400, description = "Invalid view, filters, sort, limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "The named Space is not viewable", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_assets(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let (query, cursor) = match parse_list_query(&uri) {
        Ok(parsed) => parsed,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .list_assets(&caller, &query, cursor.as_deref())
        .await
    {
        Ok(page) => (
            StatusCode::OK,
            Json(AssetPageResponse {
                data: page.data.into_iter().map(AssetResponse::from).collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Creates an empty asset in the caller's My Drive or in a Space they can edit.
#[utoipa::path(
    post,
    path = "/v1/workspace/assets",
    request_body = CreateAssetRequest,
    responses(
        (status = 201, description = "Asset created", body = AssetResponse),
        (
            status = 400,
            description = "Invalid kind (a file kind, or a kind closed here), title or spaceId",
            body = ErrorEnvelope
        ),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not create in that Space", body = ErrorEnvelope),
        (status = 404, description = "Space not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "The create was refused", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_asset(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let request: CreateAssetRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let kind = match request.kind.as_deref().and_then(AssetKind::parse) {
        Some(kind) => kind,
        None => {
            return ApiError::from(field_error(
                "/kind",
                "Kind must be file, doc, sheet, slide, form or base.",
            ))
            .into_response();
        }
    };
    let space_id = match request.space_id.as_deref() {
        None => None,
        Some(raw) => match parse_uuid("/spaceId", raw) {
            Ok(id) => Some(id),
            Err(err) => return err.into_response(),
        },
    };
    let caller = workspace_caller(&caller);
    let input = CreateAssetInput {
        kind,
        title: request.title.unwrap_or_default(),
        space_id,
    };
    let service = state.workspace_service();
    let created = retry_after_prune(
        state.pool(),
        caller.org_id,
        "workspace.asset.create",
        || service.create_asset(&caller, input.clone()),
    )
    .await;
    match created {
        Ok(asset) => (StatusCode::CREATED, Json(AssetResponse::from(asset))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Returns one asset the caller can view, trashed or not.
#[utoipa::path(
    get,
    path = "/v1/workspace/assets/{assetId}",
    params(("assetId" = String, Path, description = "Asset id")),
    responses(
        (status = 200, description = "Asset details", body = AssetResponse),
        (status = 400, description = "Invalid asset id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_asset(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state.workspace_service().get_asset(&caller, asset_id).await {
        Ok(asset) => (StatusCode::OK, Json(AssetResponse::from(asset))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Renames one live asset the caller can edit.
#[utoipa::path(
    patch,
    path = "/v1/workspace/assets/{assetId}",
    params(("assetId" = String, Path, description = "Asset id")),
    request_body = PatchAssetRequest,
    responses(
        (status = 200, description = "Asset renamed", body = AssetResponse),
        (status = 400, description = "Invalid asset id or title", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit this asset", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Asset is trashed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn rename_asset(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let request: PatchAssetRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .rename_asset(&caller, asset_id, request.title.unwrap_or_default())
        .await
    {
        Ok(asset) => (StatusCode::OK, Json(AssetResponse::from(asset))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Duplicates one live asset the caller can view.
#[utoipa::path(
    post,
    path = "/v1/workspace/assets/{assetId}/duplicate",
    params(("assetId" = String, Path, description = "Asset id")),
    request_body = DuplicateAssetRequest,
    responses(
        (status = 201, description = "Asset duplicated", body = AssetResponse),
        (status = 400, description = "Invalid asset id or title", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "A guest may not copy another person's asset into My Drive", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
        (
            status = 409,
            description = "Asset is trashed, its kind cannot be copied yet, or its kind is closed here",
            body = ErrorEnvelope
        ),
    )
)]
pub(crate) async fn duplicate_asset(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let request: DuplicateAssetRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    let service = state.workspace_service();
    let title = request.title;
    let duplicated = retry_after_prune(
        state.pool(),
        caller.org_id,
        "workspace.asset.duplicate",
        || service.duplicate_asset(&caller, asset_id, title.clone()),
    )
    .await;
    match duplicated {
        Ok(asset) => (StatusCode::CREATED, Json(AssetResponse::from(asset))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Moves one live asset to a Space the caller can edit, or back to the caller's My Drive.
#[utoipa::path(
    post,
    path = "/v1/workspace/assets/{assetId}/move",
    params(("assetId" = String, Path, description = "Asset id")),
    request_body = MoveAssetRequest,
    responses(
        (status = 200, description = "Asset moved", body = AssetResponse),
        (status = 400, description = "Invalid asset id or spaceId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not move this asset there", body = ErrorEnvelope),
        (status = 404, description = "Asset or Space not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Asset is trashed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn move_asset(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let request: MoveAssetRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let space_id = match request.space_id {
        None => {
            return ApiError::from(field_error(
                "/spaceId",
                "spaceId is required; use null for My Drive.",
            ))
            .into_response();
        }
        Some(None) => None,
        Some(Some(raw)) => match parse_uuid("/spaceId", &raw) {
            Ok(id) => Some(id),
            Err(err) => return err.into_response(),
        },
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .move_asset(&caller, asset_id, space_id)
        .await
    {
        Ok(asset) => (StatusCode::OK, Json(AssetResponse::from(asset))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Stars one live asset the caller can view.
#[utoipa::path(
    put,
    path = "/v1/workspace/assets/{assetId}/star",
    params(("assetId" = String, Path, description = "Asset id")),
    responses(
        (status = 204, description = "Asset starred"),
        (status = 400, description = "Invalid asset id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Asset is trashed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn star_asset(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .star_asset(&caller, asset_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Removes the caller's star on one asset, trashed or not.
#[utoipa::path(
    delete,
    path = "/v1/workspace/assets/{assetId}/star",
    params(("assetId" = String, Path, description = "Asset id")),
    responses(
        (status = 204, description = "Star removed"),
        (status = 400, description = "Invalid asset id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Asset not starred by the caller", body = ErrorEnvelope),
    )
)]
pub(crate) async fn unstar_asset(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .unstar_asset(&caller, asset_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Moves one live asset to Trash, setting `trashedAt` and `purgeAt` thirty days out.
#[utoipa::path(
    post,
    path = "/v1/workspace/assets/{assetId}/trash",
    params(("assetId" = String, Path, description = "Asset id")),
    responses(
        (status = 200, description = "Asset moved to Trash", body = AssetResponse),
        (status = 400, description = "Invalid asset id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not trash this asset", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Asset is already trashed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn trash_asset(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .trash_asset(&caller, asset_id)
        .await
    {
        Ok(asset) => (StatusCode::OK, Json(AssetResponse::from(asset))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Restores one trashed asset, clearing `trashedAt` and `purgeAt`.
#[utoipa::path(
    post,
    path = "/v1/workspace/assets/{assetId}/restore",
    params(("assetId" = String, Path, description = "Asset id")),
    responses(
        (status = 200, description = "Asset restored", body = AssetResponse),
        (status = 400, description = "Invalid asset id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not restore this asset", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
        (
            status = 409,
            description = "Asset is not in Trash, or its kind is closed here",
            body = ErrorEnvelope
        ),
    )
)]
pub(crate) async fn restore_asset(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .restore_asset(&caller, asset_id)
        .await
    {
        Ok(asset) => (StatusCode::OK, Json(AssetResponse::from(asset))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Sets one live asset's per-file AI exclusion. Org owners and admins who can
/// already view the asset only; a caller who cannot view it reads `404`.
#[utoipa::path(
    patch,
    path = "/v1/workspace/assets/{assetId}/ai-exclusion",
    params(("assetId" = String, Path, description = "Asset id")),
    request_body = UpdateAiExclusionRequest,
    responses(
        (status = 200, description = "Asset AI exclusion updated", body = AssetResponse),
        (status = 400, description = "Invalid asset id or aiExcluded", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller is not an org owner or admin", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Asset is trashed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn update_asset_ai_exclusion(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let request: UpdateAiExclusionRequest = match read_json_exact(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let ai_excluded = request.ai_excluded;
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .set_asset_ai_exclusion(&caller, asset_id, ai_excluded)
        .await
    {
        Ok(asset) => (StatusCode::OK, Json(AssetResponse::from(asset))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// What one Empty Trash call purged.
#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EmptyTrashResponse {
    pub purged_count: u64,
    pub skipped_held_count: u64,
    pub skipped_refused_count: u64,
    pub failed_count: u64,
    pub has_more: bool,
    pub next_cursor: Option<String>,
}

/// Permanently deletes one trashed asset the caller may purge.
#[utoipa::path(
    delete,
    path = "/v1/workspace/assets/{assetId}",
    params(("assetId" = String, Path, description = "Asset id")),
    responses(
        (status = 204, description = "Asset permanently deleted"),
        (status = 400, description = "Invalid asset id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not purge this asset", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Asset is not in Trash, or is under a legal hold", body = ErrorEnvelope),
    )
)]
pub(crate) async fn purge_asset(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .purge_asset(&caller, asset_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Permanently deletes the caller's trashed assets, at most 500 per call.
#[utoipa::path(
    post,
    path = "/v1/workspace/trash/empty",
    params(
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous Empty Trash response, to continue after the rows it already examined"),
    ),
    responses(
        (status = 200, description = "Trash emptied", body = EmptyTrashResponse),
        (status = 400, description = "Invalid cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(crate) async fn empty_trash(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let caller = workspace_caller(&caller);
    let cursor = query_value(&uri, "cursor");
    match state
        .workspace_service()
        .empty_trash(&caller, 500, cursor.as_deref())
        .await
    {
        Ok(outcome) => (
            StatusCode::OK,
            Json(EmptyTrashResponse {
                purged_count: u64::try_from(outcome.purged_count).unwrap_or(u64::MAX),
                skipped_held_count: u64::try_from(outcome.skipped_held_count).unwrap_or(u64::MAX),
                skipped_refused_count: u64::try_from(outcome.skipped_refused_count)
                    .unwrap_or(u64::MAX),
                failed_count: u64::try_from(outcome.failed_count).unwrap_or(u64::MAX),
                has_more: outcome.has_more,
                next_cursor: outcome.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    /// The field names of the errors a list query fails with, empty when it parses.
    fn error_fields(uri: &str) -> Vec<String> {
        let uri: Uri = uri.parse().unwrap();
        match parse_list_query(&uri) {
            Err(WorkspaceError::Invalid(errors)) => errors.into_iter().map(|e| e.field).collect(),
            _ => Vec::new(),
        }
    }

    #[test]
    fn refuses_a_control_character_in_the_search_text_on_q() {
        assert_eq!(
            error_fields("/?view=my_drive&q=budget%00notes"),
            vec!["/q".to_owned()]
        );
        assert_eq!(
            error_fields("/?view=my_drive&q=budget%0Anotes"),
            vec!["/q".to_owned()]
        );
    }

    #[test]
    fn accepts_plain_search_text() {
        assert!(error_fields("/?view=my_drive&q=Handbook").is_empty());
    }

    async fn ai_exclusion_body(
        body: &str,
    ) -> Result<UpdateAiExclusionRequest, achilles_core::error::ApiError> {
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("application/json"),
        );
        read_json_exact(&headers, Body::from(body.to_owned())).await
    }

    #[tokio::test]
    async fn ai_exclusion_body_refuses_non_object_missing_null_and_duplicate() {
        for body in [
            "[true]",
            "{}",
            "{\"aiExcluded\":null}",
            "{\"aiExcluded\":\"yes\"}",
            "{\"aiExcluded\":true,\"extra\":1}",
            "{\"aiExcluded\":true,\"aiExcluded\":false}",
        ] {
            let result = ai_exclusion_body(body).await;
            assert!(
                result.is_err(),
                "expected refusal for {body}, got {result:?}"
            );
            let err = result.unwrap_err();
            assert_eq!(err.code().as_str(), "invalid_request", "{body}");
        }
        let ok = ai_exclusion_body("{\"aiExcluded\":true}").await.unwrap();
        assert!(ok.ai_excluded);
    }
}
