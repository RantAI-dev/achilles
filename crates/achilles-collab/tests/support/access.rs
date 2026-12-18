//! The fake permission check. The test grants, changes and revokes each member's access, and can
//! make the whole check unavailable.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

use achilles_auth::SessionContext;
use achilles_collab::access::{AccessCheck, AccessError, DocRole, DocumentAccess};
use achilles_collab::transport::BoxFuture;
use achilles_core::asset_kind::AssetKind;
use uuid::Uuid;

/// Grants keyed by `(asset, user)`. A missing grant is no access.
pub struct FakeAccess {
    grants: Mutex<HashMap<(Uuid, Uuid), DocumentAccess>>,
    unavailable: AtomicBool,
    panic_next_check: AtomicBool,
    gate: tokio::sync::watch::Sender<bool>,
    entered: AtomicUsize,
    concurrent: AtomicUsize,
    max_concurrent: AtomicUsize,
}

impl Default for FakeAccess {
    fn default() -> Self {
        Self {
            grants: Mutex::new(HashMap::new()),
            unavailable: AtomicBool::new(false),
            panic_next_check: AtomicBool::new(false),
            gate: tokio::sync::watch::channel(true).0,
            entered: AtomicUsize::new(0),
            concurrent: AtomicUsize::new(0),
            max_concurrent: AtomicUsize::new(0),
        }
    }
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

    /// The next check panics instead of answering. Only that one call panics.
    pub fn panic_next_check(&self) {
        self.panic_next_check.store(true, Ordering::SeqCst);
    }

    /// Makes every check fail with `AccessError::Unavailable` while `on` is true.
    pub fn set_unavailable(&self, on: bool) {
        self.unavailable.store(on, Ordering::SeqCst);
    }

    /// Holds every check open until `release_checks`: a check that cannot answer yet.
    pub fn hold_checks(&self) {
        self.gate.send_replace(false);
    }

    /// Lets held checks and every later check through.
    pub fn release_checks(&self) {
        self.gate.send_replace(true);
    }

    /// How many checks have been entered.
    pub fn checks_entered(&self) -> usize {
        self.entered.load(Ordering::SeqCst)
    }

    /// The most checks in flight at once so far.
    pub fn max_concurrent_checks(&self) -> usize {
        self.max_concurrent.load(Ordering::SeqCst)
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
            self.entered.fetch_add(1, Ordering::SeqCst);
            if self.panic_next_check.swap(false, Ordering::SeqCst) {
                panic!("the access check panics");
            }
            let seen = self.concurrent.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_concurrent.fetch_max(seen, Ordering::SeqCst);
            let mut gate = self.gate.subscribe();
            let _ = gate.wait_for(|open| *open).await;
            self.concurrent.fetch_sub(1, Ordering::SeqCst);
            if self.unavailable.load(Ordering::SeqCst) {
                return Err(AccessError::Unavailable);
            }
            Ok(self.lock().get(&(asset_id, session.user_id)).cloned())
        })
    }
}
