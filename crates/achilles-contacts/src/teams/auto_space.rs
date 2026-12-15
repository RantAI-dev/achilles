//! Creates a team's Workspace Space through the core provisioner port, and the
//! `contacts.team_space_backfill` job that gives pre-Workspace teams their Space.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice E")]

use std::sync::Arc;
use std::time::Duration;

use achilles_core::team_space::TeamSpaceProvisioner;
use achilles_db::jobs::{DueJob, JobContext, JobError, ScheduledJobHandler};
use sqlx::PgConnection;

/// The scheduled job kind that provisions Spaces for teams created before Workspace existed.
pub const KIND_TEAM_SPACE_BACKFILL: &str = "contacts.team_space_backfill";

/// Handles `contacts.team_space_backfill`: one Space per team with `auto_space` and no
/// `default_space_id`, then reschedules itself while any remain.
#[expect(dead_code, reason = "read by slice E in the job body")]
pub struct TeamSpaceBackfillJob {
    provisioner: Arc<dyn TeamSpaceProvisioner<PgConnection>>,
}

impl TeamSpaceBackfillJob {
    #[must_use]
    pub fn new(provisioner: Arc<dyn TeamSpaceProvisioner<PgConnection>>) -> Self {
        Self { provisioner }
    }
}

impl ScheduledJobHandler for TeamSpaceBackfillJob {
    fn kind(&self) -> &'static str {
        KIND_TEAM_SPACE_BACKFILL
    }

    fn timeout(&self) -> Duration {
        Duration::from_secs(30)
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        ctx: &'a JobContext,
    ) -> achilles_db::BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move { todo!() })
    }
}
