//! The `EgressPlane` port for meeting recording (W3-9).

use crate::media::{BoxFuture, MediaError};

/// Lifecycle state of a LiveKit Egress job.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EgressStatus {
    Starting,
    Active,
    Ending,
    Complete,
    Failed,
    Aborted,
    LimitReached,
    Unknown,
}

impl EgressStatus {
    /// Whether LiveKit has finished running this job.
    #[must_use]
    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Complete | Self::Failed | Self::Aborted | Self::LimitReached
        )
    }
}

/// Output file reported by LiveKit Egress.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EgressFile {
    pub filename: String,
    pub location: String,
    pub size_bytes: i64,
    pub duration_ms: Option<i64>,
}

/// Snapshot of one LiveKit Egress job from Twirp or a webhook.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EgressJob {
    pub egress_id: String,
    pub room_name: String,
    /// The key asked for at the start or, without it, the first file result's name.
    pub requested_key: Option<String>,
    pub status: EgressStatus,
    pub file: Option<EgressFile>,
}

impl EgressJob {
    /// Finished means a non-empty location and a size above 0, whatever the status says.
    #[must_use]
    pub fn finished_file(&self) -> Option<&EgressFile> {
        self.file
            .as_ref()
            .filter(|f| !f.location.is_empty() && f.size_bytes > 0)
    }
}

/// Control plane for room composite recording jobs.
pub trait EgressPlane: Send + Sync {
    /// Starts a room composite MP4 recording writing to `storage_key`.
    fn start<'a>(
        &'a self,
        room: &'a str,
        storage_key: &'a str,
    ) -> BoxFuture<'a, Result<EgressJob, MediaError>>;

    /// Stops `egress_id`. Not found and already-ended jobs count as done.
    fn stop<'a>(&'a self, egress_id: &'a str) -> BoxFuture<'a, Result<(), MediaError>>;

    /// Every job of the room LiveKit still knows, ended ones included.
    fn list_room<'a>(&'a self, room: &'a str) -> BoxFuture<'a, Result<Vec<EgressJob>, MediaError>>;

    /// Every job LiveKit calls active, in any room.
    fn list_active<'a>(&'a self) -> BoxFuture<'a, Result<Vec<EgressJob>, MediaError>>;

    /// Whether the hidden recorder is in the room now. A room LiveKit does not have: false.
    fn has_recorder<'a>(&'a self, room: &'a str) -> BoxFuture<'a, Result<bool, MediaError>>;
}
