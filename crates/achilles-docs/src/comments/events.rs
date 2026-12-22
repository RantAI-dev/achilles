//! Outbox events (`consumer_only`) and audit rows for Docs comments and mentions.
//! Never writes comment body text or quoted text to an outbox payload or audit row.

use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, OutboxError, insert_outbox_event};
use achilles_workspace::WorkspaceCaller;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use super::CommentsError;

pub const EVENT_COMMENT_CREATED: &str = "doc.comment_created";
pub const EVENT_COMMENT_MENTIONED: &str = "doc.comment_mentioned";
pub const EVENT_COMMENT_DELETED: &str = "doc.comment_deleted";
pub const EVENT_DOC_MENTIONED: &str = "doc.mentioned";

const AUDIT_COMMENT_DELETED: &str = "docs.comment_deleted";
const AUDIT_THREAD_DELETED: &str = "docs.comment_thread_deleted";

/// Writes `doc.comment_created` (`consumer_only`) inside the caller's transaction.
#[allow(
    clippy::too_many_arguments,
    reason = "outbox event carries every id needed without re-querying"
)]
pub async fn emit_comment_created(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
    comment_id: Uuid,
    actor_id: Uuid,
    is_root: bool,
    mention_user_ids: &[Uuid],
    reply_recipient_ids: &[Uuid],
) -> Result<(), OutboxError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: EVENT_COMMENT_CREATED.to_owned(),
            aggregate_type: "doc_comment".to_owned(),
            aggregate_id: comment_id,
            delivery_mode: DeliveryMode::ConsumerOnly,
            target: None,
            payload: json!({
                "assetId": asset_id,
                "threadId": thread_id,
                "commentId": comment_id,
                "actorId": actor_id,
                "isRoot": is_root,
                "mentionUserIds": mention_user_ids,
                "replyRecipientIds": reply_recipient_ids,
            }),
        },
    )
    .await
}

/// Writes `doc.comment_mentioned` (`consumer_only`) for newly mentioned recipients on edit.
pub async fn emit_comment_mentioned(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
    comment_id: Uuid,
    actor_id: Uuid,
    mention_user_ids: &[Uuid],
) -> Result<(), OutboxError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: EVENT_COMMENT_MENTIONED.to_owned(),
            aggregate_type: "doc_comment".to_owned(),
            aggregate_id: comment_id,
            delivery_mode: DeliveryMode::ConsumerOnly,
            target: None,
            payload: json!({
                "assetId": asset_id,
                "threadId": thread_id,
                "commentId": comment_id,
                "actorId": actor_id,
                "mentionUserIds": mention_user_ids,
            }),
        },
    )
    .await
}

/// Writes `doc.comment_deleted` (`consumer_only`) carrying every deleted comment id (root + replies).
#[allow(
    clippy::too_many_arguments,
    reason = "outbox event carries every deleted comment id and context"
)]
pub async fn emit_comment_deleted(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
    comment_id: Uuid,
    deleted_comment_ids: &[Uuid],
    is_root: bool,
    actor_id: Uuid,
) -> Result<(), OutboxError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: EVENT_COMMENT_DELETED.to_owned(),
            aggregate_type: "doc_comment".to_owned(),
            aggregate_id: comment_id,
            delivery_mode: DeliveryMode::ConsumerOnly,
            target: None,
            payload: json!({
                "assetId": asset_id,
                "threadId": thread_id,
                "commentIds": deleted_comment_ids,
                "isRoot": is_root,
                "actorId": actor_id,
            }),
        },
    )
    .await
}

/// Reads the PostgreSQL clock in microseconds (`clock_timestamp()`) as the group seq for `doc.mentioned`.
pub async fn db_clock_micros(conn: &mut PgConnection) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint")
        .fetch_one(&mut *conn)
        .await
}

/// Writes `doc.mentioned` (`consumer_only`) with `seq` in microseconds.
pub async fn emit_doc_mentioned(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    actor_id: Uuid,
    user_ids: &[Uuid],
    seq_micros: i64,
) -> Result<(), OutboxError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: EVENT_DOC_MENTIONED.to_owned(),
            aggregate_type: "asset".to_owned(),
            aggregate_id: asset_id,
            delivery_mode: DeliveryMode::ConsumerOnly,
            target: None,
            payload: json!({
                "assetId": asset_id,
                "actorId": actor_id,
                "userIds": user_ids,
                "seq": seq_micros,
            }),
        },
    )
    .await
}

/// Records `docs.comment_deleted` with only ids and author id (never text).
pub async fn audit_comment_deleted(
    conn: &mut PgConnection,
    caller: &WorkspaceCaller,
    asset_id: Uuid,
    thread_id: Uuid,
    comment_id: Uuid,
    author_id: Option<Uuid>,
) -> Result<(), CommentsError> {
    caller
        .audit(
            conn,
            AUDIT_COMMENT_DELETED,
            "doc_comment",
            comment_id,
            json!({
                "assetId": asset_id,
                "threadId": thread_id,
                "commentId": comment_id,
                "authorId": author_id,
            }),
        )
        .await
        .map_err(CommentsError::from)
}

/// Records `docs.comment_thread_deleted` with only ids and author id (never text).
pub async fn audit_thread_deleted(
    conn: &mut PgConnection,
    caller: &WorkspaceCaller,
    asset_id: Uuid,
    thread_id: Uuid,
    root_comment_id: Uuid,
    author_id: Option<Uuid>,
) -> Result<(), CommentsError> {
    caller
        .audit(
            conn,
            AUDIT_THREAD_DELETED,
            "doc_comment_thread",
            thread_id,
            json!({
                "assetId": asset_id,
                "threadId": thread_id,
                "rootCommentId": root_comment_id,
                "authorId": author_id,
            }),
        )
        .await
        .map_err(CommentsError::from)
}
