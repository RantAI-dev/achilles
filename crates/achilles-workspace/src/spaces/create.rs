//! Creating a Space under the org's creation policy.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice B")]

use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::spaces::{CreateSpace, Space};

impl WorkspaceService {
    /// Creates a Space the caller may create under the org policy, with its member rows
    /// and permission tuples, in one transaction.
    pub async fn create_space(
        &self,
        caller: &WorkspaceCaller,
        input: CreateSpace,
    ) -> Result<Space, WorkspaceError> {
        todo!()
    }
}
