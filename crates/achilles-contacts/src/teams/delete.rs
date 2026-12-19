//! Team deletion with the calendar-event removal port. The event families
//! are locked first, then the team row, then the events are removed under
//! that lock, so a calendar write that entered the team meanwhile is seen
//! and none can enter afterwards. A retryable failure reruns the whole
//! transaction, at most three times in all and only within the retry time
//! limit below.

use achilles_core::team_events::TeamEventsRemoval;
use achilles_perm::PgTupleWriter;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::caller::Caller;
use crate::error::ContactsError;

use super::{TeamService, lock_team_lead, team_exists, team_object, team_tuple};

const MAX_TX_ATTEMPTS: u32 = 3;

/// No retry of this request starts at or after this much time since the first attempt began,
/// however retryable the error: the same total limit the Workspace storage retry uses. A lock
/// timeout waits out the full 5 s per-wait budget of `begin_request`, so it never earns a
/// second attempt; a deadlock is found in about a second, so it does. Without the limit,
/// three attempts on lock timeouts would hold a connection for at least 15 s (three timed-out
/// waits) and, with earlier waits just succeeding, up to about 60 s.
const DELETE_RETRY_LIMIT: std::time::Duration = std::time::Duration::from_secs(5);

/// Whether a failed delete transaction may run again on a fresh one, apart from the time
/// limit in [`TeamService::delete`]: a deadlock (`40P01`) or serialization failure
/// (`40001`) from this crate's own statements, or a retryable failure reported by a port
/// (the event port marks only those two; the Space port follows the shared retry rule).
fn is_retryable_delete_error(err: &ContactsError) -> bool {
    match err {
        ContactsError::Database(sqlx::Error::Database(db)) => {
            matches!(db.code().as_deref(), Some("40P01") | Some("40001"))
        }
        ContactsError::TeamEvents(cause) => cause.is_retryable,
        ContactsError::TeamSpace(cause) => cause.is_retryable,
        _ => false,
    }
}

impl TeamService {
    /// Deletes a team, its roster, its calendar events and every permission
    /// tuple on it. The event port is required, so no caller can delete a
    /// team and lose the meeting notices its events imply.
    pub async fn delete(
        &self,
        caller: &Caller,
        team_id: Uuid,
        events: &dyn TeamEventsRemoval<PgConnection>,
    ) -> Result<(), ContactsError> {
        caller.require_not_guest()?;
        if !team_exists(&self.pool, caller.org_id, team_id).await? {
            return Err(ContactsError::NotFound);
        }
        caller.require_org_admin()?;

        let org = caller.org()?;
        let audit_ctx = caller.audit_context()?;
        let obj = team_object(team_id)?;

        let started = (self.clock)();
        let mut attempt = 0;
        loop {
            attempt += 1;
            match self
                .delete_once(caller, team_id, events, org, &audit_ctx, &obj)
                .await
            {
                Ok(()) => return Ok(()),
                Err(err)
                    if attempt < MAX_TX_ATTEMPTS
                        && (self.clock)()
                            .checked_duration_since(started)
                            .is_some_and(|elapsed| elapsed < DELETE_RETRY_LIMIT)
                        && is_retryable_delete_error(&err) => {}
                Err(err) => return Err(err),
            }
        }
    }

    async fn delete_once(
        &self,
        caller: &Caller,
        team_id: Uuid,
        events: &dyn TeamEventsRemoval<PgConnection>,
        org: achilles_perm::OrgId,
        audit_ctx: &achilles_audit::AuditContext,
        obj: &achilles_perm::ObjectRef,
    ) -> Result<(), ContactsError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;

        // The family locks come first and merge with the locks calendar
        // writes take (master, then exceptions), so none of them can wait
        // on this transaction while it waits for the team row below.
        events
            .lock_team_events(&mut tx, caller.org_id, team_id)
            .await?;

        let lead_id = lock_team_lead(&mut tx, caller.org_id, team_id).await?;

        // Under the team lock no event can enter this team: an insert in
        // flight holds KEY SHARE and has committed by now, and a later
        // insert waits behind the lock and fails its foreign key.
        events
            .remove_team_events(&mut tx, caller.org_id, team_id)
            .await?;

        let member_ids = sqlx::query_scalar::<_, Uuid>(
            "SELECT user_id FROM team_members WHERE org_id = $1 AND team_id = $2 ORDER BY user_id",
        )
        .bind(caller.org_id)
        .bind(team_id)
        .fetch_all(&mut *tx)
        .await?;

        let mut tuples = Vec::with_capacity(member_ids.len() + 1);
        tuples.push(team_tuple(obj, "lead", lead_id)?);
        for user_id in member_ids {
            tuples.push(team_tuple(obj, "member", user_id)?);
        }

        PgTupleWriter::delete(&mut tx, org, audit_ctx, &tuples).await?;

        // The team row lock is already held, so this takes teams ->
        // workspace_spaces in the canonical order. The Space itself stays,
        // with its team tuples gone and team_id set NULL by the FK below.
        let actor = achilles_core::workspace_hooks::HookActor {
            user_id: Some(caller.user_id),
            is_guest: caller.is_guest(),
            request_id: caller.request_id.clone(),
        };
        self.space_provisioner
            .detach_team_space(&mut *tx, caller.org_id, team_id, &actor)
            .await?;

        sqlx::query("DELETE FROM teams WHERE id = $1 AND org_id = $2")
            .bind(team_id)
            .bind(caller.org_id)
            .execute(&mut *tx)
            .await?;

        caller
            .audit(&mut tx, "team.deleted", "team", team_id, json!({}))
            .await?;
        tx.commit().await?;
        self.wake_outbox();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use achilles_core::team_events::TeamEventsError;
    use achilles_core::team_space::TeamSpaceError;

    use super::is_retryable_delete_error;
    use crate::error::ContactsError;

    #[test]
    fn a_retryable_team_space_failure_is_classified_for_the_delete_loop() {
        let retryable_space = ContactsError::TeamSpace(TeamSpaceError {
            message: "deadlock".to_owned(),
            is_retryable: true,
        });
        assert!(
            is_retryable_delete_error(&retryable_space),
            "the loop retries a retryable detach failure within its time limit"
        );
        let retryable_events = ContactsError::TeamEvents(TeamEventsError {
            message: "deadlock".to_owned(),
            is_retryable: true,
        });
        assert!(
            is_retryable_delete_error(&retryable_events),
            "the event port marks only deadlock and serialization retryable"
        );
        assert!(
            !is_retryable_delete_error(&ContactsError::Database(sqlx::Error::PoolTimedOut)),
            "only a deadlock or serialization code from this crate's own statements retries"
        );
    }
}
