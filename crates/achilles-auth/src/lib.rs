//! Invite-only email and password auth for Achilles (docs/ARCHITECTURE.md §4.1). No HTTP here: the
//! server maps `AuthError` to the standard error envelope and builds the cookie round-trip.
//!
//! Mail types live in [`achilles_core::mail`]; `LogOnly` below is this crate's transport.

pub mod email;
mod error;
mod log_only;
mod model;
mod password;
mod rate_limit;
mod service;
mod token;

pub use crate::error::AuthError;
pub use crate::log_only::LogOnly;
pub use crate::model::{
    AuthSettings, ClientInfo, InviteIssued, Me, MeOrganization, MeUser, NewInvite, NewSession,
    OrgRole, PreparedInvite, PreparedPasswordReset, SessionContext,
};
pub use crate::service::AuthService;
