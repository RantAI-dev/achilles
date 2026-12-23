//! The upkeep pass that deletes the automatic versions an organization's retention rule no longer
//! keeps (plan items T8 to T14). Named versions and the live state are never touched.

mod delete;
mod find;

use std::sync::Arc;
use std::time::Duration;

use achilles_core::workspace_hooks::LegalHoldGuard;
use sqlx::{Connection, PgConnection, PgPool};
use tokio::sync::watch;
use uuid::Uuid;

use crate::error::CrdtError;
use crate::versions::retention::SupersededVersion;
use find::Work;

/// The session advisory lock one whole pass takes, over all servers.
const PASS_LOCK_NAME: &str = "achilles_version_thinning";

/// The release of that lock takes at most this long; then dropping its connection frees it.
const UNLOCK_TIMEOUT: Duration = Duration::from_secs(5);

/// How long the loop waits after boot before its first pass.
pub const VERSION_THINNING_FIRST_DELAY: Duration = Duration::from_secs(600);

/// How often a pass over all documents starts.
pub const VERSION_THINNING_INTERVAL: Duration = Duration::from_secs(3_600);

/// How long the loop waits after a failed pass.
const RETRY_DELAY: Duration = Duration::from_secs(900);

/// How long the loop waits after a pass that reached its limit.
const RESUME_DELAY: Duration = Duration::from_secs(60);

/// How much one pass may do. Each transaction deletes a small batch of one document's versions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ThinningLimits {
    /// Transactions of one pass, whatever their outcome.
    pub transactions: u32,
    /// Transactions of one pass on one document.
    pub transactions_per_document: u32,
    /// How long one transaction may work while it holds a document's head, which typing waits for.
    pub lock_limit: Duration,
}

impl Default for ThinningLimits {
    fn default() -> Self {
        Self {
            transactions: 2_000,
            transactions_per_document: 200,
            lock_limit: Duration::from_secs(2),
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
    // Detached, so dropping this future closes the connection, and with it frees the lock, instead
    // of returning a locked session to the pool.
    let mut lock_conn: PgConnection = pool.acquire().await?.detach();
    let acquired: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock(hashtextextended($1, 0))")
        .bind(PASS_LOCK_NAME)
        .fetch_one(&mut lock_conn)
        .await?;
    if !acquired {
        tracing::debug!("version thinning skipped: another pass holds the advisory lock");
        let _ = lock_conn.close().await;
        return Ok(ThinningOutcome::Skipped);
    }
    let mut pass = Pass {
        pool,
        legal_hold,
        limits,
        transactions_left: limits.transactions,
        looked_at: 0,
        report: ThinningReport::default(),
    };
    let result = pass.run(after).await;
    unlock(lock_conn).await;
    let resume_after = result?;
    let report = pass.report;
    tracing::info!(
        looked_at = pass.looked_at,
        documents = report.documents,
        deleted = report.deleted,
        held = report.held,
        failed = report.failed,
        limit_reached = resume_after.is_some(),
        "version thinning pass finished"
    );
    Ok(match resume_after {
        Some(resume_after) => ThinningOutcome::LimitReached {
            report,
            resume_after,
        },
        None => ThinningOutcome::Finished(report),
    })
}

/// Releases the pass lock and closes its connection, both within [`UNLOCK_TIMEOUT`].
async fn unlock(mut lock_conn: PgConnection) {
    let release = async {
        sqlx::query("SELECT pg_advisory_unlock(hashtextextended($1, 0))")
            .bind(PASS_LOCK_NAME)
            .execute(&mut lock_conn)
            .await?;
        lock_conn.close().await
    };
    match tokio::time::timeout(UNLOCK_TIMEOUT, release).await {
        Ok(Ok(())) => {}
        Ok(Err(err)) => tracing::warn!(error = %err, "failed to release the version thinning lock"),
        Err(_elapsed) => tracing::warn!("releasing the version thinning lock timed out"),
    }
}

/// One pass under the advisory lock.
struct Pass<'a> {
    pool: &'a PgPool,
    legal_hold: &'a dyn LegalHoldGuard<PgConnection>,
    limits: &'a ThinningLimits,
    transactions_left: u32,
    looked_at: u64,
    report: ThinningReport,
}

impl Pass<'_> {
    /// Goes through the documents after `after`. Returns where the next pass goes on when the
    /// transactions ran out, or `None` when this one reached the end.
    async fn run(
        &mut self,
        after: Option<ThinningCursor>,
    ) -> Result<Option<ThinningCursor>, CrdtError> {
        let start = ThinningCursor {
            org_id: Uuid::nil(),
            asset_id: Uuid::nil(),
        };
        let mut last = after.unwrap_or(start);
        loop {
            let mut documents = find::page(self.pool, last).await?;
            if documents.is_empty() {
                return Ok(None);
            }
            find::leave_out_held(self.pool, self.legal_hold, &mut documents).await;
            for document in &documents {
                match &document.work {
                    Work::Nothing => {}
                    Work::Held => self.report.held += 1,
                    Work::Unchecked => self.report.failed += 1,
                    Work::Delete(_) if self.transactions_left == 0 => return Ok(Some(last)),
                    Work::Delete(versions) => {
                        if self.thin(document, versions).await {
                            self.looked_at += 1;
                            return Ok(Some(document.cursor));
                        }
                    }
                }
                self.looked_at += 1;
                last = document.cursor;
            }
        }
    }

    /// Deletes `versions` of one document in small transactions. `true` when the pass ran out of
    /// transactions before the document was through.
    async fn thin(&mut self, document: &find::Document, versions: &[SupersededVersion]) -> bool {
        let ThinningCursor { org_id, asset_id } = document.cursor;
        let mut rest = versions;
        let mut transactions = 0;
        let mut deleted = 0;
        let cut = loop {
            if rest.is_empty() || transactions == self.limits.transactions_per_document {
                break false;
            }
            if self.transactions_left == 0 {
                break true;
            }
            self.transactions_left -= 1;
            transactions += 1;
            let batch = rest.get(..delete::VERSIONS_PER_TRANSACTION).unwrap_or(rest);
            let limit = self.limits.lock_limit;
            match delete::batch(self.pool, self.legal_hold, document, batch, limit).await {
                Ok(delete::Step::Done {
                    deleted: gone,
                    taken,
                }) => {
                    deleted += gone;
                    rest = rest.get(taken..).unwrap_or_default();
                }
                Ok(delete::Step::Held) => {
                    self.report.held += 1;
                    break false;
                }
                Ok(delete::Step::Leave) => break false,
                Err(err) => {
                    self.report.failed += 1;
                    tracing::warn!(%org_id, %asset_id, error = %err, "version thinning failed");
                    break false;
                }
            }
        };
        if deleted > 0 {
            self.report.documents += 1;
            self.report.deleted += deleted;
            tracing::info!(%org_id, %asset_id, count = deleted, "thinned document versions");
        }
        cut
    }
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
    let mut shutdown = shutdown;
    let mut after = None;
    let mut wait = first_delay;
    loop {
        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            () = tokio::time::sleep(wait) => {}
        }
        // Dropping the pass at shutdown rolls its open transaction back.
        let limits = ThinningLimits::default();
        let pass = run_version_thinning_once(&pool, legal_hold.as_ref(), &limits, after);
        let outcome = tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            outcome = pass => outcome,
        };
        let outcome = match outcome {
            Ok(outcome) => Some(outcome),
            Err(err) => {
                tracing::warn!(error = %err, "version thinning pass failed");
                None
            }
        };
        (wait, after) = next_pass(outcome, after, interval);
    }
}

/// How long the loop waits after a pass, and after which document the next one starts. `outcome` is
/// `None` for a failed pass. Both short waits stay within `interval`.
fn next_pass(
    outcome: Option<ThinningOutcome>,
    after: Option<ThinningCursor>,
    interval: Duration,
) -> (Duration, Option<ThinningCursor>) {
    match outcome {
        Some(ThinningOutcome::Finished(_)) => (interval, None),
        Some(ThinningOutcome::LimitReached { resume_after, .. }) => {
            (RESUME_DELAY.min(interval), Some(resume_after))
        }
        // Another server runs the pass.
        Some(ThinningOutcome::Skipped) => (interval, after),
        None => (RETRY_DELAY.min(interval), after),
    }
}

/// Resolves when `shutdown` is `true` or its sender is gone.
async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    while !*shutdown.borrow() {
        if shutdown.changed().await.is_err() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_outcome_has_its_wait_and_its_position() {
        let hour = VERSION_THINNING_INTERVAL;
        let at = |n| {
            Some(ThinningCursor {
                org_id: Uuid::from_u128(n),
                asset_id: Uuid::from_u128(n),
            })
        };
        let report = ThinningReport::default();
        let cut = |n| {
            at(n).map(|resume_after| ThinningOutcome::LimitReached {
                report,
                resume_after,
            })
        };
        let finished = Some(ThinningOutcome::Finished(report));
        let skipped = Some(ThinningOutcome::Skipped);
        assert_eq!(next_pass(finished, at(1), hour), (hour, None));
        assert_eq!(
            next_pass(cut(2), at(1), hour),
            (Duration::from_secs(60), at(2))
        );
        assert_eq!(
            next_pass(None, at(1), hour),
            (Duration::from_secs(900), at(1))
        );
        assert_eq!(next_pass(skipped, at(1), hour), (hour, at(1)));
        let short = Duration::from_millis(100);
        assert_eq!(next_pass(cut(2), None, short), (short, at(2)));
        assert_eq!(next_pass(None, None, short), (short, None));
    }
}
