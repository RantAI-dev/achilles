//! Invite-only email and password auth for Achilles (docs/ARCHITECTURE.md §4.1). No HTTP here: the
//! server maps `AuthError` to the standard error envelope and builds the cookie round-trip.
//!
//! Mail types live in [`achilles_core::mail`]; `LogOnly` below is this crate's transport.

mod contact_pair;
pub mod email;
mod error;
mod invite_resend;
mod log_only;
mod membership;
mod model;
pub mod org_tuples;
mod password;
mod rate_limit;
mod service;
pub mod token;
mod token_use;

pub use crate::contact_pair::{
    ContactPairHook, ContactPairHookError, NoopContactPairHook, contact_pair_lock_key_sql,
};
pub use crate::error::AuthError;
pub use crate::log_only::LogOnly;
pub use crate::membership::{
    BoxFuture, CompositeMembershipHook, MembershipHook, MembershipHookError, NoopMembershipHook,
};
pub use crate::model::{
    AuthSettings, ClientInfo, InviteIssued, Me, MeOrganization, MeUser, NewInvite, NewSession,
    OrgRole, PreparedInvite, PreparedPasswordReset, SessionContext,
};
pub use crate::service::AuthService;

/// A fresh opaque token: 32 bytes from the OS random source, as 43 base64url characters. Other
/// crates use it for their own one-time secrets (W1-6 socket tickets) so there is one generator.
#[must_use]
pub fn new_token() -> String {
    token::generate()
}
