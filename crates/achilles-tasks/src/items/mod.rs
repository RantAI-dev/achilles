//! Work items domain services: CRUD, hierarchy, unified wait-graph cycle checks,
//! links, collaboration, checklist promotion, atomic bulk edit, and saved views.
pub mod actions;
pub mod approvals;
pub mod collab;
pub mod detail;
pub mod events;
mod explorer;
pub mod facets;
pub mod image_cleanup;
pub mod images;
pub mod links;
pub mod mentions;
pub mod mutations;
pub mod query;
pub mod rank;
pub mod types;
pub mod views;

use crate::{Caller, Result, access, conflict, db, invalid, missing};
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgConnection};
use uuid::Uuid;

pub const ALLOWED_CATEGORIES: &[&str] = &[
    "triage",
    "backlog",
    "todo",
    "in_progress",
    "in_review",
    "done",
    "declined",
];

pub const ALLOWED_PRIORITIES: &[&str] = &["low", "medium", "high", "urgent"];

pub const ALLOWED_LAYOUTS: &[&str] = &["list", "board", "timeline", "calendar", "table"];

pub const ALLOWED_GROUP_BY: &[&str] = &[
    "none", "category", "status", "priority", "assignee", "team", "project", "type", "product",
];

/// Validates a calendar date `YYYY-MM-DD`, including month lengths and leap years.
pub fn validate_date(raw: &str, field: &str) -> Result<()> {
    let bytes = raw.as_bytes();
    if bytes.len() != 10 || bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return Err(invalid(field));
    }
    let year = raw
        .get(0..4)
        .and_then(|s| s.parse::<i32>().ok())
        .ok_or_else(|| invalid(field))?;
    let month = raw
        .get(5..7)
        .and_then(|s| s.parse::<u32>().ok())
        .ok_or_else(|| invalid(field))?;
    let day = raw
        .get(8..10)
        .and_then(|s| s.parse::<u32>().ok())
        .ok_or_else(|| invalid(field))?;
    if !(1900..=9999).contains(&year) || !(1..=12).contains(&month) {
        return Err(invalid(field));
    }
    let is_leap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap => 29,
        2 => 28,
        _ => return Err(invalid(field)),
    };
    if day < 1 || day > max_day {
        return Err(invalid(field));
    }
    Ok(())
}

/// Validates an RFC 3339 UTC timestamp string (`YYYY-MM-DDTHH:MM:SS(.sss)?Z`).
pub fn validate_timestamp(raw: &str, field: &str) -> Result<()> {
    if raw.len() < 20 || raw.len() > 35 {
        return Err(invalid(field));
    }
    let Some((date_part, rest)) = raw.split_once('T') else {
        return Err(invalid(field));
    };
    validate_date(date_part, field)?;
    let Some(time_part) = rest.strip_suffix('Z') else {
        return Err(invalid(field));
    };
    let (hms, frac) = match time_part.split_once('.') {
        Some((h, f)) => (h, Some(f)),
        None => (time_part, None),
    };
    let hbytes = hms.as_bytes();
    if hbytes.len() != 8 || hbytes.get(2) != Some(&b':') || hbytes.get(5) != Some(&b':') {
        return Err(invalid(field));
    }
    let hour = hms
        .get(0..2)
        .and_then(|s| s.parse::<u32>().ok())
        .ok_or_else(|| invalid(field))?;
    let minute = hms
        .get(3..5)
        .and_then(|s| s.parse::<u32>().ok())
        .ok_or_else(|| invalid(field))?;
    let second = hms
        .get(6..8)
        .and_then(|s| s.parse::<u32>().ok())
        .ok_or_else(|| invalid(field))?;
    if hour > 23 || minute > 59 || second > 59 {
        return Err(invalid(field));
    }
    if let Some(f) = frac
        && (f.is_empty() || f.len() > 9 || !f.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err(invalid(field));
    }
    Ok(())
}

/// Checks `start_on <= due_on` when both calendar dates are present (lexicographic on ISO dates).
pub fn validate_date_range(
    start_on: Option<&str>,
    due_on: Option<&str>,
    field: &str,
) -> Result<()> {
    if let (Some(start), Some(due)) = (start_on, due_on)
        && start > due
    {
        return Err(invalid(field));
    }
    Ok(())
}

pub fn validate_category(value: &str, field: &str) -> Result<()> {
    if ALLOWED_CATEGORIES.contains(&value) {
        Ok(())
    } else {
        Err(invalid(field))
    }
}

pub fn validate_priority(value: &str, field: &str) -> Result<()> {
    if ALLOWED_PRIORITIES.contains(&value) {
        Ok(())
    } else {
        Err(invalid(field))
    }
}

pub fn validate_type_key(raw: &str, field: &str) -> Result<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    let len = trimmed.chars().count();
    if !(1..=60).contains(&len)
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
    {
        return Err(invalid(field));
    }
    Ok(trimmed)
}

pub fn validate_title(raw: &str, field: &str) -> Result<String> {
    let trimmed = raw.trim();
    let len = trimmed.chars().count();
    if !(1..=160).contains(&len) {
        return Err(invalid(field));
    }
    Ok(trimmed.to_owned())
}

pub fn validate_labels(labels: &[String], field: &str) -> Result<Vec<String>> {
    if labels.len() > 50 {
        return Err(invalid(field));
    }
    let mut out = Vec::with_capacity(labels.len());
    for raw in labels {
        let trimmed = raw.trim();
        let len = trimmed.chars().count();
        if !(1..=60).contains(&len) {
            return Err(invalid(field));
        }
        if !out.iter().any(|existing: &String| existing == trimmed) {
            out.push(trimmed.to_owned());
        }
    }
    Ok(out)
}

pub fn parse_sort(raw: &str, field: &str) -> Result<types::WorkItemSort> {
    let (descending, name) = match raw.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, raw),
    };
    let sort_field = match name {
        "dueOn" => types::SortField::DueOn,
        "createdAt" => types::SortField::CreatedAt,
        "updatedAt" => types::SortField::UpdatedAt,
        "priority" => types::SortField::Priority,
        "title" => types::SortField::Title,
        "key" => types::SortField::Key,
        "rank" => types::SortField::Rank,
        "id" => types::SortField::Id,
        _ => return Err(invalid(field)),
    };
    Ok(types::WorkItemSort {
        field: sort_field,
        descending,
    })
}

/// Allocates the next immutable key (`WRK-N` or `<PROJECT_KEY>-N`) inside the serialized write tx.
pub async fn next_key(conn: &mut PgConnection, org_id: Uuid, prefix: &str) -> Result<String> {
    let number: i64 = sqlx::query_scalar(
        "INSERT INTO work_key_counters (id, org_id, prefix, last_number)
         VALUES ($1, $2, $3, 1)
         ON CONFLICT (org_id, prefix)
         DO UPDATE SET last_number = work_key_counters.last_number + 1, updated_at = now()
         RETURNING last_number",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(prefix)
    .fetch_one(conn)
    .await
    .map_err(db)?;
    Ok(format!("{prefix}-{number}"))
}

/// Checks whether the sibling migration (`20270115110000`) has installed `features` & `work_features`.
pub async fn has_features_tables(conn: &mut PgConnection) -> Result<bool> {
    sqlx::query_scalar(
        "SELECT to_regclass('features') IS NOT NULL AND to_regclass('work_features') IS NOT NULL",
    )
    .fetch_one(conn)
    .await
    .map_err(db)
}

/// Verifies caller can read `project_id` and (when `require_active`) that it is active; returns its key.
pub async fn project_key_checked(
    conn: &mut PgConnection,
    caller: &Caller,
    project_id: Uuid,
    require_active: bool,
) -> Result<String> {
    let sql = format!(
        "SELECT p.key, p.state FROM task_projects p
         WHERE p.org_id = $1 AND p.id = $5 AND {}",
        access::PROJECT_READ
    );
    let (key, state): (String, String) = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(project_id)
        .fetch_optional(conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    if require_active && state != "active" {
        return Err(conflict());
    }
    Ok(key)
}

/// Verifies caller can read `product_id` and (unless `allow_archived`) that it is not archived.
pub async fn product_checked(
    conn: &mut PgConnection,
    caller: &Caller,
    product_id: Uuid,
    allow_archived: bool,
) -> Result<()> {
    let sql = format!(
        "SELECT p.is_archived FROM products p
         WHERE p.org_id = $1 AND p.id = $5 AND {}",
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
    if archived && !allow_archived {
        return Err(conflict());
    }
    Ok(())
}

/// Verifies `feature_id` exists in the sibling `features` table, its product is readable, and active.
pub async fn feature_checked(
    conn: &mut PgConnection,
    caller: &Caller,
    feature_id: Uuid,
    allow_archived: bool,
) -> Result<()> {
    if !has_features_tables(conn).await? {
        return Err(missing());
    }
    let sql = format!(
        "SELECT p.is_archived FROM features f
         JOIN products p ON p.org_id = f.org_id AND p.id = f.product_id
         WHERE f.org_id = $1 AND f.id = $5 AND {}",
        access::PRODUCT_READ
    );
    let archived: bool = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(feature_id)
        .fetch_optional(conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    if archived && !allow_archived {
        return Err(conflict());
    }
    Ok(())
}

pub async fn team_exists(conn: &mut PgConnection, org_id: Uuid, team_id: Uuid) -> Result<()> {
    // Lock the target team FOR KEY SHARE before any task row lock so concurrent
    // team deletion (which locks teams FOR UPDATE then tasks) cannot deadlock.
    let exists: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM teams WHERE org_id = $1 AND id = $2 FOR KEY SHARE")
            .bind(org_id)
            .bind(team_id)
            .fetch_optional(conn)
            .await
            .map_err(db)?;
    if exists.is_none() {
        return Err(missing());
    }
    Ok(())
}

/// Verifies `user_id` is an active org member and has read access to `project_id` (if any).
pub async fn assignee_checked(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    project_id: Option<Uuid>,
    field: &str,
) -> Result<()> {
    let membership = achilles_contacts::find_membership(&mut *conn, org_id, user_id)
        .await?
        .filter(|m| m.status == achilles_contacts::MembershipStatus::Active)
        .ok_or_else(|| invalid(field))?;
    if let Some(pid) = project_id {
        let is_guest = !membership.can_manage_people();
        let is_admin: bool = sqlx::query_scalar(
            "SELECT role IN ('owner', 'admin') FROM org_members WHERE org_id = $1 AND user_id = $2",
        )
        .bind(org_id)
        .bind(user_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .unwrap_or(false);
        let sql = format!(
            "SELECT EXISTS (SELECT 1 FROM task_projects p WHERE p.org_id = $1 AND p.id = $5 AND {})",
            access::PROJECT_READ
        );
        let can_access: bool = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
            .bind(org_id)
            .bind(user_id)
            .bind(is_admin)
            .bind(is_guest)
            .bind(pid)
            .fetch_one(conn)
            .await
            .map_err(db)?;
        if !can_access {
            return Err(conflict());
        }
    }
    Ok(())
}

/// Depth of `item_id` in the hierarchy (0 = root, 1 = child, 2 = grandchild).
pub async fn item_depth(conn: &mut PgConnection, org_id: Uuid, item_id: Uuid) -> Result<i32> {
    let depth: i32 = sqlx::query_scalar(
        "WITH RECURSIVE anc(id, parent_id, depth, path) AS (
            SELECT id, parent_id, 0, ARRAY[id]
            FROM tasks WHERE org_id = $1 AND id = $2
            UNION ALL
            SELECT t.id, t.parent_id, a.depth + 1, a.path || t.id
            FROM tasks t
            JOIN anc a ON t.org_id = $1 AND t.id = a.parent_id
            WHERE NOT (t.id = ANY(a.path)) AND a.depth < 16
        )
        SELECT COALESCE(MAX(depth), 0) FROM anc",
    )
    .bind(org_id)
    .bind(item_id)
    .fetch_one(conn)
    .await
    .map_err(db)?;
    Ok(depth)
}

/// Maximum downward distance from `item_id` to any descendant (0 = leaf).
pub async fn subtree_height(conn: &mut PgConnection, org_id: Uuid, item_id: Uuid) -> Result<i32> {
    let height: i32 = sqlx::query_scalar(
        "WITH RECURSIVE desc_tree(id, depth, path) AS (
            SELECT id, 0, ARRAY[id]
            FROM tasks WHERE org_id = $1 AND id = $2
            UNION ALL
            SELECT t.id, d.depth + 1, d.path || t.id
            FROM tasks t
            JOIN desc_tree d ON t.org_id = $1 AND t.parent_id = d.id
            WHERE NOT (t.id = ANY(d.path)) AND d.depth < 16
        )
        SELECT COALESCE(MAX(depth), 0) FROM desc_tree",
    )
    .bind(org_id)
    .bind(item_id)
    .fetch_one(conn)
    .await
    .map_err(db)?;
    Ok(height)
}

/// Checks whether `target` is reachable from `start` in the unified wait graph across the entire org
/// (including private items): hierarchy edges `parent -> child` AND dependency edges `item -> prereq`.
pub async fn wait_graph_reaches(
    conn: &mut PgConnection,
    org_id: Uuid,
    start: Uuid,
    target: Uuid,
    ignore_parent_child: Option<Uuid>,
    ignore_requires_source: Option<Uuid>,
) -> Result<bool> {
    if start == target {
        return Ok(true);
    }
    sqlx::query_scalar(
        "WITH RECURSIVE edges(src, dst) AS (
            SELECT parent_id, id
            FROM tasks
            WHERE org_id = $1
              AND parent_id IS NOT NULL
              AND ($4::uuid IS NULL OR id <> $4)
            UNION ALL
            SELECT source_id, target_id
            FROM work_relations
            WHERE org_id = $1
              AND kind = 'requires'
              AND ($5::uuid IS NULL OR source_id <> $5)
        ),
        walk(node, path) AS (
            SELECT dst, ARRAY[$2::uuid, dst]
            FROM edges
            WHERE src = $2
            UNION ALL
            SELECT e.dst, w.path || e.dst
            FROM edges e
            JOIN walk w ON e.src = w.node
            WHERE NOT (e.dst = ANY(w.path))
        )
        SELECT EXISTS (SELECT 1 FROM walk WHERE node = $3)",
    )
    .bind(org_id)
    .bind(start)
    .bind(target)
    .bind(ignore_parent_child)
    .bind(ignore_requires_source)
    .fetch_one(conn)
    .await
    .map_err(db)
}

/// Recomputes derived category for an Epic parent from its active direct children.
pub async fn recompute_epic_category(
    conn: &mut PgConnection,
    org_id: Uuid,
    parent_id: Uuid,
) -> Result<()> {
    let type_key: Option<String> =
        sqlx::query_scalar("SELECT type_key FROM tasks WHERE org_id = $1 AND id = $2")
            .bind(org_id)
            .bind(parent_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db)?;
    if type_key.as_deref() != Some("epic") {
        return Ok(());
    }
    let categories: Vec<String> = sqlx::query_scalar(
        "SELECT category FROM tasks
         WHERE org_id = $1 AND parent_id = $2 AND NOT is_archived AND category <> 'declined'",
    )
    .bind(org_id)
    .bind(parent_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    let next_cat = if categories.is_empty() {
        "todo"
    } else if categories.iter().all(|c| c == "done") {
        "done"
    } else if categories
        .iter()
        .all(|c| matches!(c.as_str(), "triage" | "backlog" | "todo"))
    {
        "todo"
    } else {
        "in_progress"
    };
    sqlx::query(
        "UPDATE tasks SET category = $3, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND category <> $3",
    )
    .bind(org_id)
    .bind(parent_id)
    .bind(next_cat)
    .execute(conn)
    .await
    .map_err(db)?;
    Ok(())
}

/// Appends one row to `work_history`.
#[allow(clippy::too_many_arguments, reason = "history row fields")]
pub async fn record_history(
    conn: &mut PgConnection,
    org_id: Uuid,
    item_id: Uuid,
    actor_id: Uuid,
    event: &str,
    version: i64,
    reason: Option<&str>,
    comment_id: Option<Uuid>,
    payload: Value,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO work_history (id, org_id, item_id, actor_id, event, version, reason, comment_id, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(item_id)
    .bind(actor_id)
    .bind(event)
    .bind(version)
    .bind(reason)
    .bind(comment_id)
    .bind(sqlx::types::Json(payload))
    .execute(conn)
    .await
    .map_err(db)?;
    Ok(())
}

// Readiness is independent of the viewer's permission to inspect each prerequisite.
pub(crate) const ACTIVE_BLOCKER: &str = "(EXISTS (
    SELECT 1 FROM work_relations r
    JOIN tasks t ON t.org_id = r.org_id AND t.id = r.target_id
    WHERE r.org_id = w.org_id AND r.source_id = w.id AND r.kind = 'requires'
      AND NOT t.is_archived AND t.category NOT IN ('done', 'declined')
) OR EXISTS (
    SELECT 1 FROM work_approval_links al
    WHERE al.org_id = w.org_id AND al.item_id = w.id AND al.status <> 'approved'
) OR EXISTS (
    WITH RECURSIVE subtree(id, depth, path) AS (
        SELECT c.id, 1, ARRAY[c.id]
        FROM tasks c
        WHERE c.org_id = w.org_id AND c.parent_id = w.id AND NOT c.is_archived
        UNION ALL
        SELECT c.id, s.depth + 1, s.path || c.id
        FROM tasks c
        JOIN subtree s ON c.org_id = w.org_id AND c.parent_id = s.id
        WHERE NOT c.is_archived AND NOT (c.id = ANY(s.path)) AND s.depth < 16
    )
    SELECT 1 FROM subtree s
    JOIN tasks d ON d.org_id = w.org_id AND d.id = s.id
    WHERE NOT d.is_archived AND (
        d.category NOT IN ('done', 'declined')
        OR EXISTS (
            SELECT 1 FROM work_approval_links al
            WHERE al.org_id = w.org_id AND al.item_id = d.id AND al.status <> 'approved'
        )
        OR EXISTS (
            SELECT 1 FROM work_relations r
            JOIN tasks t ON t.org_id = r.org_id AND t.id = r.target_id
            WHERE r.org_id = w.org_id AND r.source_id = d.id AND r.kind = 'requires'
              AND NOT t.is_archived AND t.category NOT IN ('done', 'declined')
        )
    )
))";

pub async fn has_active_blocker(
    conn: &mut PgConnection,
    org_id: Uuid,
    item_id: Uuid,
) -> Result<bool> {
    let sql = format!("SELECT {ACTIVE_BLOCKER} FROM tasks w WHERE w.org_id = $1 AND w.id = $2");
    sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(org_id)
        .bind(item_id)
        .fetch_one(conn)
        .await
        .map_err(db)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn date_validation_handles_leap_years_and_bad_dates() {
        assert!(validate_date("2026-12-10", "/dueOn").is_ok());
        assert!(validate_date("2024-02-29", "/dueOn").is_ok());
        assert!(validate_date("2026-02-29", "/dueOn").is_err());
        assert!(validate_date("2026-02-30", "/dueOn").is_err());
        assert!(validate_date("2026-13-01", "/dueOn").is_err());
        assert!(validate_date("not-a-date", "/dueOn").is_err());
    }

    #[test]
    fn timestamp_validation_accepts_utc_rfc3339() {
        assert!(validate_timestamp("2026-11-11T08:30:00.000Z", "/publishedAt").is_ok());
        assert!(validate_timestamp("2026-11-11T08:30:00Z", "/publishedAt").is_ok());
        assert!(validate_timestamp("2026-02-30T08:30:00.000Z", "/publishedAt").is_err());
        assert!(validate_timestamp("2026-11-11 08:30:00Z", "/publishedAt").is_err());
    }
}
