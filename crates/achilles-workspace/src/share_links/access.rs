//! The two ways a share link opens (W4-2b, PR C, decision 7): by the raw token once, and by the
//! link id on later calls. Both record nothing new except the use row of the first open.
//!
//! Decision 8: a link raises only the role. The `can*` flags stay the caller's own, so opening a
//! link never grants rename, move, share or duplicate.

use sqlx::PgConnection;
use uuid::Uuid;

use super::not_yet;
use crate::WorkspaceService;
use crate::assets::AssetView;
use crate::assets::grants::AssetRole;
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;

/// What an open of a link answers: the link's asset, role and expiry, for the caller.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LinkAccess {
    pub link_id: Uuid,
    pub asset_id: Uuid,
    pub role: AssetRole,
    /// An RFC 3339 instant in UTC, or `None` for a link without an expiry.
    pub expires_at: Option<String>,
}

/// The asset view and the link an open answers with.
#[derive(Clone, Debug)]
pub struct OpenedShareLink {
    /// `access.role` is the higher of the caller's own role and the link's; the `can*` flags are
    /// the caller's own.
    pub asset: AssetView,
    pub link: LinkAccess,
}

/// Opens a link by its raw token, in the caller's transaction, and records the caller's use row.
/// Every check of decision 7 and 9 runs here; the link is read `FOR SHARE`.
pub async fn link_access(
    _conn: &mut PgConnection,
    _ctx: &WorkspaceContext<'_>,
    _token: &str,
) -> Result<LinkAccess, WorkspaceError> {
    Err(not_yet())
}

/// Opens a link by its id for a caller who opened it before. It accepts only when a use row exists
/// for (link, caller) and the link still passes every check of [`link_access`].
pub async fn link_access_by_id(
    _conn: &mut PgConnection,
    _ctx: &WorkspaceContext<'_>,
    _link_id: Uuid,
) -> Result<LinkAccess, WorkspaceError> {
    Err(not_yet())
}

impl WorkspaceService {
    /// `POST /v1/workspace/share-links/open`: opens a link by its token for a signed-in caller.
    pub async fn open_share_link(
        &self,
        _caller: &WorkspaceCaller,
        _token: &str,
    ) -> Result<OpenedShareLink, WorkspaceError> {
        Err(not_yet())
    }
}
