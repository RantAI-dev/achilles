//! Explicit members of a Space: listed, set and removed by role.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice B")]

use achilles_contacts::Page;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::spaces::{SpaceMember, SpaceMemberRole};

impl WorkspaceService {
    /// Lists a Space's explicit members (managers first, then display name), paged by the
    /// `{"v":1,"k":["manager"|"member","<displayName>"],"id":"<userId>"}` cursor.
    pub async fn list_space_members(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Page<SpaceMember>, WorkspaceError> {
        todo!()
    }

    /// Sets one member's role on a Space the caller manages, rewriting tuples through
    /// the diff.
    pub async fn set_space_member(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        user_id: Uuid,
        role: SpaceMemberRole,
    ) -> Result<SpaceMember, WorkspaceError> {
        todo!()
    }

    /// Removes one explicit member: by a manager, or by the member themself.
    pub async fn remove_space_member(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        user_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        todo!()
    }
}
