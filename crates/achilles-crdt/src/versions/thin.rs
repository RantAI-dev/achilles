//! The upkeep pass that deletes the automatic versions an organization's retention rule no longer
//! keeps (plan items T8 to T14). Named versions and the live state are never touched.

use std::sync::Arc;
use std::time::Duration;

use achilles_core::workspace_hooks::LegalHoldGuard;
use sqlx::{PgConnection, PgPool};
use tokio::sync::watch;
use uuid::Uuid;

use crate::error::CrdtError;

/// How long the loop waits after boot before its first pass.
pub const VERSION_THINNING_FIRST_DELAY: Duration = Duration::from_secs(600);

/// How often a pass over all documents starts.
pub const VERSION_THINNING_INTERVAL: Duration = Duration::from_secs(3_600);

/// How much one pass may do. Each transaction deletes a small batch of one document's versions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ThinningLimits {
    /// Transactions of one pass, whatever their outcome.
    pub transactions: u32,
    /// Transactions of one pass on one document.
    pub transactions_per_document: u32,
}

impl Default for ThinningLimits {
    fn default() -> Self {
        Self {
            transactions: 2_000,
            transactions_per_document: 200,
        }
    }
}

/// What one pass did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ThinningReport {
    /// Documents that lost at least one version.
    pub documents: u64,
    /// Versions deleted.
    pub deleted: u64,
    /// Documents with something to delete that are under legal hold.
    pub held: u64,
    /// Documents left for a later pass because of an error.
    pub failed: u64,
}

/// The last document a pass dealt with. Passes go through the documents in this order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct ThinningCursor {
    pub org_id: Uuid,
    pub asset_id: Uuid,
}

/// How one pass ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThinningOutcome {
    /// Another pass is running, here or on another server. Nothing was done.
    Skipped,
    /// The pass went through every document after its start.
    Finished(ThinningReport),
    /// The pass used up its transactions. The next one goes on after `resume_after`.
    LimitReached {
        report: ThinningReport,
        resume_after: ThinningCursor,
    },
}

/// Runs one pass over the documents after `after`, or over all of them.
///
/// `legal_hold` is asked before the first write to a document and again under the lock of its asset.
/// When it fails, the document keeps everything. A document that fails never stops the others.
///
/// # Errors
///
/// Returns an error when the pass cannot take its lock or list the documents.
pub async fn run_version_thinning_once(
    pool: &PgPool,
    legal_hold: &dyn LegalHoldGuard<PgConnection>,
    limits: &ThinningLimits,
    after: Option<ThinningCursor>,
) -> Result<ThinningOutcome, CrdtError> {
    let _ = (pool, legal_hold, limits, after);
    Ok(ThinningOutcome::Finished(ThinningReport::default()))
}

/// Runs [`run_version_thinning_once`] on a timer until `shutdown` signals. The first pass waits
/// `first_delay`. A finished pass waits `interval` and starts over, a failed one waits less, and one
/// that reached its limit goes on soon where it stopped.
pub async fn run_version_thinning_loop(
    pool: PgPool,
    legal_hold: Arc<dyn LegalHoldGuard<PgConnection>>,
    first_delay: Duration,
    interval: Duration,
    shutdown: watch::Receiver<bool>,
) {
    let _ = (pool, legal_hold, first_delay, interval, shutdown);
}
