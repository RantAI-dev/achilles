//! Structural and lifecycle actions on work items: move, reparent, and workflow transition.
use crate::{
    Caller, Result, access, begin, conflict, db, denied, invalid,
    items::{
        assignee_checked, detail, has_active_blocker, item_depth, project_key_checked,
        recompute_epic_category, record_history, subtree_height, team_exists,
        types::{MoveWorkItem, ReparentWorkItem, TransitionWorkItem, WorkItemDetail},
        validate_category, wait_graph_reaches,
    },
    parse_id,
    receipt::Receipt,
};
use sqlx::PgPool;
use uuid::Uuid;

/// Moves a standalone work item to another project/team context while preserving its key.
pub async fn move_item(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    idempotency_key: Option<&str>,
    input: MoveWorkItem,
) -> Result<WorkItemDetail> {
    if input.expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }
    let route = format!("/work-items/{id}/move");
    let receipt = idempotency_key
        .map(|k| Receipt::new(caller, &route, k, &input))
        .transpose()?;

    let mut tx = begin(pool, caller, true).await?;
    if let Some(ref r) = receipt
        && let Some(saved) = r.replay::<WorkItemDetail>(&mut tx).await?
    {
        return super::detail::replay_detail(&mut tx, caller, saved).await;
    }
    if caller.is_guest() {
        return Err(denied());
    }
    access::item(&mut tx, caller, id, true).await?;

    let dest_project = input
        .project_id
        .as_deref()
        .map(|s| parse_id(s, "/projectId"))
        .transpose()?;
    let dest_team = input
        .team_id
        .as_deref()
        .map(|s| parse_id(s, "/teamId"))
        .transpose()?;

    if let Some(pid) = dest_project {
        let _ = project_key_checked(&mut tx, caller, pid, true).await?;
    }
    if let Some(tid) = dest_team {
        team_exists(&mut tx, caller.org_id, tid).await?;
    }

    let (version, parent_id, assignee_id, is_archived): (i64, Option<Uuid>, Option<Uuid>, bool) =
        sqlx::query_as(
            "SELECT version, parent_id, assignee_id, is_archived
             FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
        )
        .bind(caller.org_id)
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;

    if is_archived || version != input.expected_version {
        return Err(conflict());
    }
    let has_children: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM tasks WHERE org_id = $1 AND parent_id = $2)",
    )
    .bind(caller.org_id)
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if parent_id.is_some() || has_children {
        return Err(conflict());
    }

    if let Some(assignee_id) = assignee_id {
        assignee_checked(
            &mut tx,
            caller.org_id,
            assignee_id,
            dest_project,
            "/projectId",
        )
        .await?;
    }

    let planned: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM release_items i JOIN product_releases r
           ON r.org_id=i.org_id AND r.id=i.release_id
           WHERE i.org_id=$1 AND i.item_id=$2 AND r.status='planned')",
    )
    .bind(caller.org_id)
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if planned {
        return Err(conflict());
    }

    // Both associations reference the old project through a composite foreign key.
    sqlx::query("DELETE FROM work_sprint_items WHERE org_id = $1 AND item_id = $2")
        .bind(caller.org_id)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    sqlx::query("DELETE FROM project_product_items WHERE org_id = $1 AND item_id = $2")
        .bind(caller.org_id)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;

    let updated = sqlx::query(
        "UPDATE tasks
         SET project_id = $3, team_id = $4,
             team_detached = CASE WHEN $4::uuid IS NOT NULL THEN false ELSE team_detached END,
             version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $5",
    )
    .bind(caller.org_id)
    .bind(id)
    .bind(dest_project)
    .bind(dest_team)
    .bind(input.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    record_history(
        &mut tx,
        caller.org_id,
        id,
        caller.user_id,
        "moved",
        input.expected_version + 1,
        None,
        None,
        serde_json::json!({ "projectId": dest_project, "teamId": dest_team }),
    )
    .await?;
    caller
        .audit(
            &mut tx,
            "work.item_moved",
            "work_item",
            id,
            serde_json::json!({ "projectId": dest_project, "teamId": dest_team }),
        )
        .await?;

    let item = detail::load_detail(&mut tx, caller, id).await?;
    if let Some(ref r) = receipt {
        r.save(&mut tx, &item).await?;
    }
    tx.commit().await.map_err(db)?;
    Ok(item)
}

/// Reparents an item within the same project scope, enforcing max 3 levels and unified acyclicity.
pub async fn reparent_item(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    idempotency_key: Option<&str>,
    input: ReparentWorkItem,
) -> Result<WorkItemDetail> {
    if input.expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }
    let route = format!("/work-items/{id}/reparent");
    let receipt = idempotency_key
        .map(|k| Receipt::new(caller, &route, k, &input))
        .transpose()?;

    let mut tx = begin(pool, caller, true).await?;
    if let Some(ref r) = receipt
        && let Some(saved) = r.replay::<WorkItemDetail>(&mut tx).await?
    {
        return super::detail::replay_detail(&mut tx, caller, saved).await;
    }
    if caller.is_guest() {
        return Err(denied());
    }
    access::item(&mut tx, caller, id, true).await?;

    let new_parent = input
        .parent_id
        .as_deref()
        .map(|s| parse_id(s, "/parentId"))
        .transpose()?;

    let (version, project_id, old_parent, type_key, is_archived): (
        i64,
        Option<Uuid>,
        Option<Uuid>,
        String,
        bool,
    ) = sqlx::query_as(
        "SELECT version, project_id, parent_id, type_key, is_archived
         FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    if is_archived || version != input.expected_version {
        return Err(conflict());
    }

    if let Some(pid) = new_parent {
        if type_key == "epic" || pid == id {
            return Err(conflict());
        }
        access::item(&mut tx, caller, pid, true).await?;
        let (p_project, p_type, p_cat, p_archived): (Option<Uuid>, String, String, bool) =
            sqlx::query_as(
                "SELECT project_id, type_key, category, is_archived
                 FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
            )
            .bind(caller.org_id)
            .bind(pid)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
        if p_archived || p_type == "approval" || p_project != project_id {
            return Err(conflict());
        }
        if matches!(p_cat.as_str(), "done" | "declined") && p_type != "epic" {
            return Err(conflict());
        }
        let parent_depth = item_depth(&mut tx, caller.org_id, pid).await?;
        let moved_height = subtree_height(&mut tx, caller.org_id, id).await?;
        if parent_depth + 1 + moved_height > 2 {
            return Err(conflict());
        }
        // Adding edge pid -> id creates a cycle iff id can already reach pid in the wait graph.
        if wait_graph_reaches(&mut tx, caller.org_id, id, pid, Some(id), None).await? {
            return Err(conflict());
        }
    }

    let updated = sqlx::query(
        "UPDATE tasks
         SET parent_id = $3, version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $4",
    )
    .bind(caller.org_id)
    .bind(id)
    .bind(new_parent)
    .bind(input.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    if let Some(old_pid) = old_parent {
        recompute_epic_category(&mut tx, caller.org_id, old_pid).await?;
    }
    if let Some(new_pid) = new_parent {
        recompute_epic_category(&mut tx, caller.org_id, new_pid).await?;
    }

    record_history(
        &mut tx,
        caller.org_id,
        id,
        caller.user_id,
        "reparented",
        input.expected_version + 1,
        None,
        None,
        serde_json::json!({ "parentId": new_parent }),
    )
    .await?;
    caller
        .audit(
            &mut tx,
            "work.item_reparented",
            "work_item",
            id,
            serde_json::json!({ "parentId": new_parent }),
        )
        .await?;

    let item = detail::load_detail(&mut tx, caller, id).await?;
    if let Some(ref r) = receipt {
        r.save(&mut tx, &item).await?;
    }
    tx.commit().await.map_err(db)?;
    Ok(item)
}

/// Transitions an item's category, enforcing blocker guards and Epic derivation rules.
pub async fn transition_item(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    idempotency_key: Option<&str>,
    input: TransitionWorkItem,
) -> Result<WorkItemDetail> {
    if input.expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }
    validate_category(&input.category, "/category")?;
    let reason = input
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if reason.as_ref().is_some_and(|r| r.chars().count() > 500) {
        return Err(invalid("/reason"));
    }

    let route = format!("/work-items/{id}/transition");
    let receipt = idempotency_key
        .map(|k| Receipt::new(caller, &route, k, &input))
        .transpose()?;

    let mut tx = begin(pool, caller, true).await?;
    if let Some(ref r) = receipt
        && let Some(saved) = r.replay::<WorkItemDetail>(&mut tx).await?
    {
        return super::detail::replay_detail(&mut tx, caller, saved).await;
    }
    access::item(&mut tx, caller, id, true).await?;

    let (version, type_key, old_category, parent_id, is_archived): (
        i64,
        String,
        String,
        Option<Uuid>,
        bool,
    ) = sqlx::query_as(
        "SELECT version, type_key, category, parent_id, is_archived
         FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    if is_archived
        || matches!(type_key.as_str(), "epic" | "approval")
        || version != input.expected_version
    {
        return Err(conflict());
    }
    let stage = |category: &str| match category {
        "in_progress" => 1,
        "in_review" => 2,
        "done" => 3,
        _ => 0,
    };
    let from = stage(&old_category);
    let to = stage(&input.category);
    if matches!(old_category.as_str(), "done" | "declined") {
        if input.category != "in_review" {
            return Err(conflict());
        }
        if reason.is_none() {
            return Err(invalid("/reason"));
        }
    } else if to > from + 1 && !(type_key == "task" && input.category == "done") {
        // Legacy quick completion is available for ordinary tasks only.
        return Err(conflict());
    }
    if to > from && has_active_blocker(&mut tx, caller.org_id, id).await? {
        return Err(conflict());
    }

    let updated = sqlx::query(
        "UPDATE tasks
         SET category = $3, version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $4",
    )
    .bind(caller.org_id)
    .bind(id)
    .bind(&input.category)
    .bind(input.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    if let Some(pid) = parent_id {
        recompute_epic_category(&mut tx, caller.org_id, pid).await?;
    }

    let event = if input.category == "done" {
        "completed"
    } else if matches!(old_category.as_str(), "done" | "declined")
        && !matches!(input.category.as_str(), "done" | "declined")
    {
        "reopened"
    } else {
        "transitioned"
    };

    record_history(
        &mut tx,
        caller.org_id,
        id,
        caller.user_id,
        event,
        input.expected_version + 1,
        reason.as_deref(),
        None,
        serde_json::json!({ "fromCategory": old_category, "toCategory": input.category }),
    )
    .await?;
    caller
        .audit(
            &mut tx,
            "work.item_transitioned",
            "work_item",
            id,
            serde_json::json!({ "fromCategory": old_category, "toCategory": input.category }),
        )
        .await?;
    crate::items::events::emit_item_transitioned(
        &mut tx,
        caller.org_id,
        id,
        caller.user_id,
        &input.category,
        input.expected_version + 1,
    )
    .await?;

    let item = detail::load_detail(&mut tx, caller, id).await?;
    if let Some(ref r) = receipt {
        r.save(&mut tx, &item).await?;
    }
    tx.commit().await.map_err(db)?;
    Ok(item)
}
