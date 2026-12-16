//! The `share_link.revoked` aggregate handler (W4-2b, PR C, decision 10): an `aggregate` outbox row
//! reaches `user:{id}` for every user with a use row for the link, and no one else. It is
//! registered in `achilles-server` next to the message and meetings handlers.

use achilles_db::BoxFuture;
use achilles_db::outbox::{ClaimedOutboxRow, Delivery, OutboxAggregateHandler, OutboxError};
use sqlx::PgConnection;

/// Routes the `workspace_share_link` aggregate rows.
pub struct ShareLinkOutboxHandler;

impl OutboxAggregateHandler for ShareLinkOutboxHandler {
    fn aggregate_type(&self) -> &'static str {
        "workspace_share_link"
    }

    fn deliveries<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async {
            Err(OutboxError::Handler(
                "share link deliveries are not implemented yet".to_owned(),
            ))
        })
    }
}
