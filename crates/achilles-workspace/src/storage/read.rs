//! The org storage figures the web quota bar reads: the ledger counters, the used-bytes
//! sum the quota guards judge with, and the configured limit. A read only: it creates no
//! `workspace_org_storage` row and takes no lock on one.

use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::storage::failure::invariant;
use crate::storage::ledger::{read_row, used_bytes};

/// One org's storage figures, as `GET /v1/workspace/storage` returns them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorkspaceStorage {
    /// Active, trashed and reserved ledger bytes plus every registered contributor.
    pub used_bytes: u64,
    pub active_bytes: u64,
    pub trash_bytes: u64,
    /// The configured org quota (`ACHILLES_WORKSPACE_ORG_QUOTA_BYTES` at boot).
    pub limit_bytes: u64,
}

fn ledger_part(bytes: i64) -> Result<u64, WorkspaceError> {
    u64::try_from(bytes)
        .map_err(|_| WorkspaceError::Hook(invariant("a ledger counter is negative")))
}

impl WorkspaceService {
    /// Reads the caller's org storage figures. Guests are refused: org-wide figures are
    /// internal. A missing ledger row reads as zeros.
    pub async fn get_storage(
        &self,
        caller: &WorkspaceCaller,
    ) -> Result<WorkspaceStorage, WorkspaceError> {
        caller.require_not_guest()?;
        let contributors = self.hooks.quota_contributors();
        let limit_bytes = self.hooks.storage_quota_bytes().unwrap_or(u64::MAX);
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let storage = read_row(&mut tx, caller.org_id).await?;
        let used_bytes = used_bytes(&mut tx, caller.org_id, &storage, contributors).await?;
        tx.commit().await?;
        Ok(WorkspaceStorage {
            used_bytes,
            active_bytes: ledger_part(storage.active_blob_bytes)?,
            trash_bytes: ledger_part(storage.trashed_blob_bytes)?,
            limit_bytes,
        })
    }
}
