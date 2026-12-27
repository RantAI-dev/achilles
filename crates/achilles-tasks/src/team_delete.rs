//! Work team-deletion hook: blocks team deletion when any open request or
//! pending approval step still depends on the team, and detaches finished
//! request references, project owner teams, work item teams (bumping version
//! and recording history), and team roster links inside the delete transaction.

use achilles_core::team_work::{BoxFuture, TeamWorkDetach, TeamWorkError};
use achilles_core::workspace_hooks::HookActor;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

fn db_err(err: &sqlx::Error) -> TeamWorkError {
    TeamWorkError::Failed {
        message: err.to_string(),
        is_retryable: achilles_db::is_retryable_error(err),
    }
}

/// PostgreSQL implementation of [`TeamWorkDetach`] wired into `OrgState`.
#[derive(Clone, Copy, Debug, Default)]
pub struct PgTeamWorkDetach;

impl PgTeamWorkDetach {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl TeamWorkDetach<PgConnection> for PgTeamWorkDetach {
    fn detach_team_work<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        team_id: Uuid,
        actor: &'a HookActor,
    ) -> BoxFuture<'a, Result<(), TeamWorkError>> {
        Box::pin(async move {
            // Every Work table enforces transaction-local RLS on `achilles.work_org`.
            sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
                .bind(org_id.to_string())
                .execute(&mut *conn)
                .await
                .map_err(|err| db_err(&err))?;

            // Block deletion if any open request or active-revision approval step
            // depends on this team. Finished requests (declined, duplicate, or
            // approved with resolved/cancelled fulfillment) and already-decided
            // steps do not block.
            let has_blocking: bool = sqlx::query_scalar(
                "SELECT EXISTS (
                    SELECT 1
                    FROM work_requests r
                    WHERE r.org_id = $1
                      AND r.destination_team_id = $2
                      AND (
                          r.decision_status IN ('pending', 'changes_requested')
                          OR (
                              r.decision_status = 'approved'
                              AND r.fulfillment_status NOT IN ('resolved', 'cancelled')
                          )
                      )
                 ) OR EXISTS (
                    SELECT 1
                    FROM work_request_steps s
                    JOIN work_requests r ON r.org_id = s.org_id AND r.id = s.request_id
                    WHERE s.org_id = $1
                      AND s.team_id = $2
                      AND s.revision = r.revision
                      AND (
                          (r.decision_status = 'pending' AND s.status = 'pending')
                          OR r.decision_status = 'changes_requested'
                      )
                 )",
            )
            .bind(org_id)
            .bind(team_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(|err| db_err(&err))?;
            if has_blocking {
                return Err(TeamWorkError::InUse);
            }

            // Clear owner_team_id on projects while bumping version. Projects with
            // visibility = 'team' remain readable only to their lead, explicit
            // members, and org admins (access::PROJECT_READ), never broadening access.
            sqlx::query(
                "UPDATE task_projects
                 SET owner_team_id = NULL, version = version + 1, updated_at = now()
                 WHERE org_id = $1 AND id IN (
                     SELECT id FROM task_projects
                     WHERE org_id = $1 AND owner_team_id = $2
                     ORDER BY id ASC
                     FOR UPDATE
                 )",
            )
            .bind(org_id)
            .bind(team_id)
            .execute(&mut *conn)
            .await
            .map_err(|err| db_err(&err))?;

            // Clear team_id on work items in canonical id order, marking them team-detached
            // so unrelated team leads do not gain triage access, bumping version and
            // recording history consistent with other item mutations.
            let cleared_items: Vec<(Uuid, i64)> = sqlx::query_as(
                "UPDATE tasks
                 SET team_id = NULL, team_detached = true, version = version + 1, updated_at = now()
                 WHERE org_id = $1 AND id IN (
                     SELECT id FROM tasks
                     WHERE org_id = $1 AND team_id = $2
                     ORDER BY id ASC
                     FOR UPDATE
                 )
                 RETURNING id, version",
            )
            .bind(org_id)
            .bind(team_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| db_err(&err))?;

            if let Some(actor_id) = actor.user_id {
                for (item_id, new_version) in cleared_items {
                    sqlx::query(
                        "INSERT INTO work_history (
                            id, org_id, item_id, actor_id, event, version, reason, comment_id, payload
                         ) VALUES ($1, $2, $3, $4, 'updated', $5, NULL, NULL, $6)",
                    )
                    .bind(Uuid::now_v7())
                    .bind(org_id)
                    .bind(item_id)
                    .bind(actor_id)
                    .bind(new_version)
                    .bind(sqlx::types::Json(json!({ "teamId": null })))
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| db_err(&err))?;
                }
            }

            // Clear team references on finished requests and steps while keeping the records.
            // Mark detached requests so unrelated team leads do not gain visibility via leads_any_team.
            sqlx::query(
                "UPDATE work_requests
                 SET destination_team_id = NULL, team_detached = true, version = version + 1, updated_at = now()
                 WHERE org_id = $1 AND id IN (
                     SELECT id FROM work_requests
                     WHERE org_id = $1 AND destination_team_id = $2
                     ORDER BY id ASC
                     FOR UPDATE
                 )",
            )
            .bind(org_id)
            .bind(team_id)
            .execute(&mut *conn)
            .await
            .map_err(|err| db_err(&err))?;

            sqlx::query(
                "UPDATE work_request_steps
                 SET team_id = NULL, updated_at = now()
                 WHERE org_id = $1 AND id IN (
                     SELECT id FROM work_request_steps
                     WHERE org_id = $1 AND team_id = $2
                     ORDER BY id ASC
                     FOR UPDATE
                 )",
            )
            .bind(org_id)
            .bind(team_id)
            .execute(&mut *conn)
            .await
            .map_err(|err| db_err(&err))?;

            // Remove all team roster links (active and ended); participants and roster
            // history cascade via FK ON DELETE CASCADE.
            sqlx::query("DELETE FROM work_team_links WHERE org_id = $1 AND team_id = $2")
                .bind(org_id)
                .bind(team_id)
                .execute(&mut *conn)
                .await
                .map_err(|err| db_err(&err))?;

            Ok(())
        })
    }
}
