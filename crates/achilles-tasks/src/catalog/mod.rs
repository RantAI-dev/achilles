//! Product catalog, discovery opportunities, immutable release snapshots, and outcomes.
pub mod areas;
pub mod feature_refs;
pub mod features;
pub mod followups;
pub mod goals;
pub mod metrics;
pub mod opportunities;
pub mod opportunity_evidence;
pub mod outcomes;
pub mod release_confirm;
pub mod releases;

use crate::{Caller, Result, access, conflict, db, denied, invalid, missing, parse_id};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, OutboxError, insert_outbox_event};
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgConnection};
use uuid::Uuid;

/// Evaluates whether task `w` contributes to product `$2` in org `$1` via any of the three
/// attribution paths: direct product link, feature link, or project product link (`all` or `selected`).
pub(crate) const ITEM_CONTRIBUTES_TO_PRODUCT_SQL: &str = r"(
  EXISTS(SELECT 1 FROM work_products wp WHERE wp.org_id=$1 AND wp.item_id=w.id AND wp.product_id=$2)
  OR EXISTS(
    SELECT 1 FROM work_features wf
    JOIN features f ON f.org_id=wf.org_id AND f.id=wf.feature_id
    WHERE wf.org_id=$1 AND wf.item_id=w.id AND f.product_id=$2
  )
  OR (w.project_id IS NOT NULL AND (
    EXISTS(SELECT 1 FROM project_products pp WHERE pp.org_id=$1 AND pp.project_id=w.project_id AND pp.product_id=$2 AND pp.mode='all')
    OR EXISTS(SELECT 1 FROM project_product_items ppi WHERE ppi.org_id=$1 AND ppi.project_id=w.project_id AND ppi.product_id=$2 AND ppi.item_id=w.id)
  ))
)";

pub(crate) fn non_empty_trimmed(raw: &str, max_chars: usize, field: &str) -> Result<String> {
    let trimmed = raw.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > max_chars {
        return Err(invalid(field));
    }
    Ok(trimmed.to_owned())
}

pub(crate) fn check_len(raw: &str, max_chars: usize, field: &str) -> Result<()> {
    if raw.chars().count() > max_chars {
        return Err(invalid(field));
    }
    Ok(())
}

pub(crate) fn parse_date_req(raw: &str, field: &str) -> Result<String> {
    let bytes = raw.as_bytes();
    if bytes.len() != 10 || bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return Err(invalid(field));
    }
    let year: u32 = raw
        .get(0..4)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| invalid(field))?;
    let month: u32 = raw
        .get(5..7)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| invalid(field))?;
    let day: u32 = raw
        .get(8..10)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| invalid(field))?;
    if year < 1900 || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return Err(invalid(field));
    }
    let max_day = match month {
        4 | 6 | 9 | 11 => 30,
        2 => {
            let leap =
                (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400);
            if leap { 29 } else { 28 }
        }
        _ => 31,
    };
    if day > max_day {
        return Err(invalid(field));
    }
    Ok(raw.to_owned())
}

pub(crate) fn parse_date_opt(raw: Option<&str>, field: &str) -> Result<Option<String>> {
    raw.map(|s| parse_date_req(s, field)).transpose()
}

pub(crate) fn parse_unique_ids(raw: &[String], field: &str, max: usize) -> Result<Vec<Uuid>> {
    if raw.len() > max {
        return Err(invalid(field));
    }
    let mut ids = Vec::with_capacity(raw.len());
    for entry in raw {
        let id = parse_id(entry, field)?;
        if ids.contains(&id) {
            return Err(invalid(field));
        }
        ids.push(id);
    }
    Ok(ids)
}

pub(crate) async fn require_active_internal(
    conn: &mut PgConnection,
    org: Uuid,
    user: Uuid,
    field: &str,
) -> Result<()> {
    let ok = achilles_contacts::find_membership(conn, org, user)
        .await?
        .is_some_and(|m| m.can_manage_people());
    if !ok {
        return Err(invalid(field));
    }
    Ok(())
}

/// Checks caller can read the product, is not a guest, and the product is not archived.
pub(crate) async fn require_product_contribute(
    conn: &mut PgConnection,
    caller: &Caller,
    product_id: Uuid,
) -> Result<()> {
    let sql = format!(
        "SELECT p.is_archived FROM products p WHERE p.org_id=$1 AND p.id=$5 AND {}",
        access::PRODUCT_READ
    );
    let archived: bool = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(product_id)
        .fetch_optional(conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    if caller.is_guest() {
        return Err(denied());
    }
    if archived {
        return Err(conflict());
    }
    Ok(())
}

pub(crate) async fn can_read_product(
    conn: &mut PgConnection,
    caller: &Caller,
    product_id: Uuid,
) -> Result<bool> {
    let sql = format!(
        "SELECT EXISTS(SELECT 1 FROM products p WHERE p.org_id=$1 AND p.id=$5 AND {})",
        access::PRODUCT_READ
    );
    sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(product_id)
        .fetch_one(conn)
        .await
        .map_err(db)
}

pub(crate) async fn can_read_project(
    conn: &mut PgConnection,
    caller: &Caller,
    project_id: Uuid,
) -> Result<bool> {
    let sql = format!(
        "SELECT EXISTS(SELECT 1 FROM task_projects p WHERE p.org_id=$1 AND p.id=$5 AND {})",
        access::PROJECT_READ
    );
    sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(project_id)
        .fetch_one(conn)
        .await
        .map_err(db)
}

pub(crate) async fn can_read_item(
    conn: &mut PgConnection,
    caller: &Caller,
    item_id: Uuid,
) -> Result<bool> {
    let sql = format!(
        "SELECT EXISTS(SELECT 1 FROM tasks w WHERE w.org_id=$1 AND w.id=$5 AND {})",
        access::item_read()
    );
    sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(item_id)
        .fetch_one(conn)
        .await
        .map_err(db)
}

pub(crate) async fn item_contributes_to_product(
    conn: &mut PgConnection,
    org_id: Uuid,
    product_id: Uuid,
    item_id: Uuid,
) -> Result<bool> {
    let sql = format!(
        "SELECT EXISTS(SELECT 1 FROM tasks w WHERE w.org_id=$1 AND w.id=$3 AND {ITEM_CONTRIBUTES_TO_PRODUCT_SQL})"
    );
    sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(org_id)
        .bind(product_id)
        .bind(item_id)
        .fetch_one(conn)
        .await
        .map_err(db)
}

pub(crate) async fn emit_event(
    conn: &mut PgConnection,
    org_id: Uuid,
    event_type: &str,
    aggregate_type: &str,
    aggregate_id: Uuid,
    payload: Value,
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
            OutboxError::Db(e) => db(e),
            other => ApiError::new(ErrorCode::Internal).with_cause(other.to_string()),
        })
}

/// Validates P01 product archival preconditions: zero planned releases, zero active linked
/// projects, and zero open attributed work items. Does not archive linked projects.
pub async fn check_product_archivable(
    conn: &mut PgConnection,
    org_id: Uuid,
    product_id: Uuid,
) -> Result<()> {
    let has_planned_release: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM product_releases WHERE org_id=$1 AND product_id=$2 AND status='planned')",
    )
    .bind(org_id)
    .bind(product_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    if has_planned_release {
        return Err(conflict());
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
    let sql = format!(
        "SELECT EXISTS(
            SELECT 1 FROM tasks w
            WHERE w.org_id=$1 AND w.category NOT IN ('done','declined')
              AND {ITEM_CONTRIBUTES_TO_PRODUCT_SQL}
        )"
    );
    let has_open_work: bool = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(org_id)
        .bind(product_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db)?;
    if has_open_work {
        return Err(conflict());
    }
    Ok(())
}
