//! The `share_link.revoked` outbox row and its aggregate handler (W4-2b, PR C, decision 10). An
//! `aggregate` row reaches `user:{id}` for every user with a use row for the link, and no one else.
//! The row carries the link id, the asset id and the reason, never the token. The handler is
//! registered in `achilles-server` next to the message and meetings handlers.

use achilles_db::BoxFuture;
use achilles_db::outbox::{
    ClaimedOutboxRow, Delivery, DeliveryMode, NewOutboxEvent, OutboxAggregateHandler, OutboxError,
    insert_outbox_event,
};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::WorkspaceError;

/// The event type the clients listen for.
pub(super) const REVOKED_EVENT: &str = "share_link.revoked";
/// The aggregate type the handler routes by.
const AGGREGATE_TYPE: &str = "workspace_share_link";

/// A revoke: the link is gone for everyone.
pub(super) const REASON_REVOKED: &str = "revoked";
/// A change that lowered the role: open tabs must reload their access.
pub(super) const REASON_ROLE_LOWERED: &str = "role_lowered";
/// A change that moved the expiry earlier, or gave a link without one an expiry.
pub(super) const REASON_EXPIRY_SHORTENED: &str = "expiry_shortened";
/// The asset behind the link was trashed: open tabs end, the link itself stays live.
pub(crate) const REASON_ASSET_TRASHED: &str = "asset_trashed";

/// Writes one `share_link.revoked` row on `conn`, the caller's transaction. The caller wakes the
/// dispatcher after its commit.
pub(super) async fn write_revoked(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    link_id: Uuid,
    reason: &'static str,
) -> Result<(), WorkspaceError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: REVOKED_EVENT.to_owned(),
            aggregate_type: AGGREGATE_TYPE.to_owned(),
            aggregate_id: link_id,
            delivery_mode: DeliveryMode::Aggregate,
            target: None,
            payload: json!({
                "shareLinkId": link_id,
                "assetId": asset_id,
                "reason": reason,
            }),
        },
    )
    .await
    .map_err(|err| match err {
        OutboxError::Db(db) => WorkspaceError::Database(db),
        other => WorkspaceError::Database(sqlx::Error::Protocol(other.to_string())),
    })
}

/// Writes one `share_link.revoked` row per live link of the asset, on the caller's
/// transaction (the trash). A person who opened the file only through a link keeps that
/// view after a trash unless this ends it: the token is not kept web-side, so nothing can
/// be re-asked for. The link rows stay untouched, so a restored file's links work again.
/// No row for a revoked or expired link: no tab can be open through one.
pub(crate) async fn write_revoked_for_trash(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<(), WorkspaceError> {
    let links: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM workspace_share_links \
         WHERE org_id = $1 AND asset_id = $2 AND revoked_at IS NULL \
           AND (expires_at IS NULL OR expires_at > now()) ORDER BY id",
    )
    .bind(org_id)
    .bind(asset_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(WorkspaceError::Database)?;
    for link_id in links {
        write_revoked(conn, org_id, asset_id, link_id, REASON_ASSET_TRASHED).await?;
    }
    Ok(())
}

/// Routes the `workspace_share_link` aggregate rows to the users who opened the link.
pub struct ShareLinkOutboxHandler;

impl OutboxAggregateHandler for ShareLinkOutboxHandler {
    fn aggregate_type(&self) -> &'static str {
        AGGREGATE_TYPE
    }

    fn deliveries<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move { recipients(conn, row).await })
    }
}

/// One delivery per user with a use row for the link, in the row's org, each carrying the payload.
async fn recipients(
    conn: &mut PgConnection,
    row: &ClaimedOutboxRow,
) -> Result<Vec<Delivery>, OutboxError> {
    let org_id = row.org_id.ok_or(OutboxError::InvalidEvent(
        "a share link event names its organization",
    ))?;
    // A trash row claimed after the restore reaches no one: the link works again, and the frame
    // would end a view opened since. Any other reason holds whatever the asset's state.
    let for_trash = row
        .payload
        .get("reason")
        .is_some_and(|reason| reason == REASON_ASSET_TRASHED);
    // The row's org is part of the match: a row claimed for another org finds no use row of this link.
    let users: Vec<Uuid> = sqlx::query_scalar(
        "SELECT u.user_id FROM workspace_share_link_uses u \
         JOIN workspace_share_links l ON l.org_id = u.org_id AND l.id = u.link_id \
         JOIN workspace_assets a ON a.org_id = l.org_id AND a.id = l.asset_id \
         WHERE u.org_id = $1 AND u.link_id = $2 AND (NOT $3 OR a.trashed_at IS NOT NULL) \
         ORDER BY u.user_id",
    )
    .bind(org_id)
    .bind(row.aggregate_id)
    .bind(for_trash)
    .fetch_all(&mut *conn)
    .await?;
    Ok(users
        .into_iter()
        .map(|user_id| Delivery {
            org_id,
            user_id,
            data: row.payload.clone(),
        })
        .collect())
}
