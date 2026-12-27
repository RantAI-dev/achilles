//! Products outlive delivery projects. Only explicit links connect the two.
mod edits;
mod links;

pub use edits::{
    PatchProduct, PatchProject, ProductChanges, ProjectChanges, patch_product, patch_project,
};
pub use links::{
    ProjectProductLink, ProjectProductLinkView, ReplaceProjectLinks, list_links, replace_links,
};

use crate::{
    Caller, Page, PageQuery, Result, access, begin, db, denied, invalid, missing, parse_id,
    receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewProject {
    pub key: String,
    pub name: String,
    pub description: String,
    pub color: String,
    pub visibility: String,
    pub lead_id: String,
    pub owner_team_id: Option<String>,
    pub member_ids: Vec<String>,
    pub target_on: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewProduct {
    pub name: String,
    pub vision: String,
    pub audience: String,
    pub visibility: String,
    pub owner_id: String,
    pub member_ids: Vec<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WorkProject {
    pub id: String,
    pub key: String,
    pub name: String,
    pub description: String,
    pub color: String,
    pub visibility: String,
    pub lead_id: String,
    pub owner_team_id: Option<String>,
    pub member_ids: Vec<String>,
    pub state: String,
    pub version: i64,
    pub target_on: Option<String>,
    pub baseline_target_on: Option<String>,
    pub budget_access: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WorkProduct {
    pub id: String,
    pub name: String,
    pub visibility: String,
    pub owner_id: String,
    pub member_ids: Vec<String>,
    pub vision: String,
    pub audience: String,
    pub version: i64,
    pub is_archived: bool,
}

const PROJECT_COLUMNS: &str = "p.id::text,p.name,p.key,p.description,p.color,p.visibility,p.lead_id::text,
  p.owner_team_id::text, p.state,p.version,to_char(p.target_on,'YYYY-MM-DD') AS target_on,
  to_char(p.baseline_target_on,'YYYY-MM-DD') AS baseline_target_on,
  ARRAY(SELECT user_id::text FROM task_project_members m WHERE m.org_id=p.org_id AND m.project_id=p.id ORDER BY user_id) AS member_ids";
const PRODUCT_FIELDS:&str="p.id::text,p.name,p.visibility,p.owner_id::text,p.vision,p.audience,p.version,p.is_archived,
  ARRAY(SELECT user_id::text FROM product_members m WHERE m.org_id=p.org_id AND m.product_id=p.id ORDER BY user_id) AS member_ids";

/// Builds project columns with explicit-only budget access; `guest_param` is the guest bind.
fn project_fields(guest_param: &str) -> String {
    let budget_access = format!(
        "CASE WHEN {guest_param} THEN NULL
           ELSE (SELECT CASE WHEN b.can_manage THEN 'manage' ELSE 'read' END
                 FROM project_budget_access b
                 WHERE b.org_id=$1 AND b.project_id=p.id AND b.user_id=$2)
         END"
    );
    format!("{PROJECT_COLUMNS}, {budget_access} AS budget_access")
}

async fn load<T: for<'r> sqlx::FromRow<'r, sqlx::postgres::PgRow> + Send + Unpin>(
    conn: &mut PgConnection,
    c: &Caller,
    project: bool,
    one: Option<Uuid>,
    page: PageQuery,
) -> Result<Vec<T>> {
    let (table, fields, condition) = if project {
        ("task_projects", project_fields("$4"), access::PROJECT_READ)
    } else {
        ("products", PRODUCT_FIELDS.to_owned(), access::PRODUCT_READ)
    };
    let (cursor, limit) = page.bounds()?;
    let sql = format!(
        "SELECT {fields} FROM {table} p WHERE p.org_id=$1 AND {condition}
        AND ($3::boolean IS NOT NULL) AND ($5::uuid IS NULL OR p.id=$5) AND p.id>$6 ORDER BY p.id LIMIT $7"
    );
    sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(c.org_id)
        .bind(c.user_id)
        .bind(c.is_org_admin())
        .bind(c.is_guest())
        .bind(one)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(conn)
        .await
        .map_err(db)
}

pub async fn projects(pool: &PgPool, c: &Caller, page: PageQuery) -> Result<Page<WorkProject>> {
    let mut tx = begin(pool, c, false).await?;
    let (_, limit) = page.bounds()?;
    let rows = load::<WorkProject>(&mut tx, c, true, None, page).await?;
    Ok(Page::new(rows, limit, |p| p.id.clone()))
}
pub async fn products(pool: &PgPool, c: &Caller, page: PageQuery) -> Result<Page<WorkProduct>> {
    let mut tx = begin(pool, c, false).await?;
    let (_, limit) = page.bounds()?;
    let rows = load::<WorkProduct>(&mut tx, c, false, None, page).await?;
    Ok(Page::new(rows, limit, |p| p.id.clone()))
}

pub async fn project(conn: &mut PgConnection, c: &Caller, id: Uuid) -> Result<WorkProject> {
    load(conn, c, true, Some(id), PageQuery::default())
        .await?
        .pop()
        .ok_or_else(missing)
}

pub async fn product(conn: &mut PgConnection, c: &Caller, id: Uuid) -> Result<WorkProduct> {
    load(conn, c, false, Some(id), PageQuery::default())
        .await?
        .pop()
        .ok_or_else(missing)
}

/// Loads the updated project after an authorized write; budget access is computed for the actor.
pub(crate) async fn project_after_write(
    conn: &mut PgConnection,
    c: &Caller,
    id: Uuid,
) -> Result<WorkProject> {
    let sql = format!(
        "SELECT {} FROM task_projects p WHERE p.org_id=$1 AND p.id=$4",
        project_fields("$3")
    );
    sqlx::query_as::<_, WorkProject>(AssertSqlSafe(sql.as_str()))
        .bind(c.org_id)
        .bind(c.user_id)
        .bind(c.is_guest())
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)
}

/// Loads the updated product after an authorized write.
pub(crate) async fn product_after_write(
    conn: &mut PgConnection,
    c: &Caller,
    id: Uuid,
) -> Result<WorkProduct> {
    let sql = format!("SELECT {PRODUCT_FIELDS} FROM products p WHERE p.org_id=$1 AND p.id=$2");
    sqlx::query_as::<_, WorkProduct>(AssertSqlSafe(sql.as_str()))
        .bind(c.org_id)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)
}

/// Recomputes budget access so receipt replay never returns a stale grant.
pub(crate) async fn current_budget_access(
    conn: &mut PgConnection,
    c: &Caller,
    id: Uuid,
) -> Result<Option<String>> {
    sqlx::query_scalar::<_, Option<String>>(
        "SELECT CASE WHEN $3 THEN NULL
           ELSE (SELECT CASE WHEN b.can_manage THEN 'manage' ELSE 'read' END
                 FROM project_budget_access b
                 WHERE b.org_id=$1 AND b.project_id=$4 AND b.user_id=$2)
         END
         FROM task_projects p WHERE p.org_id=$1 AND p.id=$4",
    )
    .bind(c.org_id)
    .bind(c.user_id)
    .bind(c.is_guest())
    .bind(id)
    .fetch_one(conn)
    .await
    .map_err(db)
}

pub(crate) async fn parse_member_ids(
    conn: &mut PgConnection,
    org_id: Uuid,
    raw_ids: &[String],
    field: &str,
) -> Result<Vec<Uuid>> {
    if raw_ids.len() > 500 {
        return Err(invalid(field));
    }
    let mut ids = Vec::with_capacity(raw_ids.len());
    for raw in raw_ids {
        let id = parse_id(raw, field)?;
        if ids.contains(&id) || !access::active(conn, org_id, id).await? {
            return Err(invalid(field));
        }
        ids.push(id);
    }
    Ok(ids)
}

pub(crate) async fn parse_owner(
    conn: &mut PgConnection,
    org_id: Uuid,
    raw: &str,
    field: &str,
) -> Result<Uuid> {
    let id = parse_id(raw, field)?;
    if !achilles_contacts::find_membership(&mut *conn, org_id, id)
        .await?
        .is_some_and(|m| m.can_manage_people())
    {
        return Err(invalid(field));
    }
    Ok(id)
}

pub(crate) async fn validate_team_for_owner(
    conn: &mut PgConnection,
    c: &Caller,
    team_id: Uuid,
) -> Result<()> {
    // Lock the target team FOR KEY SHARE before locking task_projects so concurrent
    // team deletion (teams -> task_projects) cannot deadlock.
    let leader: Uuid =
        sqlx::query_scalar("SELECT lead_id FROM teams WHERE org_id=$1 AND id=$2 FOR KEY SHARE")
            .bind(c.org_id)
            .bind(team_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
    if leader != c.user_id && !c.is_org_admin() {
        return Err(denied());
    }
    Ok(())
}

async fn check_members(
    conn: &mut PgConnection,
    c: &Caller,
    lead: &str,
    members: &[String],
) -> Result<(Uuid, Vec<Uuid>)> {
    if c.is_guest() {
        return Err(denied());
    }
    let owner = parse_id(lead, "/ownerId")?;
    if owner != c.user_id && !c.is_org_admin() {
        return Err(denied());
    }
    if !achilles_contacts::find_membership(&mut *conn, c.org_id, owner)
        .await?
        .is_some_and(|m| m.can_manage_people())
    {
        return Err(invalid("/ownerId"));
    }
    if members.len() > 500 {
        return Err(invalid("/memberIds"));
    }
    let mut ids = Vec::new();
    for raw in members {
        let id = parse_id(raw, "/memberIds")?;
        if ids.contains(&id) || !access::active(conn, c.org_id, id).await? {
            return Err(invalid("/memberIds"));
        }
        ids.push(id);
    }
    if !ids.contains(&c.user_id) {
        ids.push(c.user_id);
    }
    Ok((owner, ids))
}

async fn members(
    conn: &mut PgConnection,
    org: Uuid,
    id: Uuid,
    users: Vec<Uuid>,
    project: bool,
) -> Result<()> {
    let query = if project {
        "INSERT INTO task_project_members(id,org_id,project_id,user_id) VALUES($1,$2,$3,$4)"
    } else {
        "INSERT INTO product_members(id,org_id,product_id,user_id) VALUES($1,$2,$3,$4)"
    };
    for user in users {
        sqlx::query(query)
            .bind(Uuid::now_v7())
            .bind(org)
            .bind(id)
            .bind(user)
            .execute(&mut *conn)
            .await
            .map_err(db)?;
    }
    Ok(())
}

pub(crate) async fn replace_members(
    conn: &mut PgConnection,
    org: Uuid,
    id: Uuid,
    users: Vec<Uuid>,
    project: bool,
) -> Result<()> {
    let delete = if project {
        "DELETE FROM task_project_members WHERE org_id=$1 AND project_id=$2"
    } else {
        "DELETE FROM product_members WHERE org_id=$1 AND product_id=$2"
    };
    sqlx::query(delete)
        .bind(org)
        .bind(id)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
    members(conn, org, id, users, project).await
}

pub async fn create_project(
    pool: &PgPool,
    c: &Caller,
    key: &str,
    input: NewProject,
) -> Result<WorkProject> {
    let mut tx = begin(pool, c, true).await?;
    let receipt = Receipt::new(c, "/projects", key, &input)?;
    if let Some(mut saved) = receipt.replay::<WorkProject>(&mut tx).await? {
        let id = parse_id(&saved.id, "id")?;
        access::project(&mut tx, c, id, false).await?;
        saved.budget_access = current_budget_access(&mut tx, c, id).await?;
        return Ok(saved);
    }
    let (lead, ids) = check_members(&mut tx, c, &input.lead_id, &input.member_ids).await?;
    if !matches!(input.visibility.as_str(), "company" | "private" | "team") {
        return Err(invalid("/visibility"));
    }
    let owner = input
        .owner_team_id
        .as_deref()
        .map(|id| parse_id(id, "/ownerTeamId"))
        .transpose()?;
    if let Some(team) = owner {
        validate_team_for_owner(&mut tx, c, team).await?;
    }
    if input.target_on.as_ref().is_some_and(|s| {
        s.len() != 10 || s.as_bytes().get(4) != Some(&b'-') || s.as_bytes().get(7) != Some(&b'-')
    }) {
        return Err(invalid("/targetOn"));
    }
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO task_projects(id,org_id,key,name,description,color,visibility,lead_id,owner_team_id,target_on,baseline_target_on)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::text::date,$10::text::date)").bind(id).bind(c.org_id)
 .bind(input.key.trim().to_ascii_uppercase()).bind(input.name.trim()).bind(input.description).bind(input.color).bind(input.visibility)
 .bind(lead).bind(owner).bind(input.target_on).execute(&mut *tx).await.map_err(db)?;
    members(&mut tx, c.org_id, id, ids, true).await?;
    let result = project(&mut tx, c, id).await?;
    c.audit(
        &mut tx,
        "work.project_created",
        "project",
        id,
        serde_json::json!({}),
    )
    .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn create_product(
    pool: &PgPool,
    c: &Caller,
    key: &str,
    input: NewProduct,
) -> Result<WorkProduct> {
    let mut tx = begin(pool, c, true).await?;
    let receipt = Receipt::new(c, "/products", key, &input)?;
    if let Some(saved) = receipt.replay::<WorkProduct>(&mut tx).await? {
        access::product(&mut tx, c, parse_id(&saved.id, "id")?, false).await?;
        return Ok(saved);
    }
    let (owner, ids) = check_members(&mut tx, c, &input.owner_id, &input.member_ids).await?;
    if !matches!(input.visibility.as_str(), "company" | "private") {
        return Err(invalid("/visibility"));
    }
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO products(id,org_id,name,owner_id,visibility,vision,audience) VALUES($1,$2,$3,$4,$5,$6,$7)")
 .bind(id).bind(c.org_id).bind(input.name.trim()).bind(owner).bind(input.visibility)
 .bind(input.vision).bind(input.audience).execute(&mut *tx).await.map_err(db)?;
    members(&mut tx, c.org_id, id, ids, false).await?;
    let result = product(&mut tx, c, id).await?;
    c.audit(
        &mut tx,
        "work.product_created",
        "product",
        id,
        serde_json::json!({}),
    )
    .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
