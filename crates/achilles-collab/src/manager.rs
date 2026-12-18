//! The room manager (W4-3 PR B, plan items 9, 15, 16, 18, 19, 20 and 21): one room per asset, the
//! caps they are admitted under, the strike book and the checkpoints. A room is an actor; the
//! manager finds it, opens it and drops it. Everything the rooms share lives in `Shared`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use achilles_auth::SessionContext;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::CrdtAssetHandler;
use tokio::sync::{Semaphore, mpsc::UnboundedSender, oneshot};
use tokio::time::Instant;
use uuid::Uuid;

use crate::access::{AccessCheck, AccessError, DocumentAccess};
use crate::checkpoint::Checkpoints;
use crate::config::CollabConfig;
use crate::protocol::{
    CLOSE_FORBIDDEN, CLOSE_GOING_AWAY, CLOSE_RATE_LIMITED, CLOSE_TRY_AGAIN_LATER, Close,
};
use crate::room::{self, RoomInit, RoomMsg};
use crate::rooms::{Caps, Found, Rooms};
use crate::store::RoomStore;
use crate::strikes::Strikes;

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

/// What the manager and every room share.
pub(crate) struct Shared {
    pub(crate) config: CollabConfig,
    pub(crate) store: Arc<dyn RoomStore>,
    pub(crate) access: Arc<dyn AccessCheck>,
    pub(crate) handlers: HashMap<AssetKind, Arc<dyn CrdtAssetHandler>>,
    pub(crate) rooms: Mutex<Rooms>,
    pub(crate) strikes: Mutex<Strikes>,
    pub(crate) checkpoints: Checkpoints,
    /// Bounds how many rooms load at once (plan item 13).
    pub(crate) loads: Arc<Semaphore>,
    pub(crate) caps: Caps,
    /// Bumped by every recheck before it looks for members. A socket reads it before its access
    /// check and carries it in its join; a join under an older epoch is not admitted, so a
    /// recheck that raced the check is never passed by a stale grant.
    pub(crate) access_epoch: AtomicU64,
    /// The test pause between a socket taking a frame and writing it, if a test installed one.
    #[cfg(feature = "test-support")]
    pub(crate) serve_pause: Mutex<Option<Arc<crate::test_support::PauseGate>>>,
    /// The test pause before a join's blocking SYNC encode, if a test installed one.
    #[cfg(feature = "test-support")]
    pub(crate) join_pause: Mutex<Option<Arc<crate::test_support::PauseGate>>>,
}

#[cfg(feature = "test-support")]
impl Shared {
    /// The installed join pause, if any.
    pub(crate) fn join_pause(&self) -> Option<Arc<crate::test_support::PauseGate>> {
        lock(&self.join_pause).clone()
    }
}

/// Locks a `std` mutex the rooms share. The lock is never held across an await.
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Owns the open rooms. Built once at boot and shared by every document socket.
pub struct RoomManager {
    shared: Arc<Shared>,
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
        let caps = Caps {
            max_rooms: config.max_rooms,
            byte_cap: config.byte_cap,
            org_cap: config.byte_cap.saturating_mul(config.org_share_percent) / 100,
        };
        let shared = Shared {
            checkpoints: Checkpoints::new(
                Arc::clone(&store),
                config.checkpoint_concurrency,
                config.store_timeout,
            ),
            strikes: Mutex::new(Strikes::new(
                config.strike_limit,
                config.strike_window,
                config.strike_ban,
            )),
            loads: Arc::new(Semaphore::new(config.room_load_concurrency)),
            rooms: Mutex::new(Rooms::default()),
            access_epoch: AtomicU64::new(0),
            #[cfg(feature = "test-support")]
            serve_pause: Mutex::new(None),
            #[cfg(feature = "test-support")]
            join_pause: Mutex::new(None),
            caps,
            config,
            store,
            access,
            handlers,
        };
        Arc::new(Self {
            shared: Arc::new(shared),
        })
    }

    /// Runs the revalidation rule of plan item 17 on the matching members now. Returns once every
    /// matching member has been checked and, where it fails, closed.
    pub async fn recheck(&self, scope: RecheckScope) {
        // Bump first: a join checked before this moment must not be admitted after it.
        self.shared.access_epoch.fetch_add(1, Ordering::SeqCst);
        let user_id = match scope {
            RecheckScope::AssetUser { user_id, .. } | RecheckScope::OrgUser { user_id, .. } => {
                Some(user_id)
            }
            RecheckScope::Asset { .. } | RecheckScope::Org { .. } => None,
        };
        let senders = lock(&self.shared.rooms).senders(|asset, org| in_scope(scope, asset, org));
        ask_all(senders, |done| RoomMsg::Recheck {
            user: user_id,
            done,
        })
        .await;
    }

    /// Closes every member of `asset_id` with 4409 and drops the room, without a checkpoint
    /// (plan item 19).
    pub async fn close_asset(&self, asset_id: Uuid) {
        let senders = lock(&self.shared.rooms).senders(|asset, _| asset == asset_id);
        ask_all(senders, |done| RoomMsg::CloseAsset { done }).await;
    }

    /// Drains the rooms at shutdown: each room is closed and checkpointed, and pending checkpoints
    /// are awaited for at most `shutdown_checkpoint_wait` (plan item 16).
    pub async fn shutdown(&self) {
        let deadline = Instant::now() + self.shared.config.shutdown_checkpoint_wait;
        // Closing is decided under the rooms lock, with the list: a route either opened its
        // room before this and is on the list, or is refused after it.
        let rooms = {
            let mut rooms = lock(&self.shared.rooms);
            rooms.begin_shutdown();
            rooms.senders_with_dirty()
        };
        let (dirty, clean): (Vec<_>, Vec<_>) = rooms.into_iter().partition(|(_, _, dirty)| *dirty);
        let phases: [Vec<(Uuid, UnboundedSender<RoomMsg>)>; 2] = [
            dirty
                .into_iter()
                .map(|(asset_id, tx, _)| (asset_id, tx))
                .collect(),
            clean
                .into_iter()
                .map(|(asset_id, tx, _)| (asset_id, tx))
                .collect(),
        ];
        // Dirty rooms drain and checkpoint before the others. The whole call ends within one
        // wait since it started: room drains and checkpoint waits share the same deadline.
        for senders in phases {
            if !senders.is_empty() {
                let _ = tokio::time::timeout_at(
                    deadline,
                    ask_all(senders, |done| RoomMsg::Shutdown { done }),
                )
                .await;
            }
            // Always drain: a checkpoint of a room that ended just before shutdown spawned
            // after the list was taken, and it is owed its wait too.
            self.shared.checkpoints.drain_until(deadline).await;
        }
    }

    pub(crate) fn config(&self) -> &CollabConfig {
        &self.shared.config
    }

    /// The current access epoch. A socket reads it before its access check.
    pub(crate) fn access_epoch(&self) -> u64 {
        self.shared.access_epoch.load(Ordering::SeqCst)
    }

    /// Installs the pause a socket hits after taking a queued frame and before writing it.
    #[cfg(feature = "test-support")]
    pub fn install_serve_pause(&self, gate: Arc<crate::test_support::PauseGate>) {
        *lock(&self.shared.serve_pause) = Some(gate);
    }

    /// The installed serve pause, if any.
    #[cfg(feature = "test-support")]
    pub(crate) fn serve_pause(&self) -> Option<Arc<crate::test_support::PauseGate>> {
        lock(&self.shared.serve_pause).clone()
    }

    /// Installs the pause a join hits before its blocking SYNC encode.
    #[cfg(feature = "test-support")]
    pub fn install_join_pause(&self, gate: Arc<crate::test_support::PauseGate>) {
        *lock(&self.shared.join_pause) = Some(gate);
    }

    /// The permission check, bounded by the store timeout. `Unavailable` is not a refusal.
    pub(crate) async fn check_access(
        &self,
        session: &SessionContext,
        asset_id: Uuid,
    ) -> Result<Option<DocumentAccess>, AccessError> {
        let limit = self.shared.config.store_timeout;
        match tokio::time::timeout(limit, self.shared.access.document(session, asset_id)).await {
            Ok(answer) => answer,
            Err(_) => Err(AccessError::Unavailable),
        }
    }

    /// Counts a strike of `user_id` on `asset_id` (plan item 20).
    pub(crate) fn record_strike(&self, asset_id: Uuid, user_id: Uuid) {
        lock(&self.shared.strikes).record(asset_id, user_id, Instant::now());
    }

    /// The room a join goes to: the open one, or a new one it starts. The error is the close the
    /// socket sends instead of joining.
    pub(crate) fn route(
        &self,
        asset_id: Uuid,
        org_id: Uuid,
        kind: AssetKind,
        user_id: Uuid,
    ) -> Result<UnboundedSender<RoomMsg>, Close> {
        let shared = &self.shared;
        if lock(&shared.strikes)
            .banned_until(asset_id, user_id, Instant::now())
            .is_some()
        {
            return Err(Close::coded(CLOSE_RATE_LIMITED));
        }
        let Some(handler) = shared.handlers.get(&kind).cloned() else {
            return Err(Close::coded(CLOSE_FORBIDDEN));
        };
        let found = lock(&shared.rooms).find_or_open(asset_id, org_id, shared.config.max_rooms);
        match found {
            None if lock(&shared.rooms).is_closing() => Err(Close::plain(CLOSE_GOING_AWAY)),
            None => Err(Close::plain(CLOSE_TRY_AGAIN_LATER)),
            Some(Found::Open { tx, .. }) => Ok(tx),
            Some(Found::Opened { tx, rx, room_id }) => {
                let init = RoomInit {
                    shared: Arc::clone(shared),
                    asset_id,
                    org_id,
                    room_id,
                    handler,
                    rx,
                };
                tokio::spawn(room::run(init));
                Ok(tx)
            }
        }
    }
}

fn in_scope(scope: RecheckScope, asset: Uuid, org: Uuid) -> bool {
    match scope {
        RecheckScope::Asset { asset_id } | RecheckScope::AssetUser { asset_id, .. } => {
            asset == asset_id
        }
        RecheckScope::OrgUser { org_id, .. } | RecheckScope::Org { org_id } => org == org_id,
    }
}

/// Sends one message per room and waits for each room to answer. A room that is already gone does
/// not wait.
async fn ask_all(
    senders: Vec<(Uuid, UnboundedSender<RoomMsg>)>,
    make: impl Fn(oneshot::Sender<()>) -> RoomMsg,
) {
    let mut waits = Vec::with_capacity(senders.len());
    for (_, tx) in senders {
        let (done, wait) = oneshot::channel();
        if tx.send(make(done)).is_ok() {
            waits.push(wait);
        }
    }
    for wait in waits {
        let _ = wait.await;
    }
}
