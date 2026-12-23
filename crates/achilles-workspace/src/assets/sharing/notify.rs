//! The `workspace.asset_shared` outbox row that a direct grant writes in the grant's transaction
//! (W4-2b, PR B). A new grant and a raised role write one; a lowered or equal role, a request with
//! `notify: false`, and a delete write none. The notification source turns the row into
//! `workspace_share` notifications, so the payload carries what it needs and no more.

use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, OutboxError, insert_outbox_event};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::assets::grants::{AssetRole, GrantSubject};
use crate::error::WorkspaceError;

/// The outbox event type the notification source reads.
const ASSET_SHARED_EVENT: &str = "workspace.asset_shared";

/// Whether a grant write of `role` over `previous` is a new grant or a raised role.
#[must_use]
pub(super) fn is_new_or_raised(previous: Option<AssetRole>, role: AssetRole) -> bool {
    previous.is_none_or(|old| role > old)
}

/// Writes the `workspace.asset_shared` row for one grant on `conn`, the caller's transaction. A
/// user or guest subject names its recipient as the row's target; a group has none, because the
/// notification source expands its members when it consumes the row.
pub(super) async fn write_asset_shared(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    subject: GrantSubject,
    role: AssetRole,
    shared_by: Uuid,
) -> Result<(), WorkspaceError> {
    let target = match subject {
        GrantSubject::User(id) | GrantSubject::Guest(id) => Some((org_id, id)),
        GrantSubject::Group(_) | GrantSubject::Team(_) => None,
        // A chat hears of its Doc through the card, and the notification source refuses the type.
        GrantSubject::Conversation(_) => return Ok(()),
    };
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: ASSET_SHARED_EVENT.to_owned(),
            aggregate_type: "workspace_asset".to_owned(),
            aggregate_id: asset_id,
            delivery_mode: DeliveryMode::ConsumerOnly,
            target,
            payload: json!({
                "assetId": asset_id,
                "subjectType": subject.subject_type(),
                "subjectId": subject.subject_id(),
                "role": role.as_str(),
                "sharedBy": shared_by,
            }),
        },
    )
    .await
    .map_err(|err| match err {
        OutboxError::Db(db) => WorkspaceError::Database(db),
        other => WorkspaceError::Database(sqlx::Error::Protocol(other.to_string())),
    })
}
