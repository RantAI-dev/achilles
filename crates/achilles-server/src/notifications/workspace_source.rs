//! Workspace `NotificationSource` implementation (`key = "workspace"`) for direct asset grants
//! (W4-2b, PR B).
//!
//! Consumes `workspace.asset_shared` (`consumer_only`, written in the grant's own transaction). A
//! user or guest grant notifies its recipient. A group grant notifies each active, non-guest member
//! except the sharer; the members are read on the consumer's connection when the row is consumed.
//! `visible()` asks perm whether the viewer may view the asset, and a trashed asset is never
//! visible. A lookup that fails is an error, never `true`.

use std::sync::Arc;

use achilles_contacts::sharees::active_group_member_ids;
use achilles_notify::{
    BoxFuture, Draft, NotificationSource, Recipient, SourceAction, SourceError, SourceEvent,
    TargetRef, Viewer, trim_preview,
};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermissionService, Relation, Subject, SubjectType,
};
use serde::Deserialize;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::chat_source::parse_payload;

const ASSET_SHARED: &str = "workspace.asset_shared";

/// Notification source for direct asset grants.
pub(crate) struct WorkspaceNotificationSource {
    perm: Arc<dyn PermissionService>,
    pool: PgPool,
}

impl WorkspaceNotificationSource {
    pub(crate) fn new(perm: Arc<dyn PermissionService>, pool: PgPool) -> Self {
        Self { perm, pool }
    }

    /// Whether `viewer` may view the live asset. A trashed or missing asset is not visible,
    /// whatever the grants say.
    async fn asset_visible(&self, viewer: &Viewer, asset_id: Uuid) -> Result<bool, SourceError> {
        let live: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 FROM workspace_assets \
                 WHERE org_id = $1 AND id = $2 AND trashed_at IS NULL \
             )",
        )
        .bind(viewer.org_id)
        .bind(asset_id)
        .fetch_one(&self.pool)
        .await
        .map_err(|e| SourceError::Other(e.to_string()))?;
        if !live {
            return Ok(false);
        }

        let org = OrgId::new(viewer.org_id).map_err(|e| SourceError::Other(e.to_string()))?;
        let subject_type = if viewer.is_guest {
            SubjectType::Guest
        } else {
            SubjectType::User
        };
        let subject = Subject::new(subject_type, viewer.user_id)
            .map_err(|e| SourceError::Other(e.to_string()))?;
        let relation = Relation::new("viewer").map_err(|e| SourceError::Other(e.to_string()))?;
        let object = ObjectRef::new(
            ObjectType::new("asset").map_err(|e| SourceError::Other(e.to_string()))?,
            asset_id,
        )
        .map_err(|e| SourceError::Other(e.to_string()))?;
        self.perm
            .check(org, &subject, &relation, &object)
            .await
            .map_err(|e| SourceError::Other(e.to_string()))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssetSharedPayload {
    asset_id: Uuid,
    subject_type: String,
    subject_id: Uuid,
    shared_by: Uuid,
}

impl NotificationSource for WorkspaceNotificationSource {
    fn key(&self) -> &'static str {
        "workspace"
    }

    fn event_types(&self) -> &'static [&'static str] {
        &[ASSET_SHARED]
    }

    fn on_event<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        event: &'a SourceEvent<'a>,
    ) -> BoxFuture<'a, Result<Vec<SourceAction>, SourceError>> {
        Box::pin(async move {
            match event.event_type {
                ASSET_SHARED => on_asset_shared(conn, event).await,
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
            let mut out = Vec::with_capacity(targets.len());
            for target in targets {
                let allowed = target.target_type == "asset"
                    && !target.id.is_nil()
                    && self.asset_visible(viewer, target.id).await?;
                out.push(allowed);
            }
            Ok(out)
        })
    }
}

async fn on_asset_shared(
    conn: &mut PgConnection,
    event: &SourceEvent<'_>,
) -> Result<Vec<SourceAction>, SourceError> {
    let payload: AssetSharedPayload = parse_payload(event)?;
    let payload_error = |reason: String| SourceError::Payload {
        event_type: event.event_type.to_owned(),
        reason,
    };
    let org_id = event
        .org_id
        .ok_or_else(|| payload_error("workspace.asset_shared has no org".to_owned()))?;

    let recipients: Vec<Uuid> = match payload.subject_type.as_str() {
        "user" | "guest" => {
            let target = event
                .target
                .ok_or_else(|| payload_error("a user or guest grant has no target".to_owned()))?;
            if target.user_id != payload.subject_id || target.org_id != org_id {
                return Err(payload_error(
                    "target does not match the grant's subject".to_owned(),
                ));
            }
            vec![payload.subject_id]
        }
        "group" => active_group_member_ids(&mut *conn, org_id, payload.subject_id)
            .await
            .map_err(|e| SourceError::Other(e.to_string()))?
            .into_iter()
            .filter(|user_id| *user_id != payload.shared_by)
            .collect(),
        other => {
            return Err(payload_error(format!("unknown subject type: {other}")));
        }
    };
    if recipients.is_empty() {
        return Ok(Vec::new());
    }

    let title: Option<String> =
        sqlx::query_scalar("SELECT title FROM workspace_assets WHERE org_id = $1 AND id = $2")
            .bind(org_id)
            .bind(payload.asset_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|e| SourceError::Other(e.to_string()))?;
    let preview = title.as_deref().and_then(trim_preview);

    Ok(recipients
        .into_iter()
        .map(|user_id| {
            SourceAction::Notify(Draft {
                recipient: Recipient { org_id, user_id },
                kind: "workspace_share",
                actor_id: Some(payload.shared_by),
                target: TargetRef {
                    target_type: "asset".to_owned(),
                    id: payload.asset_id,
                    parent_id: None,
                },
                preview: preview.clone(),
                group_key: None,
                group_seq: None,
                once: false,
            })
        })
        .collect())
}
