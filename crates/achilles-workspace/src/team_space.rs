//! The production [`TeamSpaceProvisioner`]: a team's default Space, created and detached
//! inside the team's own transaction.

use achilles_audit::{Actor, ActorType, AuditContext, AuditEvent, Outcome};
use achilles_core::team_space::{TeamSpaceError, TeamSpaceProvisioner, TeamSpaceRequest};
use achilles_core::workspace_hooks::HookActor;
use achilles_perm::{
    BoxFuture, ObjectRef, ObjectType, OrgId, PgTupleWriter, Relation, Tuple, TupleSubject, Userset,
};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::spaces::{DefaultAccess, SpaceState, SpaceVisibility};
use crate::tuples::space_tuples;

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

fn team_userset(
    space: &ObjectRef,
    name: &str,
    team_id: Uuid,
    subject_relation: &str,
) -> Result<Tuple, TeamSpaceError> {
    Ok(Tuple {
        object: space.clone(),
        relation: Relation::new(name).map_err(|_| failure("invalid relation", false))?,
        subject: TupleSubject::Userset(Userset {
            object: ObjectRef::new(
                ObjectType::new("team").map_err(|_| failure("invalid object type", false))?,
                team_id,
            )
            .map_err(|_| failure("invalid team id", false))?,
            relation: Relation::new(subject_relation)
                .map_err(|_| failure("invalid relation", false))?,
        }),
    })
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
            // The team's own Spaces plus the Space its link names (a company Space may
            // be shared with other teams), locked together in id order. The caller
            // already holds the team row lock, so the link cannot move meanwhile.
            let default_space_id: Option<Uuid> = sqlx::query_scalar::<_, Option<Uuid>>(
                "SELECT default_space_id FROM teams WHERE org_id = $1 AND id = $2",
            )
            .bind(org_id)
            .bind(team_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| from_database(&err))?
            .flatten();
            let spaces: Vec<(Uuid, Option<Uuid>)> = sqlx::query_as(
                "SELECT id, team_id FROM workspace_spaces \
                 WHERE org_id = $1 AND (team_id = $2 OR id = $3) \
                 ORDER BY id ASC FOR UPDATE",
            )
            .bind(org_id)
            .bind(team_id)
            .bind(default_space_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| from_database(&err))?;
            for (space_id, space_team_id) in spaces {
                if space_team_id != Some(team_id) {
                    // A company Space the team merely pointed at: no team tuples to
                    // drop, only the flag below, set from the links that remain.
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
                let space = ObjectRef::new(
                    ObjectType::new("space").map_err(|_| failure("invalid object type", false))?,
                    space_id,
                )
                .map_err(|_| failure("invalid Space id", false))?;
                let tuples = [
                    team_userset(&space, "member", team_id, "member")?,
                    team_userset(&space, "manager", team_id, "lead")?,
                ];
                PgTupleWriter::delete(&mut *conn, org, &ctx, &tuples)
                    .await
                    .map_err(|err| {
                        failure("deleting the Space tuples failed", err.is_retryable())
                    })?;
                // Set from the links that remain (this team excluded, since its row
                // goes next): another team's link to this Space keeps the flag.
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
                achilles_audit::record(
                    &mut *conn,
                    &record(
                        org_id,
                        &ctx,
                        "workspace.space_team_detached",
                        space_id,
                        json!({ "teamId": team_id }),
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
