//! The org's Space creation policy (`workspace_org_settings`): read, patch, and who may
//! create a Space under it. No row means the defaults.

use achilles_auth::OrgRole;
use achilles_perm::{ObjectType, Relation};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

/// Who in an org may create a Space.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SpaceCreationPolicy {
    AdminsOnly,
    #[default]
    AdminsAndLeads,
    AllMembers,
}

impl SpaceCreationPolicy {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AdminsOnly => "admins_only",
            Self::AdminsAndLeads => "admins_and_leads",
            Self::AllMembers => "all_members",
        }
    }

    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "admins_only" => Some(Self::AdminsOnly),
            "admins_and_leads" => Some(Self::AdminsAndLeads),
            "all_members" => Some(Self::AllMembers),
            _ => None,
        }
    }
}

/// The org's policy beside whether this caller may create a Space under it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorkspaceSettings {
    pub space_creation_policy: SpaceCreationPolicy,
    pub can_create_space: bool,
}

/// Whether a caller with `role` (and any team lead standing, `leads_a_team`) may create a
/// Space under `policy`. Guests may never create one.
#[must_use]
pub fn can_create_space(policy: SpaceCreationPolicy, role: OrgRole, leads_a_team: bool) -> bool {
    if role == OrgRole::Guest {
        return false;
    }
    let is_admin = matches!(role, OrgRole::Owner | OrgRole::Admin);
    match policy {
        SpaceCreationPolicy::AdminsOnly => is_admin,
        SpaceCreationPolicy::AdminsAndLeads => is_admin || leads_a_team,
        SpaceCreationPolicy::AllMembers => true,
    }
}

/// The org's creation policy on `executor` (a pool read or a write transaction), with the
/// default when the org has no settings row yet.
pub(crate) async fn read_policy<'e, E>(
    executor: E,
    org_id: Uuid,
) -> Result<SpaceCreationPolicy, WorkspaceError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let stored: Option<String> = sqlx::query_scalar(
        "SELECT space_creation_policy FROM workspace_org_settings WHERE org_id = $1",
    )
    .bind(org_id)
    .fetch_optional(executor)
    .await?;
    Ok(stored
        .and_then(|text| SpaceCreationPolicy::parse(&text))
        .unwrap_or_default())
}

impl WorkspaceService {
    /// Whether the caller leads any team, through `team#lead` tuples. Only the
    /// `admins_and_leads` policy needs it, and only for a caller who is not already an
    /// org owner or admin.
    pub(crate) async fn leads_a_team(
        &self,
        caller: &WorkspaceCaller,
    ) -> Result<bool, WorkspaceError> {
        let lead = Relation::new("lead")?;
        let team = ObjectType::new("team")?;
        let listed = self
            .perm
            .list_objects(caller.org()?, &caller.subject()?, &lead, &team)
            .await?;
        Ok(!listed.is_empty())
    }

    /// Whether the caller leads any team, listed on the caller's own transaction
    /// connection instead of the pool: choose this inside a transaction that already
    /// holds a pool connection, so the listing never waits for a second one.
    pub(crate) async fn leads_a_team_on(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
    ) -> Result<bool, WorkspaceError> {
        let lead = Relation::new("lead")?;
        let team = ObjectType::new("team")?;
        let listed = self
            .perm
            .list_objects_on(conn, caller.org()?, &caller.subject()?, &lead, &team)
            .await?;
        Ok(!listed.is_empty())
    }

    /// Whether `caller` may create a Space under `policy`.
    pub(crate) async fn caller_can_create(
        &self,
        caller: &WorkspaceCaller,
        policy: SpaceCreationPolicy,
    ) -> Result<bool, WorkspaceError> {
        if caller.is_guest() {
            return Ok(false);
        }
        let leads = policy == SpaceCreationPolicy::AdminsAndLeads
            && !caller.is_org_admin()
            && self.leads_a_team(caller).await?;
        Ok(can_create_space(policy, caller.role, leads))
    }

    /// Whether `caller` may create a Space under `policy`, deciding the team-lead
    /// question on the caller's own transaction connection instead of the pool, for a
    /// caller already holding a transaction (see [`Self::leads_a_team_on`]).
    pub(crate) async fn caller_can_create_on(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        policy: SpaceCreationPolicy,
    ) -> Result<bool, WorkspaceError> {
        if caller.is_guest() {
            return Ok(false);
        }
        let leads = policy == SpaceCreationPolicy::AdminsAndLeads
            && !caller.is_org_admin()
            && self.leads_a_team_on(conn, caller).await?;
        Ok(can_create_space(policy, caller.role, leads))
    }

    /// Reads the org's creation policy (default `admins_and_leads` without a row) and
    /// whether the caller may create a Space. Guests are refused.
    pub async fn get_settings(
        &self,
        caller: &WorkspaceCaller,
    ) -> Result<WorkspaceSettings, WorkspaceError> {
        caller.require_not_guest()?;
        let policy = read_policy(&self.pool, caller.org_id).await?;
        let can_create = self.caller_can_create(caller, policy).await?;
        Ok(WorkspaceSettings {
            space_creation_policy: policy,
            can_create_space: can_create,
        })
    }

    /// Upserts the org's creation policy. Owner or admin only.
    pub async fn update_settings(
        &self,
        caller: &WorkspaceCaller,
        policy: SpaceCreationPolicy,
    ) -> Result<WorkspaceSettings, WorkspaceError> {
        caller.require_org_admin()?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        sqlx::query(
            "INSERT INTO workspace_org_settings (id, org_id, space_creation_policy) \
             VALUES ($1, $2, $3) \
             ON CONFLICT ON CONSTRAINT uq_workspace_org_settings_org_id DO UPDATE \
             SET space_creation_policy = EXCLUDED.space_creation_policy, updated_at = now()",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(policy.as_str())
        .execute(&mut *tx)
        .await?;
        caller
            .audit(
                &mut tx,
                "workspace.settings_updated",
                "organization",
                caller.org_id,
                json!({ "spaceCreationPolicy": policy.as_str() }),
            )
            .await?;
        let settings = WorkspaceSettings {
            space_creation_policy: policy,
            can_create_space: can_create_space(policy, caller.role, false),
        };
        tx.commit().await?;
        Ok(settings)
    }
}
