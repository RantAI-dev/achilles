//! Product areas organize features inside a product. Default areas cannot be removed while default.
use super::{check_len, non_empty_trimmed};
use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, invalid, missing, parse_id,
    receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

#[derive(Debug, Deserialize, Default, utoipa::IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub struct ListAreasQuery {
    pub limit: Option<u32>,
    pub cursor: Option<String>,
    pub include_archived: Option<bool>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewProductArea {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateProductArea {
    pub expected_version: i64,
    pub name: Option<String>,
    pub description: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MergeProductArea {
    pub expected_version: i64,
    pub target_area_id: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ProductArea {
    pub id: String,
    pub product_id: String,
    pub name: String,
    pub description: String,
    pub is_default: bool,
    pub is_archived: bool,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

const AREA_FIELDS: &str = "id::text, product_id::text, name, description, is_default, is_archived, version, \
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
    to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at";

pub(crate) async fn load_area(
    conn: &mut PgConnection,
    org_id: Uuid,
    area_id: Uuid,
) -> Result<ProductArea> {
    let sql = format!("SELECT {AREA_FIELDS} FROM product_areas WHERE org_id=$1 AND id=$2");
    sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(org_id)
        .bind(area_id)
        .fetch_optional(conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)
}

/// Ensures the product has an active default area ("General") and returns its id.
pub(crate) async fn ensure_default_area(
    conn: &mut PgConnection,
    org_id: Uuid,
    product_id: Uuid,
) -> Result<Uuid> {
    if let Some(id) = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM product_areas WHERE org_id=$1 AND product_id=$2 AND is_default AND NOT is_archived",
    )
    .bind(org_id)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?
    {
        return Ok(id);
    }
    if let Some(id) = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM product_areas WHERE org_id=$1 AND product_id=$2 AND lower(btrim(name))='general' AND NOT is_archived",
    )
    .bind(org_id)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?
    {
        sqlx::query(
            "UPDATE product_areas SET is_default=true, version=version+1, updated_at=now() WHERE org_id=$1 AND id=$2",
        )
        .bind(org_id)
        .bind(id)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
        return Ok(id);
    }
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO product_areas(id, org_id, product_id, name, description, is_default)
         VALUES($1, $2, $3, 'General', '', true)",
    )
    .bind(id)
    .bind(org_id)
    .bind(product_id)
    .execute(&mut *conn)
    .await
    .map_err(db)?;
    Ok(id)
}

pub async fn list_areas(
    pool: &PgPool,
    caller: &Caller,
    product_id: Uuid,
    query: ListAreasQuery,
) -> Result<Page<ProductArea>> {
    let page = PageQuery {
        limit: query.limit,
        cursor: query.cursor,
    };
    let (cursor, limit) = page.bounds()?;
    let include_archived = query.include_archived.unwrap_or(false);
    let mut tx = begin(pool, caller, false).await?;
    access::product(&mut tx, caller, product_id, false).await?;
    let sql = format!(
        "SELECT {AREA_FIELDS} FROM product_areas
         WHERE org_id=$1 AND product_id=$2 AND ($3 OR NOT is_archived) AND id>$4
         ORDER BY id LIMIT $5"
    );
    let rows: Vec<ProductArea> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(product_id)
        .bind(include_archived)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(Page::new(rows, limit, |a| a.id.clone()))
}

pub async fn create_area(
    pool: &PgPool,
    caller: &Caller,
    product_id: Uuid,
    key: &str,
    input: NewProductArea,
) -> Result<ProductArea> {
    let mut tx = begin(pool, caller, true).await?;
    access::product(&mut tx, caller, product_id, true).await?;
    let route = format!("/products/{product_id}/areas");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ProductArea>(&mut tx).await? {
        return Ok(saved);
    }
    let name = non_empty_trimmed(&input.name, 120, "/name")?;
    check_len(&input.description, 2000, "/description")?;
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO product_areas(id, org_id, product_id, name, description, is_default)
         VALUES($1, $2, $3, $4, $5, $6)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(product_id)
    .bind(name)
    .bind(input.description.trim())
    .bind(input.is_default)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let result = load_area(&mut tx, caller.org_id, id).await?;
    caller
        .audit(
            &mut tx,
            "work.product_area_created",
            "product_area",
            id,
            serde_json::json!({ "productId": product_id.to_string() }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn update_area(
    pool: &PgPool,
    caller: &Caller,
    area_id: Uuid,
    input: UpdateProductArea,
) -> Result<ProductArea> {
    if input.expected_version < 1 {
        return Err(invalid("/expectedVersion"));
    }
    let mut tx = begin(pool, caller, true).await?;
    let (product_id, is_archived, version, cur_name, cur_desc): (Uuid, bool, i64, String, String) =
        sqlx::query_as(
            "SELECT product_id, is_archived, version, name, description
             FROM product_areas WHERE org_id=$1 AND id=$2 FOR UPDATE",
        )
        .bind(caller.org_id)
        .bind(area_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    access::product(&mut tx, caller, product_id, true).await?;
    if is_archived || version != input.expected_version {
        return Err(conflict());
    }
    let next_name = match input.name.as_deref() {
        Some(raw) => non_empty_trimmed(raw, 120, "/name")?,
        None => cur_name,
    };
    let next_desc = match input.description {
        Some(raw) => {
            check_len(&raw, 2000, "/description")?;
            raw.trim().to_owned()
        }
        None => cur_desc,
    };
    sqlx::query(
        "UPDATE product_areas SET name=$3, description=$4, version=version+1, updated_at=now()
         WHERE org_id=$1 AND id=$2",
    )
    .bind(caller.org_id)
    .bind(area_id)
    .bind(next_name)
    .bind(next_desc)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let result = load_area(&mut tx, caller.org_id, area_id).await?;
    caller
        .audit(
            &mut tx,
            "work.product_area_updated",
            "product_area",
            area_id,
            serde_json::json!({ "productId": product_id.to_string() }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Atomically moves all features from `source_area_id` to `target_area_id` within the same
/// product, checks sibling name collisions via the unique index, and archives the source area.
pub async fn merge_area(
    pool: &PgPool,
    caller: &Caller,
    source_area_id: Uuid,
    key: &str,
    input: MergeProductArea,
) -> Result<ProductArea> {
    if input.expected_version < 1 {
        return Err(invalid("/expectedVersion"));
    }
    let target_area_id = parse_id(&input.target_area_id, "/targetAreaId")?;
    let mut tx = begin(pool, caller, true).await?;
    let (product_id, is_default, is_archived, version): (Uuid, bool, bool, i64) = sqlx::query_as(
        "SELECT product_id, is_default, is_archived, version
         FROM product_areas WHERE org_id=$1 AND id=$2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(source_area_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?
    .ok_or_else(missing)?;
    access::product(&mut tx, caller, product_id, true).await?;
    let route = format!("/product-areas/{source_area_id}/merge");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ProductArea>(&mut tx).await? {
        return Ok(saved);
    }
    if source_area_id == target_area_id
        || is_default
        || is_archived
        || version != input.expected_version
    {
        return Err(conflict());
    }
    let target: Option<(Uuid, bool)> = sqlx::query_as(
        "SELECT product_id, is_archived FROM product_areas WHERE org_id=$1 AND id=$2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(target_area_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let (target_product_id, target_archived) = target.ok_or_else(missing)?;
    if target_product_id != product_id || target_archived {
        return Err(conflict());
    }
    // Deferred composite FK on features allows moving roots and subfeatures together atomically.
    sqlx::query(
        "UPDATE features SET area_id=$3, version=version+1, updated_at=now()
         WHERE org_id=$1 AND product_id=$2 AND area_id=$4",
    )
    .bind(caller.org_id)
    .bind(product_id)
    .bind(target_area_id)
    .bind(source_area_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    sqlx::query(
        "UPDATE product_areas SET is_archived=true, version=version+1, updated_at=now()
         WHERE org_id=$1 AND id=$2",
    )
    .bind(caller.org_id)
    .bind(source_area_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let result = load_area(&mut tx, caller.org_id, target_area_id).await?;
    caller
        .audit(
            &mut tx,
            "work.product_area_merged",
            "product_area",
            source_area_id,
            serde_json::json!({ "targetAreaId": target_area_id.to_string() }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Archives/deletes an empty non-default area. Default areas cannot be deleted while default.
pub async fn delete_area(
    pool: &PgPool,
    caller: &Caller,
    area_id: Uuid,
    expected_version: i64,
) -> Result<()> {
    if expected_version < 1 {
        return Err(invalid("expectedVersion"));
    }
    let mut tx = begin(pool, caller, true).await?;
    let (product_id, is_default, is_archived, version): (Uuid, bool, bool, i64) = sqlx::query_as(
        "SELECT product_id, is_default, is_archived, version
         FROM product_areas WHERE org_id=$1 AND id=$2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(area_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?
    .ok_or_else(missing)?;
    access::product(&mut tx, caller, product_id, true).await?;
    if is_default || is_archived || version != expected_version {
        return Err(conflict());
    }
    let has_features: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM features WHERE org_id=$1 AND area_id=$2)")
            .bind(caller.org_id)
            .bind(area_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
    if has_features {
        return Err(conflict());
    }
    sqlx::query(
        "UPDATE product_areas SET is_archived=true, version=version+1, updated_at=now()
         WHERE org_id=$1 AND id=$2",
    )
    .bind(caller.org_id)
    .bind(area_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    caller
        .audit(
            &mut tx,
            "work.product_area_archived",
            "product_area",
            area_id,
            serde_json::json!({ "productId": product_id.to_string() }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(())
}
