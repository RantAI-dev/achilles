//! The room actor (W4-3 PR B, plan items 9 to 13, 16 and 17). One task per open asset owns the
//! document and handles one message at a time, so a frame is applied, stored and acknowledged before
//! the next one is looked at. The parts live in the submodules: members and fan-out, awareness, the
//! update pipeline, the commit, the rebuild and the revalidation.

mod awareness;
mod commit;
mod doc;
mod members;
mod msg;
mod parked;
mod pipeline;
mod rebuild;
mod revalidate;

use std::any::Any;
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use achilles_crdt::{CrdtAssetHandler, CrdtError};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::{Instant, MissedTickBehavior};
use uuid::Uuid;
use yrs::{ClientID, Doc};

pub(crate) use msg::{Checked, Join, JoinReply, PendingUpdate, RoomMsg};
pub(crate) use parked::Parked;

use crate::manager::{Shared, lock};
use crate::protocol::{CLOSE_FORBIDDEN, CLOSE_TRY_AGAIN_LATER, Close};

/// What a room needs to start. The manager builds it when it opens a room.
pub(crate) struct RoomInit {
    pub(crate) shared: Arc<Shared>,
    pub(crate) asset_id: Uuid,
    pub(crate) org_id: Uuid,
    pub(crate) room_id: u64,
    pub(crate) handler: Arc<dyn CrdtAssetHandler>,
    pub(crate) rx: UnboundedReceiver<RoomMsg>,
    /// Built before the spawn, not on the room task's first poll: a future dropped before
    /// that poll still drops this and unregisters the room, so its place is not leaked.
    registration: Registration,
}

impl RoomInit {
    pub(crate) fn new(
        shared: Arc<Shared>,
        asset_id: Uuid,
        org_id: Uuid,
        room_id: u64,
        handler: Arc<dyn CrdtAssetHandler>,
        rx: UnboundedReceiver<RoomMsg>,
    ) -> Self {
        let registration = Registration {
            shared: Arc::clone(&shared),
            asset_id,
            room_id,
            checkpoint: true,
        };
        Self {
            shared,
            asset_id,
            org_id,
            room_id,
            handler,
            rx,
            registration,
        }
    }
}

/// The live document and the handler's state for it, which the handler brings up to date with
/// every apply.
pub(crate) struct Live {
    pub(crate) doc: Doc,
    pub(crate) state: Box<dyn Any + Send>,
}

/// The room's view of the document's size. `estimate` is the bytes the room believes the document
/// takes; it grows by each stored update, and `real` is the last full encode of it.
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct Sizes {
    pub(crate) estimate: usize,
    pub(crate) real: usize,
    pub(crate) applied_since: usize,
    /// An update with a non-empty delete set was applied since the last full encode: the
    /// estimate may overstate a document that was edited down, so the next refusal re-encodes.
    pub(crate) deleted_since: bool,
}

/// How a room ends: the close every member gets, the refusal every queued join gets, whether the
/// asset is checkpointed, and who waits for the room to be gone.
pub(crate) struct End {
    pub(crate) members: Option<Close>,
    pub(crate) joins: Option<Close>,
    pub(crate) checkpoint: bool,
    pub(crate) done: Option<oneshot::Sender<()>>,
}

impl End {
    /// The room has no member for its grace period: nothing to close, joins retry on a new room.
    fn idle() -> Self {
        Self {
            members: None,
            joins: None,
            checkpoint: true,
            done: None,
        }
    }
}

/// What the actor does after one message or timer.
pub(crate) enum Flow {
    Continue,
    End(End),
}

/// The state of one open room. Only the actor touches it.
pub(crate) struct Room {
    pub(crate) shared: Arc<Shared>,
    pub(crate) asset_id: Uuid,
    pub(crate) org_id: Uuid,
    pub(crate) room_id: u64,
    pub(crate) handler: Arc<dyn CrdtAssetHandler>,
    /// `None` only while an apply holds the document, or after a failed apply until its rebuild.
    pub(crate) live: Option<Live>,
    pub(crate) generation: i64,
    pub(crate) last_seq: i64,
    pub(crate) members: members::Members,
    /// The user each client id of the document is bound to: a client id is one user's.
    pub(crate) bindings: HashMap<ClientID, Uuid>,
    /// The blob ids the document references and the org has been checked to own.
    pub(crate) verified_blobs: BTreeSet<Uuid>,
    pub(crate) sizes: Sizes,
    pub(crate) consecutive_failures: u32,
    /// When an empty room ends, if it is empty.
    pub(crate) grace_due: Option<Instant>,
    /// Where the spawned check task sends a finished round's answers.
    pub(crate) check_tx: UnboundedSender<Vec<Checked>>,
    /// The answers of the round in flight, applied before the next queued frame.
    pub(crate) check_rx: UnboundedReceiver<Vec<Checked>>,
    /// The spawned task of the round in flight, if any.
    pub(crate) check_handle: Option<JoinHandle<()>>,
    /// Who waits for the round in flight to be applied.
    pub(crate) round_dones: Vec<oneshot::Sender<bool>>,
    /// The rechecks merged while a round is in flight: one next round.
    pub(crate) pending_recheck: Option<revalidate::PendingRecheck>,
    /// The heavy updates that wait for a slot.
    pub(crate) parked: Parked,
}

/// Runs one room to its end. Joins still queued when it ends are refused with its join close, or
/// dropped so the socket retries on a new room. The room's slot is removed first, so a retry never
/// finds this room.
pub(crate) async fn run(init: RoomInit) {
    let RoomInit {
        shared,
        asset_id,
        org_id,
        room_id,
        handler,
        mut rx,
        mut registration,
    } = init;
    let end = match Room::open(Arc::clone(&shared), asset_id, org_id, room_id, handler).await {
        Ok(room) => room.serve(&mut rx).await,
        Err(end) => end,
    };
    registration.checkpoint = end.checkpoint;
    // Dropping the registration now removes the slot and spawns the checkpoint, before `done`
    // is signalled: whoever waited for the room can then drain a checkpoint that exists.
    drop(registration);
    rx.close();
    while let Ok(message) = rx.try_recv() {
        match message {
            RoomMsg::Join(join) => {
                if let Some(close) = end.joins {
                    let _ = join.reply.send(JoinReply::Refused(close));
                }
            }
            RoomMsg::CloseAsset { done, .. } | RoomMsg::Shutdown { done } => {
                let _ = done.send(());
            }
            RoomMsg::Recheck { done, .. } => {
                let _ = done.send(true);
            }
            RoomMsg::Update(_)
            | RoomMsg::Awareness { .. }
            | RoomMsg::Comments { .. }
            | RoomMsg::Leave { .. } => {}
        }
    }
    if let Some(done) = end.done {
        let _ = done.send(());
    }
}

/// Unregisters the room when it ends, however it ends. Counts a panic as an end that checkpoints.
struct Registration {
    shared: Arc<Shared>,
    asset_id: Uuid,
    room_id: u64,
    checkpoint: bool,
}

impl Drop for Registration {
    fn drop(&mut self) {
        lock(&self.shared.rooms).remove(self.asset_id, self.room_id);
        if self.checkpoint {
            self.shared.checkpoints.spawn(self.asset_id);
        }
    }
}

impl Room {
    /// Loads the asset and builds its document. A failure is the room's end, with the refusal its
    /// queued joins get. Nothing was edited, so a failed open spawns no checkpoint.
    async fn open(
        shared: Arc<Shared>,
        asset_id: Uuid,
        org_id: Uuid,
        room_id: u64,
        handler: Arc<dyn CrdtAssetHandler>,
    ) -> Result<Self, End> {
        let refuse = |close: Close, checkpoint: bool| End {
            members: None,
            joins: Some(close),
            checkpoint,
            done: None,
        };
        let limit = shared.config.store_timeout;
        // The permit is held until the document is built: the load bound covers its build too.
        let Ok(_permit) = Arc::clone(&shared.loads).acquire_owned().await else {
            return Err(refuse(Close::plain(CLOSE_TRY_AGAIN_LATER), false));
        };
        let loaded = tokio::time::timeout(limit, shared.store.load_state(org_id, asset_id)).await;
        let state = match loaded {
            Ok(Ok(state)) => state,
            Ok(Err(CrdtError::AssetNotFound | CrdtError::AssetTrashed)) => {
                return Err(refuse(Close::coded(CLOSE_FORBIDDEN), false));
            }
            Ok(Err(error)) => {
                tracing::warn!(asset_id = %asset_id, error = %error, "room load failed");
                return Err(refuse(Close::plain(CLOSE_TRY_AGAIN_LATER), false));
            }
            Err(_) => {
                tracing::warn!(asset_id = %asset_id, "room load timed out");
                return Err(refuse(Close::plain(CLOSE_TRY_AGAIN_LATER), false));
            }
        };
        let generation = state.generation;
        let last_seq = state.last_seq;
        // The caps are checked before the build, on the encoded length of the snapshot plus
        // the updates; the cost is corrected to the built document's real size below.
        let stored_len = state
            .snapshot
            .as_deref()
            .map_or(0, <[u8]>::len)
            .saturating_add(
                state
                    .updates
                    .iter()
                    .map(|update| update.payload.len())
                    .sum::<usize>(),
            );
        let stored_cost = u64::try_from(stored_len)
            .unwrap_or(u64::MAX)
            .saturating_mul(shared.config.memory_multiple);
        if !lock(&shared.rooms).admit_cost(asset_id, room_id, stored_cost, shared.caps) {
            return Err(refuse(Close::plain(CLOSE_TRY_AGAIN_LATER), false));
        }
        let built_with = Arc::clone(&handler);
        let built =
            tokio::task::spawn_blocking(move || doc::build_live(&state, built_with.as_ref())).await;
        let Ok(Some((live, real))) = built else {
            tracing::warn!(asset_id = %asset_id, "room document does not rebuild");
            return Err(refuse(Close::plain(CLOSE_TRY_AGAIN_LATER), false));
        };
        let cost = u64::try_from(real)
            .unwrap_or(u64::MAX)
            .saturating_mul(shared.config.memory_multiple);
        lock(&shared.rooms).set_cost(asset_id, room_id, cost);
        let grace_due = Some(Instant::now() + shared.config.join_grace);
        let (check_tx, check_rx) = tokio::sync::mpsc::unbounded_channel();
        Ok(Self {
            shared,
            asset_id,
            org_id,
            room_id,
            handler,
            live: Some(live),
            generation,
            last_seq,
            members: members::Members::default(),
            bindings: HashMap::new(),
            verified_blobs: BTreeSet::new(),
            sizes: Sizes {
                estimate: real,
                real,
                applied_since: 0,
                deleted_since: false,
            },
            consecutive_failures: 0,
            grace_due,
            check_tx,
            check_rx,
            check_handle: None,
            round_dones: Vec::new(),
            pending_recheck: None,
            parked: Parked::default(),
        })
    }

    /// Runs the room until it ends, then closes its members with the end's close. A check round
    /// still in flight ends with the room, and everyone waiting on it is answered.
    async fn serve(mut self, rx: &mut UnboundedReceiver<RoomMsg>) -> End {
        let end = self.run_loop(rx).await;
        if let Some(handle) = self.check_handle.take() {
            handle.abort();
        }
        self.fire_checks_done();
        self.close_all(end.members);
        end
    }

    async fn run_loop(&mut self, rx: &mut UnboundedReceiver<RoomMsg>) -> End {
        let interval = self.shared.config.revalidate_interval;
        let mut revalidate = tokio::time::interval_at(Instant::now() + interval, interval);
        revalidate.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            let flush_due = self.members.flush_due;
            let grace_due = self.grace_due;
            let wait_due = self.parked.deadline();
            // Biased with the timers first: while messages keep arriving, a due flush, grace or
            // revalidation must still be served before the next message is read.
            let flow = tokio::select! {
                biased;
                () = wait_until(flush_due), if flush_due.is_some() => {
                    self.flush_awareness();
                    Flow::Continue
                }
                // The grace ends an empty room only when nobody is joining: a queued join is
                // read first however due the grace is (a zero grace must not refuse the join
                // that opened the room).
                () = wait_until(grace_due), if grace_due.is_some() && rx.is_empty() => Flow::End(End::idle()),
                _ = revalidate.tick() => {
                    self.start_revalidation().await;
                    Flow::Continue
                }
                // A finished round is applied before the next queued frame, so a frame handled
                // after it obeys the new access.
                checked = self.check_rx.recv(), if self.check_handle.is_some() => match checked {
                    Some(results) => {
                        self.on_checks(results).await;
                        Flow::Continue
                    }
                    None => Flow::Continue,
                },
                // A round whose task has ended is applied from the channel when it answered
                // (its answers can be queued while the recv above was pending); a round that
                // ended without answering (it panicked) counts as unavailable instead.
                () = round_finished(&mut self.check_handle), if self.check_handle.is_some() => {
                    let wait = self.parked.take_wait();
                    let ((), wait) = parked::beside(wait, self.on_round_ended()).await;
                    self.parked.put_back(wait);
                    Flow::Continue
                }
                // Above new messages, so that a waiting update is not starved by them.
                slot = self.parked.slot(&self.shared.slots), if self.parked.wants_slot() => {
                    let flow = self.run_parked(slot).await;
                    self.parked.let_go_first(rx.len());
                    flow
                }
                // Below the slot: an update whose slot is there is applied, however late.
                () = wait_until(wait_due), if wait_due.is_some() => {
                    self.expire_parked();
                    Flow::Continue
                }
                message = rx.recv() => match message {
                    Some(message) => {
                        self.parked.took_message();
                        let wait = self.parked.take_wait();
                        let (flow, wait) = parked::beside(wait, self.handle(message)).await;
                        self.parked.put_back(wait);
                        flow
                    }
                    None => Flow::End(End::idle()),
                },
            };
            if let Flow::End(end) = flow {
                return end;
            }
        }
    }

    async fn handle(&mut self, message: RoomMsg) -> Flow {
        match message {
            RoomMsg::Join(join) => {
                self.on_join(*join).await;
                Flow::Continue
            }
            RoomMsg::Update(update) => self.on_update(update, None).await,
            RoomMsg::Awareness {
                conn,
                state,
                _permit,
            } => {
                self.on_awareness(conn, state);
                Flow::Continue
            }
            RoomMsg::Comments { json } => {
                self.on_comments(json);
                Flow::Continue
            }
            RoomMsg::Leave { conn } => {
                self.on_leave(conn);
                Flow::Continue
            }
            RoomMsg::Recheck { user, done } => {
                self.start_checks(user, done).await;
                Flow::Continue
            }
            RoomMsg::CloseAsset { below, done } => {
                if below.is_some_and(|below| self.generation >= below) {
                    let _ = done.send(());
                    return Flow::Continue;
                }
                let stale = Close::coded(crate::protocol::CLOSE_STALE_GENERATION);
                Flow::End(End {
                    members: Some(stale),
                    joins: below.is_none().then_some(stale),
                    checkpoint: false,
                    done: Some(done),
                })
            }
            RoomMsg::Shutdown { done } => Flow::End(End {
                members: Some(Close::plain(crate::protocol::CLOSE_GOING_AWAY)),
                joins: Some(Close::plain(crate::protocol::CLOSE_GOING_AWAY)),
                checkpoint: true,
                done: Some(done),
            }),
        }
    }

    /// Closes every member with `close`, or just drops them when there is none.
    fn close_all(&mut self, close: Option<Close>) {
        self.parked.clear();
        for member in self.members.drain() {
            if let Some(close) = close {
                member.outbox.close_dropping_queued(close);
            }
        }
    }

    /// The document, when the room holds it.
    pub(crate) fn doc(&self) -> Option<&Doc> {
        self.live.as_ref().map(|live| &live.doc)
    }
}

/// Resolves when the round task in `handle` has ended, however it ended: awaiting the handle
/// reports a panic as a finished join, so the loop never waits on a round that is gone.
async fn round_finished(handle: &mut Option<JoinHandle<()>>) {
    if let Some(task) = handle.as_mut() {
        let _ = task.await;
    }
}

/// Waits until `at`, or forever when there is no deadline. Used in `select!` branches that a guard
/// disables anyway.
async fn wait_until(at: Option<Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}
