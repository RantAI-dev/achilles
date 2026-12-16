//! The two hooks other crates call: the storage quota contributor and the asset purge hook. Both
//! run on the caller's connection, inside the caller's transaction. Their bodies land in slice A.
#![expect(clippy::todo, unused_variables, reason = "bodies land in slice A")]

use achilles_core::asset_kind::AssetKind;
use achilles_core::meetings::BoxFuture;
use achilles_core::workspace_hooks::{AssetPurgeHook, StorageHookError, StorageQuotaContributor};
use sqlx::PgConnection;
use uuid::Uuid;

/// The CRDT share of the org storage quota: snapshot bytes plus the distinct pinned blob bytes.
#[derive(Debug, Clone, Copy, Default)]
pub struct CrdtQuotaContributor;

impl StorageQuotaContributor<PgConnection> for CrdtQuotaContributor {
    fn name(&self) -> &'static str {
        "crdt"
    }

    fn used_bytes<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
    ) -> BoxFuture<'a, Result<u64, StorageHookError>> {
        todo!()
    }
}

/// Removes an asset's CRDT rows when the asset is purged, and schedules `blob.reclaim` for the
/// blobs only that asset pinned.
#[derive(Debug, Clone, Copy, Default)]
pub struct CrdtPurgeHook;

impl AssetPurgeHook<PgConnection> for CrdtPurgeHook {
    fn name(&self) -> &'static str {
        "crdt"
    }

    fn purge_asset<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        asset_id: Uuid,
        kind: AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        todo!()
    }
}
