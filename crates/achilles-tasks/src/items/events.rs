//! Consumer-only outbox events for Work notifications: ids and enums only, never user text.
use crate::{Result, db};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, OutboxError, insert_outbox_event};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

pub const EVENT_ITEM_ASSIGNED: &str = "work_item.assigned";
pub const EVENT_ITEM_COMMENTED: &str = "work_item.commented";
pub const EVENT_ITEM_TRANSITIONED: &str = "work_item.transitioned";

async fn emit(
    conn: &mut PgConnection,
    org_id: Uuid,
    event_type: &str,
    item_id: Uuid,
    payload: Value,
) -> Result<()> {
    let event = NewOutboxEvent {
        id: Uuid::now_v7(),
        org_id: Some(org_id),
        event_type: event_type.to_owned(),
        aggregate_type: "work_item".to_owned(),
        aggregate_id: item_id,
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

/// Emits `work_item.assigned` in the write transaction whenever the assignee becomes a person.
pub async fn emit_item_assigned(
    conn: &mut PgConnection,
    org_id: Uuid,
    item_id: Uuid,
    actor_id: Uuid,
    assignee_id: Uuid,
    seq: i64,
) -> Result<()> {
    emit(
        conn,
        org_id,
        EVENT_ITEM_ASSIGNED,
        item_id,
        json!({
            "itemId": item_id,
            "actorId": actor_id,
            "assigneeId": assignee_id,
            "seq": seq,
        }),
    )
    .await
}

/// Emits one `work_item.assigned` row for a bulk edit that assigned `item_ids` (in request order)
/// to `assignee_id`. Carries ids only, never titles.
pub async fn emit_items_assigned(
    conn: &mut PgConnection,
    org_id: Uuid,
    item_ids: &[Uuid],
    actor_id: Uuid,
    assignee_id: Uuid,
    seq: i64,
) -> Result<()> {
    let Some(&first_id) = item_ids.first() else {
        return Ok(());
    };
    if item_ids.len() == 1 {
        return emit_item_assigned(conn, org_id, first_id, actor_id, assignee_id, seq).await;
    }
    emit(
        conn,
        org_id,
        EVENT_ITEM_ASSIGNED,
        first_id,
        json!({
            "itemId": first_id,
            "itemIds": item_ids,
            "actorId": actor_id,
            "assigneeId": assignee_id,
            "seq": seq,
        }),
    )
    .await
}

/// Emits `work_item.commented` in the write transaction with only ids and a rising sequence.
pub async fn emit_item_commented(
    conn: &mut PgConnection,
    org_id: Uuid,
    item_id: Uuid,
    comment_id: Uuid,
    actor_id: Uuid,
    seq: i64,
) -> Result<()> {
    emit(
        conn,
        org_id,
        EVENT_ITEM_COMMENTED,
        item_id,
        json!({
            "itemId": item_id,
            "commentId": comment_id,
            "actorId": actor_id,
            "seq": seq,
        }),
    )
    .await
}

/// Emits `work_item.transitioned` in the write transaction with ids, target category and version.
pub async fn emit_item_transitioned(
    conn: &mut PgConnection,
    org_id: Uuid,
    item_id: Uuid,
    actor_id: Uuid,
    category: &str,
    seq: i64,
) -> Result<()> {
    emit(
        conn,
        org_id,
        EVENT_ITEM_TRANSITIONED,
        item_id,
        json!({
            "itemId": item_id,
            "actorId": actor_id,
            "category": category,
            "seq": seq,
        }),
    )
    .await
}
