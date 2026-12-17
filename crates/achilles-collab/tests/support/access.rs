//! The fake permission check. The test grants, changes and revokes each member's access, and can
//! make the whole check unavailable.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

use achilles_auth::SessionContext;
use achilles_collab::access::{AccessCheck, AccessError, DocRole, DocumentAccess};
use achilles_collab::transport::BoxFuture;
use achilles_core::asset_kind::AssetKind;
use uuid::Uuid;

/// Grants keyed by `(asset, user)`. A missing grant is no access.
#[derive(Default)]
pub struct FakeAccess {
    grants: Mutex<HashMap<(Uuid, Uuid), DocumentAccess>>,
    unavailable: AtomicBool,
}

impl FakeAccess {
    /// Gives `session`'s user `role` on `asset_id`, in the session's organization.
    pub fn grant(&self, asset_id: Uuid, session: &SessionContext, role: DocRole, name: &str) {
        let access = DocumentAccess {
            org_id: session.org_id,
            kind: AssetKind::Doc,
            role,
            display_name: name.to_owned(),
        };
        self.lock().insert((asset_id, session.user_id), access);
    }

    /// Changes the role of an existing grant. A missing grant stays missing.
    pub fn set_role(&self, asset_id: Uuid, user_id: Uuid, role: DocRole) {
        if let Some(access) = self.lock().get_mut(&(asset_id, user_id)) {
            access.role = role;
        }
    }

    /// Removes the grant.
    pub fn revoke(&self, asset_id: Uuid, user_id: Uuid) {
        self.lock().remove(&(asset_id, user_id));
    }

    /// Makes every check fail with `AccessError::Unavailable` while `on` is true.
    pub fn set_unavailable(&self, on: bool) {
        self.unavailable.store(on, Ordering::SeqCst);
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<(Uuid, Uuid), DocumentAccess>> {
        self.grants.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl AccessCheck for FakeAccess {
    fn document<'a>(
        &'a self,
        session: &'a SessionContext,
        asset_id: Uuid,
    ) -> BoxFuture<'a, Result<Option<DocumentAccess>, AccessError>> {
        Box::pin(async move {
            if self.unavailable.load(Ordering::SeqCst) {
                return Err(AccessError::Unavailable);
            }
            Ok(self.lock().get(&(asset_id, session.user_id)).cloned())
        })
    }
}
