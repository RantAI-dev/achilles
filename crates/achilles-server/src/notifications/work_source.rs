//! Work `NotificationSource` (`key = "work"`): assignments, comment mentions, comments and status
//! transitions (`docs/notifications.md`, "Work").
//!
//! Events are `consumer_only` outbox rows carrying ids and no user text. Previews are read when
//! the row is consumed; `visible()` uses the shared `achilles_tasks::access::item_read` rule so a
//! lost read permission restricts the row, and any lookup error fails closed (`Err`, never `true`).

use std::collections::{BTreeSet, HashMap, HashSet};

use achilles_notify::{
    BoxFuture, Draft, NotificationSource, Recipient, SourceAction, SourceError, SourceEvent,
    TargetRef, Viewer, trim_preview,
};
use achilles_tasks::access::item_read;
use achilles_tasks::items::events::{
    EVENT_ITEM_ASSIGNED, EVENT_ITEM_COMMENTED, EVENT_ITEM_TRANSITIONED,
};
use serde::Deserialize;
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

use super::chat_source::parse_payload;

const KIND_ASSIGNED: &str = "work_assigned";
const KIND_MENTION: &str = "work_mention";
const KIND_COMMENT: &str = "work_comment";
const KIND_STATUS: &str = "work_status";
const ITEM_TARGET: &str = "work_item";

/// Notification source for Work items.
pub(crate) struct WorkNotificationSource {
    pool: PgPool,
}

impl WorkNotificationSource {
    pub(crate) fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemAssignedPayload {
    item_id: Uuid,
    #[serde(default)]
    item_ids: Vec<Uuid>,
    actor_id: Uuid,
    assignee_id: Uuid,
    seq: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemCommentedPayload {
    item_id: Uuid,
    comment_id: Uuid,
    actor_id: Uuid,
    seq: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemTransitionedPayload {
    item_id: Uuid,
    actor_id: Uuid,
    category: String,
    seq: i64,
}

fn category_label(category: &str) -> Option<&'static str> {
    match category {
        "triage" => Some("Triage"),
        "backlog" => Some("Backlog"),
        "todo" => Some("To do"),
        "in_progress" => Some("In progress"),
        "in_review" => Some("In review"),
        "done" => Some("Done"),
        "declined" => Some("Declined"),
        _ => None,
    }
}

fn item_target(item_id: Uuid) -> TargetRef {
    TargetRef {
        target_type: ITEM_TARGET.to_owned(),
        id: item_id,
        parent_id: None,
    }
}

async fn set_work_org_local(conn: &mut PgConnection, org_id: Uuid) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
        .bind(org_id.to_string())
        .execute(&mut *conn)
        .await?;
    Ok(())
}

impl NotificationSource for WorkNotificationSource {
    fn key(&self) -> &'static str {
        "work"
    }

    fn event_types(&self) -> &'static [&'static str] {
        &[
            EVENT_ITEM_ASSIGNED,
            EVENT_ITEM_COMMENTED,
            EVENT_ITEM_TRANSITIONED,
        ]
    }

    fn on_event<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        event: &'a SourceEvent<'a>,
    ) -> BoxFuture<'a, Result<Vec<SourceAction>, SourceError>> {
        Box::pin(async move {
            let org_id = event.org_id.ok_or_else(|| SourceError::Payload {
                event_type: event.event_type.to_owned(),
                reason: "the event has no org".to_owned(),
            })?;
            set_work_org_local(conn, org_id).await?;
            match event.event_type {
                EVENT_ITEM_ASSIGNED => on_assigned(conn, org_id, parse_payload(event)?).await,
                EVENT_ITEM_COMMENTED => on_commented(conn, org_id, parse_payload(event)?).await,
                EVENT_ITEM_TRANSITIONED => {
                    on_transitioned(conn, org_id, parse_payload(event)?).await
                }
                _ => Ok(Vec::new()),
            }
        })
    }

    fn visible<'a>(
        &'a self,
        viewer: &'a Viewer,
        targets: &'a [TargetRef],
    ) -> BoxFuture<'a, Result<Vec<bool>, SourceError>> {
        Box::pin(async move {
            let mut ids = Vec::new();
            for target in targets {
                if target.target_type == ITEM_TARGET
                    && target.parent_id.is_none()
                    && !target.id.is_nil()
                    && !ids.contains(&target.id)
                {
                    ids.push(target.id);
                }
            }
            if ids.is_empty() {
                return Ok(vec![false; targets.len()]);
            }

            let mut tx = achilles_db::begin_request(&self.pool).await?;
            set_work_org_local(&mut tx, viewer.org_id).await?;

            let role_flags: Option<(bool, bool)> = sqlx::query_as(
                "SELECT om.role IN ('owner', 'admin'), om.role = 'guest'
                 FROM org_members om
                 JOIN users u ON u.id = om.user_id
                 WHERE om.org_id = $1 AND om.user_id = $2
                   AND om.deactivated_at IS NULL AND u.status = 'active'",
            )
            .bind(viewer.org_id)
            .bind(viewer.user_id)
            .fetch_optional(&mut *tx)
            .await?;
            let Some((is_admin, role_is_guest)) = role_flags else {
                return Ok(vec![false; targets.len()]);
            };
            let is_guest = role_is_guest || viewer.is_guest;

            let sql = format!(
                "SELECT w.id FROM tasks w
                 WHERE w.org_id = $1 AND w.id = ANY($5)
                   AND ($3::boolean IS NOT NULL) AND {}",
                item_read()
            );
            let readable: HashSet<Uuid> = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
                .bind(viewer.org_id)
                .bind(viewer.user_id)
                .bind(is_admin)
                .bind(is_guest)
                .bind(&ids)
                .fetch_all(&mut *tx)
                .await?
                .into_iter()
                .collect();

            Ok(targets
                .iter()
                .map(|target| {
                    target.target_type == ITEM_TARGET
                        && target.parent_id.is_none()
                        && readable.contains(&target.id)
                })
                .collect())
        })
    }
}

async fn on_assigned(
    conn: &mut PgConnection,
    org_id: Uuid,
    payload: ItemAssignedPayload,
) -> Result<Vec<SourceAction>, SourceError> {
    if payload.assignee_id == payload.actor_id {
        return Ok(Vec::new());
    }
    let ordered_ids = if payload.item_ids.is_empty() {
        vec![payload.item_id]
    } else {
        payload.item_ids
    };
    let rows: Vec<(Uuid, String, String, Option<Uuid>, i64)> = sqlx::query_as(
        "SELECT id, key, title, assignee_id, version
         FROM tasks
         WHERE org_id = $1 AND id = ANY($2)",
    )
    .bind(org_id)
    .bind(&ordered_ids)
    .fetch_all(&mut *conn)
    .await?;
    let by_id: HashMap<Uuid, (String, String, Option<Uuid>, i64)> = rows
        .into_iter()
        .map(|(id, key, title, assignee_id, version)| (id, (key, title, assignee_id, version)))
        .collect();

    let mut still_assigned: Vec<(Uuid, &str, &str, i64)> = Vec::new();
    for &id in &ordered_ids {
        if let Some((key, title, current_assignee, version)) = by_id.get(&id)
            && *current_assignee == Some(payload.assignee_id)
        {
            still_assigned.push((id, key.as_str(), title.as_str(), *version));
        }
    }
    let Some(&(first_id, first_key, first_title, first_version)) = still_assigned.first() else {
        return Ok(Vec::new());
    };
    let extra = still_assigned.len() - 1;
    let preview = if extra == 0 {
        trim_preview(&format!("{first_key} {first_title}"))
    } else {
        trim_preview(&format!("{first_key} {first_title} and {extra} more"))
    };
    let group_seq = if first_id == payload.item_id {
        payload.seq
    } else {
        first_version
    };
    Ok(vec![SourceAction::Notify(Draft {
        recipient: Recipient {
            org_id,
            user_id: payload.assignee_id,
        },
        kind: KIND_ASSIGNED,
        actor_id: Some(payload.actor_id),
        target: item_target(first_id),
        preview,
        group_key: Some(format!("assigned:{first_id}")),
        group_seq: Some(group_seq),
        once: false,
    })])
}

async fn on_commented(
    conn: &mut PgConnection,
    org_id: Uuid,
    payload: ItemCommentedPayload,
) -> Result<Vec<SourceAction>, SourceError> {
    let item: Option<(String, Option<Uuid>, Uuid)> = sqlx::query_as(
        "SELECT key, assignee_id, reporter_id FROM tasks WHERE org_id = $1 AND id = $2",
    )
    .bind(org_id)
    .bind(payload.item_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((key, assignee_id, reporter_id)) = item else {
        return Ok(Vec::new());
    };

    let comment: Option<(String, Vec<Uuid>)> = sqlx::query_as(
        "SELECT body, mention_ids FROM work_comments
         WHERE org_id = $1 AND item_id = $2 AND id = $3",
    )
    .bind(org_id)
    .bind(payload.item_id)
    .bind(payload.comment_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((body, mention_ids)) = comment else {
        return Ok(Vec::new());
    };

    let watchers: Vec<Uuid> = sqlx::query_scalar(
        "SELECT user_id FROM work_watchers WHERE org_id = $1 AND item_id = $2 ORDER BY user_id",
    )
    .bind(org_id)
    .bind(payload.item_id)
    .fetch_all(&mut *conn)
    .await?;

    let preview = trim_preview(&format!("{key}: {body}"));
    let mentioned_set: HashSet<Uuid> = mention_ids.iter().copied().collect();

    let mut actions = Vec::new();
    for user_id in mention_ids {
        if user_id == payload.actor_id {
            continue;
        }
        actions.push(SourceAction::Notify(Draft {
            recipient: Recipient { org_id, user_id },
            kind: KIND_MENTION,
            actor_id: Some(payload.actor_id),
            target: item_target(payload.item_id),
            preview: preview.clone(),
            group_key: Some(format!("mention:{}", payload.comment_id)),
            group_seq: None,
            once: true,
        }));
    }

    let mut subscribers = BTreeSet::new();
    if let Some(aid) = assignee_id {
        subscribers.insert(aid);
    }
    subscribers.insert(reporter_id);
    subscribers.extend(watchers);

    for user_id in subscribers {
        if user_id == payload.actor_id || mentioned_set.contains(&user_id) {
            continue;
        }
        actions.push(SourceAction::Notify(Draft {
            recipient: Recipient { org_id, user_id },
            kind: KIND_COMMENT,
            actor_id: Some(payload.actor_id),
            target: item_target(payload.item_id),
            preview: preview.clone(),
            group_key: Some(format!("comment:{}", payload.item_id)),
            group_seq: Some(payload.seq),
            once: false,
        }));
    }

    Ok(actions)
}

async fn on_transitioned(
    conn: &mut PgConnection,
    org_id: Uuid,
    payload: ItemTransitionedPayload,
) -> Result<Vec<SourceAction>, SourceError> {
    let Some(label) = category_label(&payload.category) else {
        return Err(SourceError::Payload {
            event_type: EVENT_ITEM_TRANSITIONED.to_owned(),
            reason: format!("unknown category: {}", payload.category),
        });
    };

    let item: Option<(String, String, Option<Uuid>, Uuid)> = sqlx::query_as(
        "SELECT key, title, assignee_id, reporter_id FROM tasks WHERE org_id = $1 AND id = $2",
    )
    .bind(org_id)
    .bind(payload.item_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((key, title, assignee_id, reporter_id)) = item else {
        return Ok(Vec::new());
    };

    let watchers: Vec<Uuid> = sqlx::query_scalar(
        "SELECT user_id FROM work_watchers WHERE org_id = $1 AND item_id = $2 ORDER BY user_id",
    )
    .bind(org_id)
    .bind(payload.item_id)
    .fetch_all(&mut *conn)
    .await?;

    let preview = trim_preview(&format!("{key} {title}: {label}"));
    let mut subscribers = BTreeSet::new();
    if let Some(aid) = assignee_id {
        subscribers.insert(aid);
    }
    subscribers.insert(reporter_id);
    subscribers.extend(watchers);

    Ok(subscribers
        .into_iter()
        .filter(|&user_id| user_id != payload.actor_id)
        .map(|user_id| {
            SourceAction::Notify(Draft {
                recipient: Recipient { org_id, user_id },
                kind: KIND_STATUS,
                actor_id: Some(payload.actor_id),
                target: item_target(payload.item_id),
                preview: preview.clone(),
                group_key: Some(format!("status:{}", payload.item_id)),
                group_seq: Some(payload.seq),
                once: false,
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn category_labels_match_spec() {
        assert_eq!(category_label("triage"), Some("Triage"));
        assert_eq!(category_label("backlog"), Some("Backlog"));
        assert_eq!(category_label("todo"), Some("To do"));
        assert_eq!(category_label("in_progress"), Some("In progress"));
        assert_eq!(category_label("in_review"), Some("In review"));
        assert_eq!(category_label("done"), Some("Done"));
        assert_eq!(category_label("declined"), Some("Declined"));
        assert_eq!(category_label("unknown"), None);
    }
}
