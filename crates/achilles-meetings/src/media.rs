//! The `MediaPlane` port (docs/ARCHITECTURE.md §4.7). Recording has its own port, `egress.rs`.

use std::future::Future;
use std::pin::Pin;

/// Boxed future so the port stays object-safe without `async-trait`.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// What `create_room` asks LiveKit for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RoomConfig {
    pub empty_timeout_secs: u32,
    pub departure_timeout_secs: u32,
    pub max_participants: u32,
}

impl Default for RoomConfig {
    fn default() -> Self {
        Self {
            empty_timeout_secs: 60,
            departure_timeout_secs: 20,
            max_participants: 100,
        }
    }
}

/// Who a join token is for. `identity` is the `meeting_participants.id`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JoinGrant {
    pub identity: String,
    pub name: String,
    /// A JSON string, `{"meetingId","userId","orgId"}`.
    pub metadata: String,
}

/// A signed join token and its `exp` claim in Unix seconds.
#[derive(Clone, PartialEq, Eq)]
pub struct JoinToken {
    pub token: String,
    pub expires_at_secs: i64,
}

impl std::fmt::Debug for JoinToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JoinToken")
            .field("token", &"<redacted>")
            .field("expires_at_secs", &self.expires_at_secs)
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum MediaError {
    /// The room or participant does not exist. Deleting or removing it again counts as done.
    #[error("not found")]
    NotFound,
    /// LiveKit answered with this HTTP status.
    #[error("upstream status {0}")]
    Upstream(u16),
    #[error("timed out")]
    Timeout,
    #[error("transport: {0}")]
    Transport(String),
}

/// The SFU behind meetings. RPCs are async; minting a token is local and sync.
pub trait MediaPlane: Send + Sync {
    /// Creates `room`, or does nothing when it exists.
    fn create_room<'a>(
        &'a self,
        room: &'a str,
        config: RoomConfig,
    ) -> BoxFuture<'a, Result<(), MediaError>>;

    /// Deletes `room`, disconnecting everyone in it.
    fn delete_room<'a>(&'a self, room: &'a str) -> BoxFuture<'a, Result<(), MediaError>>;

    /// Disconnects `identity` from `room`.
    fn remove_participant<'a>(
        &'a self,
        room: &'a str,
        identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>>;

    /// Mutes every published microphone track of `identity` in `room`. `NotFound` when the participant
    /// is not in the room; the caller treats that as done.
    fn mute_participant<'a>(
        &'a self,
        room: &'a str,
        identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>>;

    /// Mutes every published microphone track in `room` except those of `keep_identity` (the host).
    /// A room LiveKit no longer has counts as done.
    fn mute_all<'a>(
        &'a self,
        room: &'a str,
        keep_identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>>;

    /// Signs a join token for `room` valid from `now_secs` for 60 s, with no admin grant.
    fn issue_join_token(
        &self,
        room: &str,
        grant: &JoinGrant,
        now_secs: i64,
    ) -> Result<JoinToken, MediaError>;
}
