//! Reading the content of one kept version.

use uuid::Uuid;

use super::{VersionError, VersionGuard, VersionScope};
use crate::store::CrdtStore;

pub(super) async fn content(
    _store: &CrdtStore,
    _scope: &VersionScope,
    _version_id: Uuid,
    _guard: &dyn VersionGuard,
) -> Result<Vec<u8>, VersionError> {
    Err(VersionError::NotFound)
}
