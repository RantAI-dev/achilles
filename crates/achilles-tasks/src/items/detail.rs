//! Full detail loader for a single authorized work item, including links, checklist,
//! product contributions, and effective caller capabilities.
use super::ACTIVE_BLOCKER;
use std::collections::BTreeMap;

use crate::{
    Caller, Result, access, begin, db,
    items::{
        has_features_tables, item_depth,
        types::{ChecklistEntry, ProductContribution, WorkItemCapabilities, WorkItemDetail},
    },
    missing,
};
use serde_json::{Map, Value};
use sqlx::{AssertSqlSafe, PgConnection, PgPool, types::Json};
use uuid::Uuid;

const TS_FMT: &str = "YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"";

#[derive(sqlx::FromRow)]
struct DetailBaseRow {
    id: String,
    key: String,
    title: String,
    description: String,
    acceptance: String,
    type_key: String,
    category: String,
    priority: String,
    project_id: Option<String>,
    team_id: Option<String>,
    parent_id: Option<String>,
    assignee_id: Option<String>,
    reporter_id: String,
    start_on: Option<String>,
    due_on: Option<String>,
    publish_on: Option<String>,
    published_at: Option<String>,
    labels: Vec<String>,
    field_values: Json<Value>,
    is_archived: bool,
    is_blocked: bool,
    has_restricted_blockers: bool,
    child_done_count: i64,
    child_total_count: i64,
    has_any_children: bool,
    project_state: String,
    version: i64,
    created_at: String,
    updated_at: String,
}

#[derive(sqlx::FromRow)]
struct ChecklistRow {
    id: String,
    item_id: String,
    position: i32,
    text: String,
    is_done: bool,
    promoted_item_id: Option<String>,
    created_at: String,
    updated_at: String,
}

/// Fetches a single work item with full detail inside an existing transaction.
pub async fn load_detail(
    conn: &mut PgConnection,
    caller: &Caller,
    id: Uuid,
) -> Result<WorkItemDetail> {
    let item_read = access::item_read();
    let product_read = access::PRODUCT_READ;
    let base_sql = format!(
        "SELECT w.id::text, w.key, w.title, w.description, w.acceptance,
            w.type_key, w.category, w.priority,
            w.project_id::text, w.team_id::text, w.parent_id::text,
            w.assignee_id::text, w.reporter_id::text,
            to_char(w.start_on, 'YYYY-MM-DD') AS start_on,
            to_char(w.due_on, 'YYYY-MM-DD') AS due_on,
            to_char(w.publish_on, 'YYYY-MM-DD') AS publish_on,
            to_char(w.published_at AT TIME ZONE 'UTC', '{TS_FMT}') AS published_at,
            w.labels, w.field_values, w.is_archived,
            {ACTIVE_BLOCKER} AS is_blocked,
            EXISTS (
                SELECT 1 FROM work_relations r
                JOIN tasks t ON t.org_id = r.org_id AND t.id = r.target_id
                WHERE r.org_id = w.org_id AND r.source_id = w.id AND r.kind = 'requires'
                  AND NOT EXISTS (SELECT 1 FROM tasks w WHERE w.org_id = $1 AND w.id = t.id AND {item_read})
            ) AS has_restricted_blockers,
            (SELECT COUNT(*) FROM tasks c
             WHERE c.org_id = w.org_id AND c.parent_id = w.id AND NOT c.is_archived AND c.category = 'done'
               AND EXISTS (SELECT 1 FROM tasks w WHERE w.org_id = $1 AND w.id = c.id AND {item_read})
            ) AS child_done_count,
            (SELECT COUNT(*) FROM tasks c
             WHERE c.org_id = w.org_id AND c.parent_id = w.id AND NOT c.is_archived
               AND EXISTS (SELECT 1 FROM tasks w WHERE w.org_id = $1 AND w.id = c.id AND {item_read})
            ) AS child_total_count,
            EXISTS (SELECT 1 FROM tasks c WHERE c.org_id = w.org_id AND c.parent_id = w.id) AS has_any_children,
            COALESCE(p.state, 'active') AS project_state,
            w.version,
            to_char(w.created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
            to_char(w.updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at
         FROM tasks w
         LEFT JOIN task_projects p ON p.org_id = w.org_id AND p.id = w.project_id
         WHERE w.org_id = $1 AND w.id = $5 AND ($3::boolean IS NOT NULL) AND {item_read}"
    );
    let base: DetailBaseRow = sqlx::query_as(AssertSqlSafe(base_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;

    let has_features = has_features_tables(&mut *conn).await?;

    let product_ids_sql = format!(
        "SELECT wp.product_id::text FROM work_products wp
         JOIN products p ON p.org_id = wp.org_id AND p.id = wp.product_id
         WHERE wp.org_id = $1 AND wp.item_id = $5 AND ($3::boolean IS NOT NULL) AND {product_read}
         ORDER BY wp.product_id"
    );
    let product_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(product_ids_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;

    let feature_ids: Vec<String> = if has_features {
        let sql = format!(
            "SELECT wf.feature_id::text FROM work_features wf
             JOIN features f ON f.org_id = wf.org_id AND f.id = wf.feature_id
             JOIN products p ON p.org_id = f.org_id AND p.id = f.product_id
             WHERE wf.org_id = $1 AND wf.item_id = $5 AND ($3::boolean IS NOT NULL) AND {product_read}
             ORDER BY wf.feature_id"
        );
        sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db)?
    } else {
        Vec::new()
    };

    let blocked_by_sql = format!(
        "SELECT r.target_id::text FROM work_relations r
         JOIN tasks w ON w.org_id = r.org_id AND w.id = r.target_id
         WHERE r.org_id = $1 AND r.source_id = $5 AND r.kind = 'requires' AND ($3::boolean IS NOT NULL) AND {item_read}
         ORDER BY r.target_id"
    );
    let blocked_by_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(blocked_by_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;

    let blocking_sql = format!(
        "SELECT r.source_id::text FROM work_relations r
         JOIN tasks w ON w.org_id = r.org_id AND w.id = r.source_id
         WHERE r.org_id = $1 AND r.target_id = $5 AND r.kind = 'requires' AND ($3::boolean IS NOT NULL) AND {item_read}
         ORDER BY r.source_id"
    );
    let blocking_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(blocking_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;

    let related_sql = format!(
        "SELECT peer_id::text FROM (
            SELECT CASE WHEN r.source_id = $5 THEN r.target_id ELSE r.source_id END AS peer_id
            FROM work_relations r
            WHERE r.org_id = $1 AND r.kind = 'related' AND (r.source_id = $5 OR r.target_id = $5)
         ) rel
         JOIN tasks w ON w.org_id = $1 AND w.id = rel.peer_id
         WHERE ($3::boolean IS NOT NULL) AND {item_read}
         ORDER BY rel.peer_id"
    );
    let related_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(related_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;

    let dup_sql = format!(
        "SELECT r.target_id::text FROM work_relations r
         JOIN tasks w ON w.org_id = r.org_id AND w.id = r.target_id
         WHERE r.org_id = $1 AND r.source_id = $5 AND r.kind = 'duplicate_of' AND ($3::boolean IS NOT NULL) AND {item_read}
         LIMIT 1"
    );
    let duplicate_of_id: Option<String> = sqlx::query_scalar(AssertSqlSafe(dup_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?;

    let child_sql = format!(
        "SELECT w.id::text FROM tasks w
         WHERE w.org_id = $1 AND w.parent_id = $5 AND ($3::boolean IS NOT NULL) AND {item_read}
         ORDER BY w.id"
    );
    let child_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(child_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;

    let watcher_ids: Vec<String> = sqlx::query_scalar(
        "SELECT user_id::text FROM work_watchers WHERE org_id = $1 AND item_id = $2 ORDER BY user_id",
    )
    .bind(caller.org_id)
    .bind(id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;

    let checklist_sql = format!(
        "SELECT ce.id::text, ce.item_id::text, ce.position, ce.text, ce.is_done,
            CASE
                WHEN ce.promoted_item_id IS NOT NULL
                 AND EXISTS (SELECT 1 FROM tasks w WHERE w.org_id = $1 AND w.id = ce.promoted_item_id AND ($3::boolean IS NOT NULL) AND {item_read})
                THEN ce.promoted_item_id::text
                ELSE NULL
            END AS promoted_item_id,
            to_char(ce.created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
            to_char(ce.updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at
         FROM checklist_entries ce
         WHERE ce.org_id = $1 AND ce.item_id = $5
         ORDER BY ce.position, ce.id"
    );
    let checklist_rows: Vec<ChecklistRow> = sqlx::query_as(AssertSqlSafe(checklist_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    let checklist = checklist_rows
        .into_iter()
        .map(|c| ChecklistEntry {
            id: c.id,
            item_id: c.item_id,
            position: c.position,
            text: c.text,
            is_done: c.is_done,
            promoted_item_id: c.promoted_item_id,
            created_at: c.created_at,
            updated_at: c.updated_at,
        })
        .collect();

    let product_contributions = load_contributions(
        &mut *conn,
        caller,
        id,
        base.project_id.as_deref(),
        has_features,
    )
    .await?;

    let depth = item_depth(&mut *conn, caller.org_id, id).await?;
    let active_context = !base.is_archived && base.project_state == "active";
    let is_assignee = base
        .assignee_id
        .as_deref()
        .and_then(|s| Uuid::parse_str(s).ok())
        == Some(caller.user_id);
    let can_edit_base = active_context && (!caller.is_guest() || is_assignee);
    let internal_edit = active_context && !caller.is_guest();
    let can_have_children = internal_edit
        && base.type_key != "approval"
        && depth <= 1
        && (!matches!(base.category.as_str(), "done" | "declined") || base.type_key == "epic");

    let capabilities = WorkItemCapabilities {
        can_edit: can_edit_base,
        can_move: internal_edit && base.parent_id.is_none() && !base.has_any_children,
        can_reparent: internal_edit && base.type_key != "epic",
        can_transition: can_edit_base
            && !matches!(base.type_key.as_str(), "epic" | "approval")
            && !base.is_blocked,
        can_manage_links: internal_edit,
        can_comment: can_edit_base,
        can_promote_checklist: can_have_children,
    };

    let field_values = match base.field_values.0 {
        Value::Object(map) => map,
        _ => Map::new(),
    };

    Ok(WorkItemDetail {
        id: base.id,
        key: base.key,
        title: base.title,
        description: base.description,
        acceptance: base.acceptance,
        type_key: base.type_key,
        category: base.category,
        priority: base.priority,
        project_id: base.project_id,
        team_id: base.team_id,
        parent_id: base.parent_id,
        assignee_id: base.assignee_id,
        reporter_id: base.reporter_id,
        start_on: base.start_on,
        due_on: base.due_on,
        publish_on: base.publish_on,
        published_at: base.published_at,
        labels: base.labels,
        field_values,
        is_archived: base.is_archived,
        is_blocked: base.is_blocked,
        has_restricted_blockers: base.has_restricted_blockers,
        child_done_count: base.child_done_count,
        child_total_count: base.child_total_count,
        product_ids,
        feature_ids,
        blocked_by_ids,
        blocking_ids,
        related_ids,
        duplicate_of_id,
        child_ids,
        watcher_ids,
        checklist,
        product_contributions,
        capabilities,
        version: base.version,
        created_at: base.created_at,
        updated_at: base.updated_at,
    })
}

async fn load_contributions(
    conn: &mut PgConnection,
    caller: &Caller,
    item_id: Uuid,
    project_id_str: Option<&str>,
    has_features: bool,
) -> Result<Vec<ProductContribution>> {
    let product_read = access::PRODUCT_READ;
    let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();

    let direct_sql = format!(
        "SELECT wp.product_id::text FROM work_products wp
         JOIN products p ON p.org_id = wp.org_id AND p.id = wp.product_id
         WHERE wp.org_id = $1 AND wp.item_id = $5 AND ($3::boolean IS NOT NULL) AND {product_read}"
    );
    let direct: Vec<String> = sqlx::query_scalar(AssertSqlSafe(direct_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(item_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    for pid in direct {
        map.entry(pid).or_default().push("direct".to_owned());
    }

    if has_features {
        let feat_sql = format!(
            "SELECT DISTINCT f.product_id::text FROM work_features wf
             JOIN features f ON f.org_id = wf.org_id AND f.id = wf.feature_id
             JOIN products p ON p.org_id = f.org_id AND p.id = f.product_id
             WHERE wf.org_id = $1 AND wf.item_id = $5 AND ($3::boolean IS NOT NULL) AND {product_read}"
        );
        let feat_prods: Vec<String> = sqlx::query_scalar(AssertSqlSafe(feat_sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(item_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db)?;
        for pid in feat_prods {
            map.entry(pid).or_default().push("feature".to_owned());
        }
    }

    if let Some(pid_raw) = project_id_str
        && let Ok(project_id) = Uuid::parse_str(pid_raw)
    {
        let proj_sql = format!(
            "SELECT pp.product_id::text FROM project_products pp
             JOIN products p ON p.org_id = pp.org_id AND p.id = pp.product_id
             WHERE pp.org_id = $1 AND pp.project_id = $5 AND ($3::boolean IS NOT NULL) AND {product_read}
               AND (pp.mode = 'all' OR EXISTS (
                   SELECT 1 FROM project_product_items ppi
                   WHERE ppi.org_id = $1 AND ppi.project_id = pp.project_id
                     AND ppi.product_id = pp.product_id AND ppi.item_id = $6
               ))"
        );
        let proj_prods: Vec<String> = sqlx::query_scalar(AssertSqlSafe(proj_sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(project_id)
            .bind(item_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db)?;
        for pid in proj_prods {
            map.entry(pid).or_default().push("project".to_owned());
        }
    }

    Ok(map
        .into_iter()
        .map(|(product_id, reasons)| ProductContribution {
            product_id,
            reasons,
        })
        .collect())
}

/// Loads one authorized work item detail in a read transaction.
pub async fn get_item(pool: &PgPool, caller: &Caller, id: Uuid) -> Result<WorkItemDetail> {
    let mut tx = begin(pool, caller, false).await?;
    load_detail(&mut tx, caller, id).await
}

// Keep the original receipt values, but never replay access that has since been revoked.
pub(super) async fn replay_detail(
    conn: &mut PgConnection,
    caller: &Caller,
    mut saved: WorkItemDetail,
) -> Result<WorkItemDetail> {
    let live = load_detail(conn, caller, crate::parse_id(&saved.id, "id")?).await?;
    if saved.project_id != live.project_id {
        return Err(missing());
    }
    saved.capabilities = live.capabilities;
    saved.has_restricted_blockers = live.has_restricted_blockers;
    saved.parent_id = saved
        .parent_id
        .filter(|id| live.parent_id.as_ref() == Some(id));
    saved.duplicate_of_id = saved
        .duplicate_of_id
        .filter(|id| live.duplicate_of_id.as_ref() == Some(id));
    saved.product_ids.retain(|id| live.product_ids.contains(id));
    saved.feature_ids.retain(|id| live.feature_ids.contains(id));
    saved.child_ids.retain(|id| live.child_ids.contains(id));
    saved.related_ids.retain(|id| live.related_ids.contains(id));
    saved
        .blocking_ids
        .retain(|id| live.blocking_ids.contains(id));
    saved
        .blocked_by_ids
        .retain(|id| live.blocked_by_ids.contains(id));
    saved.watcher_ids.retain(|id| live.watcher_ids.contains(id));
    saved.product_contributions.retain_mut(|entry| {
        let Some(current) = live
            .product_contributions
            .iter()
            .find(|c| c.product_id == entry.product_id)
        else {
            return false;
        };
        entry
            .reasons
            .retain(|reason| current.reasons.contains(reason));
        !entry.reasons.is_empty()
    });
    for entry in &mut saved.checklist {
        entry.promoted_item_id = entry
            .promoted_item_id
            .take()
            .filter(|id| live.child_ids.contains(id));
    }
    Ok(saved)
}
