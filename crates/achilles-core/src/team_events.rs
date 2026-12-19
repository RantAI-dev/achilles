//! The port a team delete calls so the team's calendar events are locked,
//! removed and turned into meeting notices inside the delete transaction
//! (`achilles-contacts`). Generic over the connection so this crate keeps
//! no sqlx; the implementation marks a failure retryable when a fresh
//! transaction may clear it (the shared retry rule of `achilles-db`).

use uuid::Uuid;

use crate::meetings::BoxFuture;

/// Why one team-event removal step failed. The message is for the server
/// log only; `is_retryable` marks a failure a fresh transaction may clear:
/// anything except a refusal of the data (SQLSTATE class 22, 23, 27 or P0)
/// or a value that cannot be decoded.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("team event removal failed: {message}")]
pub struct TeamEventsError {
    pub message: String,
    pub is_retryable: bool,
}

/// Locks and removes one team's calendar events on the caller's connection,
/// inside the caller's transaction.
pub trait TeamEventsRemoval<C>: Send + Sync {
    /// Locks the event families of `team_id` (masters, then exceptions, each
    /// in id order) and nothing else, so a calendar write holding a family
    /// lock finishes first and the team row is locked afterwards.
    fn lock_team_events<'a>(
        &'a self,
        conn: &'a mut C,
        org_id: Uuid,
        team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>>;

    /// Removes `team_id`'s event rows under the team lock and writes the
    /// meeting notices they imply. Finds and locks the families again,
    /// because rows may have entered since [`Self::lock_team_events`].
    fn remove_team_events<'a>(
        &'a self,
        conn: &'a mut C,
        org_id: Uuid,
        team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>>;
}
