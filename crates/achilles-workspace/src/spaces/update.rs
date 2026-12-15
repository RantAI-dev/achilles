//! Reading and patching Spaces, and listing the Spaces a caller can view.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice B")]

use achilles_contacts::Page;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::spaces::{Space, UpdateSpace};

impl WorkspaceService {
    /// Lists the Spaces the caller can view, ordered by name (or reverse name), paged by
    /// the `{"v":1,"k":"<name>","id":"<uuid>"}` cursor.
    pub async fn list_spaces(
        &self,
        caller: &WorkspaceCaller,
        limit: Option<&str>,
        cursor: Option<&str>,
        sort: Option<&str>,
    ) -> Result<Page<Space>, WorkspaceError> {
        todo!()
    }

    /// Fetches one Space the caller can view; `NotFound` otherwise.
    pub async fn get_space(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
    ) -> Result<Space, WorkspaceError> {
        todo!()
    }

    /// Patches a Space the caller manages, rewriting its tuples through the diff in the
    /// same transaction.
    pub async fn update_space(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        input: UpdateSpace,
    ) -> Result<Space, WorkspaceError> {
        todo!()
    }
}
