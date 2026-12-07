//! Calls `NotificationSource` implementation (`key = "calls"`).
//!
//! Consumes `call.missed` (consumer_only, targeted per missed callee) and produces one
//! `call_missed` notification per call per callee (`once = true`). Visibility checks conversation
//! membership through `PermissionService`.

use std::collections::HashMap;
use std::sync::Arc;

use achilles_notify::{
    BoxFuture, Draft, NotificationSource, SourceAction, SourceError, SourceEvent, TargetRef, Viewer,
};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermissionService, Relation, Subject, SubjectType,
};
use serde::Deserialize;
use sqlx::PgConnection;
use uuid::Uuid;

use super::chat_source::parse_payload;

const CALL_EVENT_TYPES: &[&str] = &["call.missed"];

/// Notification source for missed in-org calls.
pub(crate) struct CallsNotificationSource {
    perm: Arc<dyn PermissionService>,
}

impl CallsNotificationSource {
    pub(crate) fn new(perm: Arc<dyn PermissionService>) -> Self {
        Self { perm }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CallMissedPayload {
    call_id: Uuid,
    conversation_id: Uuid,
    initiator_id: Uuid,
    media_kind: String,
}

impl NotificationSource for CallsNotificationSource {
    fn key(&self) -> &'static str {
        "calls"
    }

    fn event_types(&self) -> &'static [&'static str] {
        CALL_EVENT_TYPES
    }

    fn on_event<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        event: &'a SourceEvent<'a>,
    ) -> BoxFuture<'a, Result<Vec<SourceAction>, SourceError>> {
        Box::pin(async move {
            match event.event_type {
                "call.missed" => on_call_missed(event),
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
            let org = OrgId::new(viewer.org_id).map_err(|e| SourceError::Other(e.to_string()))?;
            let subject_type = if viewer.is_guest {
                SubjectType::Guest
            } else {
                SubjectType::User
            };
            let subject = Subject::new(subject_type, viewer.user_id)
                .map_err(|e| SourceError::Other(e.to_string()))?;
            let relation =
                Relation::new("member").map_err(|e| SourceError::Other(e.to_string()))?;
            let conv_type =
                ObjectType::new("conversation").map_err(|e| SourceError::Other(e.to_string()))?;

            let mut cache: HashMap<Uuid, bool> = HashMap::new();
            let mut out = vec![false; targets.len()];

            for (index, target) in targets.iter().enumerate() {
                if target.target_type != "conversation" || target.id.is_nil() {
                    continue;
                }
                let allowed = if let Some(&cached) = cache.get(&target.id) {
                    cached
                } else {
                    let object = ObjectRef::new(conv_type.clone(), target.id)
                        .map_err(|e| SourceError::Other(e.to_string()))?;
                    let allowed = self
                        .perm
                        .check(org, &subject, &relation, &object)
                        .await
                        .map_err(|e| SourceError::Other(e.to_string()))?;
                    cache.insert(target.id, allowed);
                    allowed
                };
                if let Some(slot) = out.get_mut(index) {
                    *slot = allowed;
                }
            }

            Ok(out)
        })
    }
}

fn on_call_missed(event: &SourceEvent<'_>) -> Result<Vec<SourceAction>, SourceError> {
    let payload: CallMissedPayload = parse_payload(event)?;
    let recipient = event.target.ok_or_else(|| SourceError::Payload {
        event_type: event.event_type.to_owned(),
        reason: "call.missed is missing target".to_owned(),
    })?;
    let preview = match payload.media_kind.as_str() {
        "audio" => "Missed audio call",
        "video" => "Missed video call",
        other => {
            return Err(SourceError::Payload {
                event_type: event.event_type.to_owned(),
                reason: format!("unknown mediaKind: {other}"),
            });
        }
    };

    Ok(vec![SourceAction::Notify(Draft {
        recipient,
        kind: "call_missed",
        actor_id: Some(payload.initiator_id),
        target: TargetRef {
            target_type: "conversation".to_owned(),
            id: payload.conversation_id,
            parent_id: None,
        },
        preview: Some(preview.to_owned()),
        group_key: Some(payload.call_id.to_string()),
        group_seq: None,
        once: true,
    })])
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::collections::HashSet;

    use achilles_notify::Recipient;
    use achilles_perm::{BoxFuture as PermFuture, PermError};
    use serde_json::json;

    use super::*;

    struct SetPerm {
        allowed: HashSet<(Uuid, Uuid)>,
    }

    impl PermissionService for SetPerm {
        fn check<'a>(
            &'a self,
            _org: OrgId,
            subject: &'a Subject,
            _relation: &'a Relation,
            object: &'a ObjectRef,
        ) -> PermFuture<'a, Result<bool, PermError>> {
            let ok = self.allowed.contains(&(subject.id(), object.id()));
            Box::pin(async move { Ok(ok) })
        }

        fn list_objects<'a>(
            &'a self,
            _org: OrgId,
            _subject: &'a Subject,
            _relation: &'a Relation,
            _object_type: &'a ObjectType,
        ) -> PermFuture<'a, Result<Vec<Uuid>, PermError>> {
            Box::pin(async { Ok(Vec::new()) })
        }
    }

    #[test]
    fn on_call_missed_produces_one_once_draft_for_audio_and_video() {
        let org_id = Uuid::now_v7();
        let callee_id = Uuid::now_v7();
        let initiator_id = Uuid::now_v7();
        let call_id = Uuid::now_v7();
        let conversation_id = Uuid::now_v7();

        for (media_kind, expected_preview) in [
            ("audio", "Missed audio call"),
            ("video", "Missed video call"),
        ] {
            let payload = json!({
                "callId": call_id,
                "conversationId": conversation_id,
                "initiatorId": initiator_id,
                "mediaKind": media_kind,
            });
            let event = SourceEvent {
                id: Uuid::now_v7(),
                event_type: "call.missed",
                org_id: Some(org_id),
                aggregate_type: "call",
                aggregate_id: call_id,
                payload: &payload,
                target: Some(Recipient {
                    org_id,
                    user_id: callee_id,
                }),
                occurred_at: std::time::SystemTime::UNIX_EPOCH,
            };
            let actions = on_call_missed(&event).unwrap();
            assert_eq!(actions.len(), 1);
            let SourceAction::Notify(draft) = &actions[0] else {
                panic!("expected Notify action");
            };
            assert_eq!(draft.kind, "call_missed");
            assert_eq!(draft.actor_id, Some(initiator_id));
            assert_eq!(draft.preview.as_deref(), Some(expected_preview));
            assert_eq!(
                draft.group_key.as_deref(),
                Some(call_id.to_string().as_str())
            );
            assert!(draft.once);
            assert_eq!(draft.target.target_type, "conversation");
            assert_eq!(draft.target.id, conversation_id);
        }
    }

    #[tokio::test]
    async fn visible_checks_conversation_membership() {
        let org_id = Uuid::now_v7();
        let member_id = Uuid::now_v7();
        let outsider_id = Uuid::now_v7();
        let conv_id = Uuid::now_v7();

        let mut allowed = HashSet::new();
        allowed.insert((member_id, conv_id));
        let source = CallsNotificationSource::new(Arc::new(SetPerm { allowed }));
        let targets = vec![TargetRef {
            target_type: "conversation".to_owned(),
            id: conv_id,
            parent_id: None,
        }];

        let member_viewer = Viewer {
            org_id,
            user_id: member_id,
            is_guest: false,
        };
        assert_eq!(
            source.visible(&member_viewer, &targets).await.unwrap(),
            vec![true]
        );

        let outsider_viewer = Viewer {
            org_id,
            user_id: outsider_id,
            is_guest: false,
        };
        assert_eq!(
            source.visible(&outsider_viewer, &targets).await.unwrap(),
            vec![false]
        );
    }
}
