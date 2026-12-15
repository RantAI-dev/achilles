//! The production [`TeamSpaceProvisioner`]: a team's default Space, created and detached
//! inside the team's own transaction.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice B")]

use achilles_core::team_space::{TeamSpaceError, TeamSpaceProvisioner, TeamSpaceRequest};
use achilles_core::workspace_hooks::HookActor;
use achilles_perm::BoxFuture;
use sqlx::PgConnection;
use uuid::Uuid;

/// Creates and detaches team Spaces. Stateless: every write runs on the caller's
/// connection inside the caller's transaction.
#[derive(Clone, Copy, Debug, Default)]
pub struct PgTeamSpaceProvisioner;

impl PgTeamSpaceProvisioner {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl TeamSpaceProvisioner<PgConnection> for PgTeamSpaceProvisioner {
    fn create_team_space<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        req: &'a TeamSpaceRequest<'a>,
    ) -> BoxFuture<'a, Result<Option<Uuid>, TeamSpaceError>> {
        Box::pin(async move { todo!() })
    }

    fn detach_team_space<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        team_id: Uuid,
        actor: &'a HookActor,
    ) -> BoxFuture<'a, Result<(), TeamSpaceError>> {
        Box::pin(async move { todo!() })
    }
}
