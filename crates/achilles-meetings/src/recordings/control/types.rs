//! What the recorder workers pass to [`super::RecorderControl`] and get back from it.

use uuid::Uuid;

use crate::recordings::log_crypto::LogKey;

/// How long a capture claim holds without a renew.
pub(super) const CAPTURE_LEASE_SECONDS: i64 = 15;
/// How long a compose claim holds without a renew.
pub(super) const COMPOSE_LEASE_SECONDS: i64 = 120;
/// The most stored bytes the raw log of one recording may have (24 GiB).
pub(super) const MAX_RAW_LOG_BYTES: i64 = 24 * 1024 * 1024 * 1024;
/// The highest position a log object may have: its name holds six digits.
pub(super) const MAX_LOG_OBJECT_SEQ: i32 = 999_999;
/// The largest file a compose run may report (3.5 GiB).
pub(super) const MAX_COMPOSED_BYTES: u64 = 3_758_096_384;

/// Why a call of [`super::RecorderControl`] did not do what was asked.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ControlError {
    /// The job is no longer this worker's: another worker took it over, it was closed, or the
    /// recording is gone. The worker stops at once and writes nothing more.
    #[error("the job is no longer held by this worker")]
    Lost,
    /// The consent number the worker filtered with is not the current one. The worker reads
    /// [`ConsentView`] again, filters again and stores the object under a new sequence number.
    #[error("the consents changed since the worker read them")]
    ConsentChanged,
    /// A limit of the recording was reached. Nothing was written.
    #[error("a limit of the recording was reached: {0:?}")]
    Limit(LimitKind),
    /// This process can not derive the key of the recording's log.
    #[error("the key of this recording log is not available")]
    KeyMissing,
    /// The database or the object store did not answer, or refused the call. Nothing was
    /// written, and the same call may be made again.
    #[error("recorder control unavailable: {0}")]
    Unavailable(String),
}

/// Which limit a call ran into.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LimitKind {
    /// The raw log of the recording may not grow further. The capture ends here.
    RawLogFull,
    /// One object is larger than a log object, or a composed file, may be.
    ObjectTooLarge,
    /// The recording has as many log objects as one key may seal.
    TooManyObjects,
}

/// What a worker holds after a claim or a renew.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Lease {
    /// The number every later call of this worker names. It grows with every claim.
    pub fence: i64,
    /// The PostgreSQL clock when the call was answered, in microseconds since the Unix epoch.
    pub server_now_us: i64,
    /// The capture should end: the recording was stopped, or its meeting no longer runs in the
    /// room. Always false for a compose job.
    pub stop_requested: bool,
    /// Grows with every withdrawn consent. A log object is recorded under the number the worker
    /// filtered with.
    pub consent_seq: i64,
    /// Grows with every stored consent decision. When it moved, the capture reads
    /// [`ConsentView`] again.
    pub consent_view_seq: i64,
}

/// What a recorder had to leave out of a log object.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Missing {
    /// People who should be in the recording are not.
    pub people: bool,
    /// Pictures of people who are in the recording are not.
    pub pictures: bool,
}

/// One stored object of the raw log, as its worker describes it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LogObjectMeta {
    /// The position within the worker's fence. A worker never uses a number twice.
    pub seq: u32,
    /// The first and the last time in the object, in microseconds on the PostgreSQL clock.
    pub first_us: i64,
    pub last_us: i64,
    /// The size of the stored object.
    pub bytes: u64,
    /// SHA-256 over the stored bytes.
    pub sha256: [u8; 32],
    pub missing: Missing,
}

/// A log object that counts: its row exists. `fence` is the claim that stored it. What an
/// object left out is kept on the recording, so `meta.missing` of a listed object is empty.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StoredLogObject {
    pub fence: i64,
    pub meta: LogObjectMeta,
}

/// A span in which one connection of one person may be recorded. All times are in microseconds
/// on the PostgreSQL clock. An open span has no end.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConsentInterval {
    pub identity: String,
    pub connection_id: String,
    pub from_us: i64,
    pub to_us: Option<i64>,
}

/// A withdrawal of one connection of one person, with the time of its own row on the PostgreSQL
/// clock.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConsentWithdrawal {
    pub identity: String,
    pub connection_id: String,
    pub at_us: i64,
    /// An earlier Stay of this connection holds only from a later time, so the clock was set back in
    /// between. It says nothing about another connection of the same person.
    pub is_before_stay: bool,
}

/// Who may be recorded, and when. A person without an interval appears nowhere in the log. Each
/// entry of both lists is for one connection of one person.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConsentView {
    pub server_now_us: i64,
    /// The number [`super::RecorderControl::record_log_object`] expects for objects filtered
    /// with this view.
    pub consent_seq: i64,
    pub intervals: Vec<ConsentInterval>,
    /// Every withdrawal, also one whose Stay is no longer among the intervals.
    pub withdrawals: Vec<ConsentWithdrawal>,
}

/// A claimed capture job: what a worker needs to record one meeting into the raw log.
#[derive(Debug)]
pub struct CaptureGrant {
    pub recording_id: Uuid,
    pub lease: Lease,
    pub org_id: Uuid,
    pub meeting_id: Uuid,
    pub room_name: String,
    /// The prefix of every log object of this recording, ending in `/`.
    pub log_prefix: String,
    pub log_key: LogKey,
    /// The log objects stored so far, by earlier claims too, in reading order `(fence, seq)`.
    pub objects: Vec<StoredLogObject>,
}

/// What the capture worker reports when it ends its capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CaptureEnd {
    pub duration_ms: i64,
}

/// A claimed compose job: what a worker needs to put the file of one recording together.
#[derive(Debug)]
pub struct ComposeGrant {
    pub recording_id: Uuid,
    pub lease: Lease,
    pub org_id: Uuid,
    /// The prefix of every log object of this recording, ending in `/`.
    pub log_prefix: String,
    pub log_key: LogKey,
    /// The log objects in reading order `(fence, seq)`.
    pub objects: Vec<StoredLogObject>,
    pub consents: ConsentView,
    /// The only key this run may upload its file to.
    pub output_key: String,
    pub max_output_bytes: u64,
}

/// What the compose worker reports for the file it uploaded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ComposeResult {
    pub size_bytes: u64,
    pub duration_ms: i64,
}

/// Why a compose run gave up. The code is stored with the job.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ComposeFailure {
    /// The finished file was refused when it was checked.
    OutputRejected,
    OutputTooLarge,
    LogObjectCorrupt,
    Internal,
    LogObjectMissing,
    StoreUnavailable,
    OutOfDisk,
    /// The log can not be opened any more. The recording fails at once.
    LogKeyMissing,
    /// The time in which a log is kept is over. The recording fails at once.
    DeadlinePassed,
}

impl ComposeFailure {
    /// The fixed code stored as the job's last error.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OutputRejected => "output_rejected",
            Self::OutputTooLarge => "output_too_large",
            Self::LogObjectCorrupt => "log_object_corrupt",
            Self::Internal => "internal",
            Self::LogObjectMissing => "log_object_missing",
            Self::StoreUnavailable => "store_unavailable",
            Self::OutOfDisk => "out_of_disk",
            Self::LogKeyMissing => "log_key_missing",
            Self::DeadlinePassed => "deadline_passed",
        }
    }
}
