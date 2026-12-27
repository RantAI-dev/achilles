//! Which blob a Drive file download hands out, for a viewer of the asset or for a caller
//! authorised by a share link. The URL itself is minted by the blob service after this
//! resolution returns: for a link, the transaction that recorded the caller's use must
//! commit first, or the use row is lost, so no transaction stays open here either.

use achilles_core::asset_kind::AssetKind;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
use crate::share_links::{link_access, link_access_by_id};

/// Which bytes of a file a download hands out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DownloadVariant {
    /// The current version's blob.
    File,
    /// The current version's thumbnail blob.
    Thumbnail,
}

impl DownloadVariant {
    /// The blob this variant hands out of a version, with the name to sign: the version's own
    /// for its file, the blob's for a thumbnail. `None` where the version has no such blob.
    pub(crate) fn pick(
        self,
        blob_id: Option<Uuid>,
        thumbnail_blob_id: Option<Uuid>,
        filename: Option<String>,
    ) -> Option<(Uuid, Option<String>)> {
        match self {
            Self::File => blob_id.map(|blob_id| (blob_id, filename)),
            Self::Thumbnail => thumbnail_blob_id.map(|blob_id| (blob_id, None)),
        }
    }
}

/// How a share-link download names its link: the raw token on the first open, the link id
/// on later calls.
#[derive(Clone, PartialEq, Eq)]
pub enum ShareLinkRef {
    Token(String),
    LinkId(Uuid),
}

/// The raw token is the credential, so `Debug` redacts it.
impl std::fmt::Debug for ShareLinkRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Token(_) => f.debug_tuple("Token").field(&"<redacted>").finish(),
            Self::LinkId(link_id) => f.debug_tuple("LinkId").field(link_id).finish(),
        }
    }
}

/// The blob a download hands out, and the asset and link it belongs to or was authorised
/// by when one was.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedDownload {
    pub blob_id: Uuid,
    /// The file version's own name; `None` where the blob's name stands, as for a thumbnail.
    pub filename: Option<String>,
    pub share_link_id: Option<Uuid>,
    pub asset_id: Uuid,
}

/// What a trashed asset answers: `409 asset_trashed` for a direct download, and
/// `404 not_found` through a link, where a trashed asset reads like an unknown link.
#[derive(Clone, Copy, PartialEq, Eq)]
enum TrashedAnswer {
    AssetTrashed,
    NotFound,
}

impl WorkspaceService {
    /// Resolves the blob a viewer of `asset_id` may download: viewer on the asset (404
    /// otherwise, exactly like an unknown id), a live file asset with a current version
    /// (409 `conflict` otherwise, and 409 `asset_trashed` in Trash), and a thumbnail only
    /// when the current version has one (404 `not_found`).
    pub async fn resolve_viewer_download(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        variant: DownloadVariant,
    ) -> Result<ResolvedDownload, WorkspaceError> {
        if !self.check_asset(caller, asset_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        let (blob_id, filename) = resolve_blob(
            &self.pool,
            caller.org_id,
            asset_id,
            variant,
            TrashedAnswer::AssetTrashed,
        )
        .await?;
        Ok(ResolvedDownload {
            blob_id,
            filename,
            share_link_id: None,
            asset_id,
        })
    }

    /// Resolves the blob a share-link download hands out. The link opens in this
    /// transaction (by token, recording the caller's use; or by id, needing an earlier
    /// use), the asset checks run beside it, and the transaction commits before this
    /// returns, so the caller can mint the URL next without losing the use row.
    pub async fn resolve_link_download(
        &self,
        caller: &WorkspaceCaller,
        link: &ShareLinkRef,
        variant: DownloadVariant,
    ) -> Result<ResolvedDownload, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let opened = match link {
            ShareLinkRef::Token(token) => link_access(&mut tx, &ctx, token).await?,
            ShareLinkRef::LinkId(link_id) => link_access_by_id(&mut tx, &ctx, *link_id).await?,
        };
        let (blob_id, filename) = resolve_blob(
            &mut *tx,
            caller.org_id,
            opened.asset_id,
            variant,
            TrashedAnswer::NotFound,
        )
        .await?;
        tx.commit().await?;
        Ok(ResolvedDownload {
            blob_id,
            filename,
            share_link_id: Some(opened.link_id),
            asset_id: opened.asset_id,
        })
    }
}

/// One asset row joined with its current file version: the kind, whether it is in Trash,
/// the version's file and thumbnail blobs, whether a current version exists, and its own name.
type ResolvedRow = (
    String,
    bool,
    Option<Uuid>,
    Option<Uuid>,
    bool,
    Option<String>,
);

/// The blob `variant` hands out for one asset in one org, with the version's name for its
/// file, from the asset row joined with its current file version. The org filter is on the
/// asset, so another org's id answers exactly like an unknown one.
async fn resolve_blob<'e, E>(
    executor: E,
    org_id: Uuid,
    asset_id: Uuid,
    variant: DownloadVariant,
    trashed: TrashedAnswer,
) -> Result<(Uuid, Option<String>), WorkspaceError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let row: Option<ResolvedRow> = sqlx::query_as(
        "SELECT a.kind, a.trashed_at IS NOT NULL AS trashed, \
         v.blob_id, v.thumbnail_blob_id, a.current_file_version_id IS NOT NULL AS has_version, \
         v.filename \
         FROM workspace_assets a \
         LEFT JOIN workspace_file_versions v \
           ON v.org_id = a.org_id AND v.asset_id = a.id AND v.id = a.current_file_version_id \
         WHERE a.org_id = $1 AND a.id = $2",
    )
    .bind(org_id)
    .bind(asset_id)
    .fetch_optional(executor)
    .await?;
    let Some((kind, is_trashed, blob_id, thumbnail_blob_id, has_version, filename)) = row else {
        return Err(WorkspaceError::NotFound);
    };
    if is_trashed {
        return Err(match trashed {
            TrashedAnswer::AssetTrashed => WorkspaceError::AssetTrashed,
            TrashedAnswer::NotFound => WorkspaceError::NotFound,
        });
    }
    if AssetKind::parse(&kind) != Some(AssetKind::File) {
        return Err(WorkspaceError::Conflict(
            "Only Drive files can be downloaded.",
        ));
    }
    if !has_version {
        return Err(WorkspaceError::Conflict(
            "This file has no uploaded content yet.",
        ));
    }
    variant
        .pick(blob_id, thumbnail_blob_id, filename)
        .ok_or(match variant {
            DownloadVariant::File => {
                WorkspaceError::Conflict("This file has no uploaded content yet.")
            }
            DownloadVariant::Thumbnail => WorkspaceError::NotFound,
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_debug_is_redacted() {
        let shown = format!("{:?}", ShareLinkRef::Token("raw-token-value".to_owned()));
        assert_eq!(shown, "Token(\"<redacted>\")");
    }

    #[test]
    fn a_link_id_debug_shows_the_id() {
        let link_id = Uuid::nil();
        assert_eq!(
            format!("{:?}", ShareLinkRef::LinkId(link_id)),
            format!("LinkId({link_id})")
        );
    }
}
