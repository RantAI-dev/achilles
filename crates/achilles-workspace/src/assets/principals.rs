//! Which principals a grant may name for this caller, built in this one function so
//! later rows extend grants without touching call sites.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice C")]

use sqlx::PgConnection;

use crate::assets::grants::GrantSubject;
use crate::caller::WorkspaceContext;
use crate::error::WorkspaceError;

/// The `(subject_type, subject_id)` pairs a grant may name for the caller. W4-2a returns
/// only the caller (`user` or `guest`); W4-2b adds groups and teams here.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Principals {
    pub items: Vec<GrantSubject>,
}

/// Builds the caller's grantable principals on `conn` for `ctx`.
pub async fn principals(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
) -> Result<Principals, WorkspaceError> {
    todo!()
}
