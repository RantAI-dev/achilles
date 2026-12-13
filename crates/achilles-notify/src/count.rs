//! The unread count a viewer sees: a row counts only when its source says the viewer may see its
//! target now (docs/notifications.md, "Unread count follows visibility").

use std::collections::HashMap;

use sqlx::Postgres;
use uuid::Uuid;

use crate::registry::NotificationRegistry;
use crate::source::{SourceError, TargetRef, Viewer};

type GroupRow = (String, String, Uuid, Option<Uuid>, i64);

/// One `(source, target)` group of unread notifications and its row count.
pub(crate) struct UnreadGroup {
    pub source: String,
    pub target: TargetRef,
    pub count: i64,
}

/// Queries unread notification counts grouped by `(source, target)` for `viewer`.
pub(crate) async fn unread_groups<'e, E>(
    executor: E,
    viewer: &Viewer,
) -> Result<Vec<UnreadGroup>, SourceError>
where
    E: sqlx::Executor<'e, Database = Postgres>,
{
    let groups: Vec<GroupRow> = sqlx::query_as(
        "SELECT source, target_type, target_id, target_parent_id, count(*)::bigint \
         FROM notifications \
         WHERE org_id = $1 AND recipient_id = $2 AND read_at IS NULL \
         GROUP BY 1, 2, 3, 4",
    )
    .bind(viewer.org_id)
    .bind(viewer.user_id)
    .fetch_all(executor)
    .await?;

    Ok(groups
        .into_iter()
        .map(|(source, target_type, id, parent_id, count)| UnreadGroup {
            source,
            target: TargetRef {
                target_type,
                id,
                parent_id,
            },
            count,
        })
        .collect())
}

/// Evaluates `source.visible` for each `(source, TargetRef)` pair, batching calls once per
/// registered source. Unregistered sources fail closed (`false`).
pub(crate) async fn resolve_visibility(
    registry: &NotificationRegistry,
    viewer: &Viewer,
    items: &[(String, TargetRef)],
) -> Result<Vec<bool>, SourceError> {
    if items.is_empty() {
        return Ok(Vec::new());
    }

    let mut by_source: HashMap<&str, Vec<(usize, TargetRef)>> = HashMap::new();
    for (idx, (source, target)) in items.iter().enumerate() {
        by_source
            .entry(source.as_str())
            .or_default()
            .push((idx, target.clone()));
    }

    let mut results = vec![false; items.len()];
    for (source_key, entries) in by_source {
        let Some(source) = registry.get(source_key) else {
            continue;
        };
        let targets: Vec<TargetRef> = entries.iter().map(|(_, t)| t.clone()).collect();
        let flags = source.visible(viewer, &targets).await?;
        if flags.len() != entries.len() {
            return Err(SourceError::Other(format!(
                "source {source_key} returned {} visibility flags for {} targets",
                flags.len(),
                entries.len()
            )));
        }
        for ((idx, _), visible) in entries.into_iter().zip(flags) {
            if let Some(slot) = results.get_mut(idx) {
                *slot = visible;
            }
        }
    }
    Ok(results)
}

/// Counts the unread rows of `viewer` that their sources show to `viewer`. A row of a source that
/// is not registered counts 0. A source that fails, or returns a flag per target of the wrong
/// length, fails the whole count: an error is never a count.
pub(crate) async fn visible_unread_count<'e, E>(
    executor: E,
    registry: &NotificationRegistry,
    viewer: &Viewer,
) -> Result<i64, SourceError>
where
    E: sqlx::Executor<'e, Database = Postgres>,
{
    let groups = unread_groups(executor, viewer).await?;
    let items: Vec<(String, TargetRef)> = groups
        .iter()
        .map(|g| (g.source.clone(), g.target.clone()))
        .collect();
    let flags = resolve_visibility(registry, viewer, &items).await?;

    let mut total: i64 = 0;
    for (group, visible) in groups.iter().zip(flags) {
        if visible {
            total = total.saturating_add(group.count);
        }
    }
    Ok(total)
}
