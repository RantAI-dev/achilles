//! User groups that span departments, their rosters, and their ReBAC tuples (W2-7).

use std::collections::HashSet;
use std::sync::Arc;

use achilles_perm::{
    ObjectRef, ObjectType, PgTupleWriter, Relation, Subject, SubjectType, Tuple, TupleSubject,
};
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::appearance::{Appearance, AppearancePatch};
use crate::caller::Caller;
use crate::directory::{DirectoryEntry, DirectoryRow, entry_from_row, fetch_eligible_entry};
use crate::error::ContactsError;
use crate::members::is_eligible as is_eligible_member;
use crate::page::{Page, PageRequest};
use crate::teams::validate::{
    field_error, validate_description, validate_handle_field, validate_name,
    validate_patch_description, validate_patch_handle, validate_patch_name,
};

const UQ_USER_GROUP_HANDLE: &str = "uq_user_groups_org_id_handle";

macro_rules! select_group_columns {
    () => {
        "SELECT g.id, g.handle, g.name, g.description, \
                (SELECT COUNT(*)::bigint \
                 FROM user_group_members gm \
                 JOIN org_members om ON om.org_id = gm.org_id AND om.user_id = gm.user_id \
                 JOIN users u ON u.id = om.user_id \
                 WHERE gm.org_id = g.org_id \
                   AND gm.group_id = g.id \
                   AND om.deactivated_at IS NULL \
                   AND u.status IN ('active', 'invited') \
                   AND om.role <> 'guest') AS member_count, \
                g.icon, g.color, \
                to_char(g.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(g.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
         FROM user_groups g "
    };
}

/// A user group in an organization.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UserGroup {
    pub id: Uuid,
    pub handle: String,
    pub name: String,
    pub description: String,
    pub member_count: i64,
    pub appearance: Appearance,
    pub created_at: String,
    pub updated_at: String,
}

/// Input to create a user group.
#[derive(Clone, Debug)]
pub struct CreateUserGroup {
    pub handle: String,
    pub name: String,
    pub description: String,
    pub member_ids: Vec<String>,
}

/// Input to update a user group. Explicit `null` (`Some(None)`) on the handle, name or description
/// is rejected with `400`; on the icon or colour it goes back to automatic.
#[derive(Clone, Debug, Default)]
pub struct UpdateUserGroup {
    pub handle: Option<Option<String>>,
    pub name: Option<Option<String>>,
    pub description: Option<Option<String>>,
    pub appearance: AppearancePatch,
}

/// The members of one mentioned group that a chat send needs (W2-12).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MentionGroupMembers {
    pub group_id: Uuid,
    /// Active non-guest members who are in the conversation, ascending, excluding the caller.
    pub member_ids: Vec<Uuid>,
    /// Active non-guest members outside the conversation, excluding the caller.
    pub outside_count: i64,
}

/// User groups, rosters, and `group:{id}#member@user:{uid}` permission tuples.
#[derive(Clone, Debug)]
pub struct UserGroupService {
    pool: PgPool,
    outbox_wake: Option<Arc<Notify>>,
}

/// The locked group row: handle, name, description, icon, colour.
type ExistingGroup = (String, String, String, Option<String>, Option<String>);

type UserGroupRow = (
    Uuid,
    String,
    String,
    String,
    i64,
    Option<String>,
    Option<String>,
    String,
    String,
);

impl From<UserGroupRow> for UserGroup {
    fn from(
        (id, handle, name, description, member_count, icon, color, created_at, updated_at): UserGroupRow,
    ) -> Self {
        Self {
            id,
            handle,
            name,
            description,
            member_count,
            appearance: Appearance::stored(icon, color),
            created_at,
            updated_at,
        }
    }
}

impl UserGroupService {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self {
            pool,
            outbox_wake: None,
        }
    }

    /// Binds the shared outbox dispatcher wake, notified after a commit that deleted tuples.
    #[must_use]
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    fn wake_outbox(&self) {
        if let Some(wake) = &self.outbox_wake {
            wake.notify_one();
        }
    }

    /// Lists user groups in the caller's organization in ascending id order.
    pub async fn list(
        &self,
        caller: &Caller,
        page: PageRequest,
    ) -> Result<Page<UserGroup>, ContactsError> {
        caller.require_not_guest()?;

        let rows = sqlx::query_as::<_, UserGroupRow>(concat!(
            select_group_columns!(),
            "WHERE g.org_id = $1 AND ($2::uuid IS NULL OR g.id > $2) \
             ORDER BY g.id ASC LIMIT $3"
        ))
        .bind(caller.org_id)
        .bind(page.after)
        .bind(page.fetch_limit())
        .fetch_all(&self.pool)
        .await?;

        Ok(Page::from_rows(
            page,
            rows.into_iter().map(UserGroup::from).collect(),
            |g| g.id,
        ))
    }

    /// Returns one user group in the caller's organization.
    pub async fn get(&self, caller: &Caller, group_id: Uuid) -> Result<UserGroup, ContactsError> {
        caller.require_not_guest()?;
        let mut conn = self.pool.acquire().await?;
        fetch_group(&mut conn, caller.org_id, group_id)
            .await?
            .ok_or(ContactsError::NotFound)
    }

    /// Creates a user group, its roster, and its permission tuples in one transaction.
    pub async fn create(
        &self,
        caller: &Caller,
        input: CreateUserGroup,
    ) -> Result<UserGroup, ContactsError> {
        self.create_with_id(caller, Uuid::now_v7(), input).await
    }

    /// [`Self::create`] with the icon and colour picked in the create form.
    pub async fn create_with_appearance(
        &self,
        caller: &Caller,
        input: CreateUserGroup,
        appearance: &AppearancePatch,
    ) -> Result<UserGroup, ContactsError> {
        self.create_inner(caller, Uuid::now_v7(), input, appearance)
            .await
    }

    /// Creates a user group with a caller-supplied `group_id`.
    ///
    /// `seed-dev` only; HTTP handlers never call this.
    pub async fn create_with_id(
        &self,
        caller: &Caller,
        group_id: Uuid,
        input: CreateUserGroup,
    ) -> Result<UserGroup, ContactsError> {
        self.create_inner(caller, group_id, input, &AppearancePatch::default())
            .await
    }

    async fn create_inner(
        &self,
        caller: &Caller,
        group_id: Uuid,
        input: CreateUserGroup,
        appearance: &AppearancePatch,
    ) -> Result<UserGroup, ContactsError> {
        caller.require_not_guest()?;
        caller.require_org_admin()?;

        let mut errors = Vec::new();
        validate_handle_field(&input.handle, &mut errors);
        let name = match validate_name(&input.name) {
            Ok(trimmed) => trimmed,
            Err(err) => {
                errors.push(err);
                String::new()
            }
        };
        let description = match validate_description(&input.description) {
            Ok(trimmed) => trimmed,
            Err(err) => {
                errors.push(err);
                String::new()
            }
        };

        appearance.validate(&mut errors);
        let appearance = Appearance::default().patched(appearance);

        let mut member_ids = Vec::with_capacity(input.member_ids.len());
        for (index, raw) in input.member_ids.iter().enumerate() {
            match Uuid::parse_str(raw) {
                Ok(id) if is_eligible_member(&self.pool, caller.org_id, id).await? => {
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

        let roster = dedupe_ids(&member_ids);
        let org = caller.org()?;
        let audit_ctx = caller.audit_context()?;
        let obj = group_object(group_id)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;

        for (index, &uid) in roster.iter().enumerate() {
            if !is_eligible_member(&mut *tx, caller.org_id, uid).await? {
                return Err(ContactsError::field(
                    &format!("/memberIds/{index}"),
                    "invalid",
                    "Every member must be an active or invited non-guest member of this organization.",
                ));
            }
        }

        sqlx::query(
            "INSERT INTO user_groups (id, org_id, handle, name, description, icon, color) \
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(group_id)
        .bind(caller.org_id)
        .bind(&input.handle)
        .bind(&name)
        .bind(&description)
        .bind(appearance.icon())
        .bind(appearance.color())
        .execute(&mut *tx)
        .await
        .map_err(map_group_db_error)?;

        let mut tuples = Vec::with_capacity(roster.len());
        for &user_id in &roster {
            sqlx::query(
                "INSERT INTO user_group_members (id, org_id, group_id, user_id) \
                 VALUES ($1, $2, $3, $4)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(group_id)
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
            tuples.push(group_member_tuple(&obj, user_id)?);
        }

        if !tuples.is_empty() {
            PgTupleWriter::write(&mut tx, org, &audit_ctx, &tuples).await?;
        }

        caller
            .audit(
                &mut tx,
                "user_group.created",
                "user_group",
                group_id,
                json!({
                    "handle": input.handle,
                    "memberCount": roster.len(),
                }),
            )
            .await?;

        let group = fetch_group(&mut tx, caller.org_id, group_id)
            .await?
            .ok_or(ContactsError::NotFound)?;
        tx.commit().await?;
        Ok(group)
    }

    /// Updates a user group's handle, name, or description.
    pub async fn update(
        &self,
        caller: &Caller,
        group_id: Uuid,
        input: UpdateUserGroup,
    ) -> Result<UserGroup, ContactsError> {
        caller.require_not_guest()?;
        caller.require_org_admin()?;

        let mut errors = Vec::new();
        let parsed_handle = validate_patch_handle(input.handle, &mut errors);
        let parsed_name = validate_patch_name(input.name, &mut errors);
        let parsed_description = validate_patch_description(input.description, &mut errors);
        input.appearance.validate(&mut errors);
        if !errors.is_empty() {
            return Err(ContactsError::Invalid(errors));
        }

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;

        let existing = sqlx::query_as::<_, ExistingGroup>(
            "SELECT handle, name, description, icon, color \
             FROM user_groups WHERE id = $1 AND org_id = $2 FOR UPDATE",
        )
        .bind(group_id)
        .bind(caller.org_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(ContactsError::NotFound)?;

        let (old_handle, old_name, old_description, old_icon, old_color) = existing;
        let old_appearance = Appearance::stored(old_icon, old_color);
        let new_appearance = old_appearance.patched(&input.appearance);
        let new_handle = parsed_handle.unwrap_or_else(|| old_handle.clone());
        let new_name = parsed_name.unwrap_or_else(|| old_name.clone());
        let new_description = parsed_description.unwrap_or_else(|| old_description.clone());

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
        changed_fields.extend(old_appearance.changed_fields(&new_appearance));

        if !changed_fields.is_empty() {
            sqlx::query(
                "UPDATE user_groups \
                 SET handle = $1, name = $2, description = $3, icon = $4, color = $5, \
                     updated_at = now() \
                 WHERE id = $6 AND org_id = $7",
            )
            .bind(&new_handle)
            .bind(&new_name)
            .bind(&new_description)
            .bind(new_appearance.icon())
            .bind(new_appearance.color())
            .bind(group_id)
            .bind(caller.org_id)
            .execute(&mut *tx)
            .await
            .map_err(map_group_db_error)?;

            caller
                .audit(
                    &mut tx,
                    "user_group.updated",
                    "user_group",
                    group_id,
                    json!({ "fields": changed_fields }),
                )
                .await?;
        }

        let group = fetch_group(&mut tx, caller.org_id, group_id)
            .await?
            .ok_or(ContactsError::NotFound)?;
        tx.commit().await?;
        Ok(group)
    }

    /// Deletes a user group, its roster, and its permission tuples.
    pub async fn delete(&self, caller: &Caller, group_id: Uuid) -> Result<(), ContactsError> {
        caller.require_not_guest()?;
        caller.require_org_admin()?;

        let org = caller.org()?;
        let audit_ctx = caller.audit_context()?;
        let obj = group_object(group_id)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;
        lock_group(&mut tx, caller.org_id, group_id).await?;

        let member_ids: Vec<Uuid> = sqlx::query_scalar(
            "SELECT user_id FROM user_group_members WHERE org_id = $1 AND group_id = $2 ORDER BY user_id",
        )
        .bind(caller.org_id)
        .bind(group_id)
        .fetch_all(&mut *tx)
        .await?;

        let mut tuples = Vec::with_capacity(member_ids.len());
        for user_id in member_ids {
            tuples.push(group_member_tuple(&obj, user_id)?);
        }
        if !tuples.is_empty() {
            PgTupleWriter::delete(&mut tx, org, &audit_ctx, &tuples).await?;
        }

        sqlx::query("DELETE FROM user_groups WHERE id = $1 AND org_id = $2")
            .bind(group_id)
            .bind(caller.org_id)
            .execute(&mut *tx)
            .await?;

        caller
            .audit(
                &mut tx,
                "user_group.deleted",
                "user_group",
                group_id,
                json!({}),
            )
            .await?;

        tx.commit().await?;
        if !tuples.is_empty() {
            self.wake_outbox();
        }
        Ok(())
    }

    /// Resolves a user group to its active non-guest members, ordered by `user_id` ascending.
    pub async fn list_members(
        &self,
        caller: &Caller,
        group_id: Uuid,
        page: PageRequest,
    ) -> Result<Page<DirectoryEntry>, ContactsError> {
        caller.require_not_guest()?;
        if !group_exists(&self.pool, caller.org_id, group_id).await? {
            return Err(ContactsError::NotFound);
        }

        let rows = sqlx::query_as::<_, DirectoryRow>(
            "SELECT om.user_id, u.display_name, e.email, om.role, om.manager_id, \
                    COALESCE( \
                        ARRAY( \
                            SELECT tm.team_id \
                            FROM team_members tm \
                            WHERE tm.org_id = om.org_id AND tm.user_id = om.user_id \
                            ORDER BY tm.team_id ASC \
                        ), \
                        ARRAY[]::uuid[] \
                    ) AS team_ids, \
                    om.department_id, om.job_title, om.time_zone, \
                    om.work_days, om.work_start_min, om.work_end_min \
             FROM user_group_members gm \
             JOIN org_members om ON om.org_id = gm.org_id AND om.user_id = gm.user_id \
             JOIN users u ON u.id = om.user_id \
             JOIN user_emails e ON e.user_id = u.id AND e.is_primary \
             WHERE gm.org_id = $1 \
               AND gm.group_id = $2 \
               AND u.status = 'active' \
               AND om.deactivated_at IS NULL \
               AND om.role <> 'guest' \
               AND ($3::uuid IS NULL OR om.user_id > $3) \
             ORDER BY om.user_id ASC \
             LIMIT $4",
        )
        .bind(caller.org_id)
        .bind(group_id)
        .bind(page.after)
        .bind(page.fetch_limit())
        .fetch_all(&self.pool)
        .await?;

        let entries = rows
            .into_iter()
            .map(entry_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Page::from_rows(page, entries, |e| e.id))
    }

    /// Resolves the groups a chat send mentions (W2-12) in one query. The query reads every
    /// member row of each named group (at most 10 groups), so its cost follows the group sizes.
    /// It returns one entry per group the caller can see, in request order: the active non-guest
    /// members who are in `conversation_member_ids` (ascending), and how many active non-guest
    /// members are outside it, excluding the caller. Deactivated, not-active and guest members
    /// count in neither. A deleted or other-organization group has no entry; a guest caller gets
    /// `PermissionDenied`.
    pub async fn resolve_mention_groups(
        &self,
        caller: &Caller,
        group_ids: &[Uuid],
        conversation_member_ids: &[Uuid],
    ) -> Result<Vec<MentionGroupMembers>, ContactsError> {
        caller.require_not_guest()?;
        if group_ids.is_empty() {
            return Ok(Vec::new());
        }

        let visible: Vec<Uuid> =
            sqlx::query_scalar("SELECT id FROM user_groups WHERE org_id = $1 AND id = ANY($2)")
                .bind(caller.org_id)
                .bind(group_ids.to_vec())
                .fetch_all(&self.pool)
                .await?;
        if visible.is_empty() {
            return Ok(Vec::new());
        }

        let rows: Vec<(Uuid, Vec<Uuid>, i64)> = sqlx::query_as(
            "SELECT gm.group_id, \
                    COALESCE(array_agg(gm.user_id ORDER BY gm.user_id) \
                             FILTER (WHERE gm.user_id = ANY($3)), '{}'), \
                    COUNT(*) FILTER (WHERE NOT (gm.user_id = ANY($3)))::bigint \
             FROM user_group_members gm \
             JOIN org_members om ON om.org_id = gm.org_id AND om.user_id = gm.user_id \
             JOIN users u ON u.id = om.user_id \
             WHERE gm.org_id = $1 \
               AND gm.group_id = ANY($2) \
               AND u.status = 'active' \
               AND om.deactivated_at IS NULL \
               AND om.role <> 'guest' \
               AND gm.user_id <> $4 \
             GROUP BY gm.group_id",
        )
        .bind(caller.org_id)
        .bind(visible.clone())
        .bind(conversation_member_ids.to_vec())
        .bind(caller.user_id)
        .fetch_all(&self.pool)
        .await?;

        let mut out = Vec::with_capacity(visible.len());
        for group_id in group_ids {
            if !visible.contains(group_id) {
                continue;
            }
            let (member_ids, outside_count) = rows
                .iter()
                .find(|(id, _, _)| id == group_id)
                .map(|(_, members, outside)| (members.clone(), *outside))
                .unwrap_or_default();
            out.push(MentionGroupMembers {
                group_id: *group_id,
                member_ids,
                outside_count,
            });
        }
        Ok(out)
    }

    /// Adds an eligible member to a user group and writes their `group:{id}#member` tuple.
    pub async fn add_member(
        &self,
        caller: &Caller,
        group_id: Uuid,
        raw_user_id: &str,
    ) -> Result<DirectoryEntry, ContactsError> {
        caller.require_not_guest()?;
        caller.require_org_admin()?;
        if !group_exists(&self.pool, caller.org_id, group_id).await? {
            return Err(ContactsError::NotFound);
        }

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
        let obj = group_object(group_id)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;
        lock_group(&mut tx, caller.org_id, group_id).await?;

        if !is_eligible_member(&mut *tx, caller.org_id, user_id).await? {
            return Err(ContactsError::field(
                "/userId",
                "invalid",
                "User must be an active or invited non-guest member of this organization.",
            ));
        }

        let inserted = sqlx::query(
            "INSERT INTO user_group_members (id, org_id, group_id, user_id) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT ON CONSTRAINT uq_user_group_members_group_id_user_id DO NOTHING",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(group_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;

        if inserted.rows_affected() == 0 {
            return Err(ContactsError::Conflict(
                "This person is already a member of the user group.",
            ));
        }

        PgTupleWriter::write(
            &mut tx,
            org,
            &audit_ctx,
            &[group_member_tuple(&obj, user_id)?],
        )
        .await?;

        caller
            .audit(
                &mut tx,
                "user_group.member_added",
                "user_group",
                group_id,
                json!({ "userId": user_id.to_string() }),
            )
            .await?;

        let entry = fetch_eligible_entry(&mut tx, caller.org_id, user_id)
            .await?
            .ok_or(ContactsError::NotFound)?;
        tx.commit().await?;
        Ok(entry)
    }

    /// Removes a member from a user group and revokes their `group:{id}#member` tuple.
    pub async fn remove_member(
        &self,
        caller: &Caller,
        group_id: Uuid,
        user_id: Uuid,
    ) -> Result<(), ContactsError> {
        caller.require_not_guest()?;
        caller.require_org_admin()?;

        let org = caller.org()?;
        let audit_ctx = caller.audit_context()?;
        let obj = group_object(group_id)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;
        lock_group(&mut tx, caller.org_id, group_id).await?;

        let deleted = sqlx::query(
            "DELETE FROM user_group_members \
             WHERE org_id = $1 AND group_id = $2 AND user_id = $3",
        )
        .bind(caller.org_id)
        .bind(group_id)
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
            &[group_member_tuple(&obj, user_id)?],
        )
        .await?;

        caller
            .audit(
                &mut tx,
                "user_group.member_removed",
                "user_group",
                group_id,
                json!({ "userId": user_id.to_string() }),
            )
            .await?;

        tx.commit().await?;
        self.wake_outbox();
        Ok(())
    }
}

async fn group_exists(pool: &PgPool, org_id: Uuid, group_id: Uuid) -> Result<bool, ContactsError> {
    let found: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM user_groups WHERE id = $1 AND org_id = $2")
            .bind(group_id)
            .bind(org_id)
            .fetch_optional(pool)
            .await?;
    Ok(found.is_some())
}

async fn lock_group(
    conn: &mut PgConnection,
    org_id: Uuid,
    group_id: Uuid,
) -> Result<(), ContactsError> {
    let found: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM user_groups WHERE id = $1 AND org_id = $2 FOR UPDATE")
            .bind(group_id)
            .bind(org_id)
            .fetch_optional(&mut *conn)
            .await?;
    if found.is_none() {
        return Err(ContactsError::NotFound);
    }
    Ok(())
}

async fn fetch_group(
    conn: &mut PgConnection,
    org_id: Uuid,
    group_id: Uuid,
) -> Result<Option<UserGroup>, ContactsError> {
    let row = sqlx::query_as::<_, UserGroupRow>(concat!(
        select_group_columns!(),
        "WHERE g.org_id = $1 AND g.id = $2"
    ))
    .bind(org_id)
    .bind(group_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(UserGroup::from))
}

fn dedupe_ids(ids: &[Uuid]) -> Vec<Uuid> {
    let mut seen = HashSet::with_capacity(ids.len());
    let mut out = Vec::with_capacity(ids.len());
    for &id in ids {
        if seen.insert(id) {
            out.push(id);
        }
    }
    out
}

fn group_object(group_id: Uuid) -> Result<ObjectRef, ContactsError> {
    Ok(ObjectRef::new(ObjectType::new("group")?, group_id)?)
}

fn group_member_tuple(object: &ObjectRef, user_id: Uuid) -> Result<Tuple, ContactsError> {
    Ok(Tuple {
        object: object.clone(),
        relation: Relation::new("member")?,
        subject: TupleSubject::Subject(Subject::new(SubjectType::User, user_id)?),
    })
}

fn map_group_db_error(err: sqlx::Error) -> ContactsError {
    match &err {
        sqlx::Error::Database(db_err) if db_err.constraint() == Some(UQ_USER_GROUP_HANDLE) => {
            ContactsError::Conflict("A user group with that handle already exists.")
        }
        _ => ContactsError::Database(err),
    }
}
