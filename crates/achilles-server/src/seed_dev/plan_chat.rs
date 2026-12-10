//! Read-only preflight classification for starter chat conversations and messages.

use std::collections::{BTreeSet, HashMap};

use sqlx::PgConnection;
use sqlx::types::Uuid;

use super::super::fixtures::{ChatMessageSpec, ConversationSpec, ValidatedFixtures};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::seed_dev) enum ConversationAction {
    Create,
    Skip,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::seed_dev) enum MessageAction {
    Create,
    Skip,
}

type StoredConversationRow = (
    Option<Uuid>,
    String,
    Option<String>,
    String,
    Option<String>,
    Uuid,
);

type StoredMessageRow = (Uuid, Uuid, Uuid, String, String);

pub(super) async fn classify_conversation(
    conn: &mut PgConnection,
    conv: &ConversationSpec,
) -> Result<ConversationAction, String> {
    let existing = sqlx::query_as::<_, StoredConversationRow>(
        "SELECT org_id, kind, name, description, dm_key, created_by \
         FROM conversations WHERE id = $1",
    )
    .bind(conv.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some((org_id, kind, name, description, dm_key, created_by)) = existing else {
        if let Some(ref key) = conv.dm_key {
            // Decision 3: dm_key is only taken within the same org (NULL for an ext_dm), so the
            // lookup filters by the conversation's own org, NULLs compared as equal.
            let key_owner = sqlx::query_scalar::<_, Uuid>(
                "SELECT id FROM conversations \
                 WHERE dm_key = $1 AND org_id IS NOT DISTINCT FROM $2",
            )
            .bind(key)
            .bind(conv.org_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| err.to_string())?;
            if let Some(other_id) = key_owner {
                return Err(format!(
                    "conflict: conversation {} dm_key is already taken by {}",
                    conv.id, other_id
                ));
            }
        }
        return Ok(ConversationAction::Create);
    };

    if org_id != conv.org_id
        || kind != conv.kind.as_str()
        || name != conv.name
        || description != conv.description
        || dm_key != conv.dm_key
        || created_by != conv.created_by
    {
        return Err(format!(
            "conflict: conversation {} fields do not match fixture",
            conv.id
        ));
    }

    let members = sqlx::query_as::<_, (Uuid, Uuid)>(
        "SELECT org_id, user_id FROM conversation_members WHERE conversation_id = $1",
    )
    .bind(conv.id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;
    let stored_members: BTreeSet<(Uuid, Uuid)> = members.into_iter().collect();
    if stored_members != conv.members_by_org {
        return Err(format!(
            "conflict: conversation {} members do not match fixture",
            conv.id
        ));
    }

    Ok(ConversationAction::Skip)
}

pub(super) async fn classify_message(
    conn: &mut PgConnection,
    msg: &ChatMessageSpec,
) -> Result<MessageAction, String> {
    let existing = sqlx::query_as::<_, StoredMessageRow>(
        "SELECT conversation_id, sender_org_id, sender_id, kind, body \
         FROM messages WHERE id = $1",
    )
    .bind(msg.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some((conversation_id, sender_org_id, sender_id, kind, body)) = existing else {
        let client_msg_id = msg.id.hyphenated().to_string();
        let key_owner = sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM messages \
             WHERE conversation_id = $1 AND sender_id = $2 AND client_msg_id = $3",
        )
        .bind(msg.conversation_id)
        .bind(msg.sender_id)
        .bind(&client_msg_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| err.to_string())?;
        if let Some(other_id) = key_owner {
            return Err(format!(
                "conflict: message {} idempotency key is already used by {}",
                msg.id, other_id
            ));
        }
        return Ok(MessageAction::Create);
    };

    if conversation_id != msg.conversation_id
        || sender_org_id != msg.sender_org_id
        || sender_id != msg.sender_id
        || kind != "text"
        || body != msg.body
    {
        return Err(format!(
            "conflict: message {} fields do not match fixture",
            msg.id
        ));
    }

    Ok(MessageAction::Skip)
}

pub(super) fn check_chat_consistency(
    fixtures: &ValidatedFixtures,
    conv_actions: &[ConversationAction],
    msg_actions: &[MessageAction],
) -> Result<(), String> {
    let mut conv_action_by_id = HashMap::with_capacity(fixtures.conversations.len());
    for (conv, &action) in fixtures.conversations.iter().zip(conv_actions.iter()) {
        conv_action_by_id.insert(conv.id, action);
    }

    for (msg, &action) in fixtures.messages.iter().zip(msg_actions.iter()) {
        if conv_action_by_id.get(&msg.conversation_id) == Some(&ConversationAction::Create)
            && action == MessageAction::Skip
        {
            return Err(format!(
                "conflict: message {} exists without its fixture conversation {}",
                msg.id, msg.conversation_id
            ));
        }
    }

    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use achilles_message::ConversationKind;

    use super::*;

    fn minimal_fixtures(conv_id: Uuid, msg_id: Uuid) -> ValidatedFixtures {
        let org_id = Uuid::from_u128(1);
        let user_id = Uuid::from_u128(2);
        ValidatedFixtures {
            orgs: Vec::new(),
            users: Vec::new(),
            teams: Vec::new(),
            contacts: Vec::new(),
            departments: Vec::new(),
            groups: Vec::new(),
            calendar: None,
            room_media: Vec::new(),
            room_media_requested: 0,
            conversations: vec![ConversationSpec {
                id: conv_id,
                org_id: Some(org_id),
                kind: ConversationKind::Channel,
                name: Some("General".to_owned()),
                description: String::new(),
                dm_key: None,
                created_by: user_id,
                member_ids: vec![user_id],
                members_by_org: BTreeSet::from([(org_id, user_id)]),
                unread_by_user: HashMap::new(),
            }],
            messages: vec![ChatMessageSpec {
                id: msg_id,
                conversation_id: conv_id,
                sender_id: user_id,
                sender_org_id: org_id,
                body: "Hello".to_owned(),
            }],
            meetings: Vec::new(),
        }
    }

    #[test]
    fn consistency_allows_matching_create_and_skip_combinations() {
        let fixtures = minimal_fixtures(Uuid::from_u128(10), Uuid::from_u128(20));
        assert!(
            check_chat_consistency(
                &fixtures,
                &[ConversationAction::Create],
                &[MessageAction::Create]
            )
            .is_ok()
        );
        assert!(
            check_chat_consistency(
                &fixtures,
                &[ConversationAction::Skip],
                &[MessageAction::Skip]
            )
            .is_ok()
        );
        assert!(
            check_chat_consistency(
                &fixtures,
                &[ConversationAction::Skip],
                &[MessageAction::Create]
            )
            .is_ok()
        );
    }

    #[test]
    fn consistency_rejects_existing_message_without_conversation() {
        let fixtures = minimal_fixtures(Uuid::from_u128(10), Uuid::from_u128(20));
        let err = check_chat_consistency(
            &fixtures,
            &[ConversationAction::Create],
            &[MessageAction::Skip],
        )
        .unwrap_err();
        assert!(err.starts_with("conflict:"), "{err}");
    }
}
