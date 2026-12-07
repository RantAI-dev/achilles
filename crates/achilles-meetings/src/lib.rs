//! Meetings (W3-5): the `MediaPlane` port and its LiveKit and noop adapters, 60 s join tokens, the
//! signed LiveKit webhook, the meeting lifecycle and the reaper and eviction jobs.
//! docs/calendar-meetings.md "Meetings" is the spec.

mod media;

pub use media::{BoxFuture, JoinGrant, JoinToken, MediaError, MediaPlane, RoomConfig};
