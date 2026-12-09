//! Calls `NotificationSource` implementation (`key = "calls"`).
//!
//! Consumes `call.missed` (consumer_only, targeted per missed callee) and produces one
//! `call_missed` notification per call per callee (`once = true`). Consumes `meeting.invited`
//! (consumer_only, one per invitee) and produces one `meeting_invited` notification per event.
//! Visibility checks conversation membership, and for a meeting the `meeting#participant` tuple
//! plus a participant row that is not `rejected`, through `PermissionService` and the pool.

use std::collections::HashMap;
use std::sync::Arc;

use achilles_notify::{
    BoxFuture, Draft, NotificationSource, SourceAction, SourceError, SourceEvent, TargetRef, Viewer,
};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermissionService, Relation, Subject, SubjectType,
};
use serde::Deserialize;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::chat_source::parse_payload;

const CALL_EVENT_TYPES: &[&str] = &["call.missed", "meeting.invited"];

/// Whether a viewer's participant row on a meeting is live, that is not `rejected`. A kick keeps
/// the tuple, so the tuple alone does not decide who may see a meeting invite.
pub(crate) trait MeetingRowLookup: Send + Sync {
    fn is_live<'a>(
        &'a self,
        meeting_id: Uuid,
        org_id: Uuid,
        user_id: Uuid,
    ) -> BoxFuture<'a, Result<bool, SourceError>>;
}

struct PgMeetingRows {
    pool: PgPool,
}

impl MeetingRowLookup for PgMeetingRows {
    fn is_live<'a>(
        &'a self,
        meeting_id: Uuid,
        org_id: Uuid,
        user_id: Uuid,
    ) -> BoxFuture<'a, Result<bool, SourceError>> {
        Box::pin(async move {
            sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS (\
                     SELECT 1 FROM meeting_participants \
                     WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3 \
                       AND admission_state <> 'rejected')",
            )
            .bind(meeting_id)
            .bind(org_id)
            .bind(user_id)
            .fetch_one(&self.pool)
            .await
            .map_err(|err| SourceError::Other(err.to_string()))
        })
    }
}

/// Notification source for in-org calls and meeting invites.
pub(crate) struct CallsNotificationSource {
    perm: Arc<dyn PermissionService>,
    rows: Arc<dyn MeetingRowLookup>,
}

impl CallsNotificationSource {
    pub(crate) fn new(perm: Arc<dyn PermissionService>, pool: PgPool) -> Self {
        Self::with_rows(perm, Arc::new(PgMeetingRows { pool }))
    }

    pub(crate) fn with_rows(
        perm: Arc<dyn PermissionService>,
        rows: Arc<dyn MeetingRowLookup>,
    ) -> Self {
        Self { perm, rows }
    }

    async fn meeting_visible(
        &self,
        viewer: &Viewer,
        org: OrgId,
        subject: &Subject,
        meeting_id: Uuid,
    ) -> Result<bool, SourceError> {
        let meeting_type =
            ObjectType::new("meeting").map_err(|e| SourceError::Other(e.to_string()))?;
        let object = ObjectRef::new(meeting_type, meeting_id)
            .map_err(|e| SourceError::Other(e.to_string()))?;
        let participant =
            Relation::new("participant").map_err(|e| SourceError::Other(e.to_string()))?;
        let has_tuple = self
            .perm
            .check(org, subject, &participant, &object)
            .await
            .map_err(|e| SourceError::Other(e.to_string()))?;
        if !has_tuple {
            return Ok(false);
        }
        self.rows
            .is_live(meeting_id, viewer.org_id, viewer.user_id)
            .await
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MeetingInvitedPayload {
    meeting_id: Uuid,
    title: String,
    inviter_id: Uuid,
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
                "meeting.invited" => on_meeting_invited(event),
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
                if target.id.is_nil() {
                    continue;
                }
                let allowed = match target.target_type.as_str() {
                    "conversation" => {
                        if let Some(&cached) = cache.get(&target.id) {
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
                        }
                    }
                    "meeting" => {
                        self.meeting_visible(viewer, org, &subject, target.id)
                            .await?
                    }
                    _ => false,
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

/// One draft per `meeting.invited` event. The group key holds the event id, so a re-invite after a
/// kick notifies again while a replayed event does not.
fn on_meeting_invited(event: &SourceEvent<'_>) -> Result<Vec<SourceAction>, SourceError> {
    let payload: MeetingInvitedPayload = parse_payload(event)?;
    let recipient = event.target.ok_or_else(|| SourceError::Payload {
        event_type: event.event_type.to_owned(),
        reason: "meeting.invited is missing target".to_owned(),
    })?;

    Ok(vec![SourceAction::Notify(Draft {
        recipient,
        kind: "meeting_invited",
        actor_id: Some(payload.inviter_id),
        target: TargetRef {
            target_type: "meeting".to_owned(),
            id: payload.meeting_id,
            parent_id: None,
        },
        preview: Some(payload.title),
        group_key: Some(format!("{}:{}", payload.meeting_id, event.id)),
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

    /// Live participant rows as `(meeting, user)` pairs; every other pair is absent or rejected.
    struct LiveRows {
        live: HashSet<(Uuid, Uuid)>,
    }

    impl MeetingRowLookup for LiveRows {
        fn is_live<'a>(
            &'a self,
            meeting_id: Uuid,
            _org_id: Uuid,
            user_id: Uuid,
        ) -> BoxFuture<'a, Result<bool, SourceError>> {
            let ok = self.live.contains(&(meeting_id, user_id));
            Box::pin(async move { Ok(ok) })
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

    #[test]
    fn on_meeting_invited_produces_one_meeting_draft_per_event() {
        let org_id = Uuid::now_v7();
        let invitee_id = Uuid::now_v7();
        let inviter_id = Uuid::now_v7();
        let meeting_id = Uuid::now_v7();
        let event_id = Uuid::now_v7();
        let payload = json!({
            "meetingId": meeting_id,
            "title": "Vendor review",
            "inviterId": inviter_id,
        });
        let event = SourceEvent {
            id: event_id,
            event_type: "meeting.invited",
            org_id: Some(org_id),
            aggregate_type: "meeting",
            aggregate_id: meeting_id,
            payload: &payload,
            target: Some(Recipient {
                org_id,
                user_id: invitee_id,
            }),
            occurred_at: std::time::SystemTime::UNIX_EPOCH,
        };

        let actions = on_meeting_invited(&event).unwrap();
        assert_eq!(actions.len(), 1);
        let SourceAction::Notify(draft) = &actions[0] else {
            panic!("expected Notify action");
        };
        assert_eq!(draft.recipient.user_id, invitee_id);
        assert_eq!(draft.kind, "meeting_invited");
        assert_eq!(draft.actor_id, Some(inviter_id));
        assert_eq!(draft.preview.as_deref(), Some("Vendor review"));
        assert_eq!(
            draft.group_key.as_deref(),
            Some(format!("{meeting_id}:{event_id}").as_str())
        );
        assert!(draft.once);
        assert_eq!(draft.target.target_type, "meeting");
        assert_eq!(draft.target.id, meeting_id);

        let broken = json!({ "meetingId": meeting_id, "title": "x" });
        let bad = SourceEvent {
            payload: &broken,
            ..event
        };
        assert!(on_meeting_invited(&bad).is_err());
    }

    #[tokio::test]
    async fn visible_checks_conversation_membership() {
        let org_id = Uuid::now_v7();
        let member_id = Uuid::now_v7();
        let outsider_id = Uuid::now_v7();
        let conv_id = Uuid::now_v7();

        let mut allowed = HashSet::new();
        allowed.insert((member_id, conv_id));
        let source = CallsNotificationSource::with_rows(
            Arc::new(SetPerm { allowed }),
            Arc::new(LiveRows {
                live: HashSet::new(),
            }),
        );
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

    #[tokio::test]
    async fn visible_meeting_needs_the_tuple_and_a_row_that_is_not_rejected() {
        let org_id = Uuid::now_v7();
        let participant_id = Uuid::now_v7();
        let kicked_id = Uuid::now_v7();
        let stranger_id = Uuid::now_v7();
        let meeting_id = Uuid::now_v7();

        // The kicked person keeps the tuple; their row is `rejected`, so it is absent from `live`.
        let allowed: HashSet<(Uuid, Uuid)> =
            [(participant_id, meeting_id), (kicked_id, meeting_id)]
                .into_iter()
                .collect();
        let live: HashSet<(Uuid, Uuid)> = [(meeting_id, participant_id)].into_iter().collect();
        let source = CallsNotificationSource::with_rows(
            Arc::new(SetPerm { allowed }),
            Arc::new(LiveRows { live }),
        );
        let targets = vec![TargetRef {
            target_type: "meeting".to_owned(),
            id: meeting_id,
            parent_id: None,
        }];

        for (user_id, expected) in [
            (participant_id, true),
            (kicked_id, false),
            (stranger_id, false),
        ] {
            let viewer = Viewer {
                org_id,
                user_id,
                is_guest: false,
            };
            assert_eq!(
                source.visible(&viewer, &targets).await.unwrap(),
                vec![expected],
                "viewer {user_id}"
            );
        }
    }
}
