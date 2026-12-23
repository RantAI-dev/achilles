//! The hourly pass that deletes the old file versions the retention rule no longer keeps, and
//! gives their storage back. The current version and pinned versions are never touched.

use std::sync::Arc;
use std::time::Duration;

use achilles_core::workspace_hooks::LegalHoldGuard;
use sqlx::{PgConnection, PgPool};
use tokio::sync::watch;
use uuid::Uuid;

use crate::error::WorkspaceError;

/// How long the loop waits after boot before its first pass: ten minutes.
pub const FILE_VERSION_THINNING_FIRST_DELAY: Duration = Duration::from_secs(600);

/// How often a pass over all files starts: once an hour.
pub const FILE_VERSION_THINNING_INTERVAL: Duration = Duration::from_secs(3_600);

/// How much one pass may do. Each transaction deletes a small batch of one file's versions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileVersionThinningLimits {
    /// Transactions of one pass, whatever their outcome.
    pub transactions: u32,
    /// Transactions of one pass on one file.
    pub transactions_per_file: u32,
    /// How long one transaction may work while it holds a file's row and waits for locks.
    pub lock_limit: Duration,
}

impl Default for FileVersionThinningLimits {
    fn default() -> Self {
        Self {
            transactions: 2_000,
            transactions_per_file: 200,
            lock_limit: Duration::from_secs(2),
        }
    }
}

/// What one pass did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FileVersionThinningReport {
    /// Files that lost at least one version.
    pub files: u64,
    /// Versions deleted.
    pub deleted: u64,
    /// Files with something to delete that are under legal hold.
    pub held: u64,
    /// Files left for a later pass because of an error.
    pub failed: u64,
}

/// The last file a pass dealt with. Passes go through the files in this order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct FileVersionThinningCursor {
    pub org_id: Uuid,
    pub asset_id: Uuid,
}

/// How one pass ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileVersionThinningOutcome {
    /// Another pass is running, here or on another server. Nothing was done.
    Skipped,
    /// The pass went through every file after its start.
    Finished(FileVersionThinningReport),
    /// The pass used up its transactions. The next one goes on after `resume_after`.
    LimitReached {
        report: FileVersionThinningReport,
        resume_after: FileVersionThinningCursor,
    },
}

/// Runs one pass over the files after `after`, or over all of them.
///
/// `legal_hold` is asked before the first write to a file and again under the lock of its asset.
/// When it fails, the file keeps everything. A file that fails never stops the others.
///
/// # Errors
///
/// Returns an error when the pass cannot take its lock or list the files.
#[allow(
    clippy::todo,
    unused_variables,
    reason = "the body follows the acceptance tests"
)]
pub async fn run_file_version_thinning_once(
    pool: &PgPool,
    legal_hold: &dyn LegalHoldGuard<PgConnection>,
    limits: &FileVersionThinningLimits,
    after: Option<FileVersionThinningCursor>,
) -> Result<FileVersionThinningOutcome, WorkspaceError> {
    todo!()
}

/// Runs [`run_file_version_thinning_once`] on a timer until `shutdown` signals. The first pass
/// waits `first_delay`. A finished pass waits `interval` and starts over, a failed one waits less,
/// and one that reached its limit goes on soon where it stopped.
#[allow(
    clippy::todo,
    unused_variables,
    reason = "the body follows the acceptance tests"
)]
pub async fn run_file_version_thinning_loop(
    pool: PgPool,
    legal_hold: Arc<dyn LegalHoldGuard<PgConnection>>,
    first_delay: Duration,
    interval: Duration,
    shutdown: watch::Receiver<bool>,
) {
    todo!()
}
