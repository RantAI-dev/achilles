//! The values the read and append paths return.

use uuid::Uuid;

/// What an append acknowledges. Returned only after the commit succeeds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UpdateAck {
    /// The head's generation the updates were written at.
    pub generation: i64,
    /// The seq of the first update of the batch.
    pub first_seq: i64,
    /// The seq of the last update of the batch.
    pub last_seq: i64,
}

/// The state of one asset, read in one consistent snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocState {
    /// The head's generation. `1` for an asset without a head.
    pub generation: i64,
    /// The highest seq of the generation. `0` means no update yet.
    pub last_seq: i64,
    /// The seq the current snapshot covers.
    pub compacted_seq: i64,
    /// The current snapshot, if the head has one.
    pub current_snapshot_id: Option<Uuid>,
    /// The decompressed snapshot as a Yjs v1 update, if the head has one.
    pub snapshot: Option<Vec<u8>>,
    /// The updates after `compacted_seq`, ascending by seq.
    pub updates: Vec<StoredUpdate>,
}

/// One stored update.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredUpdate {
    /// The seq of the update within its generation.
    pub seq: i64,
    /// The Yjs v1 update bytes.
    pub payload: Vec<u8>,
}
