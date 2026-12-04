//! Message mention normalization and `message.mentioned` outbox event emission.

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::caller::Caller;
use crate::error::MessageError;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::types::event_preview;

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

/// Emits one targeted `message.mentioned` outbox row per recipient. With `has_mention_all`,
/// targets every active direct member other than the sender; otherwise targets `stored_mentions`.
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
    has_mention_all: bool,
    active_members: &[(Uuid, Uuid)],
) -> Result<(), MessageError> {
    if !has_mention_all && stored_mentions.is_empty() {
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
        stored_mentions
            .iter()
            .filter_map(|uid| org_by_user.get(uid).map(|&org_id| (org_id, *uid)))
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
}
