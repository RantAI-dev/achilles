//! The creator's standing on a link's asset (W4-2b, decision 9). A link works only while its
//! creator is still an active, non-guest member and may still share the asset at the link's role.
//! Open, list and change all ask this, so a demoted creator's links stop working at once.

use std::collections::HashMap;

use achilles_auth::OrgRole;
use sqlx::PgConnection;
use uuid::Uuid;

use super::ShareLinkStatus;
use super::read::StoredLink;
use crate::assets::AssetRow;
use crate::assets::grants::AssetRole;
use crate::assets::view::{AccessContext, AssetAccessRole, asset_view, grant_role_for};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;

/// What a link's creator may do on the asset now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Standing {
    /// The creator's own role on the asset, the owner counted as an editor (decision 5).
    pub role: AssetRole,
    pub can_share: bool,
}

impl Standing {
    /// Whether the creator still may share the asset at `link_role`.
    pub(super) fn qualifies_for(self, link_role: AssetRole) -> bool {
        self.can_share && self.role >= link_role
    }
}

/// The creator's standing on `asset`, or `None` when the creator is no longer an active member
/// who is not a guest. The access view is built for the creator, not for the request's caller.
pub(super) async fn creator_standing(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    creator: Uuid,
    asset: &AssetRow,
) -> Result<Option<Standing>, WorkspaceError> {
    let org_id = ctx.caller.org_id;
    let org_role: Option<String> = sqlx::query_scalar(
        "SELECT om.role FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         WHERE om.org_id = $1 AND om.user_id = $2 \
           AND om.deactivated_at IS NULL AND u.status = 'active'",
    )
    .bind(org_id)
    .bind(creator)
    .fetch_optional(&mut *conn)
    .await?;
    let role = match org_role.as_deref() {
        Some("owner") => OrgRole::Owner,
        Some("admin") => OrgRole::Admin,
        Some("member") => OrgRole::Member,
        // A guest, or no active membership: the link no longer works.
        _ => return Ok(None),
    };
    // The owner always qualifies: an owner counts as an editor and may share (decision 5). Answering
    // that here keeps the permission listings off the path of an owner's link, which is the common one.
    if asset.owner_id == creator {
        return Ok(Some(Standing {
            role: AssetRole::Editor,
            can_share: true,
        }));
    }
    let subject = WorkspaceCaller {
        user_id: creator,
        org_id,
        role,
        request_id: None,
    };
    let as_subject = WorkspaceContext::new(&subject, ctx.perm, ctx.hooks);
    let access = AccessContext::load(conn, &as_subject).await?;
    let grant = grant_role_for(conn, org_id, asset.id, &access.principals).await?;
    // The creator is a non-guest here, so guest owner standing never applies.
    let view = asset_view(&access, asset, grant, false, false);
    let role = match view.access.role {
        AssetAccessRole::Owner | AssetAccessRole::Editor => AssetRole::Editor,
        AssetAccessRole::Commenter => AssetRole::Commenter,
        AssetAccessRole::Viewer => AssetRole::Viewer,
    };
    // The view's `can_share` flag is false for every trashed asset, because a
    // trashed asset refuses the share mutation itself. Standing is about the
    // creator, so it reads `AccessContext::can_share`, which ignores Trash:
    // a link on a trashed asset keeps its standing and answers not found at
    // open, then reads live again after a restore.
    Ok(Some(Standing {
        role,
        can_share: access.can_share(asset),
    }))
}

/// The status one link shows (Behaviour 16): revoked, then expired, then a creator who no longer
/// qualifies, else live. `cache` holds each creator's standing for one request, so a list of many
/// links asks once per creator.
pub(super) async fn status_of(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    asset: &AssetRow,
    link: &StoredLink,
    cache: &mut HashMap<Uuid, Option<Standing>>,
) -> Result<ShareLinkStatus, WorkspaceError> {
    if link.revoked {
        return Ok(ShareLinkStatus::Revoked);
    }
    if link.expired {
        return Ok(ShareLinkStatus::Expired);
    }
    let standing = match cache.get(&link.created_by) {
        Some(found) => *found,
        None => {
            let found = creator_standing(conn, ctx, link.created_by, asset).await?;
            cache.insert(link.created_by, found);
            found
        }
    };
    if standing.is_some_and(|s| s.qualifies_for(link.role)) {
        Ok(ShareLinkStatus::Live)
    } else {
        Ok(ShareLinkStatus::CreatorInactive)
    }
}
