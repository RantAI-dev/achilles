//! The department tree per organization (W2-7).

use serde_json::json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::appearance::{Appearance, AppearancePatch};
use crate::caller::Caller;
use crate::error::ContactsError;
use crate::members::is_eligible as is_eligible_member;
use crate::page::{Page, PageRequest};
use crate::teams::validate::{field_error, validate_name};

/// Maximum depth of a department tree (a root has depth 1).
pub const MAX_DEPARTMENT_DEPTH: i32 = 10;

/// Maximum number of departments allowed in a single organization.
pub const MAX_DEPARTMENTS_PER_ORG: i64 = 1_000;

const UQ_DEPARTMENT_SIBLING_NAME: &str = "uq_departments_org_id_parent_id_name";

macro_rules! select_department_columns {
    () => {
        "SELECT d.id, d.name, d.parent_id, \
                CASE \
                    WHEN d.head_id IS NOT NULL \
                         AND head_om.deactivated_at IS NULL \
                         AND head_u.status IN ('active', 'invited') \
                    THEN d.head_id \
                    ELSE NULL \
                END AS head_id, \
                (SELECT COUNT(*)::bigint \
                 FROM org_members om \
                 JOIN users u ON u.id = om.user_id \
                 WHERE om.org_id = d.org_id \
                   AND om.department_id = d.id \
                   AND om.deactivated_at IS NULL \
                   AND u.status IN ('active', 'invited') \
                   AND om.role <> 'guest') AS member_count, \
                d.icon, d.color, \
                to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
         FROM departments d \
         LEFT JOIN org_members head_om ON head_om.org_id = d.org_id AND head_om.user_id = d.head_id \
         LEFT JOIN users head_u ON head_u.id = head_om.user_id "
    };
}

/// One node of an organization's department tree.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Department {
    pub id: Uuid,
    pub name: String,
    pub parent_id: Option<Uuid>,
    pub head_id: Option<Uuid>,
    pub member_count: i64,
    pub appearance: Appearance,
    pub created_at: String,
    pub updated_at: String,
}

/// Input to create a department.
#[derive(Clone, Debug)]
pub struct CreateDepartment {
    pub name: String,
    pub parent_id: Option<String>,
    pub head_id: Option<String>,
}

/// Input to update a department. `None` leaves the field unchanged; `Some(None)` makes the
/// department a root (`parent_id`) or clears its head (`head_id`); `name: Some(None)` is rejected.
#[derive(Clone, Debug, Default)]
pub struct UpdateDepartment {
    pub name: Option<Option<String>>,
    pub parent_id: Option<Option<String>>,
    pub head_id: Option<Option<String>>,
    pub appearance: AppearancePatch,
}

/// Department tree operations scoped to the caller's organization.
#[derive(Clone, Debug)]
pub struct DepartmentService {
    pool: PgPool,
}

enum Patch<T> {
    Keep,
    Set(T),
}

/// The locked department row: name, parent, head, icon, colour.
type ExistingDepartment = (
    String,
    Option<Uuid>,
    Option<Uuid>,
    Option<String>,
    Option<String>,
);

type DepartmentRow = (
    Uuid,
    String,
    Option<Uuid>,
    Option<Uuid>,
    i64,
    Option<String>,
    Option<String>,
    String,
    String,
);

impl From<DepartmentRow> for Department {
    fn from(
        (id, name, parent_id, head_id, member_count, icon, color, created_at, updated_at): DepartmentRow,
    ) -> Self {
        Self {
            id,
            name,
            parent_id,
            head_id,
            member_count,
            appearance: Appearance::stored(icon, color),
            created_at,
            updated_at,
        }
    }
}

impl DepartmentService {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Lists departments of the caller's organization in ascending id order.
    pub async fn list(
        &self,
        caller: &Caller,
        page: PageRequest,
    ) -> Result<Page<Department>, ContactsError> {
        caller.require_not_guest()?;

        let rows = sqlx::query_as::<_, DepartmentRow>(concat!(
            select_department_columns!(),
            "WHERE d.org_id = $1 AND ($2::uuid IS NULL OR d.id > $2) \
             ORDER BY d.id ASC LIMIT $3"
        ))
        .bind(caller.org_id)
        .bind(page.after)
        .bind(page.fetch_limit())
        .fetch_all(&self.pool)
        .await?;

        Ok(Page::from_rows(
            page,
            rows.into_iter().map(Department::from).collect(),
            |d| d.id,
        ))
    }

    /// Creates a department in the caller's organization.
    pub async fn create(
        &self,
        caller: &Caller,
        input: CreateDepartment,
    ) -> Result<Department, ContactsError> {
        self.create_with_id(caller, Uuid::now_v7(), input).await
    }

    /// [`Self::create`] with the icon and colour picked in the create form.
    pub async fn create_with_appearance(
        &self,
        caller: &Caller,
        input: CreateDepartment,
        appearance: &AppearancePatch,
    ) -> Result<Department, ContactsError> {
        self.create_inner(caller, Uuid::now_v7(), input, appearance)
            .await
    }

    /// Creates a department with a caller-supplied `department_id`.
    ///
    /// `seed-dev` only; HTTP handlers never call this.
    pub async fn create_with_id(
        &self,
        caller: &Caller,
        department_id: Uuid,
        input: CreateDepartment,
    ) -> Result<Department, ContactsError> {
        self.create_inner(caller, department_id, input, &AppearancePatch::default())
            .await
    }

    async fn create_inner(
        &self,
        caller: &Caller,
        department_id: Uuid,
        input: CreateDepartment,
        appearance: &AppearancePatch,
    ) -> Result<Department, ContactsError> {
        caller.require_not_guest()?;
        caller.require_org_admin()?;

        let mut errors = Vec::new();
        let name = match validate_name(&input.name) {
            Ok(trimmed) => trimmed,
            Err(err) => {
                errors.push(err);
                String::new()
            }
        };
        let parent_id = parse_optional_uuid(input.parent_id, "/parentId", &mut errors);
        let head_id = parse_optional_uuid(input.head_id, "/headId", &mut errors);
        appearance.validate(&mut errors);
        let appearance = Appearance::default().patched(appearance);

        if let Some(hid) = head_id
            && !is_eligible_member(&self.pool, caller.org_id, hid).await?
        {
            errors.push(field_error(
                "/headId",
                "invalid",
                "Department head must be an active or invited non-guest member of this organization.",
            ));
        }

        if !errors.is_empty() {
            return Err(ContactsError::Invalid(errors));
        }

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        acquire_department_lock(&mut tx, caller.org_id).await?;
        caller.recheck(&mut tx).await?;

        if let Some(hid) = head_id
            && !is_eligible_member(&mut *tx, caller.org_id, hid).await?
        {
            return Err(ContactsError::field(
                "/headId",
                "invalid",
                "Department head must be an active or invited non-guest member of this organization.",
            ));
        }

        if let Some(pid) = parent_id {
            let ancestors = fetch_ancestors(&mut tx, caller.org_id, pid).await?;
            validate_parent_placement(None, Some(&ancestors), 1)?;
        }

        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*)::bigint FROM departments WHERE org_id = $1")
                .bind(caller.org_id)
                .fetch_one(&mut *tx)
                .await?;
        if count >= MAX_DEPARTMENTS_PER_ORG {
            return Err(ContactsError::Conflict(
                "An organization can have at most 1,000 departments.",
            ));
        }

        sqlx::query(
            "INSERT INTO departments (id, org_id, parent_id, name, head_id, icon, color) \
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(department_id)
        .bind(caller.org_id)
        .bind(parent_id)
        .bind(&name)
        .bind(head_id)
        .bind(appearance.icon())
        .bind(appearance.color())
        .execute(&mut *tx)
        .await
        .map_err(map_department_db_error)?;

        caller
            .audit(
                &mut tx,
                "department.created",
                "department",
                department_id,
                json!({
                    "parentId": parent_id.map(|id| id.to_string()),
                    "headId": head_id.map(|id| id.to_string()),
                }),
            )
            .await?;

        let dept = fetch_department(&mut tx, caller.org_id, department_id)
            .await?
            .ok_or(ContactsError::NotFound)?;
        tx.commit().await?;
        Ok(dept)
    }

    /// Renames, moves, or updates the head of a department.
    pub async fn update(
        &self,
        caller: &Caller,
        department_id: Uuid,
        input: UpdateDepartment,
    ) -> Result<Department, ContactsError> {
        caller.require_not_guest()?;
        caller.require_org_admin()?;

        let mut errors = Vec::new();
        let name_patch = match input.name {
            None => Patch::Keep,
            Some(None) => {
                errors.push(field_error("/name", "invalid", "Name cannot be null."));
                Patch::Keep
            }
            Some(Some(raw)) => match validate_name(&raw) {
                Ok(trimmed) => Patch::Set(trimmed),
                Err(err) => {
                    errors.push(err);
                    Patch::Keep
                }
            },
        };
        let parent_patch = parse_patch_uuid(input.parent_id, "/parentId", &mut errors);
        let head_patch = parse_patch_uuid(input.head_id, "/headId", &mut errors);
        input.appearance.validate(&mut errors);

        if let Patch::Set(Some(hid)) = head_patch
            && !is_eligible_member(&self.pool, caller.org_id, hid).await?
        {
            errors.push(field_error(
                "/headId",
                "invalid",
                "Department head must be an active or invited non-guest member of this organization.",
            ));
        }

        if !errors.is_empty() {
            return Err(ContactsError::Invalid(errors));
        }

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        acquire_department_lock(&mut tx, caller.org_id).await?;
        caller.recheck(&mut tx).await?;

        let existing = sqlx::query_as::<_, ExistingDepartment>(
            "SELECT name, parent_id, head_id, icon, color \
             FROM departments WHERE id = $1 AND org_id = $2 FOR UPDATE",
        )
        .bind(department_id)
        .bind(caller.org_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(ContactsError::NotFound)?;

        let (old_name, old_parent_id, old_head_id, old_icon, old_color) = existing;
        let old_appearance = Appearance::stored(old_icon, old_color);
        let new_appearance = old_appearance.patched(&input.appearance);
        let new_name = match name_patch {
            Patch::Keep => old_name.clone(),
            Patch::Set(v) => v,
        };
        let new_parent_id = match parent_patch {
            Patch::Keep => old_parent_id,
            Patch::Set(v) => v,
        };
        let new_head_id = match head_patch {
            Patch::Keep => old_head_id,
            Patch::Set(Some(hid)) => {
                if !is_eligible_member(&mut *tx, caller.org_id, hid).await? {
                    return Err(ContactsError::field(
                        "/headId",
                        "invalid",
                        "Department head must be an active or invited non-guest member of this organization.",
                    ));
                }
                Some(hid)
            }
            Patch::Set(None) => None,
        };

        let mut changed_fields = Vec::new();
        if new_name != old_name {
            changed_fields.push("name");
        }
        if new_parent_id != old_parent_id {
            changed_fields.push("parentId");
        }
        if new_head_id != old_head_id {
            changed_fields.push("headId");
        }
        changed_fields.extend(old_appearance.changed_fields(&new_appearance));

        if !changed_fields.is_empty() {
            if new_parent_id != old_parent_id
                && let Some(pid) = new_parent_id
            {
                if pid == department_id {
                    return Err(ContactsError::field(
                        "/parentId",
                        "invalid",
                        "A department cannot be its own parent.",
                    ));
                }
                let ancestors = fetch_ancestors(&mut tx, caller.org_id, pid).await?;
                let subtree_height =
                    fetch_subtree_height(&mut tx, caller.org_id, department_id).await?;
                validate_parent_placement(Some(department_id), Some(&ancestors), subtree_height)?;
            }

            sqlx::query(
                "UPDATE departments \
                 SET name = $1, parent_id = $2, head_id = $3, icon = $4, color = $5, \
                     updated_at = now() \
                 WHERE id = $6 AND org_id = $7",
            )
            .bind(&new_name)
            .bind(new_parent_id)
            .bind(new_head_id)
            .bind(new_appearance.icon())
            .bind(new_appearance.color())
            .bind(department_id)
            .bind(caller.org_id)
            .execute(&mut *tx)
            .await
            .map_err(map_department_db_error)?;

            caller
                .audit(
                    &mut tx,
                    "department.updated",
                    "department",
                    department_id,
                    json!({ "fields": changed_fields }),
                )
                .await?;
        }

        let dept = fetch_department(&mut tx, caller.org_id, department_id)
            .await?
            .ok_or(ContactsError::NotFound)?;
        tx.commit().await?;
        Ok(dept)
    }

    /// Deletes a department that has no child departments and no eligible members, clearing
    /// `department_id` on any deactivated members in the same transaction.
    pub async fn delete(&self, caller: &Caller, department_id: Uuid) -> Result<(), ContactsError> {
        caller.require_not_guest()?;
        caller.require_org_admin()?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        acquire_department_lock(&mut tx, caller.org_id).await?;
        caller.recheck(&mut tx).await?;

        let exists: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM departments WHERE id = $1 AND org_id = $2 FOR UPDATE",
        )
        .bind(department_id)
        .bind(caller.org_id)
        .fetch_optional(&mut *tx)
        .await?;
        if exists.is_none() {
            return Err(ContactsError::NotFound);
        }

        let has_children: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM departments WHERE org_id = $1 AND parent_id = $2)",
        )
        .bind(caller.org_id)
        .bind(department_id)
        .fetch_one(&mut *tx)
        .await?;
        if has_children {
            return Err(ContactsError::Conflict(
                "Delete or move child departments before deleting this one.",
            ));
        }

        let has_eligible_member: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 \
                 FROM org_members om \
                 JOIN users u ON u.id = om.user_id \
                 WHERE om.org_id = $1 \
                   AND om.department_id = $2 \
                   AND om.deactivated_at IS NULL \
                   AND u.status IN ('active', 'invited') \
                   AND om.role <> 'guest' \
             )",
        )
        .bind(caller.org_id)
        .bind(department_id)
        .fetch_one(&mut *tx)
        .await?;
        if has_eligible_member {
            return Err(ContactsError::Conflict(
                "Reassign members before deleting this department.",
            ));
        }

        sqlx::query(
            "UPDATE org_members SET department_id = NULL, updated_at = now() \
             WHERE org_id = $1 AND department_id = $2",
        )
        .bind(caller.org_id)
        .bind(department_id)
        .execute(&mut *tx)
        .await?;

        sqlx::query("DELETE FROM departments WHERE id = $1 AND org_id = $2")
            .bind(department_id)
            .bind(caller.org_id)
            .execute(&mut *tx)
            .await?;

        caller
            .audit(
                &mut tx,
                "department.deleted",
                "department",
                department_id,
                json!({}),
            )
            .await?;

        tx.commit().await?;
        Ok(())
    }
}

/// Validates placing a node (or subtree of height `subtree_height`) under a parent whose ancestor
/// chain from the parent up to the root is `parent_ancestors`.
fn validate_parent_placement(
    moving_id: Option<Uuid>,
    parent_ancestors: Option<&[Uuid]>,
    subtree_height: i32,
) -> Result<(), ContactsError> {
    let Some(ancestors) = parent_ancestors else {
        return Ok(());
    };
    if ancestors.is_empty() {
        return Err(ContactsError::field(
            "/parentId",
            "invalid",
            "Parent department must belong to this organization.",
        ));
    }
    if let Some(id) = moving_id
        && ancestors.contains(&id)
    {
        return Err(ContactsError::field(
            "/parentId",
            "invalid",
            "Moving a department under its own descendant would form a cycle.",
        ));
    }
    let parent_depth = i32::try_from(ancestors.len()).unwrap_or(i32::MAX);
    if parent_depth.saturating_add(subtree_height) > MAX_DEPARTMENT_DEPTH {
        return Err(ContactsError::field(
            "/parentId",
            "invalid",
            "The department tree can be at most 10 levels deep.",
        ));
    }
    Ok(())
}

async fn acquire_department_lock(
    conn: &mut PgConnection,
    org_id: Uuid,
) -> Result<(), ContactsError> {
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('org_departments:' || $1::text, 0))",
    )
    .bind(org_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

async fn fetch_ancestors(
    conn: &mut PgConnection,
    org_id: Uuid,
    start_id: Uuid,
) -> Result<Vec<Uuid>, ContactsError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "WITH RECURSIVE ancestors(id, parent_id, depth) AS ( \
             SELECT id, parent_id, 1 \
             FROM departments \
             WHERE org_id = $1 AND id = $2 \
             UNION ALL \
             SELECT d.id, d.parent_id, a.depth + 1 \
             FROM departments d \
             JOIN ancestors a ON d.org_id = $1 AND d.id = a.parent_id \
             WHERE a.depth < 20 \
         ) \
         SELECT id FROM ancestors ORDER BY depth ASC",
    )
    .bind(org_id)
    .bind(start_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(ids)
}

async fn fetch_subtree_height(
    conn: &mut PgConnection,
    org_id: Uuid,
    root_id: Uuid,
) -> Result<i32, ContactsError> {
    let height: Option<i32> = sqlx::query_scalar(
        "WITH RECURSIVE subtree(id, height) AS ( \
             SELECT id, 1 \
             FROM departments \
             WHERE org_id = $1 AND id = $2 \
             UNION ALL \
             SELECT d.id, s.height + 1 \
             FROM departments d \
             JOIN subtree s ON d.org_id = $1 AND d.parent_id = s.id \
             WHERE s.height < 20 \
         ) \
         SELECT MAX(height)::int FROM subtree",
    )
    .bind(org_id)
    .bind(root_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(height.unwrap_or(1))
}

async fn fetch_department(
    conn: &mut PgConnection,
    org_id: Uuid,
    department_id: Uuid,
) -> Result<Option<Department>, ContactsError> {
    let row = sqlx::query_as::<_, DepartmentRow>(concat!(
        select_department_columns!(),
        "WHERE d.org_id = $1 AND d.id = $2"
    ))
    .bind(org_id)
    .bind(department_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(Department::from))
}

fn parse_optional_uuid(
    raw: Option<String>,
    field: &str,
    errors: &mut Vec<achilles_core::error::FieldError>,
) -> Option<Uuid> {
    let raw = raw?;
    match Uuid::parse_str(&raw) {
        Ok(id) => Some(id),
        Err(_) => {
            errors.push(field_error(field, "invalid", "Use a valid UUID."));
            None
        }
    }
}

fn parse_patch_uuid(
    raw: Option<Option<String>>,
    field: &str,
    errors: &mut Vec<achilles_core::error::FieldError>,
) -> Patch<Option<Uuid>> {
    match raw {
        None => Patch::Keep,
        Some(None) => Patch::Set(None),
        Some(Some(value)) => match Uuid::parse_str(&value) {
            Ok(id) => Patch::Set(Some(id)),
            Err(_) => {
                errors.push(field_error(field, "invalid", "Use a valid UUID or null."));
                Patch::Keep
            }
        },
    }
}

fn map_department_db_error(err: sqlx::Error) -> ContactsError {
    match &err {
        sqlx::Error::Database(db_err)
            if db_err.constraint() == Some(UQ_DEPARTMENT_SIBLING_NAME) =>
        {
            ContactsError::Conflict("A department with that name already exists under this parent.")
        }
        _ => ContactsError::Database(err),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn placement_rejects_missing_parent_cycles_and_depth_over_10() {
        let a = Uuid::from_u128(1);
        let b = Uuid::from_u128(2);
        let c = Uuid::from_u128(3);

        // Missing parent (empty ancestors)
        let missing = validate_parent_placement(None, Some(&[]), 1).unwrap_err();
        assert!(matches!(missing, ContactsError::Invalid(e) if e[0].field == "/parentId"));

        // Moving `a` under `c` when `c`'s ancestors are [c, b, a] forms a cycle.
        let cycle = validate_parent_placement(Some(a), Some(&[c, b, a]), 1).unwrap_err();
        assert!(matches!(cycle, ContactsError::Invalid(e) if e[0].field == "/parentId"));

        // Depth 10 is allowed on create (parent depth 9 + height 1 = 10) and rejected at 11.
        let chain9: Vec<Uuid> = (10..19).map(Uuid::from_u128).collect();
        assert!(validate_parent_placement(None, Some(&chain9), 1).is_ok());

        let chain10: Vec<Uuid> = (10..20).map(Uuid::from_u128).collect();
        let too_deep_create = validate_parent_placement(None, Some(&chain10), 1).unwrap_err();
        assert!(matches!(too_deep_create, ContactsError::Invalid(e) if e[0].field == "/parentId"));

        // Moving a 2-level subtree fits under level 8 (8 + 2 = 10) and fails under level 9 (9 + 2 = 11).
        let chain8: Vec<Uuid> = (10..18).map(Uuid::from_u128).collect();
        assert!(validate_parent_placement(Some(a), Some(&chain8), 2).is_ok());
        let too_deep_move = validate_parent_placement(Some(a), Some(&chain9), 2).unwrap_err();
        assert!(matches!(too_deep_move, ContactsError::Invalid(e) if e[0].field == "/parentId"));
    }
}
