//! The unread count a viewer sees: a row counts only when its source says the viewer may see its
//! target now (docs/notifications.md, "Unread count follows visibility").

use std::collections::HashMap;

use sqlx::Postgres;
use uuid::Uuid;

use crate::registry::NotificationRegistry;
use crate::source::{SourceError, TargetRef, Viewer};

type GroupRow = (String, String, Uuid, Option<Uuid>, i64);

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

    let mut by_source: HashMap<String, Vec<(TargetRef, i64)>> = HashMap::new();
    for (source, target_type, id, parent_id, count) in groups {
        by_source.entry(source).or_default().push((
            TargetRef {
                target_type,
                id,
                parent_id,
            },
            count,
        ));
    }

    let mut total: i64 = 0;
    for (source_key, entries) in by_source {
        let Some(source) = registry.get(&source_key) else {
            continue;
        };
        let targets: Vec<TargetRef> = entries.iter().map(|(t, _)| t.clone()).collect();
        let flags = source.visible(viewer, &targets).await?;
        if flags.len() != entries.len() {
            return Err(SourceError::Other(format!(
                "source {source_key} returned {} visibility flags for {} targets",
                flags.len(),
                entries.len()
            )));
        }
        for ((_, count), visible) in entries.iter().zip(flags) {
            if visible {
                total = total.saturating_add(*count);
            }
        }
    }
    Ok(total)
}
