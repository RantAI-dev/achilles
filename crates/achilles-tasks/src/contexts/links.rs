//! Project ↔ product links with ACL filtering before pagination and atomic replacement.
use super::{WorkProject, project_after_write};
use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, invalid, missing, parse_id,
};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

const MAX_LINKS: usize = 500;
const MAX_LINK_ITEMS: usize = 1000;

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectProductLink {
    pub product_id: String,
    pub mode: String,
    pub item_ids: Vec<String>,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReplaceProjectLinks {
    pub expected_version: i64,
    pub links: Vec<ProjectProductLink>,
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ProjectProductLinkView {
    pub id: String,
    pub product_id: String,
    pub mode: String,
    pub item_ids: Vec<String>,
}

pub async fn list_links(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    page: PageQuery,
) -> Result<Page<ProjectProductLinkView>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    access::project(&mut tx, caller, project_id, false).await?;
    let item_read = access::item_read();
    let sql = format!(
        "SELECT pp.id::text AS id, pp.product_id::text AS product_id, pp.mode,
            ARRAY(
                SELECT ppi.item_id::text
                FROM project_product_items ppi
                JOIN tasks w ON w.org_id=ppi.org_id AND w.id=ppi.item_id
                    AND w.project_id=ppi.project_id
                WHERE ppi.org_id=$1 AND ppi.project_id=$5 AND ppi.product_id=pp.product_id
                  AND {item_read}
                ORDER BY ppi.item_id
            ) AS item_ids
         FROM project_products pp
         JOIN products p ON p.org_id=pp.org_id AND p.id=pp.product_id
         WHERE pp.org_id=$1 AND pp.project_id=$5
           AND {}
           AND pp.id>$6
         ORDER BY pp.id ASC LIMIT $7",
        access::PRODUCT_READ
    );
    let rows: Vec<ProjectProductLinkView> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(project_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(Page::new(rows, limit, |link| link.id.clone()))
}

async fn validate_item_in_project(
    conn: &mut PgConnection,
    caller: &Caller,
    project_id: Uuid,
    item_id: Uuid,
) -> Result<()> {
    // Missing or cross-tenant items answer 404; a readable item in another project is a conflict.
    access::item(conn, caller, item_id, false).await?;
    let item_project: Option<Uuid> =
        sqlx::query_scalar("SELECT project_id FROM tasks WHERE org_id=$1 AND id=$2")
            .bind(caller.org_id)
            .bind(item_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(db)?;
    if item_project != Some(project_id) {
        return Err(conflict());
    }
    Ok(())
}

struct ValidatedLink {
    product_id: Uuid,
    mode: String,
    item_ids: Vec<Uuid>,
}

pub async fn replace_links(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    body: ReplaceProjectLinks,
) -> Result<WorkProject> {
    let mut tx = begin(pool, caller, true).await?;
    access::project(&mut tx, caller, id, true).await?;
    let version: Option<i64> = sqlx::query_scalar(
        "SELECT version FROM task_projects WHERE org_id=$1 AND id=$2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let version = version.ok_or_else(missing)?;
    if version != body.expected_version {
        return Err(conflict());
    }
    // Replacing links must never erase a link the caller cannot read or manage.
    let previous: Vec<Uuid> = sqlx::query_scalar(
        "SELECT product_id FROM project_products
         WHERE org_id=$1 AND project_id=$2 ORDER BY product_id",
    )
    .bind(caller.org_id)
    .bind(id)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?;
    for product_id in previous {
        access::product(&mut tx, caller, product_id, true).await?;
    }
    if body.links.len() > MAX_LINKS {
        return Err(invalid("/links"));
    }

    let mut validated = Vec::with_capacity(body.links.len());
    let mut seen_products = Vec::new();
    for (index, link) in body.links.into_iter().enumerate() {
        let product_field = format!("/links/{index}/productId");
        let product_id = parse_id(&link.product_id, &product_field)?;
        if seen_products.contains(&product_id) {
            return Err(invalid(&product_field));
        }
        seen_products.push(product_id);
        access::product(&mut tx, caller, product_id, true).await?;

        let mode_field = format!("/links/{index}/mode");
        if !matches!(link.mode.as_str(), "all" | "selected") {
            return Err(invalid(&mode_field));
        }
        let item_field = format!("/links/{index}/itemIds");
        if link.item_ids.len() > MAX_LINK_ITEMS {
            return Err(invalid(&item_field));
        }
        let mut item_ids = Vec::with_capacity(link.item_ids.len());
        for (item_index, raw) in link.item_ids.iter().enumerate() {
            let pointer = format!("/links/{index}/itemIds/{item_index}");
            let item_id = parse_id(raw, &pointer)?;
            if item_ids.contains(&item_id) {
                return Err(invalid(&pointer));
            }
            item_ids.push(item_id);
        }
        if (link.mode == "all" && !item_ids.is_empty())
            || (link.mode == "selected" && item_ids.is_empty())
        {
            return Err(invalid(&item_field));
        }
        for &item_id in &item_ids {
            validate_item_in_project(&mut tx, caller, id, item_id).await?;
        }
        validated.push(ValidatedLink {
            product_id,
            mode: link.mode,
            item_ids,
        });
    }

    let updated = sqlx::query(
        "UPDATE task_projects SET version=version+1, updated_at=now()
         WHERE org_id=$1 AND id=$2 AND version=$3",
    )
    .bind(caller.org_id)
    .bind(id)
    .bind(body.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }
    sqlx::query("DELETE FROM project_products WHERE org_id=$1 AND project_id=$2")
        .bind(caller.org_id)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    for link in validated {
        sqlx::query(
            "INSERT INTO project_products(id,org_id,project_id,product_id,mode)
             VALUES($1,$2,$3,$4,$5)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(link.product_id)
        .bind(&link.mode)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        for item_id in link.item_ids {
            sqlx::query(
                "INSERT INTO project_product_items(id,org_id,project_id,product_id,item_id)
                 VALUES($1,$2,$3,$4,$5)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(id)
            .bind(link.product_id)
            .bind(item_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
    }
    let result = project_after_write(&mut tx, caller, id).await?;
    caller
        .audit(
            &mut tx,
            "work.project_products_changed",
            "project",
            id,
            serde_json::json!({}),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
