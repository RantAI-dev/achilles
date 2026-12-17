//! The duplicate hook of CRDT assets: copies a Doc, Sheet or Slide's latest snapshot and pending
//! updates into the new asset. Pins are not copied.

use std::sync::Arc;

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{
    AssetDuplicate, AssetDuplicateHook, BoxFuture, StorageHookError,
};
use sqlx::PgConnection;

use crate::snapshot::{PgSnapshotStore, SnapshotStore};

/// Copies a CRDT asset's content on duplicate. Registered once for Doc, Sheet and Slide.
#[derive(Clone)]
pub struct CrdtDuplicateHook {
    #[allow(
        dead_code,
        reason = "W4-21 stub: the next slice reads the snapshot store"
    )]
    snapshots: Arc<dyn SnapshotStore>,
}

impl CrdtDuplicateHook {
    /// A hook that reads and writes snapshot bytes through `snapshots`.
    pub fn new(snapshots: Arc<dyn SnapshotStore>) -> Self {
        Self { snapshots }
    }
}

impl Default for CrdtDuplicateHook {
    fn default() -> Self {
        Self::new(Arc::new(PgSnapshotStore))
    }
}

impl AssetDuplicateHook<PgConnection> for CrdtDuplicateHook {
    fn name(&self) -> &'static str {
        "crdt"
    }

    fn handles(&self, kind: AssetKind) -> bool {
        matches!(kind, AssetKind::Doc | AssetKind::Sheet | AssetKind::Slide)
    }

    fn duplicate<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _dup: &'a AssetDuplicate,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move {
            // W4-21: implemented in the next slice.
            Err(StorageHookError {
                hook: "crdt",
                message: "not implemented".to_owned(),
                is_retryable: false,
            })
        })
    }
}
