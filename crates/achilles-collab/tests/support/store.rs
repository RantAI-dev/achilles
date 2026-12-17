//! The fake store of the room tests. It keeps committed updates in memory, records every call in
//! order, and can be told how the next append or load fails.

use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard, PoisonError};

use achilles_collab::store::RoomStore;
use achilles_collab::transport::BoxFuture;
use achilles_crdt::{CompactOutcome, CrdtError, DocState, StoredUpdate, UpdateAck};
use tokio::sync::watch;
use uuid::Uuid;

/// One call the room made to the store, in the order it made them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Call {
    /// `load_state` was called.
    Load { asset_id: Uuid },
    /// `append_updates` was called (recorded on entry, whether or not it commits).
    Append {
        asset_id: Uuid,
        generation: i64,
        updates: usize,
    },
    /// `checkpoint` was called.
    Checkpoint { asset_id: Uuid },
}

/// What the next append does instead of a plain commit.
pub enum AppendFault {
    /// The append returns this error and stores nothing.
    Fail(CrdtError),
    /// The append commits, then returns this error, as when the reply to a commit is lost.
    CommitThenFail(CrdtError),
    /// The append never returns, so only the room's store timeout ends it.
    Hang,
}

struct State {
    generation: i64,
    committed: Vec<Vec<u8>>,
    calls: Vec<Call>,
    append_faults: VecDeque<AppendFault>,
    load_faults: VecDeque<CrdtError>,
}

/// An in-memory `RoomStore` for one asset. Generation 1, like a new head. Loads and checkpoints
/// record their call on entry, then wait at their gate while it is held.
pub struct FakeStore {
    state: Mutex<State>,
    load_gate: watch::Sender<bool>,
    checkpoint_gate: watch::Sender<bool>,
    append_delay: Mutex<std::time::Duration>,
}

impl FakeStore {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(State {
                generation: 1,
                committed: Vec::new(),
                calls: Vec::new(),
                append_faults: VecDeque::new(),
                load_faults: VecDeque::new(),
            }),
            load_gate: watch::channel(true).0,
            checkpoint_gate: watch::channel(true).0,
            append_delay: Mutex::new(std::time::Duration::ZERO),
        }
    }

    /// Makes every load wait until `release_loads`.
    pub fn hold_loads(&self) {
        self.load_gate.send_replace(false);
    }

    /// Lets the held loads and every later load through.
    pub fn release_loads(&self) {
        self.load_gate.send_replace(true);
    }

    /// Makes every checkpoint wait until `release_checkpoints`.
    pub fn hold_checkpoints(&self) {
        self.checkpoint_gate.send_replace(false);
    }

    /// Lets the held checkpoints and every later checkpoint through.
    pub fn release_checkpoints(&self) {
        self.checkpoint_gate.send_replace(true);
    }

    /// Every call so far, in order.
    pub fn calls(&self) -> Vec<Call> {
        self.lock().calls.clone()
    }

    /// How many `load_state` calls the room made.
    pub fn loads(&self) -> usize {
        self.lock()
            .calls
            .iter()
            .filter(|call| matches!(call, Call::Load { .. }))
            .count()
    }

    /// How many `checkpoint` calls the room made.
    pub fn checkpoints(&self) -> usize {
        self.lock()
            .calls
            .iter()
            .filter(|call| matches!(call, Call::Checkpoint { .. }))
            .count()
    }

    /// How many `append_updates` calls the room made, committed or not.
    pub fn append_attempts(&self) -> usize {
        self.lock()
            .calls
            .iter()
            .filter(|call| matches!(call, Call::Append { .. }))
            .count()
    }

    /// The payloads committed so far, in seq order.
    pub fn committed(&self) -> Vec<Vec<u8>> {
        self.lock().committed.clone()
    }

    /// Commits `update` as if an earlier session had written it. Not recorded as a call.
    pub fn seed(&self, update: Vec<u8>) {
        self.lock().committed.push(update);
    }

    /// Moves the head to `generation`, so the room's generation is stale.
    pub fn set_generation(&self, generation: i64) {
        self.lock().generation = generation;
    }

    /// Every plain commit waits `delay` before storing. Zero (the default) never waits.
    pub fn set_append_delay(&self, delay: std::time::Duration) {
        *self
            .append_delay
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = delay;
    }

    /// The next append takes this fault.
    pub fn queue_append(&self, fault: AppendFault) {
        self.lock().append_faults.push_back(fault);
    }

    /// The next load fails with this error.
    pub fn queue_load_error(&self, error: CrdtError) {
        self.lock().load_faults.push_back(error);
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Default for FakeStore {
    fn default() -> Self {
        Self::new()
    }
}

impl RoomStore for FakeStore {
    fn load_state(
        &self,
        _org_id: Uuid,
        asset_id: Uuid,
    ) -> BoxFuture<'_, Result<DocState, CrdtError>> {
        Box::pin(async move {
            self.lock().calls.push(Call::Load { asset_id });
            let mut gate = self.load_gate.subscribe();
            let _ = gate.wait_for(|open| *open).await;
            let mut state = self.lock();
            if let Some(error) = state.load_faults.pop_front() {
                return Err(error);
            }
            let updates: Vec<StoredUpdate> = state
                .committed
                .iter()
                .enumerate()
                .map(|(index, payload)| StoredUpdate {
                    seq: index as i64 + 1,
                    payload: payload.clone(),
                })
                .collect();
            Ok(DocState {
                generation: state.generation,
                last_seq: updates.len() as i64,
                compacted_seq: 0,
                current_snapshot_id: None,
                snapshot: None,
                updates,
            })
        })
    }

    fn append_updates<'a>(
        &'a self,
        _org_id: Uuid,
        asset_id: Uuid,
        expected_generation: i64,
        updates: &'a [&'a [u8]],
    ) -> BoxFuture<'a, Result<UpdateAck, CrdtError>> {
        Box::pin(async move {
            let fault = {
                let mut state = self.lock();
                state.calls.push(Call::Append {
                    asset_id,
                    generation: expected_generation,
                    updates: updates.len(),
                });
                state.append_faults.pop_front()
            };
            let lost_reply = match fault {
                Some(AppendFault::Fail(error)) => return Err(error),
                Some(AppendFault::Hang) => return std::future::pending().await,
                Some(AppendFault::CommitThenFail(error)) => Some(error),
                None => None,
            };
            let delay = *self
                .append_delay
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            let mut state = self.lock();
            if expected_generation != state.generation {
                return Err(CrdtError::StaleGeneration {
                    current: state.generation,
                });
            }
            let first_seq = state.committed.len() as i64 + 1;
            state
                .committed
                .extend(updates.iter().map(|update| update.to_vec()));
            let ack = UpdateAck {
                generation: state.generation,
                first_seq,
                last_seq: state.committed.len() as i64,
            };
            match lost_reply {
                Some(error) => Err(error),
                None => Ok(ack),
            }
        })
    }

    fn checkpoint(&self, asset_id: Uuid) -> BoxFuture<'_, Result<CompactOutcome, CrdtError>> {
        Box::pin(async move {
            self.lock().calls.push(Call::Checkpoint { asset_id });
            let mut gate = self.checkpoint_gate.subscribe();
            let _ = gate.wait_for(|open| *open).await;
            Ok(CompactOutcome::NothingToDo)
        })
    }
}
