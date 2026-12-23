//! Org-scoped scheduled jobs (W3-0a).
//!
//! # Lock order
//!
//! A [`ScheduledJobHandler`] runs while its `scheduled_jobs` row is locked (`FOR UPDATE`). Any
//! caller that already holds domain row locks taken by a handler of the same `kind` must not call
//! [`schedule_job`] with that `dedupe_key` before releasing those locks, because `schedule_job`
//! updates the matching pending row and would wait on the running job. [`cancel_job`] uses
//! `FOR UPDATE SKIP LOCKED` and is safe under domain locks.

mod recovery;
mod store;
mod sweeper;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::BoxFuture;

pub use recovery::{
    exists_recoverable_failed_job, recover_failed_jobs, run_recovery, run_recovery_every,
};
pub use store::{NewScheduledJob, cancel_job, prune_finished_jobs, schedule_job, schedule_jobs};
pub use sweeper::{
    JobOutcome, RunReport, run_due_job, run_due_jobs_for_org, run_sweeper, run_sweeper_every,
};

/// A claimed pending job passed to [`ScheduledJobHandler::run`].
#[derive(Clone, Debug, PartialEq)]
pub struct DueJob {
    pub id: Uuid,
    pub org_id: Uuid,
    pub kind: String,
    pub dedupe_key: Option<String>,
    pub payload: Value,
    pub run_at_ms: i64,
    pub attempts: i32,
}

/// Execution clock context for a job run.
///
/// Handlers that reschedule must compute from `now_ms`, never from the wall clock, so test
/// advances work deterministically.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct JobContext {
    pub now_ms: i64,
}

/// Error returned by a [`ScheduledJobHandler`].
#[derive(Debug, thiserror::Error)]
pub enum JobError {
    #[error("retryable: {0}")]
    Retry(String),
    #[error("permanent: {0}")]
    Permanent(String),
}

/// How long a handler may run unless it sets its own [`ScheduledJobHandler::timeout`].
pub const DEFAULT_JOB_HANDLER_TIMEOUT: Duration = Duration::from_secs(30);

/// Opt-in recovery for exhausted jobs of one kind: a recovery pass runs its
/// `failed` rows again in place while they are younger than `max_age`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RecoveryPolicy {
    pub max_age: Duration,
}

/// Handler for one `scheduled_jobs.kind`.
pub trait ScheduledJobHandler: Send + Sync {
    /// The unique job kind this handler owns (for example, `contract.ping`).
    fn kind(&self) -> &'static str;

    /// How long one run may take. A statement that runs longer is cancelled by the database, and a
    /// run still going a second after the limit is dropped. Either way the job is retried.
    /// Each single lock wait inside the run ends after min(timeout / 2, 5 s) with SQLSTATE 55P03, and
    /// the job is retried; a run that has used more than about half its limit can still reach it.
    fn timeout(&self) -> Duration {
        DEFAULT_JOB_HANDLER_TIMEOUT
    }

    /// Recovery policy for this kind's exhausted `failed` rows. The default
    /// `None` leaves them untouched, exactly as before recovery existed.
    fn recovery(&self) -> Option<RecoveryPolicy> {
        None
    }

    /// Executes `job` on `conn` inside the claiming transaction.
    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        ctx: &'a JobContext,
    ) -> BoxFuture<'a, Result<(), JobError>>;
}

/// Error returned when registering a duplicate job kind in [`JobRegistry`].
#[derive(Debug, thiserror::Error)]
#[error("scheduled job handler for kind {0} is already registered")]
pub struct JobRegistryError(pub String);

/// Registry mapping `scheduled_jobs.kind` to its [`ScheduledJobHandler`].
#[derive(Default, Clone)]
pub struct JobRegistry {
    handlers: HashMap<&'static str, Arc<dyn ScheduledJobHandler>>,
}

impl std::fmt::Debug for JobRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut kinds: Vec<&'static str> = self.handlers.keys().copied().collect();
        kinds.sort_unstable();
        f.debug_struct("JobRegistry")
            .field("kinds", &kinds)
            .finish()
    }
}

impl JobRegistry {
    /// Creates an empty registry.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers `handler` for `handler.kind()`, refusing duplicates.
    pub fn register(
        mut self,
        handler: Arc<dyn ScheduledJobHandler>,
    ) -> Result<Self, JobRegistryError> {
        let kind = handler.kind();
        if self.handlers.contains_key(kind) {
            return Err(JobRegistryError(kind.to_owned()));
        }
        self.handlers.insert(kind, handler);
        Ok(self)
    }

    /// Looks up the handler for `kind`.
    #[must_use]
    pub fn handler(&self, kind: &str) -> Option<&Arc<dyn ScheduledJobHandler>> {
        self.handlers.get(kind)
    }

    /// `(kind, max_age)` for every handler that opts into recovery, sorted by
    /// kind so a recovery pass is deterministic.
    #[must_use]
    pub fn recovery_policies(&self) -> Vec<(&'static str, Duration)> {
        let mut policies: Vec<(&'static str, Duration)> = self
            .handlers
            .iter()
            .filter_map(|(kind, handler)| handler.recovery().map(|policy| (*kind, policy.max_age)))
            .collect();
        policies.sort_unstable();
        policies
    }
}
