//! Resource links on work items, inverse lookup, and the work-item `source` filter semantics.
use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, denied, invalid,
    items::record_history, parse_id, receipt::Receipt, resources::ResourceRef,
};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, OutboxError, insert_outbox_event};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

const TS_FMT: &str = "YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"";

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttachResourceLink {
    pub expected_version: i64,
    pub source: ResourceRef,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResourceLinkRecord {
    pub id: String,
    pub item_id: String,
    pub relation: String,
    pub source: ResourceRef,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachOutcome {
    pub link: ResourceLinkRecord,
    pub created: bool,
    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BacklinkRow {
    pub link_id: String,
    pub item_id: String,
    pub item_key: String,
    pub title: String,
    pub category: String,
    pub relation: String,
    pub part_type: Option<String>,
    pub part_id: Option<String>,
    pub has_open_access: bool,
    pub has_detach_access: bool,
    pub created_at: String,
}

#[derive(sqlx::FromRow)]
struct LinkRow {
    id: String,
    item_id: String,
    relation: String,
    source_module: String,
    resource_type: String,
    resource_id: String,
    part_type: Option<String>,
    part_id: Option<String>,
    revision_id: Option<String>,
    created_at: String,
}

impl From<LinkRow> for ResourceLinkRecord {
    fn from(row: LinkRow) -> Self {
        Self {
            id: row.id,
            item_id: row.item_id,
            relation: row.relation,
            source: ResourceRef {
                source_module: row.source_module,
                resource_type: row.resource_type,
                resource_id: row.resource_id,
                part_type: row.part_type,
                part_id: row.part_id,
                revision_id: row.revision_id,
            },
            created_at: row.created_at,
        }
    }
}

fn link_fields() -> String {
    format!(
        "id::text, item_id::text, relation, source_module, resource_type, resource_id, \
         part_type, part_id, revision_id, \
         to_char(created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at"
    )
}

async fn load_link(conn: &mut PgConnection, org_id: Uuid, id: Uuid) -> Result<ResourceLinkRecord> {
    let sql = format!(
        "SELECT {} FROM work_resource_links WHERE org_id = $1 AND id = $2",
        link_fields()
    );
    let row: LinkRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(org_id)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db)?
        .ok_or_else(crate::missing)?;
    Ok(row.into())
}

pub(crate) async fn emit_event(
    conn: &mut PgConnection,
    org_id: Uuid,
    event_type: &str,
    aggregate_type: &str,
    aggregate_id: Uuid,
    payload: serde_json::Value,
) -> Result<()> {
    let event = NewOutboxEvent {
        id: Uuid::now_v7(),
        org_id: Some(org_id),
        event_type: event_type.to_owned(),
        aggregate_type: aggregate_type.to_owned(),
        aggregate_id,
        delivery_mode: DeliveryMode::ConsumerOnly,
        target: None,
        payload,
    };
    insert_outbox_event(conn, &event)
        .await
        .map_err(|err| match err {
            OutboxError::Db(sql_err) => db(sql_err),
            other => ApiError::new(ErrorCode::Internal).with_cause(other.to_string()),
        })
}

/// Attaches a reference link to a visible work item, bumping its version only when a row is created.
pub async fn attach_resource_link(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    idempotency_key: Option<&str>,
    input: AttachResourceLink,
) -> Result<AttachOutcome> {
    if input.expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }
    let route = format!("/work-items/{item_id}/resource-links");
    let source = input.source.clone().validate("/source")?;
    let mut input = input;
    input.source = source.clone();
    let receipt = idempotency_key
        .map(|key| Receipt::new(caller, &route, key, &input))
        .transpose()?;

    let mut tx = begin(pool, caller, true).await?;
    if let Some(ref saved_receipt) = receipt
        && let Some(saved) = saved_receipt.replay::<AttachOutcome>(&mut tx).await?
    {
        access::item(&mut tx, caller, item_id, false).await?;
        return Ok(saved);
    }
    if caller.is_guest() {
        return Err(denied());
    }
    access::item(&mut tx, caller, item_id, true).await?;

    let (version, is_archived): (i64, bool) = sqlx::query_as(
        "SELECT version, is_archived FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if is_archived || version != input.expected_version {
        return Err(conflict());
    }

    let active_sql = format!(
        "SELECT {} FROM work_resource_links
         WHERE org_id = $1 AND item_id = $2 AND removed_at IS NULL
           AND source_module = $3 AND resource_type = $4 AND resource_id = $5
           AND COALESCE(part_type, '') = $6 AND COALESCE(part_id, '') = $7
           AND COALESCE(revision_id, '') = $8",
        link_fields()
    );
    let existing: Option<LinkRow> = sqlx::query_as(AssertSqlSafe(active_sql.as_str()))
        .bind(caller.org_id)
        .bind(item_id)
        .bind(&source.source_module)
        .bind(&source.resource_type)
        .bind(&source.resource_id)
        .bind(source.part_type.as_deref().unwrap_or(""))
        .bind(source.part_id.as_deref().unwrap_or(""))
        .bind(source.revision_id.as_deref().unwrap_or(""))
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
    if let Some(row) = existing {
        let outcome = AttachOutcome {
            link: row.into(),
            created: false,
            version,
        };
        if let Some(ref r) = receipt {
            r.save(&mut tx, &outcome).await?;
        }
        tx.commit().await.map_err(db)?;
        return Ok(outcome);
    }

    let id = Uuid::now_v7();
    let updated = sqlx::query(
        "UPDATE tasks SET version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .bind(version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }
    sqlx::query(
        "INSERT INTO work_resource_links (
            id, org_id, item_id, relation, source_module, resource_type, resource_id,
            part_type, part_id, revision_id, created_by
         ) VALUES ($1, $2, $3, 'reference', $4, $5, $6, $7, $8, $9, $10)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(item_id)
    .bind(&source.source_module)
    .bind(&source.resource_type)
    .bind(&source.resource_id)
    .bind(&source.part_type)
    .bind(&source.part_id)
    .bind(&source.revision_id)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let next_version = version + 1;
    record_history(
        &mut tx,
        caller.org_id,
        item_id,
        caller.user_id,
        "resource_linked",
        next_version,
        None,
        None,
        serde_json::json!({
            "linkId": id,
            "relation": "reference",
            "sourceModule": source.source_module,
            "resourceType": source.resource_type,
        }),
    )
    .await?;
    caller
        .audit(
            &mut tx,
            "work.resource_linked",
            "work_item",
            item_id,
            serde_json::json!({
                "linkId": id.to_string(),
                "relation": "reference",
                "sourceModule": source.source_module,
                "resourceType": source.resource_type,
                "resourceId": source.resource_id,
            }),
        )
        .await?;
    emit_event(
        &mut tx,
        caller.org_id,
        "work_item.linked",
        "work_item",
        item_id,
        serde_json::json!({
            "linkId": id.to_string(),
            "relation": "reference",
            "sourceModule": source.source_module,
            "resourceType": source.resource_type,
            "resourceId": source.resource_id,
        }),
    )
    .await?;
    let outcome = AttachOutcome {
        link: load_link(&mut tx, caller.org_id, id).await?,
        created: true,
        version: next_version,
    };
    if let Some(ref r) = receipt {
        r.save(&mut tx, &outcome).await?;
    }
    tx.commit().await.map_err(db)?;
    Ok(outcome)
}

/// Returns one active link belonging to an item the caller can read.
pub async fn get_resource_link(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    link_id: Uuid,
) -> Result<ResourceLinkRecord> {
    let mut tx = begin(pool, caller, false).await?;
    access::item(&mut tx, caller, item_id, false).await?;
    let sql = format!(
        "SELECT {} FROM work_resource_links
         WHERE org_id = $1 AND item_id = $2 AND id = $3 AND removed_at IS NULL",
        link_fields()
    );
    let row: LinkRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(item_id)
        .bind(link_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(crate::missing)?;
    Ok(row.into())
}

/// Read-only item metadata needed when rendering item resource link responses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ItemLinkMeta {
    pub version: i64,
    pub can_detach_references: bool,
}

/// Returns the current version and reference-detach capability of an item the caller can read.
pub async fn item_link_meta(pool: &PgPool, caller: &Caller, item_id: Uuid) -> Result<ItemLinkMeta> {
    let mut tx = begin(pool, caller, false).await?;
    let state = access::item_access(&mut tx, caller, item_id).await?;
    let version: i64 =
        sqlx::query_scalar("SELECT version FROM tasks WHERE org_id = $1 AND id = $2")
            .bind(caller.org_id)
            .bind(item_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(crate::missing)?;
    let can_detach_references =
        !caller.is_guest() && !state.is_archived && state.project_state == "active";
    Ok(ItemLinkMeta {
        version,
        can_detach_references,
    })
}

/// Returns the current authoritative version of an item the caller can read.
pub async fn item_version(pool: &PgPool, caller: &Caller, item_id: Uuid) -> Result<i64> {
    Ok(item_link_meta(pool, caller, item_id).await?.version)
}

/// Lists every active resource link on an authorized item, ordered by origin then id.
pub async fn list_item_resource_links(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
) -> Result<Vec<ResourceLinkRecord>> {
    let mut tx = begin(pool, caller, false).await?;
    access::item(&mut tx, caller, item_id, false).await?;
    let sql = format!(
        "SELECT {} FROM work_resource_links
         WHERE org_id = $1 AND item_id = $2 AND removed_at IS NULL
         ORDER BY (relation = 'origin') DESC, id ASC",
        link_fields()
    );
    let rows: Vec<LinkRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(item_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(rows.into_iter().map(ResourceLinkRecord::from).collect())
}

/// Soft-removes a reference link; origin links are refused and both endpoints stay intact.
pub async fn unlink_resource_link(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    link_id: Uuid,
    expected_version: i64,
) -> Result<()> {
    if expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }
    let mut tx = begin(pool, caller, true).await?;
    if caller.is_guest() {
        return Err(denied());
    }
    access::item(&mut tx, caller, item_id, true).await?;

    let (version, is_archived): (i64, bool) = sqlx::query_as(
        "SELECT version, is_archived FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if is_archived || version != expected_version {
        return Err(conflict());
    }

    let relation: Option<String> = sqlx::query_scalar(
        "SELECT relation FROM work_resource_links
         WHERE org_id = $1 AND id = $2 AND item_id = $3 AND removed_at IS NULL
         FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(link_id)
    .bind(item_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let Some(relation) = relation else {
        return Err(crate::missing());
    };
    if relation == "origin" {
        return Err(conflict());
    }

    sqlx::query(
        "UPDATE work_resource_links SET removed_at = now(), updated_at = now()
         WHERE org_id = $1 AND id = $2 AND item_id = $3",
    )
    .bind(caller.org_id)
    .bind(link_id)
    .bind(item_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let updated = sqlx::query(
        "UPDATE tasks SET version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .bind(version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }
    record_history(
        &mut tx,
        caller.org_id,
        item_id,
        caller.user_id,
        "resource_unlinked",
        version + 1,
        None,
        None,
        serde_json::json!({ "linkId": link_id }),
    )
    .await?;
    caller
        .audit(
            &mut tx,
            "work.resource_unlinked",
            "work_item",
            item_id,
            serde_json::json!({ "linkId": link_id.to_string() }),
        )
        .await?;
    emit_event(
        &mut tx,
        caller.org_id,
        "work_item.unlinked",
        "work_item",
        item_id,
        serde_json::json!({ "linkId": link_id.to_string() }),
    )
    .await?;
    tx.commit().await.map_err(db)?;
    Ok(())
}

#[derive(sqlx::FromRow)]
struct BacklinkSqlRow {
    link_id: String,
    item_id: String,
    item_key: String,
    title: String,
    category: String,
    relation: String,
    part_type: Option<String>,
    part_id: Option<String>,
    is_archived: bool,
    created_at: String,
}

/// Returns reverse links from one source resource to readable work items.
///
/// By default (or when a specific part is requested) rows are deduplicated per `item_id` and
/// paginated by `item_id`. When `include_parts` is true on a whole-resource query, every
/// `(part_type, part_id, item_id)` pair is returned once and paginated by `link_id`.
pub async fn reverse_lookup(
    pool: &PgPool,
    caller: &Caller,
    source: ResourceRef,
    page: PageQuery,
    include_parts: bool,
) -> Result<Page<BacklinkRow>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    let item_read = access::item_read();
    let has_part = source.part_type.is_some();
    let chat_conversation_id =
        if source.source_module == "chat" && source.resource_type != "message" {
            Uuid::parse_str(&source.resource_id).ok()
        } else {
            None
        };
    let sql = format!(
        "SELECT l.id::text AS link_id, l.item_id::text AS item_id, w.key AS item_key,
                w.title, w.category, l.relation, l.part_type, l.part_id, w.is_archived,
                to_char(l.created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at
         FROM work_resource_links l
         JOIN tasks w ON w.org_id = l.org_id AND w.id = l.item_id
         WHERE l.org_id = $1 AND l.removed_at IS NULL
           AND l.source_module = $5 AND l.resource_type = $6 AND l.resource_id = $7
           AND (NOT $8::boolean OR (l.part_type = $9 AND l.part_id = $10))
           AND (
               NOT (l.source_module = 'chat' AND l.part_type IS NOT NULL)
               OR (
                   $11::uuid IS NOT NULL
                   AND EXISTS (
                       SELECT 1
                       FROM conversation_members cm
                       JOIN messages m
                         ON m.conversation_id = cm.conversation_id
                        AND m.id::text = l.part_id
                       WHERE cm.conversation_id = $11
                         AND cm.org_id = $1
                         AND cm.user_id = $2
                         AND m.seq > cm.hidden_through_seq
                         AND m.thread_seq > cm.hidden_through_seq
                   )
               )
           )
           AND ($3::boolean IS NOT NULL) AND {item_read}
         ORDER BY l.item_id ASC, (l.relation = 'origin') DESC, l.id ASC"
    );
    let rows: Vec<BacklinkSqlRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(&source.source_module)
        .bind(&source.resource_type)
        .bind(&source.resource_id)
        .bind(has_part)
        .bind(source.part_type.as_deref())
        .bind(source.part_id.as_deref())
        .bind(chat_conversation_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;

    let limit_usize = usize::try_from(limit).unwrap_or(usize::MAX);
    if include_parts && !has_part {
        let mut seen = std::collections::HashSet::new();
        let mut deduped: Vec<(Uuid, BacklinkRow)> = Vec::new();
        for row in rows {
            let item_id = parse_id(&row.item_id, "itemId")?;
            let key = (row.part_type.clone(), row.part_id.clone(), item_id);
            if !seen.insert(key) {
                continue;
            }
            let link_id = parse_id(&row.link_id, "linkId")?;
            let has_detach_access =
                row.relation == "reference" && !caller.is_guest() && !row.is_archived;
            deduped.push((
                link_id,
                BacklinkRow {
                    link_id: row.link_id,
                    item_id: row.item_id,
                    item_key: row.item_key,
                    title: row.title,
                    category: row.category,
                    relation: row.relation,
                    part_type: row.part_type,
                    part_id: row.part_id,
                    has_open_access: true,
                    has_detach_access,
                    created_at: row.created_at,
                },
            ));
        }
        deduped.sort_by_key(|(link_id, _)| *link_id);
        let mut paged: Vec<BacklinkRow> = deduped
            .into_iter()
            .filter(|(link_id, _)| *link_id > cursor)
            .map(|(_, row)| row)
            .collect();
        if paged.len() > limit_usize {
            paged.truncate(limit_usize + 1);
        }
        return Ok(Page::new(paged, limit, |row| row.link_id.clone()));
    }

    let mut seen = std::collections::HashSet::new();
    let mut deduped = Vec::new();
    for row in rows {
        let item_id = parse_id(&row.item_id, "itemId")?;
        if !seen.insert(item_id) {
            continue;
        }
        if item_id <= cursor {
            continue;
        }
        let has_detach_access =
            row.relation == "reference" && !caller.is_guest() && !row.is_archived;
        deduped.push(BacklinkRow {
            link_id: row.link_id,
            item_id: row.item_id,
            item_key: row.item_key,
            title: row.title,
            category: row.category,
            relation: row.relation,
            part_type: row.part_type,
            part_id: row.part_id,
            has_open_access: true,
            has_detach_access,
            created_at: row.created_at,
        });
    }
    if deduped.len() > limit_usize {
        deduped.truncate(limit_usize + 1);
    }
    Ok(Page::new(deduped, limit, |row| row.item_id.clone()))
}

/// Maps one `source` query filter value onto its origin-link predicate values.
pub(crate) fn source_filter_terms(values: &[String]) -> (Vec<String>, bool, bool) {
    let mut modules = Vec::new();
    let mut personal = false;
    let mut base_asset = false;
    for value in values {
        match value.as_str() {
            "personal" => personal = true,
            "docs" | "workspace" => {
                if !modules.contains(&"workspace".to_owned()) {
                    modules.push("workspace".to_owned());
                }
            }
            "base" => {
                if !modules.contains(&"base".to_owned()) {
                    modules.push("base".to_owned());
                }
                base_asset = true;
            }
            other => {
                if !modules.contains(&other.to_owned()) {
                    modules.push(other.to_owned());
                }
            }
        }
    }
    (modules, personal, base_asset)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "unit tests")]
mod tests {
    use super::*;

    #[test]
    fn source_terms_map_legacy_and_module_names() {
        let (modules, personal, base) =
            source_filter_terms(&["personal".into(), "docs".into(), "base".into()]);
        assert!(personal);
        assert!(base);
        assert!(modules.contains(&"workspace".to_owned()));
        assert!(modules.contains(&"base".to_owned()));
    }
}
