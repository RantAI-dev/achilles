//! The port a team delete calls so Work checks active requests and pending
//! approvals and detaches its references inside the same delete transaction
//! (`achilles-contacts`). Generic over the connection so this crate keeps no
//! sqlx.

use uuid::Uuid;

use crate::workspace_hooks::HookActor;

pub use crate::meetings::BoxFuture;

/// Why detaching Work references for a team delete failed.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum TeamWorkError {
    /// An open request or pending approval step still depends on the team (409).
    #[error("team still has open requests or pending approvals")]
    InUse,
    /// Storage or unexpected failure; `is_retryable` follows the shared retry
    /// rule of `achilles-db` so the team-delete retry loop retries transient
    /// deadlocks/failovers and stops on permanent refusals.
    #[error("team work detach failed: {message}")]
    Failed { message: String, is_retryable: bool },
}

/// Checks and detaches a team's Work references inside the team delete
/// transaction, after the team row lock is held and before `DELETE FROM teams`.
/// Must not begin, commit, or open a second connection.
pub trait TeamWorkDetach<C>: Send + Sync {
    /// Refuses the delete with [`TeamWorkError::InUse`] when any open request
    /// or pending approval step still depends on `team_id`; otherwise clears
    /// finished request references, project owner teams, work item teams (with
    /// version and history updates), and team roster links.
    fn detach_team_work<'a>(
        &'a self,
        conn: &'a mut C,
        org_id: Uuid,
        team_id: Uuid,
        actor: &'a HookActor,
    ) -> BoxFuture<'a, Result<(), TeamWorkError>>;
}

/// The default without Work wired: no team has Work references.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopTeamWorkDetach;

impl<C: Send> TeamWorkDetach<C> for NoopTeamWorkDetach {
    fn detach_team_work<'a>(
        &'a self,
        _conn: &'a mut C,
        _org_id: Uuid,
        _team_id: Uuid,
        _actor: &'a HookActor,
    ) -> BoxFuture<'a, Result<(), TeamWorkError>> {
        Box::pin(async { Ok(()) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::ready;

    #[test]
    fn noop_work_detach_succeeds() {
        let detach = NoopTeamWorkDetach;
        let actor = HookActor::system();
        let mut conn = ();
        assert_eq!(
            ready(detach.detach_team_work(&mut conn, Uuid::nil(), Uuid::nil(), &actor)),
            Ok(())
        );
    }
}
