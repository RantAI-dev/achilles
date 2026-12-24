//! The calls a recorder worker makes: claim a capture or a compose job, keep its lease, record
//! what it stored and report the end. A Rust library over PostgreSQL, and the only way a worker
//! changes a recording.
//!
//! Every call names the fence number of its claim and is refused once the job has another one.
//! Nothing here depends on the memory of one process: a worker in another process, with its own
//! pool, gets the same answers. The status of a recording is written by the transitions only.

mod types;

use sqlx::PgPool;

pub use types::{
    CaptureEnd, CaptureGrant, ComposeFailure, ComposeGrant, ComposeResult, ConsentInterval,
    ConsentView, ControlError, Lease, LimitKind, LogObjectMeta, Missing, StoredLogObject,
};

use crate::recordings::log_crypto::LogKeyring;

/// The control functions of the recorder workers. A grant holds the key of one recording's log:
/// never log a grant's key, and never the keyring.
#[derive(Debug)]
#[expect(dead_code, reason = "the calls that read the fields follow")]
pub struct RecorderControl {
    pool: PgPool,
    keyring: LogKeyring,
}

impl RecorderControl {
    #[must_use]
    pub fn new(pool: PgPool, keyring: LogKeyring) -> Self {
        Self { pool, keyring }
    }
}
