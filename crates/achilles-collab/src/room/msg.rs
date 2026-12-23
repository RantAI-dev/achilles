//! What a room is told: frames and joins from its sockets, and the manager's requests (W4-3 PR B).

use std::sync::Arc;

use achilles_auth::SessionContext;
use serde_json::Value;
use tokio::sync::{OwnedSemaphorePermit, oneshot, watch};
use tokio::time::Instant;
use uuid::Uuid;
use yrs::StateVector;

use crate::access::{AccessError, DocumentAccess};
use crate::lanes::Turn;
use crate::outbox::Outbox;
use crate::protocol::Close;

/// One message to a room. A room handles them one at a time, in the order they arrive. The permit
/// a frame carries is the socket's in-flight slot: it is released when the room is done with it.
pub(crate) enum RoomMsg {
    Join(Box<Join>),
    Update(PendingUpdate),
    /// `state` is `Value::Null` for a cleared awareness.
    Awareness {
        conn: Uuid,
        state: Value,
        _permit: OwnedSemaphorePermit,
    },
    /// The JSON of a `COMMENTS` frame for the members who may read comments.
    Comments {
        json: Vec<u8>,
    },
    /// The socket of `conn` has ended.
    Leave {
        conn: Uuid,
    },
    /// Runs the revalidation rule on the members of `user` (or every member), then replies
    /// whether every targeted member got an answer.
    Recheck {
        user: Option<Uuid>,
        done: oneshot::Sender<bool>,
    },
    /// With `below`, only a room of an older generation closes.
    CloseAsset {
        below: Option<i64>,
        done: oneshot::Sender<()>,
    },
    Shutdown {
        done: oneshot::Sender<()>,
    },
}

/// One update of one member, from its socket until its apply.
pub(crate) struct PendingUpdate {
    pub(crate) conn: Uuid,
    pub(crate) generation: i64,
    pub(crate) bytes: Vec<u8>,
    /// The sender's turn: no other update of theirs applies while this one holds it.
    pub(crate) turn: Turn,
    /// When it stops waiting for a slot.
    pub(crate) deadline: Instant,
    pub(crate) _permit: OwnedSemaphorePermit,
}

/// One member's access check: the answer, or the error that keeps the member.
pub(crate) type Checked = (Uuid, Result<Option<DocumentAccess>, AccessError>);

/// A socket that has sent its HELLO and asks to be a member.
pub(crate) struct Join {
    pub(crate) conn: Uuid,
    pub(crate) user_id: Uuid,
    /// The access epoch the socket's check ran under. A recheck since then makes it stale.
    pub(crate) epoch: u64,
    pub(crate) generation: i64,
    pub(crate) state_vector: StateVector,
    pub(crate) access: DocumentAccess,
    pub(crate) session: watch::Receiver<SessionContext>,
    pub(crate) outbox: Arc<Outbox>,
    pub(crate) reply: oneshot::Sender<JoinReply>,
}

/// The room's answer to a join. A join the room drops without answering (the room ended first) is
/// retried by the manager on a new room.
pub(crate) enum JoinReply {
    /// The socket is a member: its SYNC is queued ahead of anything the room sends it later.
    Admitted,
    /// The socket is refused. Nothing was queued for it; the socket sends this close itself.
    Refused(Close),
    /// A recheck ran since the socket's access check: it must check again and join anew.
    /// Nothing was queued for it.
    StaleEpoch,
}
