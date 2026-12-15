//! Direct, non-owner grants on one asset: the only writer of `workspace_asset_grants`
//! and of grant tuples.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice C")]

use achilles_perm::Subject;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::caller::WorkspaceContext;
use crate::error::WorkspaceError;

/// One principal a grant may name: a user, a guest, a group or a team, by id.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GrantSubject {
    User(Uuid),
    Guest(Uuid),
    Group(Uuid),
    Team(Uuid),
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
        }
    }

    #[must_use]
    pub const fn subject_id(self) -> Uuid {
        match self {
            Self::User(id) | Self::Guest(id) | Self::Group(id) | Self::Team(id) => id,
        }
    }

    /// The permission subject for a `user`/`guest` grant; `None` for a group or team.
    pub fn principal(self) -> Option<Subject> {
        match self {
            Self::User(id) => Subject::new(achilles_perm::SubjectType::User, id).ok(),
            Self::Guest(id) => Subject::new(achilles_perm::SubjectType::Guest, id).ok(),
            Self::Group(_) | Self::Team(_) => None,
        }
    }
}

/// The role one direct grant gives on one asset.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AssetRole {
    Editor,
    Commenter,
    Viewer,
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
    todo!()
}
