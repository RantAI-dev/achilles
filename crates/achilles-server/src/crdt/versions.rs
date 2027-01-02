//! The version history routes (`/v1/crdt/{assetId}/versions`): list, name the live state and name a
//! kept version. Restoring one is in `restore` and reading its content in `version_state`. Only an
//! editor may use them, the list included; every write and every content read is judged again on its
//! own transaction by [`Guard`].

use achilles_collab::transport::BoxFuture;
use achilles_core::asset_kind::AssetKind;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use achilles_crdt::{
    SnapshotKind, Version, VersionChange, VersionCursor, VersionDenied, VersionError, VersionGuard,
    VersionScope,
};
use achilles_workspace::assets::grants::AssetRole;
use achilles_workspace::lists::cursor::{self, CURSOR_VERSION, PageCursor};
use achilles_workspace::spaces::parse_limit;
use achilles_workspace::{WorkspaceCaller, WorkspaceError, WorkspaceService};
use axum::Json;
use axum::body::Body;
use axum::extract::{Extension, Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use sqlx::PgConnection;
use tracing::Instrument;
use uuid::Uuid;

use crate::auth::Session;
use crate::crdt::CrdtState;
use crate::crdt::handlers::{
    RETRY_AFTER_SECONDS, parse_asset_id, require_document_access, try_merge_permit,
};
use crate::middleware::ErrorEnvelope;
use crate::workspace::parse_version_ids;
use crate::workspace::{query_value, read_json_exact};

/// The longest version name, in characters. `ck_crdt_snapshots_name` holds the same bound.
const MAX_NAME_CHARS: usize = 120;

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum DocumentVersionKind {
    Named,
    Checkpoint,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DocumentVersionAuthor {
    id: String,
    display_name: String,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DocumentVersion {
    id: String,
    kind: DocumentVersionKind,
    #[schema(required = true)]
    name: Option<String>,
    #[schema(required = true)]
    named_by: Option<DocumentVersionAuthor>,
    created_at: String,
    is_current: bool,
}

impl From<Version> for DocumentVersion {
    fn from(version: Version) -> Self {
        Self {
            id: version.id.to_string(),
            // The store never answers with a working snapshot.
            kind: match version.kind {
                SnapshotKind::Named => DocumentVersionKind::Named,
                _ => DocumentVersionKind::Checkpoint,
            },
            name: version.name,
            named_by: version.named_by.map(|by| DocumentVersionAuthor {
                id: by.id.to_string(),
                display_name: by.display_name,
            }),
            created_at: version.created_at,
            is_current: version.is_current,
        }
    }
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DocumentVersionList {
    data: Vec<DocumentVersion>,
    #[schema(required = true)]
    next_cursor: Option<String>,
    generation: i64,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct NameVersionRequest {
    /// 1 to 120 characters after trimming, without control characters.
    #[serde(default)]
    #[schema(value_type = String, required = true)]
    name: serde_json::Value,
}

pub(super) fn field_error(field: &str, message: &str) -> ApiError {
    ApiError::invalid(vec![FieldError {
        field: field.to_owned(),
        code: "invalid".to_owned(),
        message: message.to_owned(),
    }])
}

/// Takes any JSON value, so one of another type is an error that names the field too.
fn valid_name(raw: &serde_json::Value) -> Result<String, ApiError> {
    let name = raw.as_str().unwrap_or_default().trim();
    let length = name.chars().count();
    if length == 0 || length > MAX_NAME_CHARS || name.chars().any(char::is_control) {
        return Err(field_error(
            "/name",
            "Name must be between 1 and 120 characters.",
        ));
    }
    Ok(name.to_owned())
}

fn parse_cursor(raw: &str) -> Result<VersionCursor, ApiError> {
    let page: PageCursor<String> = cursor::decode(raw).map_err(ApiError::from)?;
    // The key is cast to timestamptz in SQL, where other text would answer 500.
    if !cursor::is_rfc3339(&page.k) {
        return Err(field_error("/cursor", "Cursor is invalid."));
    }
    Ok(VersionCursor {
        created_at: page.k,
        id: page.id,
    })
}

fn encode_cursor(next: VersionCursor) -> Result<String, ApiError> {
    cursor::encode(&PageCursor {
        v: CURSOR_VERSION,
        k: next.created_at,
        id: next.id,
    })
    .map_err(ApiError::from)
}

/// The page the query asks for. Both fields are judged, so one answer names every bad one.
fn parse_page(uri: &Uri) -> Result<(i64, Option<VersionCursor>), ApiError> {
    let limit = parse_limit(query_value(uri, "limit").as_deref()).map_err(ApiError::from);
    let after = query_value(uri, "cursor")
        .map(|raw| parse_cursor(&raw))
        .transpose();
    match (limit, after) {
        (Ok(limit), Ok(after)) => Ok((limit, after)),
        (limit, after) => {
            let errors = [limit.err(), after.err()].into_iter().flatten();
            Err(ApiError::invalid(
                errors.flat_map(|err| err.field_errors().to_vec()).collect(),
            ))
        }
    }
}

/// The access rule of every version route: the document routes' 404, then editors only.
/// Answers the asset's kind, so a caller can judge the kind before it reads the body.
pub(super) async fn require_editor(
    state: &CrdtState,
    session: &Session,
    asset_id: Uuid,
) -> Result<AssetKind, ApiError> {
    let info = require_document_access(state, &session.ctx, asset_id).await?;
    if info.role != AssetRole::Editor {
        return Err(ApiError::new(ErrorCode::PermissionDenied));
    }
    Ok(info.kind)
}

/// Judges one call on the store's transaction, and audits it when it writes.
pub(super) struct Guard {
    workspace: WorkspaceService,
    caller: WorkspaceCaller,
    asset_id: Uuid,
}

fn denied(err: WorkspaceError) -> VersionDenied {
    match err {
        WorkspaceError::NotFound => VersionDenied::NotFound,
        WorkspaceError::PermissionDenied => VersionDenied::Forbidden,
        other => VersionDenied::Failed(Box::new(other)),
    }
}

impl VersionGuard for Guard {
    fn check<'a>(&'a self, conn: &'a mut PgConnection) -> BoxFuture<'a, Result<(), VersionDenied>> {
        Box::pin(async move {
            self.workspace
                .check_version_write_on(conn, &self.caller, self.asset_id)
                .await
                .map_err(denied)
        })
    }

    fn record<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        change: &'a VersionChange,
    ) -> BoxFuture<'a, Result<(), VersionDenied>> {
        Box::pin(async move {
            match change {
                VersionChange::Named { version_id, name } => self
                    .workspace
                    .record_version_named_on(conn, &self.caller, self.asset_id, *version_id, name)
                    .await
                    .map_err(denied),
                VersionChange::Restored {
                    version_id,
                    previous_version_id,
                    generation,
                } => self
                    .workspace
                    .record_version_restored_on(
                        conn,
                        &self.caller,
                        self.asset_id,
                        *version_id,
                        *previous_version_id,
                        *generation,
                    )
                    .await
                    .map_err(denied),
                // A change this server cannot audit must not commit.
                _ => Err(VersionDenied::Failed("unknown version change".into())),
            }
        })
    }
}

pub(super) fn scope_and_guard(
    state: &CrdtState,
    session: &Session,
    request_id: Option<Extension<RequestId>>,
    asset_id: Uuid,
) -> (VersionScope, Guard) {
    let scope = VersionScope {
        org_id: session.ctx.org_id,
        asset_id,
        actor_id: session.ctx.user_id,
    };
    let request_id = request_id.map(|Extension(id)| id);
    let guard = Guard {
        workspace: state.workspace.clone(),
        caller: WorkspaceCaller::from_session(&session.ctx, request_id),
        asset_id,
    };
    (scope, guard)
}

pub(super) fn failure(err: VersionError) -> ApiError {
    match err {
        VersionError::NotFound | VersionError::Denied(VersionDenied::NotFound) => {
            ApiError::new(ErrorCode::NotFound)
        }
        VersionError::Denied(VersionDenied::Forbidden) => {
            ApiError::new(ErrorCode::PermissionDenied)
        }
        VersionError::StaleGeneration => ApiError::new(ErrorCode::Conflict),
        VersionError::Contended => {
            ApiError::new(ErrorCode::Unavailable).with_retry_after(RETRY_AFTER_SECONDS)
        }
        VersionError::Denied(VersionDenied::Failed(cause)) => {
            ApiError::new(ErrorCode::Internal).with_cause(cause)
        }
        other => ApiError::new(ErrorCode::Internal).with_cause(other),
    }
}

/// Lists the kept versions of one document, newest first.
#[utoipa::path(
    get,
    path = "/v1/crdt/{assetId}/versions",
    params(
        ("assetId" = String, Path, description = "Asset ID (UUID)"),
        ("limit" = Option<String>, Query, description = "Page size (default 50, maximum 100)"),
        ("cursor" = Option<String>, Query, description = "The nextCursor of the page before"),
    ),
    responses(
        (status = 200, description = "One page of versions", body = DocumentVersionList),
        (status = 400, description = "Invalid assetId, limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit the document", body = ErrorEnvelope),
        (
            status = 404,
            description = "No view access, or the asset is missing, foreign, trashed, or of a kind with no handler",
            body = ErrorEnvelope
        ),
    )
)]
pub(crate) async fn list_document_versions(
    State(state): State<CrdtState>,
    session: Session,
    Path(raw_asset_id): Path<String>,
    uri: Uri,
) -> Response {
    let listed = async {
        let asset_id = parse_asset_id(&raw_asset_id)?;
        require_editor(&state, &session, asset_id).await?;
        let (limit, after) = parse_page(&uri)?;
        let page = state
            .store
            .list_versions(session.ctx.org_id, asset_id, after.as_ref(), limit)
            .await
            .map_err(|err| failure(err.into()))?;
        Ok::<_, ApiError>(DocumentVersionList {
            data: page.versions.into_iter().map(Into::into).collect(),
            next_cursor: page.next.map(encode_cursor).transpose()?,
            generation: page.generation,
        })
    };
    match listed.await {
        Ok(list) => Json(list).into_response(),
        Err(err) => err.into_response(),
    }
}

/// Keeps the live state of one document as a named version.
#[utoipa::path(
    post,
    path = "/v1/crdt/{assetId}/versions",
    params(("assetId" = String, Path, description = "Asset ID (UUID)")),
    request_body = NameVersionRequest,
    responses(
        (status = 201, description = "The named version", body = DocumentVersion),
        (status = 400, description = "Invalid assetId, name or body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit the document, or the request origin is not allowed", body = ErrorEnvelope),
        (
            status = 404,
            description = "No view access, or the asset is missing, foreign, trashed, or of a kind with no handler",
            body = ErrorEnvelope
        ),
        (
            status = 503,
            description = "Too many merges at once, or the document changed during every attempt",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn name_live_document_version(
    State(state): State<CrdtState>,
    session: Session,
    Path(raw_asset_id): Path<String>,
    request_id: Option<Extension<RequestId>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let named = async {
        let asset_id = parse_asset_id(&raw_asset_id)?;
        require_editor(&state, &session, asset_id).await?;
        let request: NameVersionRequest = read_json_exact(&headers, body).await?;
        let name = valid_name(&request.name)?;
        let permit = try_merge_permit(&state.merge_permits)?;
        let (scope, guard) = scope_and_guard(&state, &session, request_id, asset_id);
        let store = state.store.clone();
        // A task of its own, so a dropped request keeps its merge slot until the merge ends.
        let task = tokio::spawn(
            async move {
                let _permit = permit;
                store.name_live_state(&scope, &name, &guard).await
            }
            .in_current_span(),
        );
        task.await
            .map_err(|err| ApiError::new(ErrorCode::Internal).with_cause(err))?
            .map_err(failure)
    };
    match named.await {
        Ok(version) => (StatusCode::CREATED, Json(DocumentVersion::from(version))).into_response(),
        Err(err) => err.into_response(),
    }
}

/// Names or renames one kept version.
#[utoipa::path(
    patch,
    path = "/v1/crdt/{assetId}/versions/{versionId}",
    params(
        ("assetId" = String, Path, description = "Asset ID (UUID)"),
        ("versionId" = String, Path, description = "Version ID (UUID)"),
    ),
    request_body = NameVersionRequest,
    responses(
        (status = 200, description = "The named version", body = DocumentVersion),
        (status = 400, description = "Invalid assetId, versionId, name or body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit the document, or the request origin is not allowed", body = ErrorEnvelope),
        (
            status = 404,
            description = "The document is not visible, or it has no kept version with this id",
            body = ErrorEnvelope
        ),
    )
)]
pub(crate) async fn name_document_version(
    State(state): State<CrdtState>,
    session: Session,
    Path((raw_asset_id, raw_version_id)): Path<(String, String)>,
    request_id: Option<Extension<RequestId>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let named = async {
        let (asset_id, version_id) = parse_version_ids(&raw_asset_id, &raw_version_id)?;
        require_editor(&state, &session, asset_id).await?;
        let request: NameVersionRequest = read_json_exact(&headers, body).await?;
        let name = valid_name(&request.name)?;
        let (scope, guard) = scope_and_guard(&state, &session, request_id, asset_id);
        state
            .store
            .name_version(&scope, version_id, &name, &guard)
            .await
            .map_err(failure)
    };
    match named.await {
        Ok(version) => Json(DocumentVersion::from(version)).into_response(),
        Err(err) => err.into_response(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_name_is_trimmed_and_bounded_in_characters() {
        assert_eq!(valid_name(&json!("  Signed off ")).unwrap(), "Signed off");
        let longest = "é".repeat(MAX_NAME_CHARS);
        assert_eq!(valid_name(&json!(longest)).unwrap(), longest);
        let too_long = "é".repeat(MAX_NAME_CHARS + 1);
        for bad in [
            json!(null),
            json!(123),
            json!(["Draft"]),
            json!(""),
            json!(" \t "),
            json!("a\nb"),
            json!("a\u{0}b"),
            json!("a\u{9f}b"),
            json!(too_long),
        ] {
            let err = valid_name(&bad).unwrap_err();
            assert_eq!(err.field_errors()[0].field, "/name", "{bad:?}");
        }
    }

    #[test]
    fn a_cursor_round_trips_with_its_microseconds_and_refuses_other_keys() {
        let id = Uuid::now_v7();
        let made = VersionCursor {
            created_at: "2026-12-20T08:00:00.000200Z".to_owned(),
            id,
        };
        let encoded = encode_cursor(made.clone()).unwrap();
        assert_eq!(parse_cursor(&encoded).unwrap(), made);

        let foreign = encode_cursor(VersionCursor {
            created_at: "Handbook".to_owned(),
            id,
        })
        .unwrap();
        for bad in ["", "not-a-cursor", foreign.as_str()] {
            let err = parse_cursor(bad).unwrap_err();
            assert_eq!(err.code(), ErrorCode::InvalidRequest, "{bad:?}");
            assert_eq!(err.field_errors()[0].field, "/cursor");
        }
    }
}
