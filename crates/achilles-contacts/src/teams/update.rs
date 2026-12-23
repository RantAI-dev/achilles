//! Team PATCH (behaviour 16), including the default Space link.
//!
//! Lock order: the team row first (`FOR UPDATE`), then Spaces by id
//! (`FOR NO KEY UPDATE`, the lock every Space mutation takes): the old and the
//! new default Space on a relink, and every Space of this team on a lead
//! change, because a Space mutation racing the lead transfer reads the lead
//! standing under its own Space lock. Access and validity are read only after
//! those locks, so a Space made private or moved to another team between a
//! check and the lock is refused.
//! A retryable failure (the shared rule of `achilles-db`, as in team delete)
//! reruns the whole transaction at most three times within five seconds; a
//! failed COMMIT is `CommitUnknown` and is never rerun, because it may have
//! landed — a repeat of the same request then finds the link already made.

use std::collections::BTreeMap;

use achilles_perm::PgTupleWriter;
use serde_json::json;
use uuid::Uuid;

use crate::appearance::{Appearance, AppearancePatch};
use crate::caller::Caller;
use crate::error::ContactsError;

use super::auto_space;
use super::validate::{
    DEFAULT_SPACE_MESSAGE, ValidatedUpdateFields, field_error, validate_update_fields,
};
use super::{
    Team, TeamService, UpdateTeam, fetch_team, is_eligible_member, map_team_db_error, team_exists,
    team_object, team_tuple,
};

const MAX_TX_ATTEMPTS: u32 = 3;

/// The locked team row: handle, name, description, lead, auto Space, default Space, icon, colour.
type ExistingTeam = (
    String,
    String,
    String,
    Uuid,
    bool,
    Option<Uuid>,
    Option<String>,
    Option<String>,
);

/// No retry of this request starts at or after this much time since the first attempt
/// began, the same bound the team-delete loop uses.
const UPDATE_RETRY_LIMIT: std::time::Duration = std::time::Duration::from_secs(5);

/// Whether a Space row may be a team's default: a company Space, or this team's own
/// team Space. Missing and every other Space refuse the same way.
fn link_allowed(row: Option<&(String, Option<Uuid>)>, team_id: Uuid) -> bool {
    matches!(
        row,
        Some((visibility, space_team))
            if visibility == "company" || (visibility == "team" && *space_team == Some(team_id))
    )
}

/// Whether a failed PATCH transaction may run again on a fresh one, apart from the time
/// limit: this crate's own statements follow the shared retry rule
/// (`achilles_db::is_retryable_error`), and a port failure (the Space provisioner, a
/// tuple or audit write) carries the same classification in its flag. A failed COMMIT
/// is `CommitUnknown` and never reaches this function as retryable.
fn is_retryable_update_error(err: &ContactsError) -> bool {
    match err {
        ContactsError::Database(cause) => achilles_db::is_retryable_error(cause),
        ContactsError::Perm(cause) => cause.is_retryable(),
        ContactsError::Audit(cause) => cause.is_retryable(),
        ContactsError::TeamSpace(cause) => cause.is_retryable,
        _ => false,
    }
}

impl TeamService {
    /// Updates a team's metadata, lead or default Space (behaviour 16). Only owner or admin.
    pub async fn update(
        &self,
        caller: &Caller,
        team_id: Uuid,
        input: UpdateTeam,
    ) -> Result<Team, ContactsError> {
        caller.require_not_guest()?;
        if !team_exists(&self.pool, caller.org_id, team_id).await? {
            return Err(ContactsError::NotFound);
        }
        caller.require_org_admin()?;

        let mut errors = Vec::new();
        let parsed = validate_update_fields(
            input.handle,
            input.name,
            input.description,
            input.lead_id,
            input.auto_space,
            input.default_space_id,
            &mut errors,
        );
        input.appearance.validate(&mut errors);
        if let Some(lid) = parsed.lead_id
            && !is_eligible_member(&self.pool, caller.org_id, lid).await?
        {
            errors.push(field_error(
                "/leadId",
                "invalid",
                "Lead must be an active or invited non-guest member of this organization.",
            ));
        }
        if !errors.is_empty() {
            return Err(ContactsError::Invalid(errors));
        }

        // Refuse a named Space this unlocked read can already judge, before any lock is
        // taken: a hidden Space answers at once instead of waiting on its row lock (and
        // answering differently from a missing id). The locked read in `update_once`
        // judges again, so a Space changed meanwhile is still seen as it now is.
        if let Some(Some(new_id)) = parsed.default_space_id {
            let row = sqlx::query_as::<_, (String, Option<Uuid>)>(
                "SELECT visibility, team_id FROM workspace_spaces WHERE org_id = $1 AND id = $2",
            )
            .bind(caller.org_id)
            .bind(new_id)
            .fetch_optional(&self.pool)
            .await?;
            if !link_allowed(row.as_ref(), team_id) {
                return Err(ContactsError::field(
                    "/defaultSpaceId",
                    "invalid",
                    DEFAULT_SPACE_MESSAGE,
                ));
            }
        }

        let started = (self.clock)();
        let mut attempt = 0;
        loop {
            attempt += 1;
            match self
                .update_once(caller, team_id, &parsed, &input.appearance)
                .await
            {
                Ok(team) => return Ok(team),
                Err(err)
                    if attempt < MAX_TX_ATTEMPTS
                        && (self.clock)()
                            .checked_duration_since(started)
                            .is_some_and(|elapsed| elapsed < UPDATE_RETRY_LIMIT)
                        && is_retryable_update_error(&err) => {}
                Err(err) => return Err(err),
            }
        }
    }

    async fn update_once(
        &self,
        caller: &Caller,
        team_id: Uuid,
        parsed: &ValidatedUpdateFields,
        appearance: &AppearancePatch,
    ) -> Result<Team, ContactsError> {
        let org = caller.org()?;
        let audit_ctx = caller.audit_context()?;
        let obj = team_object(team_id)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // The team row is locked first; every Space lock below comes after it.
        let existing = sqlx::query_as::<_, ExistingTeam>(
            "SELECT handle, name, description, lead_id, auto_space, default_space_id, icon, color \
                 FROM teams \
                 WHERE id = $1 AND org_id = $2 \
                 FOR UPDATE",
        )
        .bind(team_id)
        .bind(caller.org_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(ContactsError::NotFound)?;

        let (
            old_handle,
            old_name,
            old_description,
            old_lead_id,
            old_auto_space,
            old_default_space_id,
            old_icon,
            old_color,
        ) = existing;
        let old_appearance = Appearance::stored(old_icon, old_color);
        let new_appearance = old_appearance.patched(appearance);
        let new_handle = parsed.handle.clone().unwrap_or_else(|| old_handle.clone());
        let new_name = parsed.name.clone().unwrap_or_else(|| old_name.clone());
        let new_description = parsed
            .description
            .clone()
            .unwrap_or_else(|| old_description.clone());
        let new_lead_id = parsed.lead_id.unwrap_or(old_lead_id);
        let new_auto_space = parsed.auto_space.unwrap_or(old_auto_space);

        // Clearing the link while the team keeps an automatic Space would be undone by
        // the backfill at once, so the two refuse each other in one call.
        if parsed.default_space_id == Some(None) && new_auto_space {
            return Err(ContactsError::field(
                "/defaultSpaceId",
                "invalid",
                "The default Space cannot be cleared while the team gets an automatic Space.",
            ));
        }

        // Lock the old and the new Space by id, then read their visibility and team
        // under the locks: a Space changed meanwhile is seen as it now is. A lead
        // change with no relink locks every Space of this team the same way, in
        // the same ascending id order, before the `team#lead` tuples are rewritten
        // below: a Space mutation between a check and the tuple write would
        // otherwise judge the lead standing this call is replacing.
        let mut spaces: BTreeMap<Uuid, Option<(String, Option<Uuid>)>> = BTreeMap::new();
        let mut link_ids: Vec<Uuid> = Vec::new();
        if parsed.default_space_id.is_some() || new_lead_id != old_lead_id {
            let mut ids: Vec<Uuid> = Vec::new();
            if parsed.default_space_id.is_some() {
                if let Some(old_id) = old_default_space_id {
                    ids.push(old_id);
                    link_ids.push(old_id);
                }
                if let Some(Some(new_id)) = parsed.default_space_id {
                    ids.push(new_id);
                    link_ids.push(new_id);
                }
            }
            if new_lead_id != old_lead_id {
                let team_space_ids: Vec<Uuid> = sqlx::query_scalar(
                    "SELECT id FROM workspace_spaces WHERE org_id = $1 AND team_id = $2",
                )
                .bind(caller.org_id)
                .bind(team_id)
                .fetch_all(&mut *tx)
                .await?;
                ids.extend(team_space_ids);
            }
            ids.sort_unstable();
            ids.dedup();
            for id in ids {
                let row = sqlx::query_as::<_, (String, Option<Uuid>)>(
                    "SELECT visibility, team_id FROM workspace_spaces \
                     WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE",
                )
                .bind(caller.org_id)
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?;
                spaces.insert(id, row);
            }
            if let Some(Some(new_id)) = parsed.default_space_id {
                let allowed =
                    link_allowed(spaces.get(&new_id).and_then(|row| row.as_ref()), team_id);
                if !allowed {
                    return Err(ContactsError::field(
                        "/defaultSpaceId",
                        "invalid",
                        DEFAULT_SPACE_MESSAGE,
                    ));
                }
            }
        }

        let new_default_space_id = match parsed.default_space_id {
            None => old_default_space_id,
            Some(None) => None,
            Some(Some(id)) => Some(id),
        };

        let mut changed_fields = Vec::new();
        if new_handle != old_handle {
            changed_fields.push("handle");
        }
        if new_name != old_name {
            changed_fields.push("name");
        }
        if new_description != old_description {
            changed_fields.push("description");
        }
        if new_lead_id != old_lead_id {
            changed_fields.push("leadId");
        }
        if new_auto_space != old_auto_space {
            changed_fields.push("autoSpace");
        }
        if new_default_space_id != old_default_space_id {
            changed_fields.push("defaultSpaceId");
        }
        changed_fields.extend(old_appearance.changed_fields(&new_appearance));

        if changed_fields.is_empty() {
            let team = fetch_team(&mut tx, caller.org_id, team_id)
                .await?
                .ok_or(ContactsError::NotFound)?;
            self.commit_team_update(tx, team_id).await?;
            return Ok(team);
        }

        if new_lead_id != old_lead_id
            && !is_eligible_member(&mut *tx, caller.org_id, new_lead_id).await?
        {
            return Err(ContactsError::field(
                "/leadId",
                "invalid",
                "Lead must be an active or invited non-guest member of this organization.",
            ));
        }

        sqlx::query(
            "UPDATE teams \
             SET handle = $1, name = $2, description = $3, lead_id = $4, auto_space = $5, \
                 default_space_id = $6, icon = $7, color = $8, updated_at = now() \
             WHERE id = $9 AND org_id = $10",
        )
        .bind(&new_handle)
        .bind(&new_name)
        .bind(&new_description)
        .bind(new_lead_id)
        .bind(new_auto_space)
        .bind(new_default_space_id)
        .bind(new_appearance.icon())
        .bind(new_appearance.color())
        .bind(team_id)
        .bind(caller.org_id)
        .execute(&mut *tx)
        .await
        .map_err(map_team_db_error)?;

        // `is_team_default` means some team's link still points at the Space, so both
        // the old and the new Space are set again from that fact, never just cleared:
        // another team may still point at the old one. Only the Spaces locked above
        // (a link or unlink in this call) are touched.
        // A call that repeats the link it already has changes neither Space.
        let relinked = new_default_space_id != old_default_space_id;
        for (&space_id, row) in &spaces {
            if !relinked || row.is_none() || !link_ids.contains(&space_id) {
                continue;
            }
            sqlx::query(
                "UPDATE workspace_spaces \
                 SET is_team_default = EXISTS (\
                     SELECT 1 FROM teams WHERE org_id = $1 AND default_space_id = $2), \
                     updated_at = now() \
                 WHERE org_id = $1 AND id = $2",
            )
            .bind(caller.org_id)
            .bind(space_id)
            .execute(&mut *tx)
            .await?;
        }

        if new_lead_id != old_lead_id {
            sqlx::query(
                "INSERT INTO team_members (id, org_id, team_id, user_id) \
                 VALUES ($1, $2, $3, $4) \
                 ON CONFLICT ON CONSTRAINT uq_team_members_team_id_user_id DO NOTHING",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(team_id)
            .bind(new_lead_id)
            .execute(&mut *tx)
            .await?;

            PgTupleWriter::delete(
                &mut tx,
                org,
                &audit_ctx,
                &[team_tuple(&obj, "lead", old_lead_id)?],
            )
            .await?;
            PgTupleWriter::write(
                &mut tx,
                org,
                &audit_ctx,
                &[
                    team_tuple(&obj, "member", new_lead_id)?,
                    team_tuple(&obj, "lead", new_lead_id)?,
                ],
            )
            .await?;
        }

        // Turning autoSpace on gives the team its Space in this transaction when it has
        // none after this call: an id linked in the same call (or already linked) is
        // kept, and turning it off deletes nothing, because deleting content from a
        // toggle is unsafe.
        if !old_auto_space && new_auto_space && new_default_space_id.is_none() {
            let actor = achilles_core::workspace_hooks::HookActor {
                user_id: Some(caller.user_id),
                is_guest: caller.is_guest(),
                request_id: caller.request_id.clone(),
            };
            let provisioned = auto_space::provision_team_space(
                &mut tx,
                &*self.space_provisioner,
                caller.org_id,
                team_id,
                &new_name,
                &actor,
            )
            .await?;
            if provisioned.is_some() {
                changed_fields.push("defaultSpaceId");
            }
        }

        caller
            .audit(
                &mut tx,
                "team.updated",
                "team",
                team_id,
                json!({ "fields": changed_fields }),
            )
            .await?;

        let team = fetch_team(&mut tx, caller.org_id, team_id)
            .await?
            .ok_or(ContactsError::NotFound)?;
        self.commit_team_update(tx, team_id).await?;
        if new_lead_id != old_lead_id {
            self.wake_outbox();
        }
        Ok(team)
    }
}

impl TeamService {
    /// Commits a PATCH transaction (through the test seam when one is installed); a
    /// connection lost during COMMIT leaves the outcome unknown, so it answers
    /// `CommitUnknown` (503) and is never rerun by the loop above.
    async fn commit_team_update(
        &self,
        tx: sqlx::Transaction<'static, sqlx::Postgres>,
        team_id: Uuid,
    ) -> Result<(), ContactsError> {
        let result = match &self.commit_seam {
            Some(seam) => seam(tx).await,
            None => tx.commit().await,
        };
        result.map_err(|err| {
            tracing::warn!(team_id = %team_id, error = %err, "team update commit outcome unknown");
            ContactsError::CommitUnknown(err.to_string())
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use std::borrow::Cow;
    use std::fmt;

    use achilles_core::team_space::TeamSpaceError;

    use super::is_retryable_update_error;
    use crate::error::ContactsError;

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
        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync> {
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
    fn a_failover_retries_and_a_data_refusal_is_final() {
        assert!(is_retryable_update_error(&database_error("57P01")));
        assert!(is_retryable_update_error(&database_error("40P01")));
        assert!(!is_retryable_update_error(&database_error("23514")));
        assert!(is_retryable_update_error(&ContactsError::TeamSpace(
            TeamSpaceError {
                message: "deadlock".to_owned(),
                is_retryable: true,
            }
        )));
        assert!(!is_retryable_update_error(&ContactsError::CommitUnknown(
            "connection lost during commit".to_owned()
        )));
    }
}
