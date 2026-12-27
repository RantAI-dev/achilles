//! Teams, their rosters and the team tuples (W1-4 plan behaviours 12 to 20).

pub mod auto_space;
mod delete;
mod idempotency;
mod update;
pub(crate) mod validate;

use std::sync::Arc;

use achilles_core::idempotency::{IdempotencyHeader, validate_optional_idempotency_header};
use achilles_db::idempotency::IdempotencyClaim;
use achilles_perm::{
    BoxFuture, ObjectRef, ObjectType, PermissionService, PgTupleWriter, Relation, Subject,
    SubjectType, Tuple, TupleSubject,
};
use serde_json::json;
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::appearance::{Appearance, AppearancePatch};
use crate::caller::Caller;
use crate::error::ContactsError;
use crate::members::find as find_membership;
use crate::page::{Page, PageRequest};

use validate::{dedupe_roster, field_error, validate_create_fields};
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
                t.icon, t.color, \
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
    pub appearance: Appearance,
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

/// Input to update a team. `Some(None)` represents an explicit `null` in PATCH JSON;
/// for `default_space_id` alone that `null` clears the link instead of being refused.
#[derive(Clone, Debug, Default)]
pub struct UpdateTeam {
    pub handle: Option<Option<String>>,
    pub name: Option<Option<String>>,
    pub description: Option<Option<String>>,
    pub lead_id: Option<Option<String>>,
    pub auto_space: Option<Option<bool>>,
    pub default_space_id: Option<Option<String>>,
    pub appearance: AppearancePatch,
}

/// Test seam around the team PATCH transaction's commit: replaces `tx.commit()` so a
/// test can lose the commit response deterministically while the transaction lands.
#[doc(hidden)]
pub type CommitSeam = Arc<
    dyn Fn(Transaction<'static, Postgres>) -> BoxFuture<'static, Result<(), sqlx::Error>>
        + Send
        + Sync,
>;

/// Teams, rosters, and their ReBAC tuples.
#[derive(Clone)]
pub struct TeamService {
    pool: PgPool,
    perm: Arc<dyn PermissionService>,
    outbox_wake: Option<Arc<Notify>>,
    space_provisioner: Arc<dyn achilles_core::team_space::TeamSpaceProvisioner<PgConnection>>,
    work_detach: Arc<dyn achilles_core::team_work::TeamWorkDetach<PgConnection>>,
    clock: Arc<dyn Fn() -> tokio::time::Instant + Send + Sync>,
    commit_seam: Option<CommitSeam>,
}

impl TeamService {
    #[must_use]
    pub fn new(pool: PgPool, perm: Arc<dyn PermissionService>) -> Self {
        Self {
            pool,
            perm,
            outbox_wake: None,
            space_provisioner: Arc::new(achilles_core::team_space::NoopTeamSpaceProvisioner),
            work_detach: Arc::new(achilles_core::team_work::NoopTeamWorkDetach),
            clock: Arc::new(tokio::time::Instant::now),
            commit_seam: None,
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

    /// Binds the Work detach hook called inside team delete transactions.
    #[must_use]
    pub fn with_work_detach(
        mut self,
        work_detach: Arc<dyn achilles_core::team_work::TeamWorkDetach<PgConnection>>,
    ) -> Self {
        self.work_detach = work_detach;
        self
    }

    /// Installs the commit seam used by the lost-COMMIT acceptance test. Hidden:
    /// production wiring never sets it, and the real commit runs when it is absent.
    #[doc(hidden)]
    #[must_use]
    pub fn with_commit_seam_for_test(mut self, seam: CommitSeam) -> Self {
        self.commit_seam = Some(seam);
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
        self.create_inner(
            caller,
            team_id,
            input,
            &AppearancePatch::default(),
            IdempotencyHeader::Absent,
        )
        .await
    }

    /// Creates a team, replaying the team an earlier create with the same
    /// `Idempotency-Key` and canonical request produced.
    pub async fn create_with_key(
        &self,
        caller: &Caller,
        input: CreateTeam,
        idempotency_header: IdempotencyHeader<'_>,
    ) -> Result<Team, ContactsError> {
        self.create_with_appearance(
            caller,
            input,
            &AppearancePatch::default(),
            idempotency_header,
        )
        .await
    }

    /// [`Self::create_with_key`] with the icon and colour picked in the create form.
    pub async fn create_with_appearance(
        &self,
        caller: &Caller,
        input: CreateTeam,
        appearance: &AppearancePatch,
        idempotency_header: IdempotencyHeader<'_>,
    ) -> Result<Team, ContactsError> {
        self.create_inner(
            caller,
            Uuid::now_v7(),
            input,
            appearance,
            idempotency_header,
        )
        .await
    }

    async fn create_inner(
        &self,
        caller: &Caller,
        team_id: Uuid,
        input: CreateTeam,
        appearance: &AppearancePatch,
        idempotency_header: IdempotencyHeader<'_>,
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
        appearance.validate(&mut errors);
        let appearance = Appearance::default().patched(appearance);
        let request_key = validate_optional_idempotency_header(idempotency_header, &mut errors);

        if validated.lead_id.is_none() {
            errors.push(field_error(
                "/leadId",
                "invalid",
                "Lead must be an active or invited non-guest member of this organization.",
            ));
        }
        for (index, parsed) in &validated.member_ids {
            if parsed.is_none() {
                errors.push(field_error(
                    &format!("/memberIds/{index}"),
                    "invalid",
                    "Every member must be an active or invited non-guest member of this organization.",
                ));
            }
        }

        if !errors.is_empty() {
            // Pure validation failed: still check eligibility of every parsed id
            // so the one 400 names every bad field.
            if let Some(lead_id) = validated.lead_id
                && !is_eligible_member(&self.pool, caller.org_id, lead_id).await?
            {
                errors.push(field_error(
                    "/leadId",
                    "invalid",
                    "Lead must be an active or invited non-guest member of this organization.",
                ));
            }
            for (index, parsed) in &validated.member_ids {
                if let Some(id) = parsed
                    && !is_eligible_member(&self.pool, caller.org_id, *id).await?
                {
                    errors.push(field_error(
                        &format!("/memberIds/{index}"),
                        "invalid",
                        "Every member must be an active or invited non-guest member of this organization.",
                    ));
                }
            }
            return Err(ContactsError::Invalid(errors));
        }

        // Pure validation is clean, so every id parsed above.
        let lead_id = validated.lead_id.unwrap_or(Uuid::nil());
        let member_ids: Vec<Uuid> = validated
            .member_ids
            .iter()
            .filter_map(|(_, parsed)| *parsed)
            .collect();

        let roster = dedupe_roster(lead_id, &member_ids);
        let mut sorted_roster = roster.clone();
        sorted_roster.sort();
        let request_hash = request_key.as_ref().map(|_| {
            idempotency::team_create_request_hash(
                &input.handle,
                &validated.name,
                &validated.description,
                lead_id,
                &sorted_roster,
                input.auto_space,
                &appearance,
            )
        });
        let org = caller.org()?;
        let audit_ctx = caller.audit_context()?;
        let obj = team_object(team_id)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;
        let db_role: Option<(String,)> = sqlx::query_as(
            "SELECT role FROM org_members \
             WHERE org_id = $1 AND user_id = $2 AND deactivated_at IS NULL",
        )
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?;
        let still_admin = db_role
            .as_ref()
            .is_some_and(|(role,)| role == "owner" || role == "admin");
        if !still_admin {
            return Err(ContactsError::PermissionDenied);
        }

        if let (Some(key), Some(hash)) = (request_key.as_deref(), request_hash.as_ref()) {
            match achilles_db::idempotency::claim_idempotency_key(
                &mut tx,
                caller.org_id,
                caller.user_id,
                achilles_db::idempotency::SCOPE_TEAM_CREATE,
                key,
                hash,
                team_id,
                achilles_db::idempotency::DEFAULT_IDEMPOTENCY_TTL_SECS,
            )
            .await?
            {
                IdempotencyClaim::Claimed => {}
                IdempotencyClaim::HashMismatch => {
                    return Err(ContactsError::Conflict(
                        "Idempotency-Key was already used for a different request.",
                    ));
                }
                IdempotencyClaim::Replay(existing_id) => {
                    return match fetch_team(&mut tx, caller.org_id, existing_id).await? {
                        Some(team) => Ok(team),
                        None => Err(ContactsError::NotFound),
                    };
                }
            }
        }

        let mut eligibility_errors = Vec::new();
        if !is_eligible_member(&mut *tx, caller.org_id, lead_id).await? {
            eligibility_errors.push(field_error(
                "/leadId",
                "invalid",
                "Lead must be an active or invited non-guest member of this organization.",
            ));
        }
        for (index, parsed) in &validated.member_ids {
            if let Some(id) = parsed
                && !is_eligible_member(&mut *tx, caller.org_id, *id).await?
            {
                eligibility_errors.push(field_error(
                    &format!("/memberIds/{index}"),
                    "invalid",
                    "Every member must be an active or invited non-guest member of this organization.",
                ));
            }
        }
        if !eligibility_errors.is_empty() {
            return Err(ContactsError::Invalid(eligibility_errors));
        }

        sqlx::query(
            "INSERT INTO teams \
                 (id, org_id, handle, name, description, lead_id, auto_space, icon, color) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
        )
        .bind(team_id)
        .bind(caller.org_id)
        .bind(&input.handle)
        .bind(&validated.name)
        .bind(&validated.description)
        .bind(lead_id)
        .bind(input.auto_space)
        .bind(appearance.icon())
        .bind(appearance.color())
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
        let result = match &self.commit_seam {
            Some(seam) => seam(tx).await,
            None => tx.commit().await,
        };
        result.map_err(|err| {
            tracing::warn!(team_id = %team_id, error = %err, "team create commit outcome unknown");
            ContactsError::CommitUnknown(err.to_string())
        })?;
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
    Option<String>,
    Option<String>,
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
            icon,
            color,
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
            appearance: Appearance::stored(icon, color),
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
