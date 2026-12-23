//! The hourly pass that deletes the old file versions the retention rule no longer keeps, and
//! gives their storage back. The current version and pinned versions are never touched.

mod delete;
mod find;
mod rule;
mod schedule;

use std::sync::Arc;
use std::time::Duration;

use achilles_core::workspace_hooks::LegalHoldGuard;
use sqlx::{Connection, PgConnection, PgPool};
use tokio::sync::watch;
use uuid::Uuid;

use crate::error::WorkspaceError;
use crate::storage::STORAGE_RECONCILE_UNLOCK_TIMEOUT;
use delete::Step;
use find::Work;

/// The session advisory lock one whole pass takes, over all servers.
const PASS_LOCK_NAME: &str = "achilles_file_version_thinning";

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
/// Returns an error when the pass cannot take its lock, loses it or cannot list the files.
pub async fn run_file_version_thinning_once(
    pool: &PgPool,
    legal_hold: &dyn LegalHoldGuard<PgConnection>,
    limits: &FileVersionThinningLimits,
    after: Option<FileVersionThinningCursor>,
) -> Result<FileVersionThinningOutcome, WorkspaceError> {
    // Detached, so dropping this future closes the connection, and with it frees the lock, instead
    // of returning a locked session to the pool.
    let mut lock_conn: PgConnection = pool.acquire().await?.detach();
    let acquired: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock(hashtextextended($1, 0))")
        .bind(PASS_LOCK_NAME)
        .fetch_one(&mut lock_conn)
        .await?;
    if !acquired {
        tracing::debug!("file version thinning skipped: another pass holds the advisory lock");
        let _ = lock_conn.close().await;
        return Ok(FileVersionThinningOutcome::Skipped);
    }
    let mut pass = Pass {
        pool,
        legal_hold,
        limits,
        transactions_left: limits.transactions,
        looked_at: 0,
        report: FileVersionThinningReport::default(),
    };
    let result = pass.run(&mut lock_conn, after).await;
    unlock(lock_conn).await;
    let report = pass.report;
    if report.held > 0 {
        tracing::info!(
            metric = "workspace_file_versions_legal_hold_skips",
            count = report.held,
            "file version thinning left files under legal hold alone"
        );
    }
    let resume_after = result?;
    tracing::info!(
        looked_at = pass.looked_at,
        files = report.files,
        deleted = report.deleted,
        held = report.held,
        failed = report.failed,
        limit_reached = resume_after.is_some(),
        "file version thinning pass finished"
    );
    Ok(match resume_after {
        Some(resume_after) => FileVersionThinningOutcome::LimitReached {
            report,
            resume_after,
        },
        None => FileVersionThinningOutcome::Finished(report),
    })
}

/// Releases the pass lock and closes its connection, in bounded time: when the limit ends, dropping
/// the connection frees the lock.
async fn unlock(mut lock_conn: PgConnection) {
    let release = async {
        sqlx::query("SELECT pg_advisory_unlock(hashtextextended($1, 0))")
            .bind(PASS_LOCK_NAME)
            .execute(&mut lock_conn)
            .await?;
        lock_conn.close().await
    };
    match tokio::time::timeout(STORAGE_RECONCILE_UNLOCK_TIMEOUT, release).await {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            tracing::warn!(error = %err, "failed to release the file version thinning lock");
        }
        Err(_elapsed) => tracing::warn!("releasing the file version thinning lock timed out"),
    }
}

/// Fails when the connection that holds the pass lock is gone, and the lock with it. Another server
/// may have started by then. That does no harm, because each file is judged under its own row lock:
/// the pass lock only saves two servers the same work.
async fn check_lock(lock_conn: &mut PgConnection) -> Result<(), sqlx::Error> {
    let answer = sqlx::query("SELECT 1").execute(lock_conn);
    tokio::time::timeout(STORAGE_RECONCILE_UNLOCK_TIMEOUT, answer)
        .await
        .map_err(std::io::Error::from)??;
    Ok(())
}

/// One pass under the advisory lock.
struct Pass<'a> {
    pool: &'a PgPool,
    legal_hold: &'a dyn LegalHoldGuard<PgConnection>,
    limits: &'a FileVersionThinningLimits,
    transactions_left: u32,
    looked_at: u64,
    report: FileVersionThinningReport,
}

impl Pass<'_> {
    /// Goes through the files after `after`, while `lock_conn` holds the pass lock. Returns where
    /// the next pass goes on when the transactions ran out, or `None` when this one reached the end.
    async fn run(
        &mut self,
        lock_conn: &mut PgConnection,
        after: Option<FileVersionThinningCursor>,
    ) -> Result<Option<FileVersionThinningCursor>, WorkspaceError> {
        let start = FileVersionThinningCursor {
            org_id: Uuid::nil(),
            asset_id: Uuid::nil(),
        };
        let mut last = after.unwrap_or(start);
        // One file loses no more than this in a pass, so more is not read.
        let versions = i64::from(self.limits.transactions_per_file)
            .saturating_mul(delete::VERSIONS_PER_TRANSACTION as i64);
        loop {
            check_lock(lock_conn).await?;
            let mut files = find::page(self.pool, last, versions).await?;
            if files.is_empty() {
                return Ok(None);
            }
            find::leave_out_held(self.pool, self.legal_hold, &mut files).await;
            for file in &files {
                match &file.work {
                    Work::Nothing => {}
                    Work::Held => self.report.held += 1,
                    Work::Unchecked => self.report.failed += 1,
                    Work::Delete(_) if self.transactions_left == 0 => return Ok(Some(last)),
                    Work::Delete(versions) => {
                        if self.thin(file.cursor, versions).await {
                            self.looked_at += 1;
                            return Ok(Some(file.cursor));
                        }
                    }
                }
                self.looked_at += 1;
                last = file.cursor;
            }
        }
    }

    /// Deletes `versions` of one file in small transactions. `true` when the pass ran out of
    /// transactions before the file was through.
    async fn thin(&mut self, file: FileVersionThinningCursor, versions: &[Uuid]) -> bool {
        let FileVersionThinningCursor { org_id, asset_id } = file;
        let mut deleted = 0;
        let mut cut = false;
        for batch in versions.chunks(delete::VERSIONS_PER_TRANSACTION) {
            if self.transactions_left == 0 {
                cut = true;
                break;
            }
            self.transactions_left -= 1;
            let limit = self.limits.lock_limit;
            match delete::batch(self.pool, self.legal_hold, file, batch, limit).await {
                Ok(Step::Done(gone)) => deleted += gone,
                Ok(Step::Held) => {
                    self.report.held += 1;
                    break;
                }
                Ok(Step::Leave) => break,
                Err(err) => {
                    self.report.failed += 1;
                    tracing::warn!(
                        %org_id,
                        %asset_id,
                        error = %err,
                        "file version thinning failed for a file"
                    );
                    break;
                }
            }
        }
        if deleted > 0 {
            self.report.files += 1;
            self.report.deleted += deleted;
            tracing::info!(
                metric = "workspace_file_versions_thinned",
                %org_id,
                %asset_id,
                count = deleted,
                "thinned the versions of a file"
            );
        }
        cut
    }
}

/// Runs [`run_file_version_thinning_once`] on a timer until `shutdown` signals. The first pass
/// waits `first_delay`. A finished pass waits `interval` and starts over, a failed one waits less,
/// and one that reached its limit goes on soon where it stopped.
pub async fn run_file_version_thinning_loop(
    pool: PgPool,
    legal_hold: Arc<dyn LegalHoldGuard<PgConnection>>,
    first_delay: Duration,
    interval: Duration,
    shutdown: watch::Receiver<bool>,
) {
    let (pool, legal_hold) = (&pool, legal_hold.as_ref());
    let limits = &FileVersionThinningLimits::default();
    let pass = |after| run_file_version_thinning_once(pool, legal_hold, limits, after);
    schedule::run(pass, first_delay, interval, shutdown).await;
}
