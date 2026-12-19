//! Teams, their rosters and the team tuples (W1-4 plan behaviours 12 to 20).

pub mod auto_space;
mod delete;
pub(crate) mod validate;

use std::sync::Arc;

use achilles_perm::{
    ObjectRef, ObjectType, PermissionService, PgTupleWriter, Relation, Subject, SubjectType, Tuple,
    TupleSubject,
};
use serde_json::json;
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::caller::Caller;
use crate::error::ContactsError;
use crate::members::find as find_membership;
use crate::page::{Page, PageRequest};

use validate::{dedupe_roster, field_error, validate_create_fields, validate_update_fields};
pub use validate::{is_valid_handle, parse_path_uuid};

const UQ_TEAM_HANDLE: &str = "uq_teams_org_id_handle";

/// Shared `SELECT ... FROM teams t` projection for `list` and `fetch_team`.
macro_rules! select_team_columns {
    () => {
        "SELECT t.id, t.handle, t.name, t.description, t.lead_id, t.auto_space, \
                t.default_space_id, \
                (SELECT COUNT(*)::bigint \
                 FROM team_members tm \
                 JOIN org_members om ON om.org_id = tm.org_id AND om.user_id = tm.user_id \
                 JOIN users u ON u.id = om.user_id \
                 WHERE tm.org_id = t.org_id \
                   AND tm.team_id = t.id \
                   AND om.deactivated_at IS NULL \
                   AND u.status IN ('active', 'invited')) AS member_count, \
                to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
         FROM teams t "
    };
}

/// A team as returned by the API.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Team {
    pub id: Uuid,
    pub handle: String,
    pub name: String,
    pub description: String,
    pub lead_id: Uuid,
    pub auto_space: bool,
    pub default_space_id: Option<Uuid>,
    pub member_count: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// One active or invited member of a team's roster.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TeamMember {
    pub user_id: Uuid,
    pub display_name: String,
    pub email: String,
    pub is_lead: bool,
    pub added_at: String,
}

/// Input to create a team.
#[derive(Clone, Debug)]
pub struct CreateTeam {
    pub handle: String,
    pub name: String,
    pub description: String,
    pub lead_id: String,
    pub member_ids: Vec<String>,
    pub auto_space: bool,
}

/// Input to update a team. `Some(None)` represents an explicit `null` in PATCH JSON.
#[derive(Clone, Debug, Default)]
pub struct UpdateTeam {
    pub handle: Option<Option<String>>,
    pub name: Option<Option<String>>,
    pub description: Option<Option<String>>,
    pub lead_id: Option<Option<String>>,
    pub auto_space: Option<Option<bool>>,
}

/// Teams, rosters, and their ReBAC tuples.
#[derive(Clone)]
pub struct TeamService {
    pool: PgPool,
    perm: Arc<dyn PermissionService>,
    outbox_wake: Option<Arc<Notify>>,
    space_provisioner: Arc<dyn achilles_core::team_space::TeamSpaceProvisioner<PgConnection>>,
    clock: Arc<dyn Fn() -> tokio::time::Instant + Send + Sync>,
}

impl TeamService {
    #[must_use]
    pub fn new(pool: PgPool, perm: Arc<dyn PermissionService>) -> Self {
        Self {
            pool,
            perm,
            outbox_wake: None,
            space_provisioner: Arc::new(achilles_core::team_space::NoopTeamSpaceProvisioner),
            clock: Arc::new(tokio::time::Instant::now),
        }
    }

    /// Binds the clock the team-delete retry loop reads its start from, so a test can move
    /// time without waiting. Production keeps the default `tokio::time::Instant::now`.
    #[must_use]
    pub fn with_clock(
        mut self,
        clock: Arc<dyn Fn() -> tokio::time::Instant + Send + Sync>,
    ) -> Self {
        self.clock = clock;
        self
    }

    /// Binds the Workspace Space provisioner called inside team create and PATCH transactions.
    #[must_use]
    pub fn with_space_provisioner(
        mut self,
        provisioner: Arc<dyn achilles_core::team_space::TeamSpaceProvisioner<PgConnection>>,
    ) -> Self {
        self.space_provisioner = provisioner;
        self
    }

    /// Binds the shared outbox dispatcher wake, notified after a commit that deleted tuples.
    #[must_use]
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    pub(crate) fn wake_outbox(&self) {
        if let Some(wake) = &self.outbox_wake {
            wake.notify_one();
        }
    }

    /// Lists teams in the caller's organization, ordered by `teams.id` ascending (behaviour 12).
    pub async fn list(
        &self,
        caller: &Caller,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Page<Team>, ContactsError> {
        caller.require_not_guest()?;
        let page = PageRequest::parse(limit, cursor)?;

        let rows = sqlx::query_as::<_, TeamRow>(concat!(
            select_team_columns!(),
            "WHERE t.org_id = $1 AND ($2::uuid IS NULL OR t.id > $2) \
             ORDER BY t.id ASC LIMIT $3"
        ))
        .bind(caller.org_id)
        .bind(page.after)
        .bind(page.fetch_limit())
        .fetch_all(&self.pool)
        .await?;

        Ok(Page::from_rows(
            page,
            rows.into_iter().map(Team::from).collect(),
            |team| team.id,
        ))
    }

    /// Fetches one team in the caller's organization (behaviour 13).
    pub async fn get(&self, caller: &Caller, team_id: Uuid) -> Result<Team, ContactsError> {
        caller.require_not_guest()?;
        let mut conn = self.pool.acquire().await?;
        fetch_team(&mut conn, caller.org_id, team_id)
            .await?
            .ok_or(ContactsError::NotFound)
    }

    /// Creates a team, its roster, and its permission tuples in one transaction (behaviours 14, 15).
    pub async fn create(&self, caller: &Caller, input: CreateTeam) -> Result<Team, ContactsError> {
        self.create_with_id(caller, Uuid::now_v7(), input).await
    }

    /// Creates a team with a caller-supplied `team_id`, its roster, and its permission tuples.
    ///
    /// seed-dev only; HTTP handlers never call this.
    pub async fn create_with_id(
        &self,
        caller: &Caller,
        team_id: Uuid,
        input: CreateTeam,
    ) -> Result<Team, ContactsError> {
        caller.require_not_guest()?;
        caller.require_org_admin()?;

        let mut errors = Vec::new();
        let validated = validate_create_fields(
            &input.handle,
            &input.name,
            &input.description,
            &input.lead_id,
            &input.member_ids,
            &mut errors,
        );

        let lead_id = match validated.lead_id {
            Some(id) if is_eligible_member(&self.pool, caller.org_id, id).await? => id,
            _ => {
                errors.push(field_error(
                    "/leadId",
                    "invalid",
                    "Lead must be an active or invited non-guest member of this organization.",
                ));
                Uuid::nil()
            }
        };

        let mut member_ids = Vec::with_capacity(validated.member_ids.len());
        for (index, parsed) in validated.member_ids {
            match parsed {
                Some(id) if is_eligible_member(&self.pool, caller.org_id, id).await? => {
                    member_ids.push(id);
                }
                _ => {
                    errors.push(field_error(
                        &format!("/memberIds/{index}"),
                        "invalid",
                        "Every member must be an active or invited non-guest member of this organization.",
                    ));
                }
            }
        }

        if !errors.is_empty() {
            return Err(ContactsError::Invalid(errors));
        }

        let roster = dedupe_roster(lead_id, &member_ids);
        let org = caller.org()?;
        let audit_ctx = caller.audit_context()?;
        let obj = team_object(team_id)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;

        sqlx::query(
            "INSERT INTO teams (id, org_id, handle, name, description, lead_id, auto_space) \
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(team_id)
        .bind(caller.org_id)
        .bind(&input.handle)
        .bind(&validated.name)
        .bind(&validated.description)
        .bind(lead_id)
        .bind(input.auto_space)
        .execute(&mut *tx)
        .await
        .map_err(map_team_db_error)?;

        for &user_id in &roster {
            sqlx::query(
                "INSERT INTO team_members (id, org_id, team_id, user_id) VALUES ($1, $2, $3, $4)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(team_id)
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        }

        let mut tuples = Vec::with_capacity(roster.len() + 1);
        tuples.push(team_tuple(&obj, "lead", lead_id)?);
        for &user_id in &roster {
            tuples.push(team_tuple(&obj, "member", user_id)?);
        }

        PgTupleWriter::write(&mut tx, org, &audit_ctx, &tuples).await?;

        if input.auto_space {
            let actor = achilles_core::workspace_hooks::HookActor {
                user_id: Some(caller.user_id),
                is_guest: caller.is_guest(),
                request_id: caller.request_id.clone(),
            };
            auto_space::provision_team_space(
                &mut tx,
                &*self.space_provisioner,
                caller.org_id,
                team_id,
                &validated.name,
                &actor,
            )
            .await?;
        }

        caller
            .audit(
                &mut tx,
                "team.created",
                "team",
                team_id,
                json!({
                    "handle": input.handle,
                    "leadId": lead_id.to_string(),
                    "memberCount": roster.len(),
                }),
            )
            .await?;

        let team = fetch_team(&mut tx, caller.org_id, team_id)
            .await?
            .ok_or(ContactsError::NotFound)?;
        tx.commit().await?;
        Ok(team)
    }

    /// Updates a team's metadata or lead (behaviour 16). Only owner or admin.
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
            &mut errors,
        );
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

        let org = caller.org()?;
        let audit_ctx = caller.audit_context()?;
        let obj = team_object(team_id)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let existing = sqlx::query_as::<_, (String, String, String, Uuid, bool, Option<Uuid>)>(
            "SELECT handle, name, description, lead_id, auto_space, default_space_id \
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
        ) = existing;
        let new_handle = parsed.handle.unwrap_or_else(|| old_handle.clone());
        let new_name = parsed.name.unwrap_or_else(|| old_name.clone());
        let new_description = parsed
            .description
            .unwrap_or_else(|| old_description.clone());
        let new_lead_id = parsed.lead_id.unwrap_or(old_lead_id);
        let new_auto_space = parsed.auto_space.unwrap_or(old_auto_space);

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

        if changed_fields.is_empty() {
            let team = fetch_team(&mut tx, caller.org_id, team_id)
                .await?
                .ok_or(ContactsError::NotFound)?;
            tx.commit().await?;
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
             SET handle = $1, name = $2, description = $3, lead_id = $4, auto_space = $5, updated_at = now() \
             WHERE id = $6 AND org_id = $7",
        )
        .bind(&new_handle)
        .bind(&new_name)
        .bind(&new_description)
        .bind(new_lead_id)
        .bind(new_auto_space)
        .bind(team_id)
        .bind(caller.org_id)
        .execute(&mut *tx)
        .await
        .map_err(map_team_db_error)?;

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

        // Turning autoSpace on gives the team its Space in this transaction; turning it
        // off deletes nothing, because deleting content from a toggle is unsafe.
        if !old_auto_space && new_auto_space && old_default_space_id.is_none() {
            let actor = achilles_core::workspace_hooks::HookActor {
                user_id: Some(caller.user_id),
                is_guest: caller.is_guest(),
                request_id: caller.request_id.clone(),
            };
            auto_space::provision_team_space(
                &mut tx,
                &*self.space_provisioner,
                caller.org_id,
                team_id,
                &new_name,
                &actor,
            )
            .await?;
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
        tx.commit().await?;
        if new_lead_id != old_lead_id {
            self.wake_outbox();
        }
        Ok(team)
    }

    /// Lists non-deactivated members of a team, ordered by `user_id` ascending (behaviour 18).
    pub async fn list_members(
        &self,
        caller: &Caller,
        team_id: Uuid,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Page<TeamMember>, ContactsError> {
        caller.require_not_guest()?;
        if !team_exists(&self.pool, caller.org_id, team_id).await? {
            return Err(ContactsError::NotFound);
        }
        let page = PageRequest::parse(limit, cursor)?;

        let rows = sqlx::query_as::<_, TeamMemberRow>(
            "SELECT tm.user_id, u.display_name, ue.email, (tm.user_id = t.lead_id) AS is_lead, \
                    to_char(tm.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS added_at \
             FROM team_members tm \
             JOIN teams t ON t.org_id = tm.org_id AND t.id = tm.team_id \
             JOIN org_members om ON om.org_id = tm.org_id AND om.user_id = tm.user_id \
             JOIN users u ON u.id = tm.user_id \
             JOIN user_emails ue ON ue.user_id = u.id AND ue.is_primary \
             WHERE tm.org_id = $1 \
               AND tm.team_id = $2 \
               AND om.deactivated_at IS NULL \
               AND u.status IN ('active', 'invited') \
               AND ($3::uuid IS NULL OR tm.user_id > $3) \
             ORDER BY tm.user_id ASC \
             LIMIT $4",
        )
        .bind(caller.org_id)
        .bind(team_id)
        .bind(page.after)
        .bind(page.fetch_limit())
        .fetch_all(&self.pool)
        .await?;

        Ok(Page::from_rows(
            page,
            rows.into_iter().map(TeamMember::from).collect(),
            |member| member.user_id,
        ))
    }

    /// Adds one eligible member to a team (behaviour 19).
    pub async fn add_member(
        &self,
        caller: &Caller,
        team_id: Uuid,
        raw_user_id: &str,
    ) -> Result<TeamMember, ContactsError> {
        self.authorize_roster_change(caller, team_id).await?;

        let user_id = Uuid::parse_str(raw_user_id).map_err(|_| {
            ContactsError::field(
                "/userId",
                "invalid",
                "User must be an active or invited non-guest member of this organization.",
            )
        })?;
        if !is_eligible_member(&self.pool, caller.org_id, user_id).await? {
            return Err(ContactsError::field(
                "/userId",
                "invalid",
                "User must be an active or invited non-guest member of this organization.",
            ));
        }

        let org = caller.org()?;
        let audit_ctx = caller.audit_context()?;
        let obj = team_object(team_id)?;

        let (mut tx, _) = self.begin_locked_roster_tx(caller, team_id).await?;

        if !is_eligible_member(&mut *tx, caller.org_id, user_id).await? {
            return Err(ContactsError::field(
                "/userId",
                "invalid",
                "User must be an active or invited non-guest member of this organization.",
            ));
        }

        let inserted = sqlx::query(
            "INSERT INTO team_members (id, org_id, team_id, user_id) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT ON CONSTRAINT uq_team_members_team_id_user_id DO NOTHING",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(team_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;

        if inserted.rows_affected() == 0 {
            return Err(ContactsError::Conflict(
                "This person is already a member of the team.",
            ));
        }

        PgTupleWriter::write(
            &mut tx,
            org,
            &audit_ctx,
            &[team_tuple(&obj, "member", user_id)?],
        )
        .await?;

        caller
            .audit(
                &mut tx,
                "team.member_added",
                "team",
                team_id,
                json!({ "userId": user_id.to_string() }),
            )
            .await?;

        let member = fetch_team_member(&mut tx, caller.org_id, team_id, user_id)
            .await?
            .ok_or(ContactsError::NotFound)?;
        tx.commit().await?;
        Ok(member)
    }

    /// Removes a member from a team (behaviour 20). Refuses to remove the current lead (409).
    pub async fn remove_member(
        &self,
        caller: &Caller,
        team_id: Uuid,
        user_id: Uuid,
    ) -> Result<(), ContactsError> {
        self.authorize_roster_change(caller, team_id).await?;

        let org = caller.org()?;
        let audit_ctx = caller.audit_context()?;
        let obj = team_object(team_id)?;

        let (mut tx, lead_id) = self.begin_locked_roster_tx(caller, team_id).await?;

        if user_id == lead_id {
            return Err(ContactsError::Conflict(
                "Change the team lead before removing the current lead.",
            ));
        }

        let deleted = sqlx::query(
            "DELETE FROM team_members WHERE org_id = $1 AND team_id = $2 AND user_id = $3",
        )
        .bind(caller.org_id)
        .bind(team_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;

        if deleted.rows_affected() == 0 {
            return Err(ContactsError::NotFound);
        }

        PgTupleWriter::delete(
            &mut tx,
            org,
            &audit_ctx,
            &[team_tuple(&obj, "member", user_id)?],
        )
        .await?;

        caller
            .audit(
                &mut tx,
                "team.member_removed",
                "team",
                team_id,
                json!({ "userId": user_id.to_string() }),
            )
            .await?;
        tx.commit().await?;
        self.wake_outbox();
        Ok(())
    }

    /// Runs guest check, team lookup, and `PermissionService::check` before opening a transaction.
    async fn authorize_roster_change(
        &self,
        caller: &Caller,
        team_id: Uuid,
    ) -> Result<(), ContactsError> {
        caller.require_not_guest()?;
        if !team_exists(&self.pool, caller.org_id, team_id).await? {
            return Err(ContactsError::NotFound);
        }
        if caller.is_org_admin() {
            return Ok(());
        }
        let allowed = self
            .perm
            .check(
                caller.org()?,
                &caller.subject()?,
                &Relation::new("lead")?,
                &team_object(team_id)?,
            )
            .await?;
        if allowed {
            Ok(())
        } else {
            Err(ContactsError::PermissionDenied)
        }
    }

    /// Opens the write transaction, locks the team row `FOR UPDATE`, and re-checks lead authority.
    async fn begin_locked_roster_tx(
        &self,
        caller: &Caller,
        team_id: Uuid,
    ) -> Result<(Transaction<'_, Postgres>, Uuid), ContactsError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let lead_id = lock_team_lead(&mut tx, caller.org_id, team_id).await?;
        if !caller.is_org_admin() && lead_id != caller.user_id {
            return Err(ContactsError::PermissionDenied);
        }
        Ok((tx, lead_id))
    }
}

type TeamRow = (
    Uuid,
    String,
    String,
    String,
    Uuid,
    bool,
    Option<Uuid>,
    i64,
    String,
    String,
);

impl From<TeamRow> for Team {
    fn from(
        (
            id,
            handle,
            name,
            description,
            lead_id,
            auto_space,
            default_space_id,
            member_count,
            created_at,
            updated_at,
        ): TeamRow,
    ) -> Self {
        Self {
            id,
            handle,
            name,
            description,
            lead_id,
            auto_space,
            default_space_id,
            member_count,
            created_at,
            updated_at,
        }
    }
}

type TeamMemberRow = (Uuid, String, String, bool, String);

impl From<TeamMemberRow> for TeamMember {
    fn from((user_id, display_name, email, is_lead, added_at): TeamMemberRow) -> Self {
        Self {
            user_id,
            display_name,
            email,
            is_lead,
            added_at,
        }
    }
}

async fn team_exists(pool: &PgPool, org_id: Uuid, team_id: Uuid) -> Result<bool, ContactsError> {
    let found = sqlx::query_scalar::<_, Uuid>("SELECT id FROM teams WHERE id = $1 AND org_id = $2")
        .bind(team_id)
        .bind(org_id)
        .fetch_optional(pool)
        .await?;
    Ok(found.is_some())
}

async fn lock_team_lead(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
) -> Result<Uuid, ContactsError> {
    sqlx::query_scalar::<_, Uuid>(
        "SELECT lead_id FROM teams WHERE id = $1 AND org_id = $2 FOR UPDATE",
    )
    .bind(team_id)
    .bind(org_id)
    .fetch_optional(conn)
    .await?
    .ok_or(ContactsError::NotFound)
}

async fn fetch_team(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
) -> Result<Option<Team>, ContactsError> {
    let row = sqlx::query_as::<_, TeamRow>(concat!(
        select_team_columns!(),
        "WHERE t.org_id = $1 AND t.id = $2"
    ))
    .bind(org_id)
    .bind(team_id)
    .fetch_optional(conn)
    .await?;
    Ok(row.map(Team::from))
}

async fn fetch_team_member(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
    user_id: Uuid,
) -> Result<Option<TeamMember>, ContactsError> {
    let row = sqlx::query_as::<_, TeamMemberRow>(
        "SELECT tm.user_id, u.display_name, ue.email, (tm.user_id = t.lead_id) AS is_lead, \
                to_char(tm.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS added_at \
         FROM team_members tm \
         JOIN teams t ON t.org_id = tm.org_id AND t.id = tm.team_id \
         JOIN users u ON u.id = tm.user_id \
         JOIN user_emails ue ON ue.user_id = u.id AND ue.is_primary \
         WHERE tm.org_id = $1 AND tm.team_id = $2 AND tm.user_id = $3",
    )
    .bind(org_id)
    .bind(team_id)
    .bind(user_id)
    .fetch_optional(conn)
    .await?;
    Ok(row.map(TeamMember::from))
}

async fn is_eligible_member<'e, E>(
    executor: E,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<bool, ContactsError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    Ok(find_membership(executor, org_id, user_id)
        .await?
        .is_some_and(|membership| membership.can_join_team()))
}

fn team_object(team_id: Uuid) -> Result<ObjectRef, ContactsError> {
    Ok(ObjectRef::new(ObjectType::new("team")?, team_id)?)
}

fn team_tuple(object: &ObjectRef, relation: &str, user_id: Uuid) -> Result<Tuple, ContactsError> {
    Ok(Tuple {
        object: object.clone(),
        relation: Relation::new(relation)?,
        subject: TupleSubject::Subject(Subject::new(SubjectType::User, user_id)?),
    })
}

fn map_team_db_error(err: sqlx::Error) -> ContactsError {
    match &err {
        sqlx::Error::Database(db_err) if db_err.constraint() == Some(UQ_TEAM_HANDLE) => {
            ContactsError::Conflict("A team with that handle already exists.")
        }
        _ => ContactsError::Database(err),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn unique_handle_constraint_maps_to_conflict() {
        #[derive(Debug)]
        struct FakeDbErr(&'static str);
        impl std::fmt::Display for FakeDbErr {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                write!(f, "{}", self.0)
            }
        }
        impl std::error::Error for FakeDbErr {}
        impl sqlx::error::DatabaseError for FakeDbErr {
            fn message(&self) -> &str {
                self.0
            }
            fn constraint(&self) -> Option<&str> {
                Some(self.0)
            }
            fn kind(&self) -> sqlx::error::ErrorKind {
                sqlx::error::ErrorKind::UniqueViolation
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
        }

        let err = map_team_db_error(sqlx::Error::Database(Box::new(FakeDbErr(UQ_TEAM_HANDLE))));
        assert!(matches!(err, ContactsError::Conflict(_)));

        let other = map_team_db_error(sqlx::Error::Database(Box::new(FakeDbErr("other"))));
        assert!(matches!(other, ContactsError::Database(_)));
    }
}
