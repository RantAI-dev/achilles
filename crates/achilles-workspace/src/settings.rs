//! The org's Space creation policy (`workspace_org_settings`): read, patch, and who may
//! create a Space under it. No row means the defaults.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice B")]

use achilles_auth::OrgRole;

use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

/// Who in an org may create a Space.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SpaceCreationPolicy {
    AdminsOnly,
    #[default]
    AdminsAndLeads,
    AllMembers,
}

impl SpaceCreationPolicy {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AdminsOnly => "admins_only",
            Self::AdminsAndLeads => "admins_and_leads",
            Self::AllMembers => "all_members",
        }
    }

    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "admins_only" => Some(Self::AdminsOnly),
            "admins_and_leads" => Some(Self::AdminsAndLeads),
            "all_members" => Some(Self::AllMembers),
            _ => None,
        }
    }
}

/// The org's policy beside whether this caller may create a Space under it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorkspaceSettings {
    pub space_creation_policy: SpaceCreationPolicy,
    pub can_create_space: bool,
}

/// Whether a caller with `role` (and any team lead standing, `leads_a_team`) may create a
/// Space under `policy`. Guests may never create one.
#[must_use]
pub fn can_create_space(policy: SpaceCreationPolicy, role: OrgRole, leads_a_team: bool) -> bool {
    if role == OrgRole::Guest {
        return false;
    }
    let is_admin = matches!(role, OrgRole::Owner | OrgRole::Admin);
    match policy {
        SpaceCreationPolicy::AdminsOnly => is_admin,
        SpaceCreationPolicy::AdminsAndLeads => is_admin || leads_a_team,
        SpaceCreationPolicy::AllMembers => true,
    }
}

impl WorkspaceService {
    /// Reads the org's creation policy (default `admins_and_leads` without a row) and
    /// whether the caller may create a Space. Guests are refused.
    pub async fn get_settings(
        &self,
        caller: &WorkspaceCaller,
    ) -> Result<WorkspaceSettings, WorkspaceError> {
        todo!()
    }

    /// Upserts the org's creation policy. Owner or admin only.
    pub async fn update_settings(
        &self,
        caller: &WorkspaceCaller,
        policy: SpaceCreationPolicy,
    ) -> Result<WorkspaceSettings, WorkspaceError> {
        todo!()
    }
}
