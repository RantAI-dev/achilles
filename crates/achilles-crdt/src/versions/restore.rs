//! Restoring a kept version (plan items 17 to 24).

use uuid::Uuid;

use super::{RestoreOutcome, UnsettledRestore, VersionError, VersionGuard, VersionScope};
use crate::error::CrdtError;
use crate::store::CrdtStore;

pub(super) async fn run(
    store: &CrdtStore,
    _scope: &VersionScope,
    _version_id: Uuid,
    _expected_generation: i64,
    _guard: &dyn VersionGuard,
) -> RestoreOutcome {
    let _not_built_yet = &store.commit_seam;
    RestoreOutcome::Refused(VersionError::Contended)
}

pub(super) async fn landed(
    _store: &CrdtStore,
    _restore: &UnsettledRestore,
) -> Result<bool, CrdtError> {
    Ok(false)
}
