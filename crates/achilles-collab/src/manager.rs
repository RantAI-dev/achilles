#![allow(
    clippy::todo,
    unused_variables,
    dead_code,
    reason = "contract stubs: the bodies are todo!() until the build lands"
)]
//! The room manager (W4-3 PR B, plan items 9 to 21): one room per asset, the caps, the checkpoints
//! and the revalidation. A room is an actor; the manager finds it, opens it and drops it.

use std::collections::HashMap;
use std::sync::Arc;

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::CrdtAssetHandler;
use uuid::Uuid;

use crate::access::AccessCheck;
use crate::config::CollabConfig;
use crate::store::RoomStore;

/// Which members a recheck covers (plan item 18). Each runs the revalidation rule of item 17 on
/// the matching members now, without waiting for the interval.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecheckScope {
    /// Every member of one asset.
    Asset { asset_id: Uuid },
    /// One user's members of one asset.
    AssetUser { asset_id: Uuid, user_id: Uuid },
    /// One user's members in every asset of one organization.
    OrgUser { org_id: Uuid, user_id: Uuid },
    /// Every member of every asset of one organization.
    Org { org_id: Uuid },
}

/// Owns the open rooms. Built once at boot and shared by every document socket.
pub struct RoomManager {
    config: CollabConfig,
    store: Arc<dyn RoomStore>,
    access: Arc<dyn AccessCheck>,
    handlers: HashMap<AssetKind, Arc<dyn CrdtAssetHandler>>,
}

impl RoomManager {
    /// A manager with no room open. `handlers` gives each kind its checks; a kind without one has
    /// no room.
    pub fn new(
        config: CollabConfig,
        store: Arc<dyn RoomStore>,
        access: Arc<dyn AccessCheck>,
        handlers: HashMap<AssetKind, Arc<dyn CrdtAssetHandler>>,
    ) -> Arc<Self> {
        todo!()
    }

    /// Runs the revalidation rule of plan item 17 on the matching members now. Returns once every
    /// matching member has been checked and, where it fails, closed.
    pub async fn recheck(&self, scope: RecheckScope) {
        todo!()
    }

    /// Closes every member of `asset_id` with 4409 and drops the room, without a checkpoint
    /// (plan item 19).
    pub async fn close_asset(&self, asset_id: Uuid) {
        todo!()
    }

    /// Drains the rooms at shutdown: each room that appended is checkpointed first, and pending
    /// checkpoints are awaited for at most `shutdown_checkpoint_wait` (plan item 16).
    pub async fn shutdown(&self) {
        todo!()
    }
}
