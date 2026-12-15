//! The port a team create or delete calls so the team's Workspace Space and
//! its permission tuples follow the team inside the same transaction.
//! Generic over the connection so this crate keeps no sqlx.

use uuid::Uuid;

use crate::workspace_hooks::HookActor;

pub use crate::meetings::BoxFuture;

/// Why one team-space provisioning step failed. The message is for the
/// server log only; `is_retryable` marks a failure the caller may retry on
/// a fresh transaction.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("team space provisioning failed: {message}")]
pub struct TeamSpaceError {
    pub message: String,
    pub is_retryable: bool,
}

/// One team's Space to create, with the actor who caused the team write.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TeamSpaceRequest<'a> {
    pub org_id: Uuid,
    pub team_id: Uuid,
    pub team_name: &'a str,
    pub actor: &'a HookActor,
}

/// Creates and detaches a team's Workspace Space. Every method runs on the
/// caller's connection inside the caller's transaction and must not begin,
/// commit, or open a second connection.
pub trait TeamSpaceProvisioner<C>: Send + Sync {
    /// Creates the team's Space and its permission tuples after the team
    /// row and team tuples exist, returning the Space id, or `None` when no
    /// Workspace is wired.
    fn create_team_space<'a>(
        &'a self,
        conn: &'a mut C,
        req: &'a TeamSpaceRequest<'a>,
    ) -> BoxFuture<'a, Result<Option<Uuid>, TeamSpaceError>>;

    /// Runs in the team delete transaction right before the team row is
    /// deleted. Removes the Space's team-derived tuples and marks the Space
    /// as no longer a team default; a no-op when the team has no Space.
    fn detach_team_space<'a>(
        &'a self,
        conn: &'a mut C,
        org_id: Uuid,
        team_id: Uuid,
        actor: &'a HookActor,
    ) -> BoxFuture<'a, Result<(), TeamSpaceError>>;
}

/// The default without Workspace wired: no team has a Space.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopTeamSpaceProvisioner;

impl<C: Send> TeamSpaceProvisioner<C> for NoopTeamSpaceProvisioner {
    fn create_team_space<'a>(
        &'a self,
        _conn: &'a mut C,
        _req: &'a TeamSpaceRequest<'a>,
    ) -> BoxFuture<'a, Result<Option<Uuid>, TeamSpaceError>> {
        Box::pin(async { Ok(None) })
    }

    fn detach_team_space<'a>(
        &'a self,
        _conn: &'a mut C,
        _org_id: Uuid,
        _team_id: Uuid,
        _actor: &'a HookActor,
    ) -> BoxFuture<'a, Result<(), TeamSpaceError>> {
        Box::pin(async { Ok(()) })
    }
}

#[cfg(test)]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use std::task::{Context, Poll, Waker};

    use super::*;

    /// Polls a future that never waits; the no-op is ready at once, and core has no runtime.
    fn ready<T>(mut fut: BoxFuture<'_, T>) -> T {
        let waker = Waker::noop();
        let mut cx = Context::from_waker(waker);
        loop {
            match fut.as_mut().poll(&mut cx) {
                Poll::Ready(value) => return value,
                Poll::Pending => panic!("a no-op port future was pending"),
            }
        }
    }

    #[test]
    fn noop_provisioner_creates_and_detaches_nothing() {
        let provisioner = NoopTeamSpaceProvisioner;
        let actor = HookActor::system();
        let req = TeamSpaceRequest {
            org_id: Uuid::nil(),
            team_id: Uuid::nil(),
            team_name: "team",
            actor: &actor,
        };
        let mut conn = ();
        assert_eq!(
            ready(provisioner.create_team_space(&mut conn, &req)),
            Ok(None)
        );
        assert_eq!(
            ready(provisioner.detach_team_space(&mut conn, Uuid::nil(), Uuid::nil(), &actor)),
            Ok(())
        );
    }
}
