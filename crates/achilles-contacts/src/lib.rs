//! Organization admin, teams, the internal directory, external contacts and the bootstrap of the
//! first organization (docs/ARCHITECTURE.md §4.1, W1-4).
//!
//! No HTTP here: the server maps [`ContactsError`] onto the error envelope through `ApiError::from`.
//! Every write runs in one transaction with its audit rows; team relations go through
//! `achilles_perm::PgTupleWriter`, and "is this person the team's lead" goes through
//! `PermissionService::check`, never a query on `permission_tuples`.

pub mod admin;
pub mod bootstrap;
mod caller;
pub mod departments;
pub mod directory;
mod error;
pub mod external;
mod members;
mod page;
pub mod profile;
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
