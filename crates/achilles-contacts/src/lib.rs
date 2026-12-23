//! Organization admin, teams, the internal directory, external contacts and the bootstrap of the
//! first organization (docs/ARCHITECTURE.md §4.1, W1-4).
//!
//! No HTTP here: the server maps [`ContactsError`] onto the error envelope through `ApiError::from`.
//! Every write runs in one transaction with its audit rows; team relations go through
//! `achilles_perm::PgTupleWriter`, and "is this person the team's lead" goes through
//! `PermissionService::check`, never a query on `permission_tuples`.

pub mod admin;
pub mod appearance;
pub mod bootstrap;
mod caller;
pub mod departments;
pub mod directory;
mod error;
pub mod external;
mod members;
pub mod org_tuples;
mod page;
pub mod profile;
pub mod sharees;
pub mod teams;
pub mod time_zones;
pub mod user_groups;

pub use crate::caller::Caller;
pub use crate::error::ContactsError;
pub use crate::members::{
    Membership, MembershipStatus, find as find_membership,
    find_for_update as find_membership_for_update,
};
pub use crate::page::{MAX_LIMIT, Page, PageRequest};

/// Registers the contacts scheduled job handlers (`contacts.team_space_backfill` and
/// `contacts.org_member_backfill`) onto `registry`.
pub fn register_job_handlers(
    registry: achilles_db::jobs::JobRegistry,
    provisioner: std::sync::Arc<
        dyn achilles_core::team_space::TeamSpaceProvisioner<sqlx::PgConnection>,
    >,
) -> Result<achilles_db::jobs::JobRegistry, achilles_db::jobs::JobRegistryError> {
    registry
        .register(std::sync::Arc::new(
            crate::teams::auto_space::TeamSpaceBackfillJob::new(provisioner),
        ))?
        .register(std::sync::Arc::new(
            crate::org_tuples::OrgMemberBackfillJob::new(),
        ))
}
