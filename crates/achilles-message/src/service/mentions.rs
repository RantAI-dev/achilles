//! Message mention normalization and `message.mentioned` outbox event emission.

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::caller::Caller;
use crate::error::MessageError;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::types::{GroupMentionNotice, ResolvedMentionGroup, event_preview};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageMentionedPayload {
    conversation_id: String,
    message_id: String,
    sender_id: String,
    recipient_id: String,
    preview: Option<String>,
}

/// Filters `requested` to active direct members excluding `caller_id`, preserving request order
/// and removing duplicates.
pub(crate) fn resolve_stored_mentions(
    active_members: &[(Uuid, Uuid)],
    caller_id: Uuid,
    requested: &[Uuid],
) -> Vec<Uuid> {
    if requested.is_empty() {
        return Vec::new();
    }
    let active_set: HashSet<Uuid> = active_members.iter().map(|(_, uid)| *uid).collect();
    let mut seen = HashSet::with_capacity(requested.len());
    let mut out = Vec::with_capacity(requested.len());
    for &id in requested {
        if id != caller_id && active_set.contains(&id) && seen.insert(id) {
            out.push(id);
        }
    }
    out
}

/// Drops each visible group that no longer exists in the sender's organization (W2-15). The handler
/// resolved the groups before the send transaction opened, so a delete may have committed since.
/// `FOR SHARE` makes a delete that races this send wait until the send commits or rolls back. A
/// dropped group becomes plain text: it is not stored, notifies nobody and yields no hint.
pub(crate) async fn drop_deleted_mention_groups(
    conn: &mut PgConnection,
    org_id: Uuid,
    groups: Vec<ResolvedMentionGroup>,
) -> Result<Vec<ResolvedMentionGroup>, MessageError> {
    let visible_ids: Vec<Uuid> = groups
        .iter()
        .filter(|g| g.visible)
        .map(|g| g.group_id)
        .collect();
    if visible_ids.is_empty() {
        return Ok(groups);
    }
    let live: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM user_groups WHERE org_id = $1 AND id = ANY($2) FOR SHARE",
    )
    .bind(org_id)
    .bind(&visible_ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(groups
        .into_iter()
        .map(|mut group| {
            if group.visible && !live.contains(&group.group_id) {
                group.visible = false;
                group.member_ids.clear();
                group.outside_count = 0;
            }
            group
        })
        .collect())
}

/// Plans the recipients and sender hints for the groups a send mentioned (W2-12).
///
/// Only visible groups count. A recipient is a member who is still active in the conversation and
/// is not the sender, listed once even when several groups name them. The notice comes from each
/// group's `outside_count`, which the resolver computed in the same query as the members.
pub(crate) fn plan_group_mentions(
    active_members: &[(Uuid, Uuid)],
    caller_id: Uuid,
    groups: &[ResolvedMentionGroup],
) -> (Vec<Uuid>, Vec<GroupMentionNotice>) {
    let active_set: HashSet<Uuid> = active_members.iter().map(|(_, uid)| *uid).collect();
    let mut seen = HashSet::new();
    let mut recipients = Vec::new();
    let mut notices = Vec::new();
    for group in groups.iter().filter(|g| g.visible) {
        for &uid in &group.member_ids {
            if uid != caller_id && active_set.contains(&uid) && seen.insert(uid) {
                recipients.push(uid);
            }
        }
        if group.outside_count > 0 {
            notices.push(GroupMentionNotice {
                group_id: group.group_id,
                not_in_conversation: group.outside_count,
            });
        }
    }
    (recipients, notices)
}

/// Emits one targeted `message.mentioned` outbox row per recipient. With `has_mention_all`,
/// targets every active direct member other than the sender; otherwise targets `stored_mentions`
/// followed by `group_recipients`, each recipient once.
#[allow(
    clippy::too_many_arguments,
    reason = "internal send_core helper passing already-loaded transaction fields"
)]
pub(crate) async fn emit_mention_events(
    conn: &mut PgConnection,
    caller: &Caller,
    conversation_id: Uuid,
    conv_org_id: Option<Uuid>,
    message_id: Uuid,
    body: &str,
    stored_mentions: &[Uuid],
    group_recipients: &[Uuid],
    has_mention_all: bool,
    active_members: &[(Uuid, Uuid)],
) -> Result<(), MessageError> {
    if !has_mention_all && stored_mentions.is_empty() && group_recipients.is_empty() {
        return Ok(());
    }

    let targets: Vec<(Uuid, Uuid)> = if has_mention_all {
        let mut seen = HashSet::with_capacity(active_members.len());
        active_members
            .iter()
            .copied()
            .filter(|(_, uid)| *uid != caller.user_id && seen.insert(*uid))
            .collect()
    } else {
        let org_by_user: HashMap<Uuid, Uuid> = active_members
            .iter()
            .map(|&(org_id, uid)| (uid, org_id))
            .collect();
        let mut seen = HashSet::with_capacity(stored_mentions.len() + group_recipients.len());
        stored_mentions
            .iter()
            .chain(group_recipients)
            .copied()
            .filter(|uid| seen.insert(*uid))
            .filter_map(|uid| org_by_user.get(&uid).map(|&org_id| (org_id, uid)))
            .collect()
    };

    if targets.is_empty() {
        return Ok(());
    }

    let conv_id_str = conversation_id.hyphenated().to_string();
    let msg_id_str = message_id.hyphenated().to_string();
    let sender_id_str = caller.user_id.hyphenated().to_string();
    let preview = event_preview(body);

    for (target_org_id, recipient_id) in targets {
        let payload = serde_json::to_value(MessageMentionedPayload {
            conversation_id: conv_id_str.clone(),
            message_id: msg_id_str.clone(),
            sender_id: sender_id_str.clone(),
            recipient_id: recipient_id.hyphenated().to_string(),
            preview: preview.clone(),
        })
        .map_err(|err| MessageError::Internal(format!("serialize message.mentioned: {err}")))?;

        insert_outbox_event(
            conn,
            NewOutboxEvent {
                id: Uuid::now_v7(),
                org_id: conv_org_id,
                event_type: "message.mentioned",
                conversation_id,
                target: Some((target_org_id, recipient_id)),
                payload,
                timestamp_from_send_lock: true,
            },
        )
        .await?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_stored_mentions_keeps_order_and_drops_sender_dups_and_outsiders() {
        let org = Uuid::from_u128(1);
        let sender = Uuid::from_u128(10);
        let a = Uuid::from_u128(20);
        let b = Uuid::from_u128(30);
        let outsider = Uuid::from_u128(40);
        let active = vec![(org, sender), (org, a), (org, b)];

        let resolved = resolve_stored_mentions(&active, sender, &[b, sender, outsider, a, b, a]);
        assert_eq!(resolved, vec![b, a]);
    }

    fn visible_group(
        group_id: u128,
        member_ids: Vec<Uuid>,
        outside_count: i64,
    ) -> ResolvedMentionGroup {
        ResolvedMentionGroup {
            group_id: Uuid::from_u128(group_id),
            visible: true,
            member_ids,
            outside_count,
        }
    }

    #[test]
    fn plan_group_mentions_notifies_members_in_the_conversation_and_counts_outsiders() {
        let org = Uuid::from_u128(1);
        let sender = Uuid::from_u128(10);
        let a = Uuid::from_u128(20);
        let active = vec![(org, sender), (org, a)];
        let group = visible_group(100, vec![a], 1);

        let (recipients, notices) =
            plan_group_mentions(&active, sender, std::slice::from_ref(&group));

        assert_eq!(recipients, vec![a]);
        assert_eq!(
            notices,
            vec![GroupMentionNotice {
                group_id: group.group_id,
                not_in_conversation: 1,
            }]
        );
    }

    #[test]
    fn plan_group_mentions_dedupes_across_groups_and_skips_the_sender() {
        let org = Uuid::from_u128(1);
        let sender = Uuid::from_u128(10);
        let a = Uuid::from_u128(20);
        let b = Uuid::from_u128(30);
        let c = Uuid::from_u128(50);
        let active = vec![(org, sender), (org, a), (org, b), (org, c)];
        let groups = vec![
            visible_group(100, vec![a, b], 0),
            visible_group(101, vec![b, c, a], 0),
        ];

        let (recipients, notices) = plan_group_mentions(&active, sender, &groups);

        assert_eq!(recipients, vec![a, b, c]);
        assert!(notices.is_empty(), "no member is outside the conversation");
    }

    #[test]
    fn plan_group_mentions_ignores_invisible_groups_and_never_notices_the_sender() {
        let org = Uuid::from_u128(1);
        let sender = Uuid::from_u128(10);
        let a = Uuid::from_u128(20);
        let active = vec![(org, sender), (org, a)];
        let hidden = ResolvedMentionGroup {
            group_id: Uuid::from_u128(100),
            visible: false,
            member_ids: vec![a],
            outside_count: 3,
        };
        let empty = visible_group(101, Vec::new(), 0);

        let (recipients, notices) = plan_group_mentions(&active, sender, &[hidden, empty]);

        assert!(recipients.is_empty());
        assert!(notices.is_empty());
    }
}
