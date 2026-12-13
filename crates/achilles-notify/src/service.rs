//! Notification Center read/write service used by HTTP handlers.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::SystemTime;

use sqlx::PgPool;
use uuid::Uuid;

use crate::count::{resolve_visibility, unread_groups, visible_unread_count};
use crate::cursor::{NotificationCursor, encode_cursor, parse_list_page};
use crate::error::NotifyError;
use crate::registry::NotificationRegistry;
use crate::settings;
use crate::source::TargetRef;
use crate::store::{self, NotificationRow};
use crate::time::{InstantError, ParsedInstant};
use crate::types::{
    Caller, ListParams, Notification, NotificationEvent, NotificationPublisher,
    NotificationReadEventData, NotificationSettings, Page,
};

/// Domain service for listing notifications, reading counts, marking read, and DND settings.
#[derive(Clone)]
pub struct NotificationService {
    pool: PgPool,
    registry: Arc<NotificationRegistry>,
    publisher: Arc<dyn NotificationPublisher>,
}

impl NotificationService {
    #[must_use]
    pub fn new(
        pool: PgPool,
        registry: Arc<NotificationRegistry>,
        publisher: Arc<dyn NotificationPublisher>,
    ) -> Self {
        Self {
            pool,
            registry,
            publisher,
        }
    }

    /// Lists notifications for `caller`, applying per-source visibility checks once per source.
    pub async fn list(
        &self,
        caller: &Caller,
        params: &ListParams,
    ) -> Result<Page<Notification>, NotifyError> {
        let req = parse_list_page(params)?;
        let fetch_limit = i64::from(req.limit) + 1;

        let listed = store::list_page(
            &self.pool,
            caller.org_id,
            caller.user_id,
            req.unread_only,
            req.cursor.as_ref(),
            fetch_limit,
        )
        .await?;

        let mut keyset = listed.keyset;
        let has_more = keyset.len() > req.limit as usize;
        keyset.truncate(req.limit as usize);

        // Only keyset rows issue the next cursor; moved rows are extra and do not count toward limit.
        let next_cursor = if has_more {
            let sx = listed.sx.ok_or_else(|| {
                NotifyError::Internal("page statement returned no snapshot".to_owned())
            })?;
            keyset
                .last()
                .map(|last| {
                    encode_cursor(&NotificationCursor {
                        v: 2,
                        oa: last.cursor_oa.clone(),
                        id: last.id,
                        sx: Some(sx),
                    })
                })
                .transpose()?
        } else {
            None
        };

        let mut rows = listed.moved;
        rows.append(&mut keyset);

        let visible_flags = self.evaluate_visibility(caller, &rows).await?;
        let data = rows
            .into_iter()
            .zip(visible_flags)
            .map(|(row, is_visible)| row.into_wire(!is_visible))
            .collect();

        Ok(Page { data, next_cursor })
    }

    /// Returns the unread count `caller` sees: rows whose source shows them, restricted rows left
    /// out (docs/notifications.md, "Unread count follows visibility").
    pub async fn unread_count(&self, caller: &Caller) -> Result<i64, NotifyError> {
        self.visible_count(caller).await
    }

    async fn visible_count(&self, caller: &Caller) -> Result<i64, NotifyError> {
        visible_unread_count(&self.pool, &self.registry, &caller.viewer())
            .await
            .map_err(|err| NotifyError::Internal(err.to_string()))
    }

    /// Marks one notification read (idempotent). Returns `NotFound` if missing or owned by
    /// another user or organization.
    pub async fn mark_read(
        &self,
        caller: &Caller,
        notification_id: Uuid,
    ) -> Result<(), NotifyError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let outcome =
            store::mark_one_read_in_tx(&mut tx, caller.org_id, caller.user_id, notification_id)
                .await?;
        let Some(changed) = outcome else {
            return Err(NotifyError::NotFound);
        };
        tx.commit().await?;

        if changed {
            match self.visible_count(caller).await {
                Ok(unread_count) => {
                    self.publish_read(
                        caller.org_id,
                        caller.user_id,
                        Some(vec![notification_id.to_string()]),
                        None,
                        unread_count,
                    );
                }
                Err(err) => {
                    tracing::warn!(
                        org_id = %caller.org_id,
                        user_id = %caller.user_id,
                        notification_id = %notification_id,
                        error = %err,
                        "post-commit unread count failed after mark_read; skipping notification.read push"
                    );
                }
            }
        }
        Ok(())
    }

    /// Marks all unread notifications of `caller` up to `up_to_occurred_at` (or all when `None`)
    /// read, and returns the remaining unread count.
    pub async fn mark_all_read(
        &self,
        caller: &Caller,
        up_to_occurred_at_raw: Option<&str>,
    ) -> Result<i64, NotifyError> {
        let parsed_up_to = match up_to_occurred_at_raw {
            None => None,
            Some(raw) => Some(ParsedInstant::parse_rfc3339(raw).map_err(|InstantError| {
                NotifyError::field(
                    "/upToOccurredAt",
                    "invalid",
                    "Use a valid RFC 3339 instant or null.",
                )
            })?),
        };

        let viewer = caller.viewer();
        let mut known: HashMap<(String, TargetRef), bool> = HashMap::new();
        for _attempt in 0..3 {
            let mut tx = achilles_db::begin_request(&self.pool).await?;
            store::mark_all_read_in_tx(
                &mut tx,
                caller.org_id,
                caller.user_id,
                parsed_up_to.as_ref(),
            )
            .await?;
            let groups = unread_groups(&mut *tx, &viewer)
                .await
                .map_err(|err| NotifyError::Internal(err.to_string()))?;

            let mut missing: Vec<(String, TargetRef)> = Vec::new();
            for group in &groups {
                let key = (group.source.clone(), group.target.clone());
                if !known.contains_key(&key) {
                    missing.push(key);
                }
            }

            if missing.is_empty() {
                let total = groups.into_iter().fold(0_i64, |acc, group| {
                    if known
                        .get(&(group.source, group.target))
                        .copied()
                        .unwrap_or(false)
                    {
                        acc.saturating_add(group.count)
                    } else {
                        acc
                    }
                });
                tx.commit().await?;
                self.publish_read(
                    caller.org_id,
                    caller.user_id,
                    None,
                    parsed_up_to.map(|ts| ts.wire_utc().to_owned()),
                    total,
                );
                return Ok(total);
            }

            // Return the pooled connection before calling sources, so visibility queries never
            // contend with this request's own open transaction on a small pool.
            tx.rollback().await?;
            let flags = resolve_visibility(&self.registry, &viewer, &missing)
                .await
                .map_err(|err| NotifyError::Internal(err.to_string()))?;
            for (key, visible) in missing.into_iter().zip(flags) {
                known.insert(key, visible);
            }
        }

        Err(NotifyError::Unavailable)
    }

    /// Returns DND settings for `caller`, defaulting to disabled when no row exists.
    pub async fn get_settings(&self, caller: &Caller) -> Result<NotificationSettings, NotifyError> {
        settings::fetch_settings(&self.pool, caller.org_id, caller.user_id).await
    }

    /// Updates DND settings for `caller`.
    pub async fn put_settings(
        &self,
        caller: &Caller,
        is_dnd_enabled: bool,
        dnd_ends_at_raw: Option<&str>,
    ) -> Result<NotificationSettings, NotifyError> {
        let parsed_ends_at =
            settings::validate_settings_update(is_dnd_enabled, dnd_ends_at_raw, SystemTime::now())?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let updated = settings::upsert_settings(
            &mut *tx,
            caller.org_id,
            caller.user_id,
            is_dnd_enabled,
            parsed_ends_at.as_ref(),
        )
        .await?;
        tx.commit().await?;
        Ok(updated)
    }

    /// Calls `source.visible` at most once per distinct registered source on the page.
    async fn evaluate_visibility(
        &self,
        caller: &Caller,
        rows: &[NotificationRow],
    ) -> Result<Vec<bool>, NotifyError> {
        if rows.is_empty() {
            return Ok(Vec::new());
        }

        let mut groups: HashMap<&str, Vec<(usize, TargetRef)>> = HashMap::new();
        for (idx, row) in rows.iter().enumerate() {
            groups.entry(row.source.as_str()).or_default().push((
                idx,
                TargetRef {
                    target_type: row.target_type.clone(),
                    id: row.target_id,
                    parent_id: row.target_parent_id,
                },
            ));
        }

        let viewer = caller.viewer();
        let mut results = vec![false; rows.len()];

        for (source_key, entries) in groups {
            let Some(source) = self.registry.get(source_key) else {
                // Unregistered source fails closed: every row from it stays restricted.
                continue;
            };
            let targets: Vec<TargetRef> = entries.iter().map(|(_, t)| t.clone()).collect();
            let flags = source
                .visible(&viewer, &targets)
                .await
                .map_err(|err| NotifyError::Internal(err.to_string()))?;
            if flags.len() != entries.len() {
                return Err(NotifyError::Internal(format!(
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

    fn publish_read(
        &self,
        org_id: Uuid,
        user_id: Uuid,
        ids: Option<Vec<String>>,
        up_to_occurred_at: Option<String>,
        unread_count: i64,
    ) {
        let Ok(data) = serde_json::to_value(NotificationReadEventData {
            ids,
            up_to_occurred_at,
            unread_count,
        }) else {
            return;
        };
        self.publisher.publish_to_user(
            org_id,
            user_id,
            NotificationEvent {
                id: Uuid::now_v7(),
                event_type: "notification.read".to_owned(),
                occurred_at: SystemTime::now(),
                tenant_id: org_id,
                data,
            },
        );
    }
}
