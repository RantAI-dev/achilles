//! Docs `NotificationSource` (`key = "docs"`): mentions and replies in comments, and mentions
//! typed in a document (docs/notifications.md, "Docs comments and mentions").
//!
//! The events are `consumer_only` rows of the write's own transaction and carry ids, never text:
//! the preview is read when the row is consumed, and a comment deleted by then makes nothing.
//! The lists in a payload are not filtered by access: the consumer drops every draft whose
//! recipient is inactive or whose `visible()` is false. A lookup that fails is an error, never
//! `true`.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

const EVENT_COMMENT_CREATED: &str = "doc.comment_created";
const EVENT_COMMENT_MENTIONED: &str = "doc.comment_mentioned";
const EVENT_COMMENT_DELETED: &str = "doc.comment_deleted";
const EVENT_DOC_MENTIONED: &str = "doc.mentioned";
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

const COMMENT_MENTION: &str = "docs_comment_mention";
const COMMENT_REPLY: &str = "docs_comment_reply";
const BODY_MENTION: &str = "docs_mention";
const COMMENT_TARGET: &str = "doc_comment";
const ASSET_TARGET: &str = "asset";

/// Notification source for Docs comments and mentions.
pub(crate) struct DocsNotificationSource {
    perm: Arc<dyn PermissionService>,
    pool: PgPool,
}

impl DocsNotificationSource {
    pub(crate) fn new(perm: Arc<dyn PermissionService>, pool: PgPool) -> Self {
        Self { perm, pool }
    }

    /// Each of `ids` that is a comment on a live document of `org_id`, with its document.
    async fn live_comments(
        &self,
        org_id: Uuid,
        ids: &[Uuid],
    ) -> Result<HashMap<Uuid, Uuid>, SourceError> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let rows: Vec<(Uuid, Uuid)> = sqlx::query_as(
            "SELECT c.id, c.asset_id \
             FROM doc_comments c \
             JOIN workspace_assets a ON a.org_id = c.org_id AND a.id = c.asset_id \
             WHERE c.org_id = $1 AND c.id = ANY($2) AND a.trashed_at IS NULL",
        )
        .bind(org_id)
        .bind(ids)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().collect())
    }

    /// Each of `ids` that is a live asset of `org_id`.
    async fn live_assets(&self, org_id: Uuid, ids: &[Uuid]) -> Result<HashSet<Uuid>, SourceError> {
        if ids.is_empty() {
            return Ok(HashSet::new());
        }
        let rows: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM workspace_assets \
             WHERE org_id = $1 AND id = ANY($2) AND trashed_at IS NULL",
        )
        .bind(org_id)
        .bind(ids)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().collect())
    }

    async fn holds(
        &self,
        viewer: &Viewer,
        asset_id: Uuid,
        relation: &str,
    ) -> Result<bool, SourceError> {
        let org = OrgId::new(viewer.org_id).map_err(other)?;
        let subject_type = if viewer.is_guest {
            SubjectType::Guest
        } else {
            SubjectType::User
        };
        let subject = Subject::new(subject_type, viewer.user_id).map_err(other)?;
        let relation = Relation::new(relation).map_err(other)?;
        let object =
            ObjectRef::new(ObjectType::new("asset").map_err(other)?, asset_id).map_err(other)?;
        self.perm
            .check(org, &subject, &relation, &object)
            .await
            .map_err(other)
    }
}

fn other(err: impl std::fmt::Display) -> SourceError {
    SourceError::Other(err.to_string())
}

impl NotificationSource for DocsNotificationSource {
    fn key(&self) -> &'static str {
        "docs"
    }

    fn event_types(&self) -> &'static [&'static str] {
        &[
            EVENT_COMMENT_CREATED,
            EVENT_COMMENT_MENTIONED,
            EVENT_COMMENT_DELETED,
            EVENT_DOC_MENTIONED,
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
            match event.event_type {
                EVENT_COMMENT_CREATED | EVENT_COMMENT_MENTIONED => {
                    on_comment_written(conn, org_id, parse_payload(event)?).await
                }
                EVENT_COMMENT_DELETED => {
                    on_comment_deleted(conn, org_id, parse_payload(event)?).await
                }
                EVENT_DOC_MENTIONED => on_doc_mentioned(conn, org_id, parse_payload(event)?).await,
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
            let ids_of = |target_type: &str| -> Vec<Uuid> {
                targets
                    .iter()
                    .filter(|target| target.target_type == target_type)
                    .map(|target| target.id)
                    .collect()
            };
            let comments = self
                .live_comments(viewer.org_id, &ids_of(COMMENT_TARGET))
                .await?;
            let assets = self
                .live_assets(viewer.org_id, &ids_of(ASSET_TARGET))
                .await?;

            // One page often points many rows at one document.
            let mut checked: HashMap<(Uuid, &str), bool> = HashMap::new();
            let mut out = Vec::with_capacity(targets.len());
            for target in targets {
                // A comment needs commenter, a body mention only needs view access.
                let needed = match target.target_type.as_str() {
                    COMMENT_TARGET => comments
                        .get(&target.id)
                        .filter(|asset_id| target.parent_id == Some(**asset_id))
                        .map(|asset_id| (*asset_id, "commenter")),
                    ASSET_TARGET => assets.get(&target.id).map(|id| (*id, "viewer")),
                    _ => None,
                };
                let allowed = match needed {
                    None => false,
                    Some(key) => match checked.get(&key) {
                        Some(&known) => known,
                        None => {
                            let allowed = self.holds(viewer, key.0, key.1).await?;
                            checked.insert(key, allowed);
                            allowed
                        }
                    },
                };
                out.push(allowed);
            }
            Ok(out)
        })
    }
}

/// `doc.comment_created` and `doc.comment_mentioned`; only the first lists reply recipients.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommentWritten {
    asset_id: Uuid,
    comment_id: Uuid,
    actor_id: Uuid,
    mention_user_ids: Vec<Uuid>,
    #[serde(default)]
    reply_recipient_ids: Vec<Uuid>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommentDeleted {
    comment_ids: Vec<Uuid>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DocMentioned {
    asset_id: Uuid,
    actor_id: Uuid,
    user_ids: Vec<Uuid>,
    seq: i64,
}

async fn on_comment_written(
    conn: &mut PgConnection,
    org_id: Uuid,
    payload: CommentWritten,
) -> Result<Vec<SourceAction>, SourceError> {
    if payload.mention_user_ids.is_empty() && payload.reply_recipient_ids.is_empty() {
        return Ok(Vec::new());
    }
    let body: Option<String> = sqlx::query_scalar(
        "SELECT body FROM doc_comments WHERE org_id = $1 AND asset_id = $2 AND id = $3",
    )
    .bind(org_id)
    .bind(payload.asset_id)
    .bind(payload.comment_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(body) = body else {
        return Ok(Vec::new());
    };
    Ok(comment_drafts(org_id, &payload, trim_preview(&body)))
}

fn comment_drafts(
    org_id: Uuid,
    payload: &CommentWritten,
    preview: Option<String>,
) -> Vec<SourceAction> {
    let mentions = payload
        .mention_user_ids
        .iter()
        .map(|user_id| (COMMENT_MENTION, *user_id));
    let replies = payload
        .reply_recipient_ids
        .iter()
        .map(|user_id| (COMMENT_REPLY, *user_id));
    mentions
        .chain(replies)
        .map(|(kind, user_id)| {
            SourceAction::Notify(Draft {
                recipient: Recipient { org_id, user_id },
                kind,
                actor_id: Some(payload.actor_id),
                target: TargetRef {
                    target_type: COMMENT_TARGET.to_owned(),
                    id: payload.comment_id,
                    parent_id: Some(payload.asset_id),
                },
                preview: preview.clone(),
                group_key: None,
                group_seq: None,
                once: false,
            })
        })
        .collect()
}

/// The people with an unread row for a deleted comment get their badge counted again. This reads
/// the stored rows, so a person an edit no longer mentions is found too.
async fn on_comment_deleted(
    conn: &mut PgConnection,
    org_id: Uuid,
    payload: CommentDeleted,
) -> Result<Vec<SourceAction>, SourceError> {
    let recipients: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT recipient_id FROM notifications \
         WHERE org_id = $1 AND target_type = 'doc_comment' AND target_id = ANY($2) \
           AND read_at IS NULL",
    )
    .bind(org_id)
    .bind(&payload.comment_ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(recipients
        .into_iter()
        .map(|user_id| SourceAction::Recount {
            recipient: Recipient { org_id, user_id },
        })
        .collect())
}

async fn on_doc_mentioned(
    conn: &mut PgConnection,
    org_id: Uuid,
    payload: DocMentioned,
) -> Result<Vec<SourceAction>, SourceError> {
    let title: Option<String> =
        sqlx::query_scalar("SELECT title FROM workspace_assets WHERE org_id = $1 AND id = $2")
            .bind(org_id)
            .bind(payload.asset_id)
            .fetch_optional(&mut *conn)
            .await?;
    let Some(title) = title else {
        return Ok(Vec::new());
    };
    Ok(mention_drafts(org_id, &payload, trim_preview(&title)))
}

fn mention_drafts(
    org_id: Uuid,
    payload: &DocMentioned,
    preview: Option<String>,
) -> Vec<SourceAction> {
    let group_key = format!("mention:{}:{}", payload.asset_id, payload.actor_id);
    payload
        .user_ids
        .iter()
        .map(|&user_id| {
            SourceAction::Notify(Draft {
                recipient: Recipient { org_id, user_id },
                kind: BODY_MENTION,
                actor_id: Some(payload.actor_id),
                target: TargetRef {
                    target_type: ASSET_TARGET.to_owned(),
                    id: payload.asset_id,
                    parent_id: None,
                },
                preview: preview.clone(),
                group_key: Some(group_key.clone()),
                group_seq: Some(payload.seq),
                once: false,
            })
        })
        .collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use serde_json::json;

    use super::*;

    fn drafts(actions: Vec<SourceAction>) -> Vec<Draft> {
        actions
            .into_iter()
            .map(|action| match action {
                SourceAction::Notify(draft) => draft,
                other => panic!("expected Notify, got {other:?}"),
            })
            .collect()
    }

    #[test]
    fn the_event_names_are_the_stored_outbox_names() {
        assert_eq!(EVENT_COMMENT_CREATED, "doc.comment_created");
        assert_eq!(EVENT_COMMENT_MENTIONED, "doc.comment_mentioned");
        assert_eq!(EVENT_COMMENT_DELETED, "doc.comment_deleted");
        assert_eq!(EVENT_DOC_MENTIONED, "doc.mentioned");
    }

    #[test]
    fn a_reply_makes_a_mention_row_and_a_reply_row_for_the_listed_people() {
        let [org, asset, comment, actor, mentioned, participant] =
            std::array::from_fn(|_| Uuid::now_v7());
        let payload: CommentWritten = serde_json::from_value(json!({
            "assetId": asset,
            "threadId": Uuid::now_v7(),
            "commentId": comment,
            "actorId": actor,
            "isRoot": false,
            "mentionUserIds": [mentioned],
            "replyRecipientIds": [participant],
        }))
        .unwrap();

        let drafts = drafts(comment_drafts(org, &payload, Some("Done".to_owned())));
        let kinds: Vec<(&str, Uuid)> = drafts
            .iter()
            .map(|d| (d.kind, d.recipient.user_id))
            .collect();
        assert_eq!(
            kinds,
            [
                ("docs_comment_mention", mentioned),
                ("docs_comment_reply", participant)
            ]
        );
        for draft in &drafts {
            assert_eq!(draft.target.target_type, "doc_comment");
            assert_eq!(draft.target.id, comment);
            assert_eq!(draft.target.parent_id, Some(asset));
            assert_eq!(draft.group_key, None, "a comment row is never grouped");
        }
    }

    #[test]
    fn an_edit_event_without_reply_recipients_parses() {
        let payload: CommentWritten = serde_json::from_value(json!({
            "assetId": Uuid::now_v7(),
            "threadId": Uuid::now_v7(),
            "commentId": Uuid::now_v7(),
            "actorId": Uuid::now_v7(),
            "mentionUserIds": [Uuid::now_v7()],
        }))
        .unwrap();
        assert!(payload.reply_recipient_ids.is_empty());
    }

    #[test]
    fn a_body_mention_groups_by_document_and_actor_in_clock_order() {
        let [org, asset, actor, mentioned] = std::array::from_fn(|_| Uuid::now_v7());
        let payload = DocMentioned {
            asset_id: asset,
            actor_id: actor,
            user_ids: vec![mentioned],
            seq: 1_700_000_000_000_001,
        };

        let drafts = drafts(mention_drafts(
            org,
            &payload,
            Some("Launch plan".to_owned()),
        ));
        let [draft] = drafts.as_slice() else {
            panic!("one draft per person: {drafts:?}");
        };
        assert_eq!(draft.kind, "docs_mention");
        assert_eq!(draft.target.target_type, "asset");
        assert_eq!(draft.target.id, asset);
        assert_eq!(draft.target.parent_id, None);
        assert_eq!(
            draft.group_key.as_deref(),
            Some(format!("mention:{asset}:{actor}").as_str())
        );
        assert_eq!(draft.group_seq, Some(1_700_000_000_000_001));
    }
}
