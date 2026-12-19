//! Share links on one asset and the open route (W4-2b, PR C): `/v1/workspace/assets/{assetId}/
//! share-links*` and `/v1/workspace/share-links/open`.
//!
//! HTTP wiring only: the rules live in `achilles-workspace`. The raw token travels only in a JSON
//! body or in the create response, never in a URL, so no access log or prefetch sees it. Request
//! bodies are parsed with `read_json`, so an unknown field is a `400`.

use achilles_core::error::ApiError;
use achilles_workspace::WorkspaceError;
use achilles_workspace::share_links::{
    CreateShareLink, CreatedShareLink, LinkAudience, ShareLink, UpdateShareLink,
};
use achilles_workspace::spaces::parse_limit_up_to;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use super::sharing::parse_role;
use super::{AssetResponse, field_error, parse_uuid, query_value, read_json, workspace_caller};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        create_share_link,
        list_share_links,
        update_share_link,
        revoke_share_link,
        open_share_link,
    ),
    components(schemas(
        CreateShareLinkRequest,
        PatchShareLinkRequest,
        OpenShareLinkRequest,
        ShareLinkResponse,
        CreatedShareLinkResponse,
        ShareLinkPageResponse,
        OpenedShareLinkResponse,
        OpenedLinkResponse,
        AssetResponse,
    ))
)]
pub(super) struct ShareLinksDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/workspace/assets/{assetId}/share-links",
            get(list_share_links).post(create_share_link),
        )
        .route(
            "/v1/workspace/assets/{assetId}/share-links/{linkId}",
            patch(update_share_link).delete(revoke_share_link),
        )
        .route("/v1/workspace/share-links/open", post(open_share_link))
}

/// Request body to create a link. `audience` defaults to `members`.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateShareLinkRequest {
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub audience: Option<String>,
    /// An RFC 3339 instant, in the future and at most 365 days ahead.
    #[serde(default)]
    pub expires_at: Option<String>,
}

/// Request body to change a link. A field left out keeps its value; an explicit `null`
/// `expiresAt` takes the end date off the link.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchShareLinkRequest {
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub expires_at: Option<Option<String>>,
}

/// Request body to open a link: by its token, or by id for a caller who opened it before.
/// Exactly one of the two.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OpenShareLinkRequest {
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub link_id: Option<String>,
}

/// One link as the API shows it. The token is never here.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ShareLinkResponse {
    pub id: String,
    pub role: String,
    pub audience: String,
    pub expires_at: Option<String>,
    /// `live`, `expired`, `revoked` or `creator_inactive`.
    pub status: String,
    pub created_by: String,
    pub created_at: String,
}

impl From<ShareLink> for ShareLinkResponse {
    fn from(link: ShareLink) -> Self {
        Self {
            id: link.id.to_string(),
            role: link.role.as_str().to_owned(),
            audience: link.audience.as_str().to_owned(),
            expires_at: link.expires_at,
            status: link.status.as_str().to_owned(),
            created_by: link.created_by.to_string(),
            created_at: link.created_at,
        }
    }
}

/// The create response: the link, and the token and the path a client opens, shown once.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreatedShareLinkResponse {
    pub id: String,
    pub token: String,
    pub url: String,
    pub role: String,
    pub audience: String,
    pub expires_at: Option<String>,
    pub created_by: String,
    pub created_at: String,
}

impl From<CreatedShareLink> for CreatedShareLinkResponse {
    fn from(created: CreatedShareLink) -> Self {
        let link = ShareLinkResponse::from(created.link);
        Self {
            id: link.id,
            token: created.token,
            url: created.url,
            role: link.role,
            audience: link.audience,
            expires_at: link.expires_at,
            created_by: link.created_by,
            created_at: link.created_at,
        }
    }
}

/// A page of links, newest first.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ShareLinkPageResponse {
    pub data: Vec<ShareLinkResponse>,
    pub next_cursor: Option<String>,
}

/// The link an open answers with.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenedLinkResponse {
    pub id: String,
    pub role: String,
    pub expires_at: Option<String>,
}

/// The answer to an open: the asset as the caller sees it, and the link.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenedShareLinkResponse {
    pub asset: AssetResponse,
    pub link: OpenedLinkResponse,
}

/// The `audience` of a create: `members` by default, or `members_and_guests`.
fn parse_audience(raw: Option<&str>) -> Result<LinkAudience, WorkspaceError> {
    match raw {
        None | Some("members") => Ok(LinkAudience::Members),
        Some("members_and_guests") => Ok(LinkAudience::MembersAndGuests),
        Some(_) => Err(field_error(
            "/audience",
            "Audience must be members or members_and_guests.",
        )),
    }
}

/// The `limit` of a link list: 50 by default, at most 200.
fn parse_link_limit(uri: &Uri) -> Result<i64, WorkspaceError> {
    parse_limit_up_to(query_value(uri, "limit").as_deref(), 200)
}

/// Creates a share link on an asset the caller may share. The token is in this response only.
#[utoipa::path(
    post,
    path = "/v1/workspace/assets/{assetId}/share-links",
    params(("assetId" = String, Path, description = "Asset id")),
    request_body = CreateShareLinkRequest,
    responses(
        (status = 201, description = "Link created; the token is shown once", body = CreatedShareLinkResponse),
        (status = 400, description = "Invalid role, audience or expiresAt", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not share, the role is above the caller's own, or the caller is a guest", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "The asset already has 20 live links, or is in Trash", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_share_link(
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
    let request: CreateShareLinkRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let role = match parse_role(request.role.as_deref()) {
        Ok(role) => role,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let audience = match parse_audience(request.audience.as_deref()) {
        Ok(audience) => audience,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let input = CreateShareLink {
        role,
        audience,
        expires_at: request.expires_at,
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .create_share_link(&caller, asset_id, input)
        .await
    {
        Ok(created) => (
            StatusCode::CREATED,
            Json(CreatedShareLinkResponse::from(created)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists the links on one asset the caller may share, with their status and no token.
#[utoipa::path(
    get,
    path = "/v1/workspace/assets/{assetId}/share-links",
    params(
        ("assetId" = String, Path, description = "Asset id"),
        ("limit" = Option<String>, Query, description = "Page size (default 50, maximum 200)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of links", body = ShareLinkPageResponse),
        (status = 400, description = "Invalid asset id, limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may view the asset but not share it, or is a guest", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_share_links(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    uri: Uri,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let limit = match parse_link_limit(&uri) {
        Ok(limit) => limit,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let cursor = query_value(&uri, "cursor");
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .list_share_links(&caller, asset_id, limit, cursor.as_deref())
        .await
    {
        Ok(page) => (
            StatusCode::OK,
            Json(ShareLinkPageResponse {
                data: page.data.into_iter().map(ShareLinkResponse::from).collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Changes a link's role or expiry. `expiresAt: null` takes the end date off; a field left out
/// keeps its value. Lowering the role or moving the expiry earlier revokes the link's open tabs.
#[utoipa::path(
    patch,
    path = "/v1/workspace/assets/{assetId}/share-links/{linkId}",
    params(
        ("assetId" = String, Path, description = "Asset id"),
        ("linkId" = String, Path, description = "Link id"),
    ),
    request_body = PatchShareLinkRequest,
    responses(
        (status = 200, description = "Link changed", body = ShareLinkResponse),
        (status = 400, description = "Invalid id, role or expiresAt", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not share, the role is above the caller's own, or the caller is a guest", body = ErrorEnvelope),
        (status = 404, description = "Asset or link not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "The link is revoked, the cap is full, or the asset is in Trash", body = ErrorEnvelope),
    )
)]
pub(crate) async fn update_share_link(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_link_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let link_id = match parse_uuid("/linkId", &raw_link_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let request: PatchShareLinkRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let role = match request.role.as_deref() {
        None => None,
        Some(raw) => match parse_role(Some(raw)) {
            Ok(role) => Some(role),
            Err(err) => return ApiError::from(err).into_response(),
        },
    };
    let input = UpdateShareLink {
        role,
        expires_at: request.expires_at,
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .update_share_link(&caller, asset_id, link_id, input)
        .await
    {
        Ok(link) => (StatusCode::OK, Json(ShareLinkResponse::from(link))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Revokes a link: its token opens nothing from now on. A second revoke is also `204`.
#[utoipa::path(
    delete,
    path = "/v1/workspace/assets/{assetId}/share-links/{linkId}",
    params(
        ("assetId" = String, Path, description = "Asset id"),
        ("linkId" = String, Path, description = "Link id"),
    ),
    responses(
        (status = 204, description = "Link revoked"),
        (status = 400, description = "Invalid id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not share, or is a guest", body = ErrorEnvelope),
        (status = 404, description = "Asset or link not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "The asset is in Trash", body = ErrorEnvelope),
    )
)]
pub(crate) async fn revoke_share_link(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_link_id)): Path<(String, String)>,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let link_id = match parse_uuid("/linkId", &raw_link_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .revoke_share_link(&caller, asset_id, link_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Opens a link by its token, or by id for a caller who opened it before. The token is in the
/// body, never in the URL.
#[utoipa::path(
    post,
    path = "/v1/workspace/share-links/open",
    request_body = OpenShareLinkRequest,
    responses(
        (status = 200, description = "The asset as the caller sees it, and the link", body = OpenedShareLinkResponse),
        (status = 400, description = "Missing token and linkId, both given, or an invalid linkId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Not found, revoked or expired (share_link_revoked and share_link_expired name the last two)", body = ErrorEnvelope),
    )
)]
pub(crate) async fn open_share_link(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let request: OpenShareLinkRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let token = request.token.as_deref().filter(|raw| !raw.is_empty());
    let raw_link_id = request.link_id.as_deref().filter(|raw| !raw.is_empty());
    if token.is_some() && raw_link_id.is_some() {
        return ApiError::from(field_error(
            "/linkId",
            "Give exactly one of token or linkId, not both.",
        ))
        .into_response();
    }
    let caller = workspace_caller(&caller);
    let opened = match (token, raw_link_id) {
        (Some(token), None) => {
            state
                .workspace_service()
                .open_share_link(&caller, token)
                .await
        }
        (None, Some(raw)) => {
            let link_id = match parse_uuid("/linkId", raw) {
                Ok(id) => id,
                Err(err) => return err.into_response(),
            };
            state
                .workspace_service()
                .open_share_link_by_id(&caller, link_id)
                .await
        }
        (None, None) => {
            return ApiError::from(field_error("/token", "Give the share link token."))
                .into_response();
        }
        (Some(_), Some(_)) => unreachable!("both present was refused above"),
    };
    match opened {
        Ok(opened) => (
            StatusCode::OK,
            Json(OpenedShareLinkResponse {
                asset: AssetResponse::from(opened.asset),
                link: OpenedLinkResponse {
                    id: opened.link.link_id.to_string(),
                    role: opened.link.role.as_str().to_owned(),
                    expires_at: opened.link.expires_at,
                },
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

    #[test]
    fn audience_defaults_to_members_and_names_the_two_spellings() {
        assert_eq!(parse_audience(None).unwrap(), LinkAudience::Members);
        assert_eq!(
            parse_audience(Some("members_and_guests")).unwrap(),
            LinkAudience::MembersAndGuests
        );
        assert!(parse_audience(Some("everyone")).is_err());
    }
}
