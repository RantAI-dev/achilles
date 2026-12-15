//! Spaces: flat company, team and private containers for assets, with explicit members.

pub mod create;
pub mod members;
pub mod update;

use uuid::Uuid;

/// Who can see a Space by being an org or team member (or by explicit private membership).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpaceVisibility {
    Company,
    Team,
    Private,
}

impl SpaceVisibility {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Company => "company",
            Self::Team => "team",
            Self::Private => "private",
        }
    }

    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "company" => Some(Self::Company),
            "team" => Some(Self::Team),
            "private" => Some(Self::Private),
            _ => None,
        }
    }
}

/// What a plain member of the Space gets by membership alone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DefaultAccess {
    View,
    Edit,
}

impl DefaultAccess {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::View => "view",
            Self::Edit => "edit",
        }
    }

    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "view" => Some(Self::View),
            "edit" => Some(Self::Edit),
            _ => None,
        }
    }
}

/// The stored icon key of a Space.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpaceIcon {
    Book,
    Layers,
    Briefcase,
    Megaphone,
    Users,
    Lock,
}

impl SpaceIcon {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Book => "book",
            Self::Layers => "layers",
            Self::Briefcase => "briefcase",
            Self::Megaphone => "megaphone",
            Self::Users => "users",
            Self::Lock => "lock",
        }
    }

    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "book" => Some(Self::Book),
            "layers" => Some(Self::Layers),
            "briefcase" => Some(Self::Briefcase),
            "megaphone" => Some(Self::Megaphone),
            "users" => Some(Self::Users),
            "lock" => Some(Self::Lock),
            _ => None,
        }
    }

    /// The icon a new Space of this visibility gets when none is named.
    #[must_use]
    pub const fn default_for(visibility: SpaceVisibility) -> Self {
        match visibility {
            SpaceVisibility::Company => Self::Book,
            SpaceVisibility::Team => Self::Users,
            SpaceVisibility::Private => Self::Lock,
        }
    }
}

/// A row of `workspace_space_members`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpaceMemberRole {
    Manager,
    Member,
}

impl SpaceMemberRole {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manager => "manager",
            Self::Member => "member",
        }
    }

    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "manager" => Some(Self::Manager),
            "member" => Some(Self::Member),
            _ => None,
        }
    }
}

/// The caller's standing on one Space, as the API shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpaceAccess {
    pub role: SpaceAccessRole,
    pub can_manage: bool,
    pub can_create_assets: bool,
}

/// The highest Space relation the caller holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpaceAccessRole {
    Manager,
    Editor,
    Viewer,
}

impl SpaceAccessRole {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manager => "manager",
            Self::Editor => "editor",
            Self::Viewer => "viewer",
        }
    }
}

/// One Space as returned by the API. Timestamps are preformatted UTC strings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Space {
    pub id: Uuid,
    pub name: String,
    pub description: String,
    pub visibility: SpaceVisibility,
    pub default_access: DefaultAccess,
    pub team_id: Option<Uuid>,
    pub icon: SpaceIcon,
    pub created_at: String,
    pub updated_at: String,
    pub access: SpaceAccess,
}

/// One row of `workspace_spaces`, with its member rows beside it: the input of
/// `tuples::space_tuples`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpaceState {
    pub org_id: Uuid,
    pub space_id: Uuid,
    pub visibility: SpaceVisibility,
    pub default_access: DefaultAccess,
    pub team_id: Option<Uuid>,
    pub members: Vec<SpaceMemberState>,
}

/// One member row as `space_tuples` reads it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpaceMemberState {
    pub user_id: Uuid,
    pub role: SpaceMemberRole,
    pub org_admin: bool,
}

/// One explicit member of a Space as the API returns one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpaceMember {
    pub user_id: Uuid,
    pub display_name: String,
    pub role: SpaceMemberRole,
}

/// Input to create a Space.
#[derive(Clone, Debug)]
pub struct CreateSpace {
    pub name: String,
    pub description: Option<String>,
    pub visibility: SpaceVisibility,
    pub default_access: Option<DefaultAccess>,
    pub team_id: Option<Uuid>,
    pub icon: Option<SpaceIcon>,
    pub manager_ids: Vec<Uuid>,
    pub member_ids: Vec<Uuid>,
}

/// Input to patch a Space. `team_id` is a double option: unset keeps the team, `None`
/// inside names no team.
#[derive(Clone, Debug, Default)]
pub struct UpdateSpace {
    pub name: Option<String>,
    pub description: Option<String>,
    pub icon: Option<SpaceIcon>,
    pub default_access: Option<DefaultAccess>,
    pub visibility: Option<SpaceVisibility>,
    pub team_id: Option<Option<Uuid>>,
}
