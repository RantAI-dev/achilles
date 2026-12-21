//! Spaces: flat company, team and private containers for assets, with explicit members.

pub mod create;
pub mod delete;
pub mod members;
pub mod recovery;
pub mod remaining_grants;
pub mod update;

use achilles_perm::{
    ObjectRef, ObjectType, PgTupleWriter, Relation, Subject, SubjectType, Tuple, TupleSubject,
    Userset,
};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

/// Who can see a Space by being an org or team member (or by explicit private membership).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpaceVisibility {
    Company,
    Team,
    Private,
}

impl SpaceVisibility {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Company => "company",
            Self::Team => "team",
            Self::Private => "private",
        }
    }

    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "company" => Some(Self::Company),
            "team" => Some(Self::Team),
            "private" => Some(Self::Private),
            _ => None,
        }
    }
}

/// What a plain member of the Space gets by membership alone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DefaultAccess {
    View,
    Edit,
}

impl DefaultAccess {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::View => "view",
            Self::Edit => "edit",
        }
    }

    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "view" => Some(Self::View),
            "edit" => Some(Self::Edit),
            _ => None,
        }
    }
}

/// The stored icon key of a Space.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpaceIcon {
    Book,
    Layers,
    Briefcase,
    Megaphone,
    Users,
    Lock,
}

impl SpaceIcon {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Book => "book",
            Self::Layers => "layers",
            Self::Briefcase => "briefcase",
            Self::Megaphone => "megaphone",
            Self::Users => "users",
            Self::Lock => "lock",
        }
    }

    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "book" => Some(Self::Book),
            "layers" => Some(Self::Layers),
            "briefcase" => Some(Self::Briefcase),
            "megaphone" => Some(Self::Megaphone),
            "users" => Some(Self::Users),
            "lock" => Some(Self::Lock),
            _ => None,
        }
    }

    /// The icon a new Space of this visibility gets when none is named.
    #[must_use]
    pub const fn default_for(visibility: SpaceVisibility) -> Self {
        match visibility {
            SpaceVisibility::Company => Self::Book,
            SpaceVisibility::Team => Self::Users,
            SpaceVisibility::Private => Self::Lock,
        }
    }
}

/// A row of `workspace_space_members`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpaceMemberRole {
    Manager,
    Member,
}

impl SpaceMemberRole {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manager => "manager",
            Self::Member => "member",
        }
    }

    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "manager" => Some(Self::Manager),
            "member" => Some(Self::Member),
            _ => None,
        }
    }
}

/// The caller's standing on one Space, as the API shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpaceAccess {
    pub role: SpaceAccessRole,
    pub can_manage: bool,
    pub can_create_assets: bool,
}

/// The highest Space relation the caller holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpaceAccessRole {
    Manager,
    Editor,
    Viewer,
}

impl SpaceAccessRole {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manager => "manager",
            Self::Editor => "editor",
            Self::Viewer => "viewer",
        }
    }
}

/// One Space as returned by the API. Timestamps are preformatted UTC strings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Space {
    pub id: Uuid,
    pub name: String,
    pub description: String,
    pub visibility: SpaceVisibility,
    pub default_access: DefaultAccess,
    pub team_id: Option<Uuid>,
    pub is_team_default: bool,
    pub icon: SpaceIcon,
    pub created_at: String,
    pub updated_at: String,
    pub access: SpaceAccess,
}

/// One row of `workspace_spaces`, with its member rows beside it: the input of
/// `tuples::space_tuples`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpaceState {
    pub org_id: Uuid,
    pub space_id: Uuid,
    pub visibility: SpaceVisibility,
    pub default_access: DefaultAccess,
    pub team_id: Option<Uuid>,
    pub members: Vec<SpaceMemberState>,
}

/// One member row as `space_tuples` reads it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpaceMemberState {
    pub user_id: Uuid,
    pub role: SpaceMemberRole,
    pub org_admin: bool,
}

/// One explicit member of a Space as the API returns one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpaceMember {
    pub user_id: Uuid,
    pub display_name: String,
    pub role: SpaceMemberRole,
}

/// Input to create a Space.
#[derive(Clone, Debug)]
pub struct CreateSpace {
    pub name: String,
    pub description: Option<String>,
    pub visibility: SpaceVisibility,
    pub default_access: Option<DefaultAccess>,
    pub team_id: Option<Uuid>,
    pub icon: Option<SpaceIcon>,
    pub manager_ids: Vec<Uuid>,
    pub member_ids: Vec<Uuid>,
}

/// Input to patch a Space. `team_id` is a double option: unset keeps the team, `None`
/// inside names no team.
#[derive(Clone, Debug, Default)]
pub struct UpdateSpace {
    pub name: Option<String>,
    pub description: Option<String>,
    pub icon: Option<SpaceIcon>,
    pub default_access: Option<DefaultAccess>,
    pub visibility: Option<SpaceVisibility>,
    pub team_id: Option<Option<Uuid>>,
}

/// One row of `workspace_spaces` as the service reads it, timestamps preformatted.
#[derive(Clone, Debug)]
pub(crate) struct SpaceRow {
    pub org_id: Uuid,
    pub id: Uuid,
    pub name: String,
    pub description: String,
    pub visibility: SpaceVisibility,
    pub default_access: DefaultAccess,
    pub team_id: Option<Uuid>,
    pub is_team_default: bool,
    pub icon: SpaceIcon,
    pub created_at: String,
    pub updated_at: String,
}

pub(crate) type SpaceRowTuple = (
    Uuid,
    Uuid,
    String,
    String,
    String,
    String,
    Option<Uuid>,
    bool,
    String,
    String,
    String,
);

pub(crate) fn space_row_of(row: SpaceRowTuple) -> SpaceRow {
    // The CHECK constraints make an unknown stored word unreachable; fall back to the
    // least-privilege reading (company, view, book) rather than failing the read.
    SpaceRow {
        org_id: row.0,
        id: row.1,
        name: row.2,
        description: row.3,
        visibility: SpaceVisibility::parse(&row.4).unwrap_or(SpaceVisibility::Company),
        default_access: DefaultAccess::parse(&row.5).unwrap_or(DefaultAccess::View),
        team_id: row.6,
        is_team_default: row.7,
        icon: SpaceIcon::parse(&row.8).unwrap_or(SpaceIcon::Book),
        created_at: row.9,
        updated_at: row.10,
    }
}

/// The `workspace_spaces` columns every Space read returns, in `SpaceRowTuple` order; a
/// macro so the three reads below share one literal spelling. `is_team_default` is computed
/// on read — the stored flag OR any team's `default_space_id` link — because that is the
/// predicate the Space delete refuses on, and a link written with the flag clear must still
/// read as a team default on every door.
macro_rules! space_columns {
    () => {
        "org_id, id, name, description, visibility, default_access, team_id, \
         (is_team_default OR EXISTS (SELECT 1 FROM teams t \
          WHERE t.org_id = workspace_spaces.org_id \
            AND t.default_space_id = workspace_spaces.id)) AS is_team_default, icon, \
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at"
    };
}

const SPACE_SELECT: &str = concat!(
    "SELECT ",
    space_columns!(),
    " FROM workspace_spaces WHERE org_id = $1 AND id = $2"
);

const SPACE_SELECT_LOCKED: &str = concat!(
    "SELECT ",
    space_columns!(),
    " FROM workspace_spaces WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE"
);

pub(crate) const SPACE_LIST_ASC_SQL: &str = concat!(
    "SELECT ",
    space_columns!(),
    " FROM workspace_spaces \
     WHERE org_id = $1 AND id = ANY($2) \
       AND ($3::text IS NULL OR (name, id) > ($3::text, $4::uuid)) \
     ORDER BY name ASC, id ASC LIMIT $5"
);

pub(crate) const SPACE_LIST_DESC_SQL: &str = concat!(
    "SELECT ",
    space_columns!(),
    " FROM workspace_spaces \
     WHERE org_id = $1 AND id = ANY($2) \
       AND ($3::text IS NULL OR (name, id) < ($3::text, $4::uuid)) \
     ORDER BY name DESC, id DESC LIMIT $5"
);

/// One Space row in one org, optionally locked `FOR NO KEY UPDATE` until the caller's
/// transaction ends (the lock every Space mutation takes).
pub(crate) async fn fetch_space<'e, E>(
    executor: E,
    org_id: Uuid,
    space_id: Uuid,
    lock: bool,
) -> Result<Option<SpaceRow>, WorkspaceError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let row: Option<SpaceRowTuple> = if lock {
        sqlx::query_as::<_, SpaceRowTuple>(SPACE_SELECT_LOCKED)
            .bind(org_id)
            .bind(space_id)
            .fetch_optional(executor)
            .await?
    } else {
        sqlx::query_as::<_, SpaceRowTuple>(SPACE_SELECT)
            .bind(org_id)
            .bind(space_id)
            .fetch_optional(executor)
            .await?
    };
    Ok(row.map(space_row_of))
}

const SPACE_SELECT_FOR_UPDATE: &str = concat!(
    "SELECT ",
    space_columns!(),
    " FROM workspace_spaces WHERE org_id = $1 AND id = $2 FOR UPDATE"
);

/// One Space row locked `FOR UPDATE` until the caller's transaction ends. Recovery takes
/// this stronger lock (not `FOR NO KEY UPDATE`) so its caller-and-tuple rechecks under
/// the lock cannot be raced by a key-share-only holder.
pub(crate) async fn fetch_space_for_update<'e, E>(
    executor: E,
    org_id: Uuid,
    space_id: Uuid,
) -> Result<Option<SpaceRow>, WorkspaceError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let row: Option<SpaceRowTuple> = sqlx::query_as::<_, SpaceRowTuple>(SPACE_SELECT_FOR_UPDATE)
        .bind(org_id)
        .bind(space_id)
        .fetch_optional(executor)
        .await?;
    Ok(row.map(space_row_of))
}

/// The Space's member rows in `user_id` order, as `space_tuples` reads them.
pub(crate) async fn fetch_member_states<'e, E>(
    executor: E,
    org_id: Uuid,
    space_id: Uuid,
) -> Result<Vec<SpaceMemberState>, WorkspaceError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let rows: Vec<(Uuid, String, bool)> = sqlx::query_as(
        "SELECT user_id, role, org_admin FROM workspace_space_members \
         WHERE org_id = $1 AND space_id = $2 ORDER BY user_id ASC",
    )
    .bind(org_id)
    .bind(space_id)
    .fetch_all(executor)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(user_id, role, org_admin)| SpaceMemberState {
            user_id,
            role: SpaceMemberRole::parse(&role).unwrap_or(SpaceMemberRole::Member),
            org_admin,
        })
        .collect())
}

/// The Space's actual `permission_tuples` rows, rebuilt as tuples: the diff input a
/// rewrite judges against the table itself, not against member rows that may diverge.
pub(crate) async fn existing_space_tuples<'e, E>(
    executor: E,
    org_id: Uuid,
    space_id: Uuid,
) -> Result<Vec<Tuple>, WorkspaceError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let rows: Vec<(String, String, Uuid, Option<String>)> = sqlx::query_as(
        "SELECT relation, subject_type, subject_id, subject_relation \
         FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'space' AND object_id = $2",
    )
    .bind(org_id)
    .bind(space_id)
    .fetch_all(executor)
    .await?;
    let space_ref = ObjectRef::new(ObjectType::new("space")?, space_id)?;
    let mut tuples: Vec<Tuple> = Vec::with_capacity(rows.len());
    for (relation_name, subject_type, subject_id, subject_relation) in rows {
        let Ok(relation) = Relation::new(&relation_name) else {
            continue;
        };
        let subject = match subject_relation {
            Some(rel_name) => match (ObjectType::new(&subject_type), Relation::new(&rel_name)) {
                (Ok(obj_type), Ok(sub_rel)) => {
                    ObjectRef::new(obj_type, subject_id).ok().map(|object| {
                        TupleSubject::Userset(Userset {
                            object,
                            relation: sub_rel,
                        })
                    })
                }
                _ => None,
            },
            None => match SubjectType::parse(&subject_type) {
                Some(kind) => Subject::new(kind, subject_id)
                    .ok()
                    .map(TupleSubject::Subject),
                None => ObjectType::new(&subject_type)
                    .ok()
                    .and_then(|obj_type| ObjectRef::new(obj_type, subject_id).ok())
                    .map(TupleSubject::Object),
            },
        };
        if let Some(subject) = subject {
            tuples.push(Tuple {
                object: space_ref.clone(),
                relation,
                subject,
            });
        }
    }
    Ok(tuples)
}

pub(crate) fn space_state(row: &SpaceRow, members: Vec<SpaceMemberState>) -> SpaceState {
    SpaceState {
        org_id: row.org_id,
        space_id: row.id,
        visibility: row.visibility,
        default_access: row.default_access,
        team_id: row.team_id,
        members,
    }
}

/// The API view of one row. A guest caller never sees `teamId`.
pub(crate) fn to_space(row: &SpaceRow, access: SpaceAccess, guest: bool) -> Space {
    Space {
        id: row.id,
        name: row.name.clone(),
        description: row.description.clone(),
        visibility: row.visibility,
        default_access: row.default_access,
        team_id: if guest { None } else { row.team_id },
        is_team_default: row.is_team_default,
        icon: row.icon,
        created_at: row.created_at.clone(),
        updated_at: row.updated_at.clone(),
        access,
    }
}

pub(crate) fn team_object(team_id: Uuid) -> Result<ObjectRef, WorkspaceError> {
    Ok(ObjectRef::new(ObjectType::new("team")?, team_id)?)
}

/// A foreign-key failure on the Space's team becomes a field error on `/teamId`; any other
/// database error keeps its cause for the server log.
pub(crate) fn map_team_fk(err: sqlx::Error) -> WorkspaceError {
    match &err {
        sqlx::Error::Database(db)
            if db.code().as_deref() == Some("23503")
                && db.constraint() == Some("fk_workspace_spaces_team") =>
        {
            WorkspaceError::field("/teamId", "invalid", "That team does not exist.")
        }
        _ => WorkspaceError::Database(err),
    }
}

/// Writes `new - old` and deletes `old - new` through the tuple writer. Returns whether any
/// tuple was deleted, which is when the caller wakes the outbox after commit (the writer's
/// post-commit contract).
pub(crate) async fn apply_space_tuples(
    conn: &mut PgConnection,
    caller: &WorkspaceCaller,
    old: &[Tuple],
    new: &[Tuple],
) -> Result<bool, WorkspaceError> {
    let (to_write, to_delete) = crate::tuples::diff(old, new);
    let org = caller.org()?;
    let ctx = caller.audit_context()?;
    if !to_write.is_empty() {
        PgTupleWriter::write(conn, org, &ctx, &to_write).await?;
    }
    if !to_delete.is_empty() {
        PgTupleWriter::delete(conn, org, &ctx, &to_delete).await?;
    }
    Ok(!to_delete.is_empty())
}

/// The eligibility lookup Space create and member writes share: found in this org, not a
/// guest, not deactivated (invited allowed). Anything else is a field error on `field`.
pub(crate) async fn require_eligible<'e, E>(
    executor: E,
    org_id: Uuid,
    user_id: Uuid,
    field: &str,
    message: &str,
) -> Result<achilles_contacts::Membership, WorkspaceError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let membership = achilles_contacts::find_membership(executor, org_id, user_id).await?;
    match membership {
        Some(found)
            if found.role != achilles_auth::OrgRole::Guest
                && found.status != achilles_contacts::MembershipStatus::Deactivated =>
        {
            Ok(found)
        }
        _ => Err(WorkspaceError::field(field, "invalid", message)),
    }
}

pub(crate) fn valid_name(raw: &str) -> Result<String, WorkspaceError> {
    let name = raw.trim();
    let length = name.chars().count();
    if length == 0 || length > 120 || name.chars().any(char::is_control) {
        return Err(WorkspaceError::field(
            "/name",
            "invalid",
            "Name must be between 1 and 120 characters.",
        ));
    }
    Ok(name.to_owned())
}

pub(crate) fn valid_description(raw: &str) -> Result<String, WorkspaceError> {
    if raw.chars().count() > 1000 {
        return Err(WorkspaceError::field(
            "/description",
            "invalid",
            "Description must be at most 1000 characters.",
        ));
    }
    // PostgreSQL text cannot hold a NUL character, so an insert with one would fail as a 500.
    if raw.contains('\0') {
        return Err(WorkspaceError::field(
            "/description",
            "invalid",
            "Description cannot contain a NUL character.",
        ));
    }
    Ok(raw.to_owned())
}

/// The `limit` query value: default 50, lowered to 100 above that, an error at zero,
/// negative or non-numeric. The server's list routes share this rule.
pub fn parse_limit(limit: Option<&str>) -> Result<i64, WorkspaceError> {
    parse_limit_up_to(limit, 100)
}

/// [`parse_limit`] with the cap `max` in place of 100 (the grant list caps at 200, W4-2b).
pub fn parse_limit_up_to(limit: Option<&str>, max: i64) -> Result<i64, WorkspaceError> {
    match limit {
        None => Ok(50),
        Some(raw) => match raw.trim().parse::<i64>() {
            Ok(n) if n >= 1 => Ok(n.min(max)),
            Err(e) if *e.kind() == std::num::IntErrorKind::PosOverflow => Ok(max),
            _ => Err(WorkspaceError::field(
                "/limit",
                "invalid",
                "Use a whole number of at least 1.",
            )),
        },
    }
}

/// Only a team Space names a team: the rule the create and the PATCH share.
pub(crate) fn check_team_names_team_space(
    visibility: SpaceVisibility,
    team_id: Option<Uuid>,
) -> Result<(), WorkspaceError> {
    if team_id.is_some() && visibility != SpaceVisibility::Team {
        return Err(WorkspaceError::field(
            "/teamId",
            "invalid",
            "Only a team Space names a team.",
        ));
    }
    Ok(())
}

/// The caller's access to a Space whose tuples this same transaction just rewrote, derived
/// from the new state and the caller's committed standing (org role, team lead/member)
/// instead of a permission read that cannot see the uncommitted tuples. `team_lead` and
/// `team_member` are the caller's standing on `state.team_id`.
pub(crate) fn derived_access(
    state: &SpaceState,
    caller: &WorkspaceCaller,
    team_lead: bool,
    team_member: bool,
) -> SpaceAccess {
    let row = state.members.iter().find(|m| m.user_id == caller.user_id);
    let manager = row.is_some_and(|m| m.role == SpaceMemberRole::Manager)
        || (state.visibility == SpaceVisibility::Private && row.is_some_and(|m| m.org_admin))
        || (state.visibility == SpaceVisibility::Company && caller.is_org_admin())
        // The tuples make org owners and admins managers of every team Space, including one
        // whose team was deleted (team_id NULL).
        || (state.visibility == SpaceVisibility::Team
            && (caller.is_org_admin() || (state.team_id.is_some() && team_lead)));
    let member_standing = match state.visibility {
        SpaceVisibility::Company => !caller.is_guest(),
        SpaceVisibility::Team => state.team_id.is_some() && team_member,
        SpaceVisibility::Private => row.is_some(),
    };
    let role = if manager {
        SpaceAccessRole::Manager
    } else if member_standing && state.default_access == DefaultAccess::Edit {
        SpaceAccessRole::Editor
    } else {
        SpaceAccessRole::Viewer
    };
    SpaceAccess {
        role,
        can_manage: role == SpaceAccessRole::Manager,
        can_create_assets: role != SpaceAccessRole::Viewer,
    }
}

impl WorkspaceService {
    pub(crate) fn space_object(&self, space_id: Uuid) -> Result<ObjectRef, WorkspaceError> {
        Ok(ObjectRef::new(ObjectType::new("space")?, space_id)?)
    }

    /// Whether `caller` holds `relation` on one Space, through committed tuples.
    pub(crate) async fn check_space(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        relation_name: &str,
    ) -> Result<bool, WorkspaceError> {
        let relation = Relation::new(relation_name)?;
        let object = self.space_object(space_id)?;
        Ok(self
            .perm
            .check(caller.org()?, &caller.subject()?, &relation, &object)
            .await?)
    }

    /// Whether `caller` holds `relation` on one Space, asked on the caller's own transaction
    /// connection: choose this inside a transaction that already holds a pool connection, so
    /// the check never waits for a second one. Committed tuples and the caller's own
    /// uncommitted writes alike are visible, exactly as a read on that connection sees them.
    pub(crate) async fn check_space_on(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        relation_name: &str,
    ) -> Result<bool, WorkspaceError> {
        let relation = Relation::new(relation_name)?;
        let object = self.space_object(space_id)?;
        Ok(self
            .perm
            .check_on(conn, caller.org()?, &caller.subject()?, &relation, &object)
            .await?)
    }

    /// Whether `caller` is the lead (or a member) of `team_id`, through committed tuples.
    pub(crate) async fn check_team(
        &self,
        caller: &WorkspaceCaller,
        team_id: Uuid,
        relation_name: &str,
    ) -> Result<bool, WorkspaceError> {
        let relation = Relation::new(relation_name)?;
        let object = team_object(team_id)?;
        Ok(self
            .perm
            .check(caller.org()?, &caller.subject()?, &relation, &object)
            .await?)
    }

    /// Whether `caller` is the lead (or a member) of `team_id`, asked on the caller's own
    /// transaction connection: choose this inside a transaction that already holds a pool
    /// connection, so the check never waits for a second one. The transaction is
    /// read-committed, so (like the pooled check) each statement sees the tuples committed
    /// when it starts, plus the caller's own uncommitted writes; callers ask about the
    /// team object, whose tuples this transaction does not rewrite, so the answer is the
    /// committed one either way.
    pub(crate) async fn check_team_on(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        team_id: Uuid,
        relation_name: &str,
    ) -> Result<bool, WorkspaceError> {
        let relation = Relation::new(relation_name)?;
        let object = team_object(team_id)?;
        Ok(self
            .perm
            .check_on(conn, caller.org()?, &caller.subject()?, &relation, &object)
            .await?)
    }

    /// The Spaces `caller` holds `relation_name` on, shallow: a `parent` step never leaves
    /// a Space, so asset rows under a Space are never visited.
    pub(crate) async fn list_space_ids(
        &self,
        caller: &WorkspaceCaller,
        relation_name: &str,
    ) -> Result<Vec<Uuid>, WorkspaceError> {
        let relation = Relation::new(relation_name)?;
        let object_type = ObjectType::new("space")?;
        Ok(self
            .perm
            .list_objects_shallow(caller.org()?, &caller.subject()?, &relation, &object_type)
            .await?)
    }

    /// The caller's access to one Space from its manager and editor shallow lists; a Space in
    /// neither is a viewer's.
    pub(crate) fn access_from_lists(
        space_id: Uuid,
        managers: &[Uuid],
        editors: &[Uuid],
    ) -> SpaceAccess {
        let role = if managers.contains(&space_id) {
            SpaceAccessRole::Manager
        } else if editors.contains(&space_id) {
            SpaceAccessRole::Editor
        } else {
            SpaceAccessRole::Viewer
        };
        SpaceAccess {
            role,
            can_manage: role == SpaceAccessRole::Manager,
            can_create_assets: role != SpaceAccessRole::Viewer,
        }
    }

    /// The caller's access to one committed Space, from three checks.
    pub(crate) async fn space_access(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
    ) -> Result<SpaceAccess, WorkspaceError> {
        let role = if self.check_space(caller, space_id, "manager").await? {
            SpaceAccessRole::Manager
        } else if self.check_space(caller, space_id, "editor").await? {
            SpaceAccessRole::Editor
        } else {
            SpaceAccessRole::Viewer
        };
        Ok(SpaceAccess {
            role,
            can_manage: role == SpaceAccessRole::Manager,
            can_create_assets: role != SpaceAccessRole::Viewer,
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn refuses_a_nul_character_in_a_description_as_a_field_error() {
        let fields: Vec<(String, String)> = match valid_description("Budget\0notes") {
            Err(WorkspaceError::Invalid(errors)) => {
                errors.into_iter().map(|e| (e.field, e.code)).collect()
            }
            _ => Vec::new(),
        };
        assert_eq!(
            fields,
            vec![("/description".to_owned(), "invalid".to_owned())]
        );
    }

    #[test]
    fn keeps_newlines_and_tabs_in_a_description() {
        let text = "Line one\n\tLine two";
        assert_eq!(valid_description(text).unwrap(), text);
    }
}
