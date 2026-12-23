//! The room manager (W4-3 PR B, plan items 9, 15, 16, 18, 19, 20 and 21): one room per asset, the
//! caps they are admitted under, the strike book and the checkpoints. A room is an actor; the
//! manager finds it, opens it and drops it. Everything the rooms share lives in `Shared`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use achilles_auth::SessionContext;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::CrdtAssetHandler;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc::UnboundedSender, oneshot};
use tokio::time::Instant;
use uuid::Uuid;

use crate::access::{AccessCheck, AccessError, DocumentAccess};
use crate::checkpoint::Checkpoints;
use crate::config::CollabConfig;
use crate::lanes::{Lane, Lanes};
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
    /// Every member of every asset: the boot recheck that covers sockets accepted
    /// while the revocation tailer's first watermark snapshot was read, and what the
    /// tailer's owed set widens to when unfinished scopes pass its bound.
    All,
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
    /// One update of a person at a time.
    pub(crate) lanes: Lanes,
    /// The heavy applies that run at once, over every room.
    pub(crate) slots: Arc<Semaphore>,
    /// Bounds access checks in flight across every room, so revalidation rounds
    /// cannot drain the database pool between them.
    pub(crate) checks: Arc<Semaphore>,
    /// Bounds the closed sockets that wait for the client's own close.
    pub(crate) lingering: Arc<Semaphore>,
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
            max_rooms_per_org: config.max_rooms_per_org.min(config.max_rooms),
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
            checks: Arc::new(Semaphore::new(config.access_check_concurrency.max(1))),
            lingering: Arc::new(Semaphore::new(config.max_lingering)),
            rooms: Mutex::new(Rooms::default()),
            lanes: Lanes::default(),
            slots: Arc::new(Semaphore::new(config.apply_slots.max(1))),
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
        let _ = self.recheck_scopes(&[scope]).await;
    }

    /// Runs the revalidation rule on every scope at once: the access epoch is bumped
    /// once, the rooms lock is taken once to collect every matching room, each room is
    /// asked once per matching scope, and all of them are waited for together. Returns
    /// the scopes a room did not finish — a lost round or an unavailable check — in
    /// input order; an empty round, a room that ended and a member that left count as
    /// finished. An empty input bumps nothing and finishes nothing.
    pub async fn recheck_scopes(&self, scopes: &[RecheckScope]) -> Vec<RecheckScope> {
        if scopes.is_empty() {
            return Vec::new();
        }
        // Bump first: a join checked before this moment must not be admitted after it.
        self.shared.access_epoch.fetch_add(1, Ordering::SeqCst);
        let mut waits: Vec<(usize, oneshot::Receiver<bool>)> = Vec::new();
        {
            let rooms = lock(&self.shared.rooms);
            for (index, scope) in scopes.iter().enumerate() {
                let senders = rooms.senders(|asset, org| in_scope(*scope, asset, org));
                for (_, tx) in senders {
                    let (done, wait) = oneshot::channel();
                    if tx
                        .send(RoomMsg::Recheck {
                            user: user_of(*scope),
                            done,
                        })
                        .is_ok()
                    {
                        waits.push((index, wait));
                    }
                }
            }
        }
        let mut owed: Vec<usize> = Vec::new();
        for (index, wait) in waits {
            // A dropped waiter is a room that ended without answering: finished.
            if matches!(wait.await, Ok(false)) {
                owed.push(index);
            }
        }
        owed.sort_unstable();
        owed.dedup();
        scopes
            .iter()
            .enumerate()
            .filter_map(|(index, scope)| owed.binary_search(&index).is_ok().then_some(*scope))
            .collect()
    }

    /// Tells the open room of `asset_id`, if there is one, that a comment thread changed. It
    /// never opens a room and never waits: a hint with no room to go to is dropped.
    pub fn hint_comments(&self, org_id: Uuid, asset_id: Uuid, thread_id: Uuid, change: &str) {
        let senders =
            lock(&self.shared.rooms).senders(|asset, org| asset == asset_id && org == org_id);
        if senders.is_empty() {
            return;
        }
        let json = serde_json::json!({ "threadId": thread_id.to_string(), "change": change })
            .to_string()
            .into_bytes();
        for (_, tx) in senders {
            let _ = tx.send(RoomMsg::Comments { json: json.clone() });
        }
    }

    /// Closes every member of `asset_id` with 4409 and drops the room, without a checkpoint
    /// (plan item 19).
    pub async fn close_asset(&self, asset_id: Uuid) {
        let senders = lock(&self.shared.rooms).senders(|asset, _| asset == asset_id);
        ask_all(senders, |done| RoomMsg::CloseAsset { below: None, done }).await;
    }

    /// [`close_asset`](Self::close_asset), but only a room whose generation is below `generation`. A
    /// room that is still loading is judged once its load is in. A join queued behind the close is
    /// not refused, because it may name the new generation: it goes to a new room.
    pub async fn close_asset_below(&self, asset_id: Uuid, generation: i64) {
        let senders = lock(&self.shared.rooms).senders(|asset, _| asset == asset_id);
        let below = Some(generation);
        ask_all(senders, |done| RoomMsg::CloseAsset { below, done }).await;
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

    /// Whether the rooms have begun to drain. A test probe: shutdown order is only
    /// observable from outside through this flag.
    #[cfg(feature = "test-support")]
    pub fn is_shutting_down(&self) -> bool {
        lock(&self.shared.rooms).is_closing()
    }

    /// The slots no heavy update holds. A test probe.
    #[cfg(feature = "test-support")]
    pub fn free_apply_slots(&self) -> usize {
        self.shared.slots.available_permits()
    }

    /// The people a lane is kept for. A test probe.
    #[cfg(feature = "test-support")]
    pub fn lanes_kept(&self) -> usize {
        self.shared.lanes.len()
    }

    /// The lane of `user`, shared by all their sockets.
    pub(crate) fn lane(&self, user: Uuid) -> Lane {
        self.shared.lanes.of(user)
    }

    pub(crate) fn config(&self) -> &CollabConfig {
        &self.shared.config
    }

    /// The place of one closed socket that waits for the client's own close, if one is free.
    pub(crate) fn linger_place(&self) -> Option<OwnedSemaphorePermit> {
        Arc::clone(&self.shared.lingering).try_acquire_owned().ok()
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
        let found = lock(&shared.rooms).find_or_open(
            asset_id,
            org_id,
            shared.config.max_rooms,
            shared.caps.max_rooms_per_org,
        );
        match found {
            None if lock(&shared.rooms).is_closing() => Err(Close::plain(CLOSE_GOING_AWAY)),
            None => Err(Close::plain(CLOSE_TRY_AGAIN_LATER)),
            Some(Found::Open { tx, .. }) => Ok(tx),
            Some(Found::Opened { tx, rx, room_id }) => {
                // `RoomInit::new` builds the room's registration before the spawn, so the
                // slot is released even if the task is dropped before its first poll.
                let init =
                    RoomInit::new(Arc::clone(shared), asset_id, org_id, room_id, handler, rx);
                tokio::spawn(room::run(init));
                Ok(tx)
            }
        }
    }
}

fn user_of(scope: RecheckScope) -> Option<Uuid> {
    match scope {
        RecheckScope::AssetUser { user_id, .. } | RecheckScope::OrgUser { user_id, .. } => {
            Some(user_id)
        }
        RecheckScope::Asset { .. } | RecheckScope::Org { .. } | RecheckScope::All => None,
    }
}

fn in_scope(scope: RecheckScope, asset: Uuid, org: Uuid) -> bool {
    match scope {
        RecheckScope::Asset { asset_id } | RecheckScope::AssetUser { asset_id, .. } => {
            asset == asset_id
        }
        RecheckScope::OrgUser { org_id, .. } | RecheckScope::Org { org_id } => org == org_id,
        RecheckScope::All => true,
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

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::unimplemented,
    reason = "tests"
)]
mod tests {
    use std::any::Any;
    use std::collections::{BTreeSet, HashMap};

    use achilles_crdt::{
        BlobCheckError, Changes, CompactOutcome, CompactionExtractor, CrdtAssetHandler, CrdtError,
        DocState, ExtractError, ExtractedContent, HandlerLimits, HandlerViolation, RootKind,
        UpdateAck, WireUpdate,
    };
    use yrs::Doc;

    use super::*;
    use crate::access::DocumentAccess;
    use crate::transport::BoxFuture;

    /// Never called: the manager under test opens no room.
    struct StubStore;

    impl RoomStore for StubStore {
        fn load_state(
            &self,
            _org_id: Uuid,
            _asset_id: Uuid,
        ) -> BoxFuture<'_, Result<DocState, CrdtError>> {
            Box::pin(async { Err(CrdtError::AssetNotFound) })
        }

        fn append_updates<'a>(
            &'a self,
            _org_id: Uuid,
            _asset_id: Uuid,
            _expected_generation: i64,
            _updates: &'a [&'a [u8]],
        ) -> BoxFuture<'a, Result<UpdateAck, CrdtError>> {
            Box::pin(async { Err(CrdtError::AssetNotFound) })
        }

        fn checkpoint(&self, _asset_id: Uuid) -> BoxFuture<'_, Result<CompactOutcome, CrdtError>> {
            Box::pin(async { Err(CrdtError::AssetNotFound) })
        }
    }

    /// Never called: the manager under test opens no room.
    struct StubAccess;

    impl AccessCheck for StubAccess {
        fn document<'a>(
            &'a self,
            _session: &SessionContext,
            _asset_id: Uuid,
        ) -> BoxFuture<'a, Result<Option<DocumentAccess>, AccessError>> {
            Box::pin(async { Ok(None) })
        }
    }

    /// Never called: `route` only looks the handler up, and the room task never polls.
    struct StubHandler;

    impl CompactionExtractor for StubHandler {
        fn kind(&self) -> AssetKind {
            unimplemented!("the handler is never called")
        }

        fn extract(&self, _doc: &Doc) -> Result<ExtractedContent, ExtractError> {
            unimplemented!("the handler is never called")
        }
    }

    impl CrdtAssetHandler for StubHandler {
        fn limits(&self) -> HandlerLimits {
            unimplemented!("the handler is never called")
        }

        fn roots(&self) -> &'static [(&'static str, RootKind)] {
            unimplemented!("the handler is never called")
        }

        fn room_state(&self, _doc: &Doc) -> Box<dyn Any + Send> {
            unimplemented!("the handler is never called")
        }

        fn check_update(
            &self,
            _doc: &Doc,
            _update: &WireUpdate,
            _state: &mut (dyn Any + Send),
        ) -> Result<u64, HandlerViolation> {
            unimplemented!("the handler is never called")
        }

        fn validate_changes(
            &self,
            _doc: &Doc,
            _changes: &Changes,
            _state: &mut (dyn Any + Send),
        ) -> Result<BTreeSet<Uuid>, HandlerViolation> {
            unimplemented!("the handler is never called")
        }

        fn check_blobs<'a>(
            &'a self,
            _org_id: Uuid,
            _ids: &'a BTreeSet<Uuid>,
        ) -> BoxFuture<'a, Result<(), BlobCheckError>> {
            Box::pin(async move { unimplemented!("the handler is never called") })
        }
    }

    #[test]
    fn the_all_scope_matches_every_room() {
        assert!(in_scope(RecheckScope::All, Uuid::now_v7(), Uuid::now_v7()));
        assert!(in_scope(RecheckScope::All, Uuid::nil(), Uuid::nil()));
    }

    #[tokio::test]
    async fn a_batch_recheck_bumps_the_epoch_once_for_every_scope() {
        let manager = RoomManager::new(
            CollabConfig::default(),
            Arc::new(StubStore),
            Arc::new(StubAccess),
            HashMap::new(),
        );
        let before = manager.access_epoch();
        let unfinished = manager
            .recheck_scopes(&[
                RecheckScope::All,
                RecheckScope::Org {
                    org_id: Uuid::now_v7(),
                },
            ])
            .await;
        assert!(unfinished.is_empty(), "with no rooms nothing is owed");
        assert_eq!(
            manager.access_epoch(),
            before + 1,
            "one bump for the whole batch"
        );
        let unfinished = manager.recheck_scopes(&[]).await;
        assert!(unfinished.is_empty());
        assert_eq!(
            manager.access_epoch(),
            before + 1,
            "an empty batch bumps nothing"
        );
    }

    #[tokio::test]
    async fn a_recheck_of_all_bumps_the_access_epoch_first() {
        let manager = RoomManager::new(
            CollabConfig::default(),
            Arc::new(StubStore),
            Arc::new(StubAccess),
            HashMap::new(),
        );
        let before = manager.access_epoch();
        manager.recheck(RecheckScope::All).await;
        assert_eq!(
            manager.access_epoch(),
            before + 1,
            "the epoch bump is what covers a join whose check raced the recheck"
        );
    }

    #[test]
    fn a_room_dropped_before_its_first_poll_releases_its_org_place() {
        let handler: Arc<dyn CrdtAssetHandler> = Arc::new(StubHandler);
        let manager = RoomManager::new(
            CollabConfig {
                max_rooms: 10,
                max_rooms_per_org: 1,
                ..CollabConfig::default()
            },
            Arc::new(StubStore),
            Arc::new(StubAccess),
            HashMap::from([(AssetKind::Doc, handler)]),
        );
        let org = Uuid::now_v7();
        let user = Uuid::now_v7();
        // A current-thread runtime whose block_on returns without yielding after `route`
        // spawns the room task: the task is dropped before its first poll when the runtime
        // goes, and its place must still be the organization's again.
        let first = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime");
        let opened =
            first.block_on(async { manager.route(Uuid::now_v7(), org, AssetKind::Doc, user) });
        assert!(opened.is_ok(), "the first room opens");
        drop(opened);
        drop(first);
        let second = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime");
        let reopened =
            second.block_on(async { manager.route(Uuid::now_v7(), org, AssetKind::Doc, user) });
        assert!(
            reopened.is_ok(),
            "the dropped room's place is the organization's again"
        );
    }
}
