//! Strict PATCH operations for products and projects.
use super::{
    WorkProduct, WorkProject, parse_member_ids, parse_owner, product_after_write,
    project_after_write, replace_members, validate_team_for_owner,
};
use crate::delivery::validate_text;
use crate::{Caller, Result, access, begin, conflict, db, denied, invalid, missing, parse_id};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

fn present<'de, D, T>(deserializer: D) -> std::result::Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

fn required_change<T>(value: Option<Option<T>>, field: &str) -> Result<Option<T>> {
    match value {
        None => Ok(None),
        Some(Some(value)) => Ok(Some(value)),
        Some(None) => Err(invalid(field)),
    }
}

#[derive(Debug, Default, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProductChanges {
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = String, required = false)]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = String, required = false)]
    pub vision: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = String, required = false)]
    pub audience: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = String, required = false)]
    pub visibility: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = String, required = false)]
    pub owner_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = Vec<String>, required = false)]
    pub member_ids: Option<Option<Vec<String>>>,
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = bool, required = false)]
    pub is_archived: Option<Option<bool>>,
}

impl ProductChanges {
    fn is_empty(&self) -> bool {
        self.name.is_none()
            && self.vision.is_none()
            && self.audience.is_none()
            && self.visibility.is_none()
            && self.owner_id.is_none()
            && self.member_ids.is_none()
            && self.is_archived.is_none()
    }
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchProduct {
    pub expected_version: i64,
    pub changes: ProductChanges,
}

#[derive(Debug, Default, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectChanges {
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = String, required = false)]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = String, required = false)]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = String, required = false)]
    pub color: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = String, required = false)]
    pub visibility: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = String, required = false)]
    pub lead_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = String, required = false)]
    pub owner_team_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = Vec<String>, required = false)]
    pub member_ids: Option<Option<Vec<String>>>,
}

impl ProjectChanges {
    fn is_empty(&self) -> bool {
        self.name.is_none()
            && self.description.is_none()
            && self.color.is_none()
            && self.visibility.is_none()
            && self.lead_id.is_none()
            && self.owner_team_id.is_none()
            && self.member_ids.is_none()
    }
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchProject {
    pub expected_version: i64,
    pub changes: ProjectChanges,
}

/// Validates P01 product archival: zero planned releases (when catalog exists), zero active linked
/// projects, and zero open attributed work. Restore is allowed through the same PATCH.
async fn ensure_product_archivable(
    conn: &mut PgConnection,
    org_id: Uuid,
    product_id: Uuid,
) -> Result<()> {
    let has_releases: bool =
        sqlx::query_scalar("SELECT to_regclass('product_releases') IS NOT NULL")
            .fetch_one(&mut *conn)
            .await
            .map_err(db)?;
    if has_releases {
        let has_planned_release: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM product_releases
             WHERE org_id=$1 AND product_id=$2 AND status='planned')",
        )
        .bind(org_id)
        .bind(product_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db)?;
        if has_planned_release {
            return Err(conflict());
        }
    }
    let has_active_project: bool = sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM project_products pp
            JOIN task_projects p ON p.org_id=pp.org_id AND p.id=pp.project_id
            WHERE pp.org_id=$1 AND pp.product_id=$2 AND p.state='active'
        )",
    )
    .bind(org_id)
    .bind(product_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    if has_active_project {
        return Err(conflict());
    }
    let has_open_work: bool = sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM tasks w
            WHERE w.org_id=$1 AND w.category NOT IN ('done','declined')
              AND (
                EXISTS(SELECT 1 FROM work_products wp
                       WHERE wp.org_id=$1 AND wp.item_id=w.id AND wp.product_id=$2)
                OR EXISTS(
                    SELECT 1 FROM project_products pp
                    JOIN task_projects p ON p.org_id=pp.org_id AND p.id=pp.project_id
                    WHERE pp.org_id=$1 AND pp.product_id=$2
                      AND pp.project_id=w.project_id AND pp.mode='all'
                )
                OR EXISTS(
                    SELECT 1 FROM project_product_items ppi
                    WHERE ppi.org_id=$1 AND ppi.product_id=$2
                      AND ppi.project_id=w.project_id AND ppi.item_id=w.id
                )
              )
        )",
    )
    .bind(org_id)
    .bind(product_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    if has_open_work {
        return Err(conflict());
    }
    let has_features: bool = sqlx::query_scalar(
        "SELECT to_regclass('features') IS NOT NULL AND to_regclass('work_features') IS NOT NULL",
    )
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    if has_features {
        let feature_open: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM tasks w
                JOIN work_features wf ON wf.org_id=w.org_id AND wf.item_id=w.id
                JOIN features f ON f.org_id=wf.org_id AND f.id=wf.feature_id
                WHERE w.org_id=$1 AND f.product_id=$2
                  AND w.category NOT IN ('done','declined')
            )",
        )
        .bind(org_id)
        .bind(product_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db)?;
        if feature_open {
            return Err(conflict());
        }
    }
    Ok(())
}

pub async fn patch_product(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    input: PatchProduct,
) -> Result<WorkProduct> {
    let mut tx = begin(pool, caller, true).await?;
    let sql = format!(
        "SELECT p.is_archived, p.owner_id=$2 OR $3, p.version
         FROM products p
         WHERE p.org_id=$1 AND p.id=$5 AND {}
         FOR UPDATE",
        access::PRODUCT_READ
    );
    let current: Option<(bool, bool, i64)> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
    let (is_archived, is_manager, version) = current.ok_or_else(missing)?;
    if caller.is_guest() || !is_manager {
        return Err(denied());
    }
    if version != input.expected_version {
        return Err(conflict());
    }
    let changes = input.changes;
    if changes.is_empty() {
        return Err(invalid("/changes"));
    }

    let name = match required_change(changes.name, "/changes/name")? {
        Some(raw) => Some(validate_text(&raw, "/changes/name", 1, 120)?),
        None => None,
    };
    let vision = required_change(changes.vision, "/changes/vision")?;
    let audience = required_change(changes.audience, "/changes/audience")?;
    let visibility = match required_change(changes.visibility, "/changes/visibility")? {
        Some(value) if matches!(value.as_str(), "company" | "private") => Some(value),
        Some(_) => return Err(invalid("/changes/visibility")),
        None => None,
    };
    let owner_id = match required_change(changes.owner_id, "/changes/ownerId")? {
        Some(raw) => Some(parse_owner(&mut tx, caller.org_id, &raw, "/changes/ownerId").await?),
        None => None,
    };
    let member_ids = match required_change(changes.member_ids, "/changes/memberIds")? {
        Some(raw) => {
            Some(parse_member_ids(&mut tx, caller.org_id, &raw, "/changes/memberIds").await?)
        }
        None => None,
    };
    let is_archived_change = required_change(changes.is_archived, "/changes/isArchived")?;

    match (is_archived, is_archived_change) {
        (true, Some(false)) => {}
        (true, _) => return Err(conflict()),
        (false, Some(true)) => ensure_product_archivable(&mut tx, caller.org_id, id).await?,
        (false, _) => {}
    }

    let mut changed = Vec::new();
    if name.is_some() {
        changed.push("name");
    }
    if vision.is_some() {
        changed.push("vision");
    }
    if audience.is_some() {
        changed.push("audience");
    }
    if visibility.is_some() {
        changed.push("visibility");
    }
    if owner_id.is_some() {
        changed.push("ownerId");
    }
    if member_ids.is_some() {
        changed.push("memberIds");
    }
    if is_archived_change.is_some() {
        changed.push("isArchived");
    }

    let updated = sqlx::query(
        "UPDATE products
         SET name = COALESCE($4, name),
             vision = COALESCE($5, vision),
             audience = COALESCE($6, audience),
             visibility = COALESCE($7, visibility),
             owner_id = COALESCE($8, owner_id),
             is_archived = COALESCE($9, is_archived),
             version = version + 1,
             updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(id)
    .bind(input.expected_version)
    .bind(name.as_deref())
    .bind(vision.as_deref())
    .bind(audience.as_deref())
    .bind(visibility.as_deref())
    .bind(owner_id)
    .bind(is_archived_change)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }
    if let Some(users) = member_ids {
        replace_members(&mut tx, caller.org_id, id, users, false).await?;
    }
    let result = product_after_write(&mut tx, caller, id).await?;
    caller
        .audit(
            &mut tx,
            "work.product_updated",
            "product",
            id,
            serde_json::json!({ "changed": changed }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn patch_project(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    input: PatchProject,
) -> Result<WorkProject> {
    let mut tx = begin(pool, caller, true).await?;
    access::project(&mut tx, caller, id, true).await?;
    let current: Option<(i64, Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT version, lead_id, owner_team_id
         FROM task_projects WHERE org_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let (version, _current_lead, current_owner_team) = current.ok_or_else(missing)?;
    if version != input.expected_version {
        return Err(conflict());
    }
    let changes = input.changes;
    if changes.is_empty() {
        return Err(invalid("/changes"));
    }

    let name = match required_change(changes.name, "/changes/name")? {
        Some(raw) => Some(validate_text(&raw, "/changes/name", 1, 120)?),
        None => None,
    };
    let description = required_change(changes.description, "/changes/description")?;
    let color = match required_change(changes.color, "/changes/color")? {
        Some(raw) => {
            if raw.trim().is_empty() || raw.chars().count() > 32 {
                return Err(invalid("/changes/color"));
            }
            Some(raw)
        }
        None => None,
    };
    let visibility = match required_change(changes.visibility, "/changes/visibility")? {
        Some(value) if matches!(value.as_str(), "company" | "team" | "private") => Some(value),
        Some(_) => return Err(invalid("/changes/visibility")),
        None => None,
    };
    let lead_id = match required_change(changes.lead_id, "/changes/leadId")? {
        Some(raw) => Some(parse_owner(&mut tx, caller.org_id, &raw, "/changes/leadId").await?),
        None => None,
    };
    let owner_team_change = match changes.owner_team_id {
        None => None,
        Some(None) => Some(None),
        Some(Some(raw)) => Some(Some(parse_id(&raw, "/changes/ownerTeamId")?)),
    };
    if let Some(Some(team_id)) = owner_team_change
        && Some(team_id) != current_owner_team
    {
        validate_team_for_owner(&mut tx, caller, team_id).await?;
    }
    let member_ids = match required_change(changes.member_ids, "/changes/memberIds")? {
        Some(raw) => {
            Some(parse_member_ids(&mut tx, caller.org_id, &raw, "/changes/memberIds").await?)
        }
        None => None,
    };

    let mut changed = Vec::new();
    if name.is_some() {
        changed.push("name");
    }
    if description.is_some() {
        changed.push("description");
    }
    if color.is_some() {
        changed.push("color");
    }
    if visibility.is_some() {
        changed.push("visibility");
    }
    if lead_id.is_some() {
        changed.push("leadId");
    }
    if owner_team_change.is_some() {
        changed.push("ownerTeamId");
    }
    if member_ids.is_some() {
        changed.push("memberIds");
    }

    let update_owner_team = owner_team_change.is_some();
    let new_owner_team = owner_team_change.flatten();
    let updated = sqlx::query(
        "UPDATE task_projects
         SET name = COALESCE($4, name),
             description = COALESCE($5, description),
             color = COALESCE($6, color),
             visibility = COALESCE($7, visibility),
             lead_id = COALESCE($8, lead_id),
             owner_team_id = CASE WHEN $9 THEN $10 ELSE owner_team_id END,
             version = version + 1,
             updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(id)
    .bind(input.expected_version)
    .bind(name.as_deref())
    .bind(description.as_deref())
    .bind(color.as_deref())
    .bind(visibility.as_deref())
    .bind(lead_id)
    .bind(update_owner_team)
    .bind(new_owner_team)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }
    if let Some(users) = member_ids {
        replace_members(&mut tx, caller.org_id, id, users, true).await?;
    }
    let result = project_after_write(&mut tx, caller, id).await?;
    caller
        .audit(
            &mut tx,
            "work.project_updated",
            "project",
            id,
            serde_json::json!({ "changed": changed }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
