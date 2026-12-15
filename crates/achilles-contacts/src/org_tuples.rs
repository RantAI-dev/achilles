//! Org membership tuples: written on invite, revoked on deactivate, restored on reactivate,
//! and backfilled for existing members by `contacts.org_member_backfill`.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice E")]

use std::time::Duration;

use achilles_db::jobs::{DueJob, JobContext, JobError, ScheduledJobHandler};
use sqlx::PgConnection;

/// The scheduled job kind that writes org tuples for members who joined before they existed.
pub const KIND_ORG_MEMBER_BACKFILL: &str = "contacts.org_member_backfill";

/// Handles `contacts.org_member_backfill`: writes the org tuples of up to 500 members per
/// run, keyset on `user_id` from the job payload, and reschedules itself while rows remain.
#[derive(Clone, Copy, Debug, Default)]
pub struct OrgMemberBackfillJob;

impl OrgMemberBackfillJob {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl ScheduledJobHandler for OrgMemberBackfillJob {
    fn kind(&self) -> &'static str {
        KIND_ORG_MEMBER_BACKFILL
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
