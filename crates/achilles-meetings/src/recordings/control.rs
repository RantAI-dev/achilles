//! The calls a recorder worker makes: claim a capture or a compose job, keep its lease, record
//! what it stored and report the end. A Rust library over PostgreSQL, and the only way a worker
//! changes a recording.
//!
//! Every call names the fence number of its claim and is refused once the job has another one.
//! Nothing here depends on the memory of one process: a worker in another process, with its own
//! pool, gets the same answers. The status of a recording is written by the transitions only.

mod types;

use std::fmt;
use std::sync::Arc;

use sqlx::PgPool;
use uuid::Uuid;

pub use types::{
    CaptureEnd, CaptureGrant, ComposeFailure, ComposeGrant, ComposeResult, ConsentInterval,
    ConsentView, ControlError, Lease, LimitKind, LogObjectMeta, Missing, StoredLogObject,
};

use crate::recordings::log_crypto::LogKeyring;
use crate::recordings::store::RecordingOutputStore;

/// The control functions of the recorder workers. A grant holds the key of one recording's log:
/// never log a grant's key, and never the keyring.
#[expect(dead_code, reason = "the calls that read the fields follow")]
pub struct RecorderControl {
    pool: PgPool,
    keyring: LogKeyring,
    output_store: Option<Arc<dyn RecordingOutputStore>>,
}

impl fmt::Debug for RecorderControl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecorderControl").finish_non_exhaustive()
    }
}

fn not_built() -> ControlError {
    ControlError::Unavailable("not built yet".to_owned())
}

#[allow(unused_variables, reason = "the bodies follow in the next commit")]
impl RecorderControl {
    #[must_use]
    pub fn new(pool: PgPool, keyring: LogKeyring) -> Self {
        Self {
            pool,
            keyring,
            output_store: None,
        }
    }

    /// Gives the store in which compose runs put their files. `finish_compose` needs it.
    #[must_use]
    pub fn with_output_store(mut self, store: Arc<dyn RecordingOutputStore>) -> Self {
        self.output_store = Some(store);
        self
    }

    pub async fn claim_capture(&self, owner: &str) -> Result<Option<CaptureGrant>, ControlError> {
        Err(not_built())
    }

    pub async fn renew_capture(
        &self,
        recording_id: Uuid,
        fence: i64,
        joined: bool,
    ) -> Result<Lease, ControlError> {
        Err(not_built())
    }

    pub async fn consents(
        &self,
        recording_id: Uuid,
        fence: i64,
    ) -> Result<ConsentView, ControlError> {
        Err(not_built())
    }

    pub async fn record_log_object(
        &self,
        recording_id: Uuid,
        fence: i64,
        meta: LogObjectMeta,
        consent_seq: i64,
    ) -> Result<(), ControlError> {
        Err(not_built())
    }

    pub async fn finish_capture(
        &self,
        recording_id: Uuid,
        fence: i64,
        end: CaptureEnd,
    ) -> Result<(), ControlError> {
        Err(not_built())
    }

    pub async fn claim_compose(&self, owner: &str) -> Result<Option<ComposeGrant>, ControlError> {
        Err(not_built())
    }

    pub async fn renew_compose(
        &self,
        recording_id: Uuid,
        fence: i64,
        progress_ms: i64,
    ) -> Result<Lease, ControlError> {
        Err(not_built())
    }

    pub async fn finish_compose(
        &self,
        recording_id: Uuid,
        fence: i64,
        result: ComposeResult,
    ) -> Result<(), ControlError> {
        Err(not_built())
    }

    pub async fn fail_compose(
        &self,
        recording_id: Uuid,
        fence: i64,
        code: ComposeFailure,
    ) -> Result<(), ControlError> {
        Err(not_built())
    }
}
