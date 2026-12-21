//! The production [`TeamSpaceProvisioner`]: a team's default Space, created and detached
//! inside the team's own transaction.

use achilles_audit::{Actor, ActorType, AuditContext, AuditEvent, Outcome};
use achilles_auth::OrgRole;
use achilles_contacts::MembershipStatus;
use achilles_core::team_space::{TeamSpaceError, TeamSpaceProvisioner, TeamSpaceRequest};
use achilles_core::workspace_hooks::HookActor;
use achilles_perm::{BoxFuture, OrgId, PgTupleWriter};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::spaces::{
    DefaultAccess, SpaceMemberRole, SpaceMemberState, SpaceState, SpaceVisibility,
};
use crate::tuples::{diff, space_tuples};

fn failure(message: &str, is_retryable: bool) -> TeamSpaceError {
    TeamSpaceError {
        message: message.to_owned(),
        is_retryable,
    }
}

/// A database failure the caller may retry on a fresh transaction, by the shared rule
/// ([`achilles_db::is_retryable_error`]).
fn from_database(err: &sqlx::Error) -> TeamSpaceError {
    let retryable = achilles_db::is_retryable_error(err);
    failure("team Space provisioning failed", retryable)
}

/// An audit failure, classified by the flag `achilles_audit::record` computed from the
/// database error it wrapped, so a failover during the audit insert retries like every
/// other statement of this transaction and a data refusal stays final.
fn from_audit(err: &achilles_audit::AuditError, message: &str) -> TeamSpaceError {
    failure(message, err.is_retryable())
}

fn audit_context(actor: &HookActor) -> Result<AuditContext, TeamSpaceError> {
    let resolved = match actor.user_id {
        Some(user_id) => {
            let kind = if actor.is_guest {
                ActorType::Guest
            } else {
                ActorType::User
            };
            Actor::new(kind, user_id).map_err(|_| failure("invalid actor", false))?
        }
        None => Actor::system(),
    };
    Ok(AuditContext {
        actor: resolved,
        request_id: actor.request_id.clone(),
    })
}

fn record(
    org_id: Uuid,
    ctx: &AuditContext,
    action: &str,
    object_id: Uuid,
    metadata: serde_json::Value,
) -> AuditEvent {
    AuditEvent {
        org_id: Some(org_id),
        actor: ctx.actor,
        request_id: ctx.request_id.clone(),
        action: action.to_owned(),
        object_type: Some("space".to_owned()),
        object_id: Some(object_id),
        outcome: Outcome::Succeeded,
        metadata,
    }
}

/// A contacts lookup failure, classified like every other database failure here.
fn from_contacts(err: &achilles_contacts::ContactsError) -> TeamSpaceError {
    match err {
        achilles_contacts::ContactsError::Database(cause) => from_database(cause),
        _ => failure("team Space provisioning failed", false),
    }
}

/// The membership of `user_id` when it may act as a Space manager: found in this org,
/// not a guest, strictly active. An invited person cannot sign in yet, so counting them
/// would suppress the fallback grant and leave the Space locked for everyone active.
async fn eligible_membership(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<Option<achilles_contacts::Membership>, TeamSpaceError> {
    let found = achilles_contacts::find_membership(&mut *conn, org_id, user_id)
        .await
        .map_err(|err| from_contacts(&err))?;
    Ok(found.filter(|m| m.role != OrgRole::Guest && m.status == MembershipStatus::Active))
}

/// How many member rows effectively manage a private Space and may still act: a manager
/// row, or a member row an org owner or admin holds, whose person still qualifies.
async fn active_manager_count(
    conn: &mut PgConnection,
    org_id: Uuid,
    members: &[SpaceMemberState],
) -> Result<i64, TeamSpaceError> {
    let mut count: i64 = 0;
    for member in members {
        let effective = member.role == SpaceMemberRole::Manager || member.org_admin;
        if effective
            && eligible_membership(conn, org_id, member.user_id)
                .await?
                .is_some()
        {
            count += 1;
        }
    }
    Ok(count)
}

/// Makes `user_id` a direct manager of the Space, upgrading an existing member row.
async fn upsert_manager(
    conn: &mut PgConnection,
    org_id: Uuid,
    space_id: Uuid,
    user_id: Uuid,
    org_admin: bool,
    added_by: Option<Uuid>,
) -> Result<(), TeamSpaceError> {
    sqlx::query(
        "INSERT INTO workspace_space_members \
         (id, org_id, space_id, user_id, role, org_admin, added_by) \
         VALUES ($1, $2, $3, $4, 'manager', $5, $6) \
         ON CONFLICT ON CONSTRAINT uq_workspace_space_members_org_id_space_id_user_id \
         DO UPDATE SET role = 'manager', org_admin = EXCLUDED.org_admin, updated_at = now()",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(space_id)
    .bind(user_id)
    .bind(org_admin)
    .bind(added_by)
    .execute(&mut *conn)
    .await
    .map_err(|err| from_database(&err))?;
    Ok(())
}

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
        Box::pin(async move {
            let org = OrgId::new(req.org_id).map_err(|_| failure("invalid org id", false))?;
            // Idempotent: a team that already has its default Space keeps it, so a backfill
            // delivered twice or a re-enabled toggle never makes a second one. A hand-made
            // team Space is not the default and is never adopted. Callers hold the team row
            // lock, so the check and the insert cannot race.
            let existing: Option<Uuid> = sqlx::query_scalar(
                "SELECT id FROM workspace_spaces WHERE org_id = $1 AND team_id = $2 \
                 AND is_team_default ORDER BY id ASC LIMIT 1",
            )
            .bind(req.org_id)
            .bind(req.team_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| from_database(&err))?;
            if let Some(space_id) = existing {
                return Ok(Some(space_id));
            }
            let name: String = req.team_name.chars().take(120).collect();
            if name.is_empty() {
                return Err(failure("team name is empty", false));
            }
            let space_id = Uuid::now_v7();
            sqlx::query(
                "INSERT INTO workspace_spaces \
                 (id, org_id, name, description, visibility, default_access, team_id, \
                  is_team_default, icon, created_by) \
                 VALUES ($1, $2, $3, '', 'team', 'edit', $4, true, 'users', $5)",
            )
            .bind(space_id)
            .bind(req.org_id)
            .bind(&name)
            .bind(req.team_id)
            .bind(req.actor.user_id)
            .execute(&mut *conn)
            .await
            .map_err(|err| from_database(&err))?;
            let state = SpaceState {
                org_id: req.org_id,
                space_id,
                visibility: SpaceVisibility::Team,
                default_access: DefaultAccess::Edit,
                team_id: Some(req.team_id),
                members: Vec::new(),
            };
            let ctx = audit_context(req.actor)?;
            PgTupleWriter::write(&mut *conn, org, &ctx, &space_tuples(&state))
                .await
                .map_err(|err| failure("writing the Space tuples failed", err.is_retryable()))?;
            // The request carries no source, so the actor says it: a scheduled backfill
            // runs as the system, a team write runs as the person who made it.
            let source = if req.actor.user_id.is_none() {
                "backfill"
            } else {
                "team_create"
            };
            achilles_audit::record(
                &mut *conn,
                &record(
                    req.org_id,
                    &ctx,
                    "workspace.space_created",
                    space_id,
                    json!({ "teamId": req.team_id, "source": source }),
                ),
            )
            .await
            .map_err(|err| from_audit(&err, "auditing the Space create failed"))?;
            Ok(Some(space_id))
        })
    }

    fn detach_team_space<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        team_id: Uuid,
        actor: &'a HookActor,
    ) -> BoxFuture<'a, Result<(), TeamSpaceError>> {
        Box::pin(async move {
            let org = OrgId::new(org_id).map_err(|_| failure("invalid org id", false))?;
            let ctx = audit_context(actor)?;
            // The caller holds the team row lock, so the lead and the default-Space
            // link read here cannot move meanwhile; the team's Spaces lock below in
            // id order, behind the team lock (org -> team -> workspace_spaces).
            let team_row: Option<(Uuid, Option<Uuid>)> = sqlx::query_as(
                "SELECT lead_id, default_space_id FROM teams WHERE org_id = $1 AND id = $2",
            )
            .bind(org_id)
            .bind(team_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| from_database(&err))?;
            let (lead_id, default_space_id) = match team_row {
                Some((lead, default)) => (Some(lead), default),
                None => (None, None),
            };
            let spaces: Vec<(Uuid, Option<Uuid>, String, String)> = sqlx::query_as(
                "SELECT id, team_id, visibility, default_access FROM workspace_spaces \
                 WHERE org_id = $1 AND (team_id = $2 OR id = $3) \
                 ORDER BY id ASC FOR UPDATE",
            )
            .bind(org_id)
            .bind(team_id)
            .bind(default_space_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| from_database(&err))?;
            for (space_id, space_team_id, visibility_text, default_text) in spaces {
                if space_team_id != Some(team_id) {
                    // A company Space the team merely pointed at: unchanged except
                    // the flag below, set from the links that remain.
                    sqlx::query(
                        "UPDATE workspace_spaces \
                         SET is_team_default = EXISTS (\
                             SELECT 1 FROM teams \
                             WHERE org_id = $1 AND default_space_id = $2 AND id <> $3), \
                             updated_at = now() \
                         WHERE org_id = $1 AND id = $2",
                    )
                    .bind(org_id)
                    .bind(space_id)
                    .bind(team_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| from_database(&err))?;
                    continue;
                }
                // The team's Space becomes private: files and storage stay, team
                // tuples and the implicit org manager usersets go, and direct
                // managers (the lead first) carry the Space from here.
                let visibility =
                    SpaceVisibility::parse(&visibility_text).unwrap_or(SpaceVisibility::Team);
                let default_access =
                    DefaultAccess::parse(&default_text).unwrap_or(DefaultAccess::View);
                let member_rows: Vec<(Uuid, String, bool)> = sqlx::query_as(
                    "SELECT user_id, role, org_admin FROM workspace_space_members \
                     WHERE org_id = $1 AND space_id = $2 ORDER BY user_id ASC",
                )
                .bind(org_id)
                .bind(space_id)
                .fetch_all(&mut *conn)
                .await
                .map_err(|err| from_database(&err))?;
                let mut members: Vec<SpaceMemberState> = member_rows
                    .into_iter()
                    .map(|(user_id, role, org_admin)| SpaceMemberState {
                        user_id,
                        role: SpaceMemberRole::parse(&role).unwrap_or(SpaceMemberRole::Member),
                        org_admin,
                    })
                    .collect();
                let old_state = SpaceState {
                    org_id,
                    space_id,
                    visibility,
                    default_access,
                    team_id: Some(team_id),
                    members: members.clone(),
                };
                let mut upserts: Vec<(Uuid, bool)> = Vec::new();
                if let Some(lead) = lead_id
                    && let Some(membership) = eligible_membership(&mut *conn, org_id, lead).await?
                {
                    let org_admin = matches!(membership.role, OrgRole::Owner | OrgRole::Admin);
                    match members.iter_mut().find(|m| m.user_id == lead) {
                        Some(row) => {
                            row.role = SpaceMemberRole::Manager;
                            row.org_admin = org_admin;
                        }
                        None => members.push(SpaceMemberState {
                            user_id: lead,
                            role: SpaceMemberRole::Manager,
                            org_admin,
                        }),
                    }
                    upserts.push((lead, org_admin));
                }
                let mut manager_count = active_manager_count(&mut *conn, org_id, &members).await?;
                if manager_count == 0
                    && let Some(actor_id) = actor.user_id
                    && !actor.is_guest
                    && let Some(membership) =
                        eligible_membership(&mut *conn, org_id, actor_id).await?
                    && matches!(membership.role, OrgRole::Owner | OrgRole::Admin)
                {
                    // Nobody may still act on this Space: the deleting admin takes
                    // over as a direct manager instead of leaving it locked.
                    match members.iter_mut().find(|m| m.user_id == actor_id) {
                        Some(row) => {
                            row.role = SpaceMemberRole::Manager;
                            row.org_admin = true;
                        }
                        None => members.push(SpaceMemberState {
                            user_id: actor_id,
                            role: SpaceMemberRole::Manager,
                            org_admin: true,
                        }),
                    }
                    upserts.push((actor_id, true));
                    manager_count = 1;
                }
                let new_state = SpaceState {
                    org_id,
                    space_id,
                    visibility: SpaceVisibility::Private,
                    default_access,
                    team_id: None,
                    members,
                };
                let (to_write, to_delete) =
                    diff(&space_tuples(&old_state), &space_tuples(&new_state));
                // Additions before deletions, so a manager never sees an access dip.
                if !to_write.is_empty() {
                    PgTupleWriter::write(&mut *conn, org, &ctx, &to_write)
                        .await
                        .map_err(|err| {
                            failure("writing the Space tuples failed", err.is_retryable())
                        })?;
                }
                if !to_delete.is_empty() {
                    PgTupleWriter::delete(&mut *conn, org, &ctx, &to_delete)
                        .await
                        .map_err(|err| {
                            failure("deleting the Space tuples failed", err.is_retryable())
                        })?;
                }
                // Set from the links that remain (this team excluded, since its row
                // goes next): another team's link to this Space keeps the flag.
                sqlx::query(
                    "UPDATE workspace_spaces \
                     SET visibility = 'private', team_id = NULL, \
                         is_team_default = EXISTS (\
                             SELECT 1 FROM teams \
                             WHERE org_id = $1 AND default_space_id = $2 AND id <> $3), \
                         updated_at = now() \
                     WHERE org_id = $1 AND id = $2",
                )
                .bind(org_id)
                .bind(space_id)
                .bind(team_id)
                .execute(&mut *conn)
                .await
                .map_err(|err| from_database(&err))?;
                for (user_id, org_admin) in upserts {
                    upsert_manager(
                        &mut *conn,
                        org_id,
                        space_id,
                        user_id,
                        org_admin,
                        actor.user_id,
                    )
                    .await?;
                }
                achilles_audit::record(
                    &mut *conn,
                    &record(
                        org_id,
                        &ctx,
                        "workspace.space_team_detached",
                        space_id,
                        json!({
                            "teamId": team_id,
                            "fromVisibility": visibility.as_str(),
                            "toVisibility": "private",
                            "managerCount": manager_count,
                        }),
                    ),
                )
                .await
                .map_err(|err| from_audit(&err, "auditing the Space detach failed"))?;
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use std::borrow::Cow;
    use std::fmt;

    use super::{from_audit, from_database};

    #[derive(Debug)]
    struct CodeError(&'static str);

    impl fmt::Display for CodeError {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(f, "database error")
        }
    }

    impl std::error::Error for CodeError {}

    impl sqlx::error::DatabaseError for CodeError {
        fn message(&self) -> &str {
            "database error"
        }

        fn code(&self) -> Option<Cow<'_, str>> {
            Some(Cow::Borrowed(self.0))
        }

        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
            self
        }

        fn kind(&self) -> sqlx::error::ErrorKind {
            sqlx::error::ErrorKind::Other
        }
    }

    fn database_error(code: &'static str) -> sqlx::Error {
        sqlx::Error::Database(Box::new(CodeError(code)))
    }

    #[test]
    fn a_failover_is_retryable_and_a_data_refusal_is_final() {
        assert!(
            from_database(&database_error("57P01")).is_retryable,
            "57P01 (admin shutdown / failover) clears on a fresh transaction"
        );
        assert!(
            !from_database(&database_error("23514")).is_retryable,
            "23514 (check violation) refuses the data on every retry"
        );
    }

    #[test]
    fn tuple_and_audit_failures_keep_the_shared_classification() {
        use achilles_audit::AuditError;
        use achilles_perm::PermError;

        assert!(
            PermError::storage(&database_error("57P01")).is_retryable(),
            "a failover during a tuple write clears on a fresh transaction"
        );
        assert!(
            !PermError::storage(&database_error("23514")).is_retryable(),
            "a check violation during a tuple write refuses the data on every retry"
        );
        assert!(
            from_audit(
                &AuditError::storage(&database_error("57P01")),
                "auditing the Space create failed"
            )
            .is_retryable,
            "a failover during the audit insert clears on a fresh transaction"
        );
        assert!(
            !from_audit(
                &AuditError::storage(&database_error("23514")),
                "auditing the Space create failed"
            )
            .is_retryable,
            "a check violation during the audit insert refuses the data on every retry"
        );
    }
}
