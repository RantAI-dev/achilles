//! Replaces direct product, feature, blocker, related, and duplicate links on a work item.
use std::collections::HashSet;

use crate::{
    Caller, Result, access, begin, conflict, db, denied, invalid,
    items::{
        feature_checked, has_features_tables, product_checked, query, record_history,
        types::{ReplaceWorkLinks, WorkItemDetail},
        wait_graph_reaches,
    },
    missing, parse_id,
};
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

fn dedup_ids(values: &[String], field: &str) -> Result<Vec<Uuid>> {
    if values.len() > 200 {
        return Err(invalid(field));
    }
    let mut out = Vec::with_capacity(values.len());
    for raw in values {
        let id = parse_id(raw, field)?;
        if !out.contains(&id) {
            out.push(id);
        }
    }
    Ok(out)
}

/// Replaces all manageable link sets on a work item atomically.
/// Refuses replacement with `409 conflict` if it would drop links invisible to the caller,
/// violate unified wait-graph acyclicity, link an Epic as blocker, or chain duplicates.
pub async fn replace_links(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    input: ReplaceWorkLinks,
) -> Result<WorkItemDetail> {
    if input.expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }

    let mut tx = begin(pool, caller, true).await?;
    if caller.is_guest() {
        return Err(denied());
    }
    access::item(&mut tx, caller, id, true).await?;

    let (version, is_archived): (i64, bool) = sqlx::query_as(
        "SELECT version, is_archived FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    if is_archived || version != input.expected_version {
        return Err(conflict());
    }

    let product_ids = dedup_ids(&input.product_ids, "/productIds")?;
    let feature_ids = dedup_ids(&input.feature_ids, "/featureIds")?;
    let blocked_by_ids = dedup_ids(&input.blocked_by_ids, "/blockedByIds")?;
    let related_ids = dedup_ids(&input.related_ids, "/relatedIds")?;
    let duplicate_of_id = input
        .duplicate_of_id
        .as_deref()
        .map(|s| parse_id(s, "/duplicateOfId"))
        .transpose()?;

    if blocked_by_ids.contains(&id) || related_ids.contains(&id) || duplicate_of_id == Some(id) {
        return Err(conflict());
    }

    let has_features = has_features_tables(&mut tx).await?;
    let product_read = access::PRODUCT_READ;
    let item_read = access::item_read();

    // Guard against dropping invisible existing links (C02).
    let hidden_product: bool = sqlx::query_scalar(AssertSqlSafe(
        format!(
            "SELECT EXISTS (
                SELECT 1 FROM work_products wp
                JOIN products p ON p.org_id = wp.org_id AND p.id = wp.product_id
                WHERE wp.org_id = $1 AND wp.item_id = $5 AND ($3::boolean IS NOT NULL) AND NOT ({product_read})
            )"
        )
        .as_str(),
    ))
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(caller.is_org_admin())
    .bind(caller.is_guest())
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if hidden_product {
        return Err(conflict());
    }

    if has_features {
        let hidden_feature: bool = sqlx::query_scalar(AssertSqlSafe(
            format!(
                "SELECT EXISTS (
                    SELECT 1 FROM work_features wf
                    JOIN features f ON f.org_id = wf.org_id AND f.id = wf.feature_id
                    JOIN products p ON p.org_id = f.org_id AND p.id = f.product_id
                    WHERE wf.org_id = $1 AND wf.item_id = $5 AND ($3::boolean IS NOT NULL) AND NOT ({product_read})
                )"
            )
            .as_str(),
        ))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if hidden_feature {
            return Err(conflict());
        }
    }

    let hidden_relation: bool = sqlx::query_scalar(AssertSqlSafe(
        format!(
            "SELECT EXISTS (
                SELECT 1 FROM work_relations r
                JOIN tasks w ON w.org_id = r.org_id AND w.id = CASE
                    WHEN r.source_id = $5 THEN r.target_id
                    ELSE r.source_id
                END
                WHERE r.org_id = $1
                  AND ($3::boolean IS NOT NULL)
                  AND ((r.source_id = $5 AND r.kind IN ('requires', 'duplicate_of', 'related'))
                    OR (r.target_id = $5 AND r.kind = 'related'))
                  AND NOT ({item_read})
            )"
        )
        .as_str(),
    ))
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(caller.is_org_admin())
    .bind(caller.is_guest())
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if hidden_relation {
        return Err(conflict());
    }

    // Existing direct products & features may stay linked even if archived; new ones must be active.
    let existing_products: HashSet<Uuid> = sqlx::query_scalar(
        "SELECT product_id FROM work_products WHERE org_id = $1 AND item_id = $2",
    )
    .bind(caller.org_id)
    .bind(id)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?
    .into_iter()
    .collect();

    for &pid in &product_ids {
        product_checked(&mut tx, caller, pid, existing_products.contains(&pid)).await?;
    }

    let existing_features: HashSet<Uuid> = if has_features {
        sqlx::query_scalar(
            "SELECT feature_id FROM work_features WHERE org_id = $1 AND item_id = $2",
        )
        .bind(caller.org_id)
        .bind(id)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?
        .into_iter()
        .collect()
    } else {
        HashSet::new()
    };

    for &fid in &feature_ids {
        feature_checked(&mut tx, caller, fid, existing_features.contains(&fid)).await?;
    }

    // Validate blockers: readable, non-Epic, no cycle across hierarchy + dependencies.
    let target_type_sql = format!(
        "SELECT w.type_key FROM tasks w
         WHERE w.org_id = $1 AND w.id = $5 AND ($3::boolean IS NOT NULL) AND {item_read}"
    );
    for &blocker_id in &blocked_by_ids {
        let b_type: String = sqlx::query_scalar(AssertSqlSafe(target_type_sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(blocker_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
        if b_type == "epic" {
            return Err(conflict());
        }
        // Adding edge id -> blocker_id forms a cycle iff blocker_id can reach id without id's old requires edges.
        if wait_graph_reaches(&mut tx, caller.org_id, blocker_id, id, None, Some(id)).await? {
            return Err(conflict());
        }
    }

    // Validate related peers are readable.
    for &rel_id in &related_ids {
        access::item(&mut tx, caller, rel_id, false).await?;
    }

    // Validate duplicateOf: readable, target is not itself a duplicate, and id has no incoming duplicate_of.
    if let Some(dup_id) = duplicate_of_id {
        access::item(&mut tx, caller, dup_id, false).await?;
        let target_is_dup: bool = sqlx::query_scalar(
            "SELECT EXISTS (
                SELECT 1 FROM work_relations
                WHERE org_id = $1 AND source_id = $2 AND kind = 'duplicate_of'
            )",
        )
        .bind(caller.org_id)
        .bind(dup_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        let has_incoming_dup: bool = sqlx::query_scalar(
            "SELECT EXISTS (
                SELECT 1 FROM work_relations
                WHERE org_id = $1 AND target_id = $2 AND kind = 'duplicate_of'
            )",
        )
        .bind(caller.org_id)
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if target_is_dup || has_incoming_dup {
            return Err(conflict());
        }
    }

    // Bump version first under optimistic lock.
    let updated = sqlx::query(
        "UPDATE tasks SET version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(id)
    .bind(input.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    // Replace work_products.
    sqlx::query("DELETE FROM work_products WHERE org_id = $1 AND item_id = $2")
        .bind(caller.org_id)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    for pid in product_ids {
        sqlx::query(
            "INSERT INTO work_products (id, org_id, item_id, product_id) VALUES ($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(pid)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    // Replace work_features (only when sibling migration table exists).
    if has_features {
        sqlx::query("DELETE FROM work_features WHERE org_id = $1 AND item_id = $2")
            .bind(caller.org_id)
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        for fid in feature_ids {
            sqlx::query(
                "INSERT INTO work_features (id, org_id, item_id, feature_id) VALUES ($1, $2, $3, $4)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(id)
            .bind(fid)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
    }

    // Symmetric edges affect both editors. Only bump peers whose effective set changed.
    let previous: Vec<Uuid> = sqlx::query_scalar(
        "SELECT CASE WHEN source_id=$2 THEN target_id ELSE source_id END
         FROM work_relations WHERE org_id=$1 AND kind='related' AND (source_id=$2 OR target_id=$2)",
    )
    .bind(caller.org_id)
    .bind(id)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?;
    let mut changed = previous
        .into_iter()
        .collect::<std::collections::BTreeSet<_>>();
    for peer in &related_ids {
        if !changed.remove(peer) {
            changed.insert(*peer);
        }
    }
    for peer in changed {
        let version = sqlx::query_scalar(
            "UPDATE tasks SET version=version+1, updated_at=now()
            WHERE org_id=$1 AND id=$2 RETURNING version",
        )
        .bind(caller.org_id)
        .bind(peer)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        record_history(
            &mut tx,
            caller.org_id,
            peer,
            caller.user_id,
            "links_updated",
            version,
            None,
            None,
            serde_json::json!({}),
        )
        .await?;
        caller
            .audit(
                &mut tx,
                "work.item_links_changed",
                "work_item",
                peer,
                serde_json::json!({}),
            )
            .await?;
    }
    // Replace work_relations managed from this item.
    sqlx::query(
        "DELETE FROM work_relations
         WHERE org_id = $1
           AND ((source_id = $2 AND kind IN ('requires', 'duplicate_of', 'related'))
             OR (target_id = $2 AND kind = 'related'))",
    )
    .bind(caller.org_id)
    .bind(id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    for blocker_id in blocked_by_ids {
        sqlx::query(
            "INSERT INTO work_relations (id, org_id, source_id, target_id, kind)
             VALUES ($1, $2, $3, $4, 'requires')",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(blocker_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    for rel_id in related_ids {
        let (src, dst) = if id < rel_id {
            (id, rel_id)
        } else {
            (rel_id, id)
        };
        sqlx::query(
            "INSERT INTO work_relations (id, org_id, source_id, target_id, kind)
             VALUES ($1, $2, $3, $4, 'related')",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(src)
        .bind(dst)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    if let Some(dup_id) = duplicate_of_id {
        sqlx::query(
            "INSERT INTO work_relations (id, org_id, source_id, target_id, kind)
             VALUES ($1, $2, $3, $4, 'duplicate_of')",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(dup_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    record_history(
        &mut tx,
        caller.org_id,
        id,
        caller.user_id,
        "links_updated",
        input.expected_version + 1,
        None,
        None,
        serde_json::json!({}),
    )
    .await?;
    caller
        .audit(
            &mut tx,
            "work.item_links_changed",
            "work_item",
            id,
            serde_json::json!({}),
        )
        .await?;

    let detail = query::load_detail(&mut tx, caller, id).await?;
    tx.commit().await.map_err(db)?;
    Ok(detail)
}
