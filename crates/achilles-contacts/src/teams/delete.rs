//! Team deletion with the calendar-event removal port. The event families
//! are locked first, then the team row, then the events are removed under
//! that lock, so a calendar write that entered the team meanwhile is seen
//! and none can enter afterwards. A retryable failure reruns the whole
//! transaction, at most three times in all and only within the retry time
//! limit below.

use achilles_core::team_events::TeamEventsRemoval;
use achilles_core::team_work::TeamWorkError;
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
/// limit in [`TeamService::delete`]: this crate's own statements follow the shared retry
/// rule ([`achilles_db::is_retryable_error`]), and a port failure (the event port, the
/// Space port, a tuple or audit write) carries the same classification in its flag. A
/// statement that died with its connection rolled back server-side, so the rerun starts
/// clean; a failure of the COMMIT itself is [`ContactsError::CommitUnknown`] and never
/// reaches this function as retryable, because whether it landed is unknown.
fn is_retryable_delete_error(err: &ContactsError) -> bool {
    match err {
        ContactsError::Database(cause) => achilles_db::is_retryable_error(cause),
        ContactsError::Perm(cause) => cause.is_retryable(),
        ContactsError::Audit(cause) => cause.is_retryable(),
        ContactsError::TeamEvents(cause) => cause.is_retryable,
        ContactsError::TeamSpace(cause) => cause.is_retryable,
        ContactsError::TeamWork(TeamWorkError::Failed { is_retryable, .. }) => *is_retryable,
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

        let actor = achilles_core::workspace_hooks::HookActor {
            user_id: Some(caller.user_id),
            is_guest: caller.is_guest(),
            request_id: caller.request_id.clone(),
        };

        // Under the team row lock no concurrent Work write can create a new
        // request or approval step referencing this team: an insert in flight
        // holds KEY SHARE and has committed before our FOR UPDATE lock was
        // granted, and a later insert waits behind our lock and fails its FK
        // once the team is deleted.
        self.work_detach
            .detach_team_work(&mut tx, caller.org_id, team_id, &actor)
            .await?;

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

        // The Space detach runs before the team's own tuples go: the team row lock
        // is already held, so this takes teams -> workspace_spaces in the canonical
        // order, the lead is read from the locked team row inside the detach, and
        // the Space itself stays and becomes private there — a failure anywhere in
        // this transaction still rolls the whole delete back together.
        self.space_provisioner
            .detach_team_space(&mut tx, caller.org_id, team_id, &actor)
            .await?;

        PgTupleWriter::delete(&mut tx, org, audit_ctx, &tuples).await?;

        sqlx::query("DELETE FROM teams WHERE id = $1 AND org_id = $2")
            .bind(team_id)
            .bind(caller.org_id)
            .execute(&mut *tx)
            .await?;

        caller
            .audit(&mut tx, "team.deleted", "team", team_id, json!({}))
            .await?;
        // A connection lost during COMMIT leaves the outcome unknown: the delete may
        // already be saved, and a rerun would meet the missing team row and answer 404
        // for a finished delete. Never rerun it; 503 tells the person to look and try
        // again, and the outbox wake stays post-commit only.
        tx.commit().await.map_err(|err| {
            tracing::warn!(team_id = %team_id, error = %err, "team delete commit outcome unknown");
            ContactsError::CommitUnknown(err.to_string())
        })?;
        self.wake_outbox();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::borrow::Cow;
    use std::fmt;

    use achilles_core::team_events::TeamEventsError;
    use achilles_core::team_space::TeamSpaceError;

    use super::is_retryable_delete_error;
    use crate::error::ContactsError;

    /// A database error that carries only a SQLSTATE code, as the server reports it.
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

    fn database_error(code: &'static str) -> ContactsError {
        ContactsError::Database(sqlx::Error::Database(Box::new(CodeError(code))))
    }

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
            "the event port marks a failure only when a fresh transaction may clear it"
        );
        assert!(
            is_retryable_delete_error(&ContactsError::Database(sqlx::Error::PoolTimedOut)),
            "an exhausted pool follows the shared retry rule; the 5 s limit stops a long wait \
             from earning another attempt"
        );
    }

    #[test]
    fn a_failover_from_this_crates_own_statements_retries_and_a_data_refusal_is_final() {
        assert!(
            is_retryable_delete_error(&database_error("57P01")),
            "57P01 (admin shutdown / failover) clears on a fresh transaction"
        );
        assert!(
            !is_retryable_delete_error(&database_error("23514")),
            "23514 (check violation) refuses the data on every retry"
        );
        assert!(
            !is_retryable_delete_error(&ContactsError::CommitUnknown(
                "connection lost during commit".to_owned()
            )),
            "a commit whose outcome is unknown is never rerun: it may already be saved"
        );
        assert!(
            !is_retryable_delete_error(&ContactsError::TeamWork(
                achilles_core::team_work::TeamWorkError::InUse
            )),
            "a 409 open-request conflict is final and never retried"
        );
        assert!(
            is_retryable_delete_error(&ContactsError::TeamWork(
                achilles_core::team_work::TeamWorkError::Failed {
                    message: "deadlock".to_owned(),
                    is_retryable: true,
                }
            )),
            "a retryable Work detach failure retries within the retry limit"
        );
    }
}
