//! Server implementations of `SessionCheck` and `PresenceVisibility` for `Gateway`.

use std::collections::HashSet;
use std::sync::Arc;

use achilles_auth::{AuthError, AuthService, OrgRole, SessionContext};
use achilles_realtime::BoxFuture;
use achilles_realtime::gateway::{
    PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use sqlx::PgPool;
use uuid::Uuid;

/// Validates WebSocket session ids against `AuthService::session_by_id` without refreshing
/// `last_seen_at`.
pub(crate) struct AuthSessionCheck {
    auth: Arc<AuthService>,
}

impl AuthSessionCheck {
    pub(crate) fn new(auth: Arc<AuthService>) -> Self {
        Self { auth }
    }
}

impl SessionCheck for AuthSessionCheck {
    fn session_by_id(
        &self,
        session_id: Uuid,
    ) -> BoxFuture<'_, Result<SessionContext, SessionCheckError>> {
        Box::pin(async move {
            match self.auth.session_by_id(session_id).await {
                Ok(ctx) => Ok(ctx),
                Err(AuthError::Unauthenticated) => Err(SessionCheckError::Inactive),
                Err(err) => {
                    tracing::warn!(error = %err, "ws session check failed");
                    Err(SessionCheckError::Unavailable)
                }
            }
        })
    }
}

/// Evaluates screen-scoped presence visibility (behaviour 25) in one SQL query over `org_members`,
/// `users`, and `contact_connections`.
pub(crate) struct PgPresenceVisibility {
    pool: PgPool,
}

impl PgPresenceVisibility {
    pub(crate) fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl PresenceVisibility for PgPresenceVisibility {
    fn visible<'a>(
        &'a self,
        viewer: &'a SessionContext,
        targets: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashSet<Uuid>, VisibilityError>> {
        Box::pin(async move {
            if targets.is_empty() {
                return Ok(HashSet::new());
            }

            let viewer_self = targets.contains(&viewer.user_id);
            if viewer.org_role == OrgRole::Guest {
                let mut visible = HashSet::new();
                if viewer_self {
                    visible.insert(viewer.user_id);
                }
                return Ok(visible);
            }

            let rows = sqlx::query_scalar::<_, Uuid>(
                "SELECT om.user_id \
                 FROM org_members om \
                 JOIN users u ON u.id = om.user_id \
                 WHERE om.org_id = $1 \
                   AND om.user_id = ANY($3) \
                   AND u.status = 'active' \
                   AND om.deactivated_at IS NULL \
                 UNION \
                 SELECT cc.contact_user_id AS user_id \
                 FROM contact_connections cc \
                 JOIN org_members om \
                   ON om.org_id = cc.contact_org_id AND om.user_id = cc.contact_user_id \
                 JOIN users u ON u.id = cc.contact_user_id \
                 WHERE cc.org_id = $1 \
                   AND cc.user_id = $2 \
                   AND cc.status = 'accepted' \
                   AND cc.contact_user_id IS NOT NULL \
                   AND cc.contact_user_id = ANY($3) \
                   AND u.status = 'active' \
                   AND om.deactivated_at IS NULL",
            )
            .bind(viewer.org_id)
            .bind(viewer.user_id)
            .bind(targets)
            .fetch_all(&self.pool)
            .await;

            match rows {
                Ok(ids) => {
                    let mut visible: HashSet<Uuid> = ids.into_iter().collect();
                    if viewer_self {
                        visible.insert(viewer.user_id);
                    }
                    Ok(visible)
                }
                Err(err) => {
                    tracing::warn!(error = %err, "ws presence visibility query failed");
                    Err(VisibilityError)
                }
            }
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use std::time::Duration;

    use achilles_core::config::DbConfig;
    use achilles_db::Db;

    use super::*;

    fn lazy_pool() -> PgPool {
        Db::connect_lazy(&DbConfig {
            url: "postgres://u:p@127.0.0.1:1/db".to_owned(),
            max_connections: 1,
            acquire_timeout: Duration::from_millis(50),
        })
        .unwrap()
        .pool()
        .clone()
    }

    #[tokio::test]
    async fn empty_targets_and_guest_visibility_do_not_query_db() {
        let vis = PgPresenceVisibility::new(lazy_pool());
        let guest = SessionContext {
            session_id: Uuid::now_v7(),
            user_id: Uuid::now_v7(),
            org_id: Uuid::now_v7(),
            org_role: OrgRole::Guest,
        };
        let other = Uuid::now_v7();

        assert!(vis.visible(&guest, &[]).await.unwrap().is_empty());
        assert_eq!(
            vis.visible(&guest, &[other, guest.user_id]).await.unwrap(),
            HashSet::from([guest.user_id])
        );
        assert!(vis.visible(&guest, &[other]).await.unwrap().is_empty());
    }
}
