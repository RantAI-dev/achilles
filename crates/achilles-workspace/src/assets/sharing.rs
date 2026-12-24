//! Direct grants on one asset over HTTP: list, create, change and remove (W4-2b, PR A).
//!
//! The one writer of `workspace_asset_grants` stays `assets::grants::set_principal_role`. Every
//! method judges the caller first: a guest is refused before the asset is read, a viewer who
//! cannot share gets `403`, and a grant never exceeds the caller's own role. The reads live in
//! `sharing/read.rs`. The `workspace.asset_shared` row a new or raised grant writes lives in
//! `sharing/notify.rs`.

mod notify;
mod read;

use notify::{is_new_or_raised, write_asset_shared};

use achilles_contacts::sharees::{group_summary, resolve_sharee};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::AssetRow;
use crate::assets::grants::{AssetRole, GrantSubject, set_principal_role};
use crate::assets::row::{AssetRowLock, fetch_asset_row, lock_live_asset};
use crate::assets::view::{
    AccessContext, AssetAccessRole, AssetView, load_view, load_view_with_access,
};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;

/// Who a grant names, as the API shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GrantSubjectType {
    User,
    Guest,
    Group,
    Conversation,
}

impl GrantSubjectType {
    /// The spelling the API sends.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Guest => "guest",
            Self::Group => "group",
            Self::Conversation => "conversation",
        }
    }
}

/// The subject of one grant. `email` is set for a user or guest and is `None` for a group or
/// chat. `display_name` is `None` when the subject no longer resolves in the org, and for a
/// chat also when the reader is not in it or it is a direct message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GrantSubjectView {
    pub subject_type: GrantSubjectType,
    pub id: Uuid,
    pub display_name: Option<String>,
    pub email: Option<String>,
}

/// One direct grant as the API returns it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetGrant {
    pub id: Uuid,
    pub subject: GrantSubjectView,
    pub role: AssetRole,
    /// `None` once the granting person's account is gone.
    pub granted_by: Option<Uuid>,
    pub created_at: String,
}

/// Who a new grant names: one email address, or one user group of the caller's org.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GrantTarget {
    Email(String),
    Group(Uuid),
}

/// Input to `create_grant`. `notify: false` writes no notification (PR B).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateGrant {
    pub target: GrantTarget,
    pub role: AssetRole,
    pub notify: bool,
}

/// What `create_grant` did: `created` is false when the subject already held a grant, whose role
/// was set instead (HTTP 200 rather than 201).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GrantWrite {
    pub grant: AssetGrant,
    pub created: bool,
}

/// One page of grants, newest first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GrantList {
    pub data: Vec<AssetGrant>,
    pub next_cursor: Option<String>,
}

/// The highest role the caller may grant on the asset. A grant never exceeds the caller's own
/// role, and the owner counts as an editor. Refused with `403` unless the caller may share.
/// The gate ignores Trash: the two share reads answer on a trashed asset for whoever could
/// share its live form, while every mutation locks the live asset first and answers
/// `409 asset_trashed` before reaching this gate.
pub(crate) fn grant_ceiling(
    access: &AccessContext,
    row: &AssetRow,
    view: &AssetView,
) -> Result<AssetRole, WorkspaceError> {
    if !access.can_share(row) {
        return Err(WorkspaceError::PermissionDenied);
    }
    Ok(match view.access.role {
        AssetAccessRole::Owner | AssetAccessRole::Editor => AssetRole::Editor,
        AssetAccessRole::Commenter => AssetRole::Commenter,
        AssetAccessRole::Viewer => AssetRole::Viewer,
    })
}

/// Whether a grant names the caller. Nobody grants themselves (Behaviour 12). A group the caller
/// belongs to is not a self-grant, and neither is leaving one's own grant. The asset's owner is
/// excluded: the owner already has full access, which `set_principal_role` answers with the
/// `409 conflict` of Behaviour 5.
fn is_self_grant(subject: GrantSubject, caller: &WorkspaceCaller, owner_id: Uuid) -> bool {
    matches!(subject, GrantSubject::User(id) if id == caller.user_id && id != owner_id)
}

/// The grant subject an email or group names. An email resolves to a `guest` for a guest and a
/// `user` otherwise; every unresolved recipient is the same `404`.
async fn resolve_target(
    conn: &mut PgConnection,
    org_id: Uuid,
    target: &GrantTarget,
) -> Result<GrantSubject, WorkspaceError> {
    match target {
        GrantTarget::Email(email) => {
            let sharee = resolve_sharee(conn, org_id, email)
                .await?
                .ok_or(WorkspaceError::ShareRecipientNotFound)?;
            Ok(if sharee.is_guest {
                GrantSubject::Guest(sharee.user_id)
            } else {
                GrantSubject::User(sharee.user_id)
            })
        }
        GrantTarget::Group(group_id) => {
            group_summary(conn, org_id, *group_id)
                .await?
                .ok_or(WorkspaceError::ShareRecipientNotFound)?;
            Ok(GrantSubject::Group(*group_id))
        }
    }
}

impl WorkspaceService {
    /// Grants a chat Editor on an asset the same transaction just created. Audited as a share,
    /// with no `workspace.asset_shared` outbox row: the chat hears of it through its card.
    pub(super) async fn grant_chat_editor(
        &self,
        conn: &mut PgConnection,
        ctx: &WorkspaceContext<'_>,
        asset_id: Uuid,
        conversation_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        let subject = GrantSubject::Conversation(conversation_id);
        set_principal_role(conn, ctx, asset_id, subject, Some(AssetRole::Editor)).await?;
        let stored = read::by_subject(conn, ctx.caller.org_id, asset_id, subject)
            .await?
            .ok_or_else(read::missing_row)?;
        ctx.caller
            .audit(
                conn,
                "workspace.asset_shared",
                "asset",
                asset_id,
                json!({
                    "grantId": stored.id,
                    "subjectType": subject.subject_type(),
                    "subjectId": conversation_id,
                    "role": AssetRole::Editor.as_str(),
                }),
            )
            .await
    }

    /// `NotFound` unless the caller may view the asset: the check runs before any row is read.
    pub(crate) async fn require_viewable(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        if self.check_asset(caller, asset_id, "viewer").await? {
            Ok(())
        } else {
            Err(WorkspaceError::NotFound)
        }
    }

    /// Lists the direct grants on one asset the caller may share: `canShare` only.
    pub async fn list_grants(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        limit: i64,
        cursor: Option<&str>,
    ) -> Result<GrantList, WorkspaceError> {
        caller.require_not_guest()?;
        self.require_viewable(caller, asset_id).await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let access = AccessContext::load(&mut tx, &ctx).await?;
        let view = load_view_with_access(&mut tx, &ctx, &access, &row).await?;
        grant_ceiling(&access, &row, &view)?;
        let page = read::page(&mut tx, caller, asset_id, limit, cursor).await?;
        tx.commit().await?;
        Ok(page)
    }

    /// Grants `input.role` on one asset to the email's person or to the group, or sets the role
    /// of the grant the subject already holds.
    pub async fn create_grant(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        input: CreateGrant,
    ) -> Result<GrantWrite, WorkspaceError> {
        caller.require_not_guest()?;
        self.require_viewable(caller, asset_id).await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let row = lock_live_asset(&mut tx, caller.org_id, asset_id).await?;
        let access = AccessContext::load(&mut tx, &ctx).await?;
        let view = load_view_with_access(&mut tx, &ctx, &access, &row).await?;
        let ceiling = grant_ceiling(&access, &row, &view)?;
        let subject = resolve_target(&mut tx, caller.org_id, &input.target).await?;
        if is_self_grant(subject, caller, row.owner_id) {
            return Err(WorkspaceError::ShareSelfGrant);
        }
        if input.role > ceiling {
            return Err(WorkspaceError::PermissionDenied);
        }
        let existing = read::by_subject(&mut tx, caller.org_id, asset_id, subject).await?;
        let previous = existing
            .as_ref()
            .and_then(|grant| AssetRole::parse(&grant.role));
        set_principal_role(&mut tx, &ctx, asset_id, subject, Some(input.role)).await?;
        let stored = read::by_subject(&mut tx, caller.org_id, asset_id, subject)
            .await?
            .ok_or_else(read::missing_row)?;
        let action = if existing.is_some() {
            "workspace.asset_share_changed"
        } else {
            "workspace.asset_shared"
        };
        caller
            .audit(
                &mut tx,
                action,
                "asset",
                asset_id,
                json!({
                    "grantId": stored.id,
                    "subjectType": subject.subject_type(),
                    "subjectId": subject.subject_id(),
                    "role": input.role.as_str(),
                }),
            )
            .await?;
        if input.notify && is_new_or_raised(previous, input.role) {
            write_asset_shared(
                &mut tx,
                caller.org_id,
                asset_id,
                subject,
                input.role,
                caller.user_id,
            )
            .await?;
        }
        let grant = read::describe_one(&mut tx, caller, stored).await?;
        tx.commit().await?;
        self.wake_outbox();
        self.tell_changed_grant(asset_id, previous, &grant);
        Ok(GrantWrite {
            grant,
            created: existing.is_none(),
        })
    }

    /// Sets the role of one grant on the asset.
    pub async fn update_grant(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        grant_id: Uuid,
        role: AssetRole,
    ) -> Result<AssetGrant, WorkspaceError> {
        caller.require_not_guest()?;
        self.require_viewable(caller, asset_id).await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let row = lock_live_asset(&mut tx, caller.org_id, asset_id).await?;
        let access = AccessContext::load(&mut tx, &ctx).await?;
        let view = load_view_with_access(&mut tx, &ctx, &access, &row).await?;
        let ceiling = grant_ceiling(&access, &row, &view)?;
        let stored = read::by_id(&mut tx, caller.org_id, asset_id, grant_id)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let subject = read::subject_of(&stored.subject_type, stored.subject_id)?;
        if is_self_grant(subject, caller, row.owner_id) {
            return Err(WorkspaceError::ShareSelfGrant);
        }
        if role > ceiling {
            return Err(WorkspaceError::PermissionDenied);
        }
        let previous = AssetRole::parse(&stored.role);
        set_principal_role(&mut tx, &ctx, asset_id, subject, Some(role)).await?;
        caller
            .audit(
                &mut tx,
                "workspace.asset_share_changed",
                "asset",
                asset_id,
                json!({
                    "grantId": grant_id,
                    "subjectType": stored.subject_type,
                    "subjectId": stored.subject_id,
                    "from": stored.role,
                    "to": role.as_str(),
                }),
            )
            .await?;
        // A PATCH has no `notify` field, so a raised role always notifies (Behaviour 12).
        if is_new_or_raised(previous, role) {
            write_asset_shared(
                &mut tx,
                caller.org_id,
                asset_id,
                subject,
                role,
                caller.user_id,
            )
            .await?;
        }
        let updated = read::by_id(&mut tx, caller.org_id, asset_id, grant_id)
            .await?
            .ok_or_else(read::missing_row)?;
        let grant = read::describe_one(&mut tx, caller, updated).await?;
        tx.commit().await?;
        self.wake_outbox();
        self.tell_changed_grant(asset_id, previous, &grant);
        Ok(grant)
    }

    /// Removes one grant on the asset. A grantee may remove their own user grant, which is
    /// leaving the asset; a guest may remove nothing.
    pub async fn delete_grant(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        grant_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        caller.require_not_guest()?;
        self.require_viewable(caller, asset_id).await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let row = lock_live_asset(&mut tx, caller.org_id, asset_id).await?;
        let view = load_view(&mut tx, &ctx, &row).await?;
        let stored = read::by_id(&mut tx, caller.org_id, asset_id, grant_id)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let is_own_user_grant =
            stored.subject_type == "user" && stored.subject_id == caller.user_id;
        if !view.access.can_share && !is_own_user_grant {
            return Err(WorkspaceError::PermissionDenied);
        }
        let subject = read::subject_of(&stored.subject_type, stored.subject_id)?;
        set_principal_role(&mut tx, &ctx, asset_id, subject, None).await?;
        caller
            .audit(
                &mut tx,
                "workspace.asset_unshared",
                "asset",
                asset_id,
                json!({
                    "grantId": grant_id,
                    "subjectType": stored.subject_type,
                    "subjectId": stored.subject_id,
                    "role": stored.role,
                }),
            )
            .await?;
        tx.commit().await?;
        self.wake_outbox();
        Ok(())
    }
}
