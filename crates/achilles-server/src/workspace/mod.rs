//! Workspace Spaces, My Drive assets and settings under `/v1/workspace/*`.
//!
//! HTTP wiring only: every rule lives in `achilles-workspace`, and handlers map
//! `WorkspaceError` through `ApiError::from`. Request fields stay strings here and are
//! parsed into the domain enums so a bad value answers with a field pointer.

mod assets;
mod downloads;
mod file_versions;
mod files;
mod images;
mod multipart_uploads;
mod settings;
mod share_links;
mod sharing;
mod spaces;
mod storage;
mod version_history;

pub(crate) use downloads::FileDownloadResponse;
pub(crate) use version_history::parse_version_ids;

use achilles_contacts::Caller;
use achilles_core::error::ApiError;
use achilles_workspace::WorkspaceCaller;
use achilles_workspace::assets::view::{
    AssetAccess, AssetSpace, AssetView, CurrentVersionView, FileSummaryView, SpaceScope,
};
use achilles_workspace::spaces::{Space, SpaceAccess, SpaceMember};
use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Uri};
use serde::Serialize;
use serde::de::DeserializeOwned;
use uuid::Uuid;

use crate::body_limit::MAX_BODY_BYTES;
use crate::org::OrgState;
use crate::web_guard::percent_decode_lossy;

/// All workspace routes, still carrying `OrgState`; `router.rs` supplies the state and layers.
pub(crate) fn router() -> Router<OrgState> {
    Router::new()
        .merge(settings::router())
        .merge(storage::router())
        .merge(spaces::router())
        .merge(assets::router())
        .merge(sharing::router())
        .merge(share_links::router())
        .merge(files::router())
        .merge(multipart_uploads::router())
        .merge(file_versions::router())
        .merge(version_history::router())
        .merge(downloads::router())
        .merge(images::router())
        .layer(axum::extract::DefaultBodyLimit::max(MAX_BODY_BYTES))
}

/// The OpenAPI paths and schemas of every workspace area, merged into the server's document.
pub(crate) fn openapi() -> utoipa::openapi::OpenApi {
    use utoipa::OpenApi as _;
    let mut doc = settings::SettingsDoc::openapi();
    doc.merge(storage::StorageDoc::openapi());
    doc.merge(spaces::SpacesDoc::openapi());
    doc.merge(assets::AssetsDoc::openapi());
    doc.merge(sharing::SharingDoc::openapi());
    doc.merge(share_links::ShareLinksDoc::openapi());
    doc.merge(files::FilesDoc::openapi());
    doc.merge(multipart_uploads::MultipartUploadsDoc::openapi());
    doc.merge(file_versions::FileVersionsDoc::openapi());
    doc.merge(version_history::VersionHistoryDoc::openapi());
    doc.merge(downloads::DownloadsDoc::openapi());
    doc.merge(images::ImagesDoc::openapi());
    doc
}

/// The workspace caller behind an org caller: the same session, in workspace terms.
pub(crate) fn workspace_caller(caller: &Caller) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: caller.user_id,
        org_id: caller.org_id,
        role: caller.role,
        request_id: caller.request_id.clone(),
    }
}

/// A `400 invalid_request` with one field pointer, for request values parsed here.
pub(super) fn field_error(field: &str, message: &str) -> achilles_workspace::WorkspaceError {
    achilles_workspace::WorkspaceError::field(field, "invalid", message)
}

/// Parses one UUID request value, naming its field when it is not a UUID.
pub(crate) fn parse_uuid(field: &str, raw: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw).map_err(|_| ApiError::from(field_error(field, "Use a valid UUID.")))
}

/// Reads and parses one JSON request body under the server's body limit. Role and
/// visibility checks that outrank a malformed body live in the service, after this parse.
pub(super) async fn read_json<T: DeserializeOwned>(
    headers: &HeaderMap,
    body: Body,
) -> Result<T, ApiError> {
    let bytes = axum::body::to_bytes(body, MAX_BODY_BYTES)
        .await
        .map_err(|_| ApiError::new(achilles_core::error_codes::ErrorCode::PayloadTooLarge))?;
    let value = crate::chat::parse_json_value(headers, &bytes)?;
    crate::chat::deserialize_value(value)
}

/// Like [`read_json`], but deserializes the body bytes straight into `T` instead of through a
/// JSON value, so a duplicated field is refused like the demo door's strict object read
/// instead of silently keeping the last spelling.
pub(crate) async fn read_json_exact<T: DeserializeOwned>(
    headers: &HeaderMap,
    body: Body,
) -> Result<T, ApiError> {
    read_json_exact_within(headers, body, MAX_BODY_BYTES).await
}

/// [`read_json_exact`] for a route with a body limit of its own.
pub(crate) async fn read_json_exact_within<T: DeserializeOwned>(
    headers: &HeaderMap,
    body: Body,
    limit: usize,
) -> Result<T, ApiError> {
    let bytes = axum::body::to_bytes(body, limit)
        .await
        .map_err(|_| ApiError::new(achilles_core::error_codes::ErrorCode::PayloadTooLarge))?;
    // The content-type gate and the JSON syntax check, exactly as `read_json` answers them;
    // a struct would otherwise read a JSON array as its field sequence, so the top-level
    // value must be an object, like the demo door's strict object read.
    let value = crate::chat::parse_json_value(headers, &bytes)?;
    if !value.is_object() {
        return Err(
            ApiError::new(achilles_core::error_codes::ErrorCode::InvalidRequest)
                .with_message("The request body is not valid."),
        );
    }
    serde_json::from_slice::<T>(&bytes).map_err(|_| {
        ApiError::new(achilles_core::error_codes::ErrorCode::InvalidRequest)
            .with_message("The request body is not valid.")
    })
}

/// One percent-decoded query value by name, without requiring the `query` extractor.
pub(crate) fn query_value(uri: &Uri, name: &str) -> Option<String> {
    let query = uri.query()?;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_key, raw_val) = pair.split_once('=').unwrap_or((pair, ""));
        if percent_decode_lossy(raw_key) == name {
            return Some(percent_decode_lossy(raw_val));
        }
    }
    None
}

/// The caller's standing on one Space, as the API shows it.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SpaceAccessResponse {
    pub role: String,
    pub can_manage: bool,
    pub can_create_assets: bool,
}

impl From<SpaceAccess> for SpaceAccessResponse {
    fn from(access: SpaceAccess) -> Self {
        Self {
            role: access.role.as_str().to_owned(),
            can_manage: access.can_manage,
            can_create_assets: access.can_create_assets,
        }
    }
}

/// One Space as the API returns it.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SpaceResponse {
    pub id: String,
    pub name: String,
    pub description: String,
    pub visibility: String,
    pub default_access: String,
    pub team_id: Option<String>,
    pub is_team_default: bool,
    pub icon: String,
    pub created_at: String,
    pub updated_at: String,
    pub access: SpaceAccessResponse,
}

impl From<Space> for SpaceResponse {
    fn from(space: Space) -> Self {
        Self {
            id: space.id.to_string(),
            name: space.name,
            description: space.description,
            visibility: space.visibility.as_str().to_owned(),
            default_access: space.default_access.as_str().to_owned(),
            team_id: space.team_id.map(|id| id.to_string()),
            is_team_default: space.is_team_default,
            icon: space.icon.as_str().to_owned(),
            created_at: space.created_at,
            updated_at: space.updated_at,
            access: SpaceAccessResponse::from(space.access),
        }
    }
}

/// A page of Spaces.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SpacePageResponse {
    pub data: Vec<SpaceResponse>,
    pub next_cursor: Option<String>,
}

/// One explicit Space member as the API returns one.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SpaceMemberResponse {
    pub user_id: String,
    pub display_name: String,
    pub role: String,
}

impl From<SpaceMember> for SpaceMemberResponse {
    fn from(member: SpaceMember) -> Self {
        Self {
            user_id: member.user_id.to_string(),
            display_name: member.display_name,
            role: member.role.as_str().to_owned(),
        }
    }
}

/// A page of Space members.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SpaceMemberPageResponse {
    pub data: Vec<SpaceMemberResponse>,
    pub next_cursor: Option<String>,
}

/// The owner of one asset, as the API shows it.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssetOwnerResponse {
    pub id: String,
    pub display_name: String,
}

/// The Space one asset sits in, when the caller may view it.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssetSpaceResponse {
    pub id: String,
    pub name: String,
}

impl From<AssetSpace> for AssetSpaceResponse {
    fn from(space: AssetSpace) -> Self {
        Self {
            id: space.id.to_string(),
            name: space.name,
        }
    }
}

/// The caller's access to one asset, as the API shows it.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssetAccessResponse {
    pub role: String,
    pub can_rename: bool,
    pub can_move: bool,
    pub can_share: bool,
    pub can_duplicate: bool,
}

impl From<AssetAccess> for AssetAccessResponse {
    fn from(access: AssetAccess) -> Self {
        Self {
            role: access.role.as_str().to_owned(),
            can_rename: access.can_rename,
            can_move: access.can_move,
            can_share: access.can_share,
            can_duplicate: access.can_duplicate,
        }
    }
}

/// The current file version of a Drive file, carried on attach, thumbnail and duplicate
/// answers (and single-asset reads). `hasThumbnail` lives here, not on the asset.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CurrentVersionResponse {
    pub id: String,
    pub version_number: i32,
    pub size_bytes: i64,
    pub content_type: String,
    pub filename: String,
    pub has_thumbnail: bool,
}

impl From<CurrentVersionView> for CurrentVersionResponse {
    fn from(version: CurrentVersionView) -> Self {
        Self {
            id: version.id.to_string(),
            version_number: version.version_number,
            size_bytes: version.size_bytes,
            content_type: version.content_type,
            filename: version.filename,
            has_thumbnail: version.has_thumbnail,
        }
    }
}

/// The file facts on an asset row (list rows and single reads): the current version's
/// id, its size and content type, and whether a thumbnail exists. `null` for every
/// non-file asset. The id is always present when the summary is present: a summary only
/// exists for a file with a current version, so the schema requires it.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileSummaryResponse {
    pub current_version_id: String,
    pub size_bytes: i64,
    pub content_type: String,
    pub has_thumbnail: bool,
}

impl From<FileSummaryView> for FileSummaryResponse {
    fn from(summary: FileSummaryView) -> Self {
        Self {
            current_version_id: summary.current_version_id.to_string(),
            size_bytes: summary.size_bytes,
            content_type: summary.content_type,
            has_thumbnail: summary.has_thumbnail,
        }
    }
}

/// Where an asset sits for this caller: in My Drive, in a Space the caller can view
/// (`space` populated), or in a Space the caller cannot view (`space` stays `null`).
#[derive(Debug, Serialize, Clone, Copy, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SpaceScopeResponse {
    MyDrive,
    VisibleSpace,
    HiddenSpace,
}

impl From<SpaceScope> for SpaceScopeResponse {
    fn from(scope: SpaceScope) -> Self {
        match scope {
            SpaceScope::MyDrive => Self::MyDrive,
            SpaceScope::VisibleSpace => Self::VisibleSpace,
            SpaceScope::HiddenSpace => Self::HiddenSpace,
        }
    }
}

/// One asset as the API returns it.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssetResponse {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub owner: AssetOwnerResponse,
    pub space: Option<AssetSpaceResponse>,
    pub is_starred: bool,
    pub created_at: String,
    pub updated_at: String,
    pub trashed_at: Option<String>,
    pub purge_at: Option<String>,
    pub access: AssetAccessResponse,
    /// The file's current version on single-asset answers (attach, thumbnail, duplicate and
    /// get); always `null` in list rows, for files too, and for non-file assets.
    pub current_version: Option<CurrentVersionResponse>,
    /// The file summary for a file asset with a current version; `null` for every other
    /// kind. Present on list rows too, unlike `currentVersion`.
    pub file_summary: Option<FileSummaryResponse>,
    /// Whether AI governance excludes this file per-file.
    pub ai_excluded: bool,
    /// `my_drive`, `visible_space` (then `space` is populated) or `hidden_space`
    /// (the asset sits in a Space the caller cannot view; `space` stays `null`).
    pub space_scope: SpaceScopeResponse,
}

impl From<AssetView> for AssetResponse {
    fn from(asset: AssetView) -> Self {
        Self {
            id: asset.id.to_string(),
            kind: asset.kind.as_str().to_owned(),
            title: asset.title,
            owner: AssetOwnerResponse {
                id: asset.owner_id.to_string(),
                display_name: asset.owner_display_name,
            },
            space: asset.space.map(AssetSpaceResponse::from),
            is_starred: asset.is_starred,
            created_at: asset.created_at,
            updated_at: asset.updated_at,
            trashed_at: asset.trashed_at,
            purge_at: asset.purge_at,
            access: AssetAccessResponse::from(asset.access),
            current_version: asset.current_version.map(CurrentVersionResponse::from),
            file_summary: asset.file_summary.map(FileSummaryResponse::from),
            ai_excluded: asset.ai_excluded,
            space_scope: SpaceScopeResponse::from(asset.space_scope),
        }
    }
}

/// A page of assets.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssetPageResponse {
    pub data: Vec<AssetResponse>,
    pub next_cursor: Option<String>,
}
