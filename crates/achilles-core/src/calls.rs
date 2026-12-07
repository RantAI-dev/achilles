//! The port conversation reads call to fill `activeCall` (W3-7, docs/calendar-meetings.md "Calls").
//! `achilles-server` binds the real reader only when a media plane exists; the no-op answers otherwise.

use std::collections::HashMap;

use serde::Serialize;
use uuid::Uuid;

pub use crate::meetings::BoxFuture;

/// The live call on one conversation, as one viewer sees it. Enum-like fields carry their wire
/// strings (`mediaKind`: `audio | video`, `scope`: `direct | group`, `state`: `ringing | active`,
/// `myState`: a `call_participants.state`) so this crate stays free of the calls types.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveCallSummary {
    pub id: Uuid,
    pub meeting_id: Uuid,
    pub media_kind: String,
    pub scope: String,
    pub state: String,
    pub is_ringing_group: bool,
    pub initiator_id: Uuid,
    /// The stored ring expiry (`2026-11-11T08:30:00.000Z`), kept after the call turns active; `None`
    /// for a call that never rang.
    pub ring_expires_at: Option<String>,
    /// Participants whose state is `joined`.
    pub joined_count: i64,
    /// The viewer's own participant state; `None` when the viewer has no row.
    pub my_state: Option<String>,
    /// `true` only while the viewer's own row rings silently (Do Not Disturb).
    pub is_silent: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("active call lookup failed: {0}")]
pub struct ActiveCallError(pub String);

/// Reads the live calls on conversations for one viewer.
pub trait ActiveCallReader: Send + Sync {
    /// The live call, keyed by conversation id, for each of `conversation_ids` that has one, as
    /// `user_id` in `org_id` sees it. Conversations without a live call are absent from the map.
    fn active_calls<'a>(
        &'a self,
        org_id: Uuid,
        user_id: Uuid,
        conversation_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashMap<Uuid, ActiveCallSummary>, ActiveCallError>>;
}

/// The default without a media plane: no conversation ever has a live call.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopActiveCallReader;

impl ActiveCallReader for NoopActiveCallReader {
    fn active_calls<'a>(
        &'a self,
        _org_id: Uuid,
        _user_id: Uuid,
        _conversation_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashMap<Uuid, ActiveCallSummary>, ActiveCallError>> {
        Box::pin(async { Ok(HashMap::new()) })
    }
}

#[cfg(test)]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use std::task::{Context, Poll, Waker};

    use super::*;

    #[test]
    fn the_noop_reader_finds_no_call() {
        let reader: &dyn ActiveCallReader = &NoopActiveCallReader;
        let ids = [Uuid::nil()];
        let mut fut = reader.active_calls(Uuid::nil(), Uuid::nil(), &ids);
        let mut cx = Context::from_waker(Waker::noop());
        match fut.as_mut().poll(&mut cx) {
            Poll::Ready(found) => assert_eq!(found, Ok(HashMap::new())),
            Poll::Pending => panic!("the no-op reader was pending"),
        }
    }
}
