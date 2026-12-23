//! Direct, non-owner grants on one asset: the only writer of `workspace_asset_grants`
//! and of grant tuples.

use achilles_perm::{PgTupleWriter, Subject};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::assets::row::lock_live_asset;
use crate::caller::WorkspaceContext;
use crate::error::WorkspaceError;
use crate::tuples::{diff, grant_tuples};

/// One principal a grant may name: a user, a guest, a group, a team or a chat, by id.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GrantSubject {
    User(Uuid),
    Guest(Uuid),
    Group(Uuid),
    Team(Uuid),
    /// A chat: access follows its roster. Only the create-from-chat route writes one.
    Conversation(Uuid),
}

impl GrantSubject {
    /// The `subject_type` stored in `workspace_asset_grants`.
    #[must_use]
    pub const fn subject_type(self) -> &'static str {
        match self {
            Self::User(_) => "user",
            Self::Guest(_) => "guest",
            Self::Group(_) => "group",
            Self::Team(_) => "team",
            Self::Conversation(_) => "conversation",
        }
    }

    #[must_use]
    pub const fn subject_id(self) -> Uuid {
        match self {
            Self::User(id)
            | Self::Guest(id)
            | Self::Group(id)
            | Self::Team(id)
            | Self::Conversation(id) => id,
        }
    }

    /// The permission subject for a `user`/`guest` grant; `None` for a userset subject.
    pub fn principal(self) -> Option<Subject> {
        match self {
            Self::User(id) => Subject::new(achilles_perm::SubjectType::User, id).ok(),
            Self::Guest(id) => Subject::new(achilles_perm::SubjectType::Guest, id).ok(),
            Self::Group(_) | Self::Team(_) | Self::Conversation(_) => None,
        }
    }
}

/// The role one direct grant gives on one asset. The derived `Ord` follows the declaration
/// order, weakest first: a larger role gives everything a smaller one does.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum AssetRole {
    Viewer,
    Commenter,
    Editor,
}

impl AssetRole {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Editor => "editor",
            Self::Commenter => "commenter",
            Self::Viewer => "viewer",
        }
    }

    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "editor" => Some(Self::Editor),
            "commenter" => Some(Self::Commenter),
            "viewer" => Some(Self::Viewer),
            _ => None,
        }
    }
}

/// Sets (`Some(role)`) or removes (`None`) one direct grant and its tuples, in the
/// caller's transaction. Locks the asset live first; the asset owner as subject is a
/// `409 conflict`.
pub async fn set_principal_role(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    asset_id: Uuid,
    subject: GrantSubject,
    role: Option<AssetRole>,
) -> Result<(), WorkspaceError> {
    let caller = ctx.caller;
    let asset = lock_live_asset(conn, caller.org_id, asset_id).await?;
    let owner_as_subject = matches!(subject, GrantSubject::User(_) | GrantSubject::Guest(_))
        && subject.subject_id() == asset.owner_id;
    if owner_as_subject {
        return Err(WorkspaceError::Conflict(
            "The owner already has full access to this asset.",
        ));
    }

    let existing: Option<String> = sqlx::query_scalar(
        "SELECT role FROM workspace_asset_grants \
         WHERE org_id = $1 AND asset_id = $2 AND subject_type = $3 AND subject_id = $4",
    )
    .bind(caller.org_id)
    .bind(asset_id)
    .bind(subject.subject_type())
    .bind(subject.subject_id())
    .fetch_optional(&mut *conn)
    .await?;
    let old_role = existing.as_deref().and_then(AssetRole::parse);
    let org = caller.org()?;
    let audit_ctx = caller.audit_context()?;

    match role {
        Some(new_role) => {
            sqlx::query(
                "INSERT INTO workspace_asset_grants \
                 (id, org_id, asset_id, subject_type, subject_id, role, granted_by) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7) \
                 ON CONFLICT ON CONSTRAINT uq_workspace_asset_grants_subject \
                 DO UPDATE SET role = EXCLUDED.role, updated_at = now()",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(asset_id)
            .bind(subject.subject_type())
            .bind(subject.subject_id())
            .bind(new_role.as_str())
            .bind(caller.user_id)
            .execute(&mut *conn)
            .await?;
            let old_tuples = old_role.map_or_else(Vec::new, |old| {
                grant_tuples(asset.org_id, asset_id, &subject, old)
            });
            let new_tuples = grant_tuples(asset.org_id, asset_id, &subject, new_role);
            let (to_write, to_delete) = diff(&old_tuples, &new_tuples);
            if !to_write.is_empty() {
                PgTupleWriter::write(conn, org, &audit_ctx, &to_write).await?;
            }
            if !to_delete.is_empty() {
                PgTupleWriter::delete(conn, org, &audit_ctx, &to_delete).await?;
            }
        }
        None => {
            sqlx::query(
                "DELETE FROM workspace_asset_grants \
                 WHERE org_id = $1 AND asset_id = $2 AND subject_type = $3 AND subject_id = $4",
            )
            .bind(caller.org_id)
            .bind(asset_id)
            .bind(subject.subject_type())
            .bind(subject.subject_id())
            .execute(&mut *conn)
            .await?;
            if let Some(old) = old_role {
                let old_tuples = grant_tuples(asset.org_id, asset_id, &subject, old);
                PgTupleWriter::delete(conn, org, &audit_ctx, &old_tuples).await?;
            }
        }
    }
    Ok(())
}
