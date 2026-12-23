//! Computing the `Asset` JSON fields (`access`, `space`, `isStarred`) once per request:
//! three shallow Space listings plus the caller's principals, never a per-row check.

use std::collections::HashSet;

use achilles_core::asset_kind::AssetKind;
use achilles_perm::{ObjectType, Relation};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::assets::AssetRow;
use crate::assets::grants::AssetRole;
use crate::assets::principals::{Principals, principals};
use crate::caller::WorkspaceContext;
use crate::error::WorkspaceError;

/// What one request learned about the caller: the Spaces they view, edit and manage,
/// which of those are private (the `canShare` rule differs there), and the principals a
/// grant may name for them.
pub struct AccessContext {
    pub caller_user_id: Uuid,
    pub caller_is_guest: bool,
    pub viewer_space_ids: HashSet<Uuid>,
    pub editor_space_ids: HashSet<Uuid>,
    pub manager_space_ids: HashSet<Uuid>,
    pub private_space_ids: HashSet<Uuid>,
    pub principals: Principals,
}

impl AccessContext {
    /// Loads the context with three `list_objects_shallow_on` calls on `space` (viewer,
    /// editor, manager) plus `principals`, once per request, all on `conn`: the listings
    /// ask the permission service through the caller's own connection, so a caller holding
    /// a transaction waits for no second pool connection.
    pub async fn load(
        conn: &mut PgConnection,
        ctx: &WorkspaceContext<'_>,
    ) -> Result<AccessContext, WorkspaceError> {
        let (viewer_space_ids, editor_space_ids, manager_space_ids, principals) =
            Self::perm_listings(conn, ctx).await?;
        let private_space_ids =
            Self::private_space_ids(&mut *conn, ctx.caller.org_id, &viewer_space_ids).await?;
        Ok(Self::assemble(
            ctx,
            viewer_space_ids,
            editor_space_ids,
            manager_space_ids,
            private_space_ids,
            principals,
        ))
    }

    /// Loads the context on one pooled connection, taken and returned here: the listings
    /// run on that connection through `list_objects_shallow_on`, so this load holds exactly
    /// one connection and no other. Callers that are about to lock a row on their
    /// transaction connection load the context this way, before opening that transaction, so
    /// the locked section needs no further connection at all.
    pub(crate) async fn load_from_pool(
        pool: &PgPool,
        ctx: &WorkspaceContext<'_>,
    ) -> Result<AccessContext, WorkspaceError> {
        let mut conn = pool.acquire().await?;
        Self::load(&mut conn, ctx).await
    }

    /// The three Space listings and the caller's principals, all through the permission
    /// service on the caller's connection.
    async fn perm_listings(
        conn: &mut PgConnection,
        ctx: &WorkspaceContext<'_>,
    ) -> Result<(HashSet<Uuid>, HashSet<Uuid>, HashSet<Uuid>, Principals), WorkspaceError> {
        let caller = ctx.caller;
        let org = caller.org()?;
        let subject = caller.subject()?;
        let space_type = ObjectType::new("space")?;
        let viewer_relation = Relation::new("viewer")?;
        let viewer_space_ids: HashSet<Uuid> = ctx
            .perm
            .list_objects_shallow_on(&mut *conn, org, &subject, &viewer_relation, &space_type)
            .await?
            .into_iter()
            .collect();
        let editor_relation = Relation::new("editor")?;
        let editor_space_ids: HashSet<Uuid> = ctx
            .perm
            .list_objects_shallow_on(&mut *conn, org, &subject, &editor_relation, &space_type)
            .await?
            .into_iter()
            .collect();
        let manager_relation = Relation::new("manager")?;
        let manager_space_ids: HashSet<Uuid> = ctx
            .perm
            .list_objects_shallow_on(&mut *conn, org, &subject, &manager_relation, &space_type)
            .await?
            .into_iter()
            .collect();
        let principals = principals(conn, ctx).await?;
        Ok((
            viewer_space_ids,
            editor_space_ids,
            manager_space_ids,
            principals,
        ))
    }

    /// Which of the caller's viewable Spaces are private, read on `executor`.
    async fn private_space_ids<'e, E>(
        executor: E,
        org_id: Uuid,
        viewer_space_ids: &HashSet<Uuid>,
    ) -> Result<HashSet<Uuid>, WorkspaceError>
    where
        E: sqlx::Executor<'e, Database = sqlx::Postgres>,
    {
        if viewer_space_ids.is_empty() {
            return Ok(HashSet::new());
        }
        let viewable: Vec<Uuid> = viewer_space_ids.iter().copied().collect();
        let ids: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM workspace_spaces \
             WHERE org_id = $1 AND visibility = 'private' AND id = ANY($2)",
        )
        .bind(org_id)
        .bind(&viewable)
        .fetch_all(executor)
        .await?;
        Ok(ids.into_iter().collect())
    }

    fn assemble(
        ctx: &WorkspaceContext<'_>,
        viewer_space_ids: HashSet<Uuid>,
        editor_space_ids: HashSet<Uuid>,
        manager_space_ids: HashSet<Uuid>,
        private_space_ids: HashSet<Uuid>,
        principals: Principals,
    ) -> AccessContext {
        AccessContext {
            caller_user_id: ctx.caller.user_id,
            caller_is_guest: ctx.caller.is_guest(),
            viewer_space_ids,
            editor_space_ids,
            manager_space_ids,
            private_space_ids,
            principals,
        }
    }

    /// Whether the caller may share `row`'s asset, ignoring Trash. A guest never shares, not
    /// even their own asset: the directory shows a guest only themselves, so a guest's email
    /// lookup would reveal who is a member. `asset_view` reads this with `!trashed &&` for the
    /// flag it shows; the sharing gate reads it bare, so the share reads keep answering on a
    /// trashed asset while mutations still answer `409 asset_trashed` through the live lock.
    pub(crate) fn can_share(&self, row: &AssetRow) -> bool {
        let owner = row.owner_id == self.caller_user_id;
        let space_id = row.space_id;
        let in_editor_space = space_id.is_some_and(|id| self.editor_space_ids.contains(&id));
        let in_manager_space = space_id.is_some_and(|id| self.manager_space_ids.contains(&id));
        let in_private_space = space_id.is_some_and(|id| self.private_space_ids.contains(&id));
        if self.caller_is_guest {
            false
        } else if owner {
            true
        } else if space_id.is_none() {
            false
        } else if in_private_space {
            in_manager_space
        } else {
            in_manager_space || in_editor_space
        }
    }
}

/// The caller's role on one asset, as the API shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AssetAccessRole {
    Owner,
    Editor,
    Commenter,
    Viewer,
}

impl AssetAccessRole {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Editor => "editor",
            Self::Commenter => "commenter",
            Self::Viewer => "viewer",
        }
    }

    pub(crate) const fn rank(self) -> u8 {
        match self {
            Self::Viewer => 0,
            Self::Commenter => 1,
            Self::Editor => 2,
            Self::Owner => 3,
        }
    }
}

/// The caller's actions on one asset.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AssetAccess {
    pub role: AssetAccessRole,
    pub can_rename: bool,
    pub can_move: bool,
    pub can_share: bool,
    pub can_duplicate: bool,
}

/// The Space an asset sits in, when the caller may view that Space.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetSpace {
    pub id: Uuid,
    pub name: String,
}

/// The current file version of a Drive file asset, as the API returns it on attach, thumbnail
/// and duplicate answers (and single-asset reads). `has_thumbnail` lives here, not on the asset.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CurrentVersionView {
    pub id: Uuid,
    pub version_number: i32,
    pub size_bytes: i64,
    pub content_type: String,
    pub filename: String,
    pub has_thumbnail: bool,
}

/// The file facts a list row carries so the Drive grid needs no GET per file: the same
/// size, content type and thumbnail flag as [`CurrentVersionView`], and its id, without
/// its version number or filename. The id names the version a cached thumbnail belongs to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileSummaryView {
    pub current_version_id: Uuid,
    pub size_bytes: i64,
    pub content_type: String,
    pub has_thumbnail: bool,
}

/// Where an asset sits for this caller, without naming a Space they cannot view:
/// `my_drive` (no Space), `visible_space` (the caller views the Space, so `space`
/// is populated) or `hidden_space` (the asset is in a Space the caller cannot view,
/// so `space` stays `None` and no Space id or name reaches the wire).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpaceScope {
    MyDrive,
    VisibleSpace,
    HiddenSpace,
}

impl SpaceScope {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MyDrive => "my_drive",
            Self::VisibleSpace => "visible_space",
            Self::HiddenSpace => "hidden_space",
        }
    }
}

/// One asset as the API returns it, already judged for this caller.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetView {
    pub id: Uuid,
    pub kind: AssetKind,
    pub title: String,
    pub owner_id: Uuid,
    pub owner_display_name: String,
    pub space: Option<AssetSpace>,
    pub is_starred: bool,
    pub created_at: String,
    pub updated_at: String,
    pub trashed_at: Option<String>,
    pub purge_at: Option<String>,
    pub access: AssetAccess,
    /// The file's current version; `None` for non-file assets and inside list pages.
    pub current_version: Option<CurrentVersionView>,
    /// The file summary on list rows and single reads; `None` for every non-file asset
    /// and for a file with no current version.
    pub file_summary: Option<FileSummaryView>,
    /// Whether AI governance excludes this file per-file; always present on the wire.
    pub ai_excluded: bool,
    /// The asset's Space scope for this caller; `visible_space` populates `space`,
    /// `hidden_space` never does.
    pub space_scope: SpaceScope,
}

/// Whether a guest may not copy this asset into My Drive. A guest duplicating a Space
/// asset needs viewer and editor on that same Space, so the copy stays in the Space —
/// ownership, and a direct grant on the asset, never put the copy in the Space by
/// themselves. A guest duplicating a My Drive asset needs to own it. Both
/// `duplicate_asset` and `can_duplicate` here read this one rule, so they cannot drift.
pub(crate) const fn guest_copy_refused(
    is_guest: bool,
    is_owner: bool,
    source_in_space: bool,
    space_viewer: bool,
    space_editor: bool,
) -> bool {
    if !is_guest {
        return false;
    }
    if source_in_space {
        !(space_viewer && space_editor)
    } else {
        !is_owner
    }
}

/// Computes one asset's view from the request context, its row, the caller's direct
/// grant role on it (if any) and whether the caller starred it.
///
/// The flags are the permission checks evaluated without a per-row read, so they agree
/// with `check` (acceptance A14): `can_rename` is `editor` on the asset and
/// `can_duplicate` is `viewer`, except a guest never duplicates into My Drive
/// (`guest_copy_refused`: a Space source needs Space viewer and editor, a My Drive
/// source needs ownership).
/// A guest's ownership inside a Space counts only with Space viewer or grant standing
/// under the guest subject: pre-demotion owner tuples name the `user` subject, so a
/// member turned guest holds no viewer there, and a revoked guest copy is out of reach.
/// The same holds in My Drive: a guest owner counts only with a direct viewer tuple
/// under the guest subject (`owner_viewer_tuple`), which a pre-demotion asset lacks,
/// so the offer and the duplicate request refuse together.
/// A trashed asset refuses every mutation with `409 asset_trashed`, so all four flags
/// read false there; reading it and restoring it stay available.
/// A My Drive owner holds an explicit `editor` tuple; in a Space, editing comes through
/// `parent` from the Space's editors, or from a direct editor grant.
pub fn asset_view(
    ctx: &AccessContext,
    row: &AssetRow,
    grant_role: Option<AssetRole>,
    starred: bool,
    owner_viewer_tuple: bool,
) -> AssetView {
    let owner = row.owner_id == ctx.caller_user_id;
    let space_id = row.space_id;
    let in_viewer_space = space_id.is_some_and(|id| ctx.viewer_space_ids.contains(&id));
    let in_editor_space = space_id.is_some_and(|id| ctx.editor_space_ids.contains(&id));

    let space_role = if in_editor_space {
        Some(AssetAccessRole::Editor)
    } else if in_viewer_space {
        Some(AssetAccessRole::Viewer)
    } else {
        None
    };
    let grant_access = grant_role.map(|role| match role {
        AssetRole::Editor => AssetAccessRole::Editor,
        AssetRole::Commenter => AssetAccessRole::Commenter,
        AssetRole::Viewer => AssetAccessRole::Viewer,
    });
    let granted_role = [space_role, grant_access]
        .into_iter()
        .flatten()
        .max_by_key(|role| role.rank());
    let role = if owner {
        AssetAccessRole::Owner
    } else {
        granted_role.unwrap_or(AssetAccessRole::Viewer)
    };

    // One branch for Trash: every mutation locks the live asset first and refuses a
    // trashed one, so no action flag may offer what would only answer 409 asset_trashed.
    let trashed = row.trashed_at.is_some();
    // A guest owner in My Drive holds owner standing only with a viewer tuple
    // under the guest subject (see the doc above); a non-guest owner always does.
    let owner_standing = owner && (!ctx.caller_is_guest || owner_viewer_tuple);
    let can_rename = !trashed
        && ((owner_standing && space_id.is_none())
            || in_editor_space
            || grant_role == Some(AssetRole::Editor));
    let can_move = !trashed
        && (if ctx.caller_is_guest {
            owner_standing && space_id.is_none()
        } else if space_id.is_some() {
            in_editor_space
        } else {
            owner
        });
    let can_share = !trashed && ctx.can_share(row);
    // Viewer standing the duplicate request's `check` would see: a guest owner in a
    // Space needs a viewer Space or a grant under the guest subject, and a guest
    // owner in My Drive needs the direct viewer tuple (see the doc above).
    let has_viewer = (owner_standing && (!ctx.caller_is_guest || space_id.is_none()))
        || in_viewer_space
        || grant_role.is_some();
    let can_duplicate = !trashed
        && !guest_copy_refused(
            ctx.caller_is_guest,
            owner,
            space_id.is_some(),
            in_viewer_space,
            in_editor_space,
        )
        && has_viewer;

    let space = match (space_id, &row.space_name) {
        (Some(id), Some(name)) if ctx.viewer_space_ids.contains(&id) => Some(AssetSpace {
            id,
            name: name.clone(),
        }),
        _ => None,
    };
    let space_scope = match space_id {
        None => SpaceScope::MyDrive,
        Some(id) if ctx.viewer_space_ids.contains(&id) => SpaceScope::VisibleSpace,
        Some(_) => SpaceScope::HiddenSpace,
    };

    AssetView {
        id: row.id,
        kind: row.kind,
        title: row.title.clone(),
        owner_id: row.owner_id,
        owner_display_name: row.owner_display_name.clone(),
        space,
        is_starred: starred,
        created_at: row.created_at.clone(),
        updated_at: row.updated_at.clone(),
        trashed_at: row.trashed_at.clone(),
        purge_at: row.purge_at.clone(),
        access: AssetAccess {
            role,
            can_rename,
            can_move,
            can_share,
            can_duplicate,
        },
        current_version: None,
        file_summary: None,
        ai_excluded: row.ai_excluded,
        space_scope,
    }
}

/// The caller's direct grant role on one asset, if any principal holds one; the highest role
/// wins. One query for all principals: a person can be in hundreds of chats.
pub(crate) async fn grant_role_for(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    principals: &Principals,
) -> Result<Option<AssetRole>, WorkspaceError> {
    let types: Vec<&str> = principals.items.iter().map(|p| p.subject_type()).collect();
    let ids: Vec<Uuid> = principals.items.iter().map(|p| p.subject_id()).collect();
    let stored: Vec<String> = sqlx::query_scalar(
        "SELECT role FROM workspace_asset_grants \
         WHERE org_id = $1 AND asset_id = $2 \
           AND (subject_type, subject_id) IN \
               (SELECT unnest($3::text[]), unnest($4::uuid[]))",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(&types)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(stored
        .iter()
        .filter_map(|role| AssetRole::parse(role))
        .max())
}

/// Whether `user_id` starred `asset_id` in this org.
pub(crate) async fn is_starred(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    asset_id: Uuid,
) -> Result<bool, WorkspaceError> {
    let starred: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM workspace_asset_stars \
         WHERE org_id = $1 AND user_id = $2 AND asset_id = $3)",
    )
    .bind(org_id)
    .bind(user_id)
    .bind(asset_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(starred)
}

/// Builds one asset's view inside the caller's transaction, before commit: the request
/// context (Space listings read on `conn`), the caller's grant role and star on `conn`.
pub(crate) async fn load_view(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    row: &AssetRow,
) -> Result<AssetView, WorkspaceError> {
    let access = AccessContext::load(conn, ctx).await?;
    load_view_with_access(conn, ctx, &access, row).await
}

/// Whether `user_id` holds a direct `viewer` tuple as the `guest` subject on
/// `asset_id`. A My Drive asset created by a guest carries one; an asset created
/// before a demotion to guest carries only the old `user` tuples, so the guest
/// duplicate request's viewer check refuses it and the view must not offer it.
pub(crate) async fn has_guest_viewer_tuple(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    user_id: Uuid,
) -> Result<bool, WorkspaceError> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'asset' AND object_id = $2 \
           AND relation = 'viewer' AND subject_type = 'guest' AND subject_id = $3 \
           AND subject_relation IS NULL)",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(WorkspaceError::from)
}

/// Builds one asset's view from an access context loaded before the transaction, using only
/// `conn` from here on: the grant role, the star and the current file version. Callers that
/// lock the org row inside their transaction use this form, so nothing after the lock asks
/// the permission service for a second pool connection.
pub(crate) async fn load_view_with_access(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    access: &AccessContext,
    row: &AssetRow,
) -> Result<AssetView, WorkspaceError> {
    let grant_role = grant_role_for(conn, ctx.caller.org_id, row.id, &access.principals).await?;
    let starred = is_starred(conn, ctx.caller.org_id, ctx.caller.user_id, row.id).await?;
    let owner_viewer_tuple = if ctx.caller.is_guest() {
        has_guest_viewer_tuple(conn, ctx.caller.org_id, row.id, ctx.caller.user_id).await?
    } else {
        false
    };
    let mut view = asset_view(access, row, grant_role, starred, owner_viewer_tuple);
    if row.kind == AssetKind::File {
        view.current_version = load_current_version(conn, ctx.caller.org_id, row.id).await?;
        view.file_summary = view
            .current_version
            .as_ref()
            .map(|version| FileSummaryView {
                current_version_id: version.id,
                size_bytes: version.size_bytes,
                content_type: version.content_type.clone(),
                has_thumbnail: version.has_thumbnail,
            });
    }
    Ok(view)
}

/// The asset's current file version joined with its blob, in this org only. A version that
/// shares an older blob keeps the name it was uploaded with.
pub(crate) async fn load_current_version(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<Option<CurrentVersionView>, WorkspaceError> {
    let row: Option<(Uuid, i32, i64, String, String, bool)> = sqlx::query_as(
        "SELECT v.id, v.version_number, b.size, b.content_type, coalesce(v.filename, b.filename), \
         v.thumbnail_blob_id IS NOT NULL \
         FROM workspace_assets a \
         JOIN workspace_file_versions v \
           ON v.org_id = a.org_id AND v.asset_id = a.id AND v.id = a.current_file_version_id \
         JOIN blobs b ON b.org_id = v.org_id AND b.id = v.blob_id \
         WHERE a.org_id = $1 AND a.id = $2",
    )
    .bind(org_id)
    .bind(asset_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(
        |(id, version_number, size_bytes, content_type, filename, has_thumbnail)| {
            CurrentVersionView {
                id,
                version_number,
                size_bytes,
                content_type,
                filename,
                has_thumbnail,
            }
        },
    ))
}
