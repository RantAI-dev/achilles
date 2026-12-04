use std::collections::{BTreeSet, HashMap, HashSet};

use achilles_auth::OrgRole;
use achilles_message::{
    ConversationKind, MAX_CHANNEL_MEMBERS_INPUT, MAX_CHANNEL_NAME_LEN, MAX_DESCRIPTION_LEN,
    MAX_MESSAGE_BODY_LEN, ext_dm_key, org_dm_key,
};
use serde::Deserialize;
use sqlx::types::Uuid;

use super::{
    ContactSpec, FixtureError, UserSpec, fail, parse_ref_uuid, parse_unique_uuid,
    validate_bounded_text,
};

#[derive(Debug, Clone)]
pub(in crate::seed_dev) struct ConversationSpec {
    pub id: Uuid,
    pub org_id: Option<Uuid>,
    pub kind: ConversationKind,
    pub name: Option<String>,
    pub description: String,
    pub dm_key: Option<String>,
    pub created_by: Uuid,
    pub member_ids: Vec<Uuid>,
    pub members_by_org: BTreeSet<(Uuid, Uuid)>,
    pub unread_by_user: HashMap<Uuid, i64>,
}

#[derive(Debug, Clone)]
pub(in crate::seed_dev) struct ChatMessageSpec {
    pub id: Uuid,
    pub conversation_id: Uuid,
    pub sender_id: Uuid,
    pub sender_org_id: Uuid,
    pub body: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RawChat {
    pub conversations: Vec<RawConversation>,
    pub messages: Vec<RawMessage>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RawConversation {
    pub id: String,
    pub kind: String,
    pub name: Option<String>,
    #[serde(default)]
    pub description: String,
    pub created_by: String,
    pub member_ids: Vec<String>,
    #[serde(default)]
    pub unread_by_user: HashMap<String, i64>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RawMessage {
    pub id: String,
    pub conversation_id: String,
    pub sender_id: String,
    pub body: String,
}

pub(super) fn validate_chat(
    raw_chat: &RawChat,
    user_map: &HashMap<Uuid, &UserSpec>,
    contacts: &[ContactSpec],
    seen_ids: &mut HashSet<Uuid>,
) -> Result<(Vec<ConversationSpec>, Vec<ChatMessageSpec>), FixtureError> {
    let conversations =
        validate_conversations(&raw_chat.conversations, user_map, contacts, seen_ids)?;
    let messages = validate_messages(&raw_chat.messages, &conversations, user_map, seen_ids)?;
    Ok((conversations, messages))
}

type ContactPairSet = HashSet<((Uuid, Uuid), (Uuid, Uuid))>;

struct ValidatedMembers {
    member_ids: Vec<Uuid>,
    seen_members: HashSet<Uuid>,
    members_by_org: BTreeSet<(Uuid, Uuid)>,
}

fn validate_conversations(
    raw_convs: &[RawConversation],
    user_map: &HashMap<Uuid, &UserSpec>,
    contacts: &[ContactSpec],
    seen_ids: &mut HashSet<Uuid>,
) -> Result<Vec<ConversationSpec>, FixtureError> {
    let contact_pairs: ContactPairSet = contacts
        .iter()
        .map(|c| {
            canonical_ext_pair(
                (c.requester_org_id, c.requester_user_id),
                (c.recipient_org_id, c.recipient_user_id),
            )
        })
        .collect();

    let mut conversations = Vec::with_capacity(raw_convs.len());
    let mut seen_dm_keys = HashSet::new();

    for (idx, c) in raw_convs.iter().enumerate() {
        let prefix = format!("/conversations/{idx}");
        let id = parse_unique_uuid("chat.json", &format!("{prefix}/id"), &c.id, seen_ids)?;
        let kind = parse_kind(&prefix, &c.kind)?;

        let creator_id =
            parse_ref_uuid("chat.json", &format!("{prefix}/createdBy"), &c.created_by)?;
        let Some(&creator) = user_map.get(&creator_id) else {
            return fail("chat.json", &format!("{prefix}/createdBy"), "unknown user");
        };

        let (name, description) = validate_conv_text(&prefix, kind, c)?;

        // A guest may not create a channel or an ext_dm at all. A guest's dm needs a conversation the
        // guest already shares, and the seed prepares every conversation before its one transaction,
        // so a channel from the same run is not visible yet: let the non-guest member create it.
        if creator.role == OrgRole::Guest {
            return fail(
                "chat.json",
                &format!("{prefix}/createdBy"),
                "guest cannot create a conversation in the seed",
            );
        }

        let ValidatedMembers {
            member_ids,
            seen_members,
            members_by_org,
        } = validate_members(&prefix, kind, creator, &c.member_ids, user_map)?;

        if !seen_members.contains(&creator_id) {
            return fail(
                "chat.json",
                &format!("{prefix}/createdBy"),
                "createdBy must be included in memberIds",
            );
        }

        let (org_id, dm_key) = validate_kind_pair(
            &prefix,
            kind,
            creator.org_id,
            &member_ids,
            user_map,
            &contact_pairs,
            &mut seen_dm_keys,
        )?;

        let unread_by_user = validate_unread(&prefix, &c.unread_by_user, &seen_members)?;

        conversations.push(ConversationSpec {
            id,
            org_id,
            kind,
            name,
            description,
            dm_key,
            created_by: creator_id,
            member_ids,
            members_by_org,
            unread_by_user,
        });
    }

    Ok(conversations)
}

fn parse_kind(prefix: &str, raw: &str) -> Result<ConversationKind, FixtureError> {
    match raw {
        "channel" => Ok(ConversationKind::Channel),
        "dm" => Ok(ConversationKind::Dm),
        "ext_dm" => Ok(ConversationKind::ExtDm),
        _ => fail(
            "chat.json",
            &format!("{prefix}/kind"),
            "kind must be channel, dm, or ext_dm",
        ),
    }
}

fn validate_conv_text(
    prefix: &str,
    kind: ConversationKind,
    c: &RawConversation,
) -> Result<(Option<String>, String), FixtureError> {
    if kind == ConversationKind::Channel {
        let Some(raw_name) = c.name.as_deref() else {
            return fail(
                "chat.json",
                &format!("{prefix}/name"),
                "channel requires a name",
            );
        };
        let name = validate_bounded_text(
            "chat.json",
            &format!("{prefix}/name"),
            raw_name,
            1,
            MAX_CHANNEL_NAME_LEN,
            "channel name must be 1 to 80 characters without control characters",
        )?;
        let description = validate_bounded_text(
            "chat.json",
            &format!("{prefix}/description"),
            &c.description,
            0,
            MAX_DESCRIPTION_LEN,
            "channel description must be at most 500 characters without control characters",
        )?;
        Ok((Some(name), description))
    } else {
        if c.name.is_some() {
            return fail(
                "chat.json",
                &format!("{prefix}/name"),
                "direct message name must be null",
            );
        }
        if !c.description.is_empty() {
            return fail(
                "chat.json",
                &format!("{prefix}/description"),
                "direct message description must be empty",
            );
        }
        Ok((None, String::new()))
    }
}

fn validate_members(
    prefix: &str,
    kind: ConversationKind,
    creator: &UserSpec,
    raw_member_ids: &[String],
    user_map: &HashMap<Uuid, &UserSpec>,
) -> Result<ValidatedMembers, FixtureError> {
    if kind == ConversationKind::Channel && raw_member_ids.len() > MAX_CHANNEL_MEMBERS_INPUT + 1 {
        return fail(
            "chat.json",
            &format!("{prefix}/memberIds"),
            "channel exceeds maximum member count",
        );
    }

    let mut member_ids = Vec::with_capacity(raw_member_ids.len());
    let mut seen_members = HashSet::with_capacity(raw_member_ids.len());
    let mut members_by_org = BTreeSet::new();

    for (m_idx, raw_member) in raw_member_ids.iter().enumerate() {
        let ptr = format!("{prefix}/memberIds/{m_idx}");
        let uid = parse_ref_uuid("chat.json", &ptr, raw_member)?;
        let Some(&user) = user_map.get(&uid) else {
            return fail("chat.json", &ptr, "unknown user");
        };
        if !seen_members.insert(uid) {
            return fail("chat.json", &ptr, "duplicate member in conversation");
        }
        if kind != ConversationKind::ExtDm && user.org_id != creator.org_id {
            return fail(
                "chat.json",
                &ptr,
                "member must belong to creator's organization",
            );
        }
        if kind == ConversationKind::ExtDm && user.role == OrgRole::Guest {
            return fail(
                "chat.json",
                &ptr,
                "guest cannot belong to an external direct message",
            );
        }
        member_ids.push(uid);
        members_by_org.insert((user.org_id, user.id));
    }

    Ok(ValidatedMembers {
        member_ids,
        seen_members,
        members_by_org,
    })
}

fn validate_kind_pair(
    prefix: &str,
    kind: ConversationKind,
    creator_org_id: Uuid,
    member_ids: &[Uuid],
    user_map: &HashMap<Uuid, &UserSpec>,
    contact_pairs: &ContactPairSet,
    seen_dm_keys: &mut HashSet<String>,
) -> Result<(Option<Uuid>, Option<String>), FixtureError> {
    match kind {
        ConversationKind::Channel => Ok((Some(creator_org_id), None)),
        ConversationKind::Dm => {
            let [a, b] = member_ids else {
                return fail(
                    "chat.json",
                    &format!("{prefix}/memberIds"),
                    "dm must have exactly two members",
                );
            };
            let user_a = user_map.get(a).copied();
            let user_b = user_map.get(b).copied();
            if let (Some(ua), Some(ub)) = (user_a, user_b)
                && ua.role == OrgRole::Guest
                && ub.role == OrgRole::Guest
            {
                return fail(
                    "chat.json",
                    &format!("{prefix}/memberIds"),
                    "two guests cannot share a direct message",
                );
            }
            let key = org_dm_key(creator_org_id, *a, *b);
            if !seen_dm_keys.insert(key.clone()) {
                return fail("chat.json", prefix, "duplicate dm pair");
            }
            Ok((Some(creator_org_id), Some(key)))
        }
        ConversationKind::ExtDm => {
            let [a, b] = member_ids else {
                return fail(
                    "chat.json",
                    &format!("{prefix}/memberIds"),
                    "ext_dm must have exactly two members",
                );
            };
            let Some(&ua) = user_map.get(a) else {
                return fail("chat.json", &format!("{prefix}/memberIds"), "unknown user");
            };
            let Some(&ub) = user_map.get(b) else {
                return fail("chat.json", &format!("{prefix}/memberIds"), "unknown user");
            };
            if ua.org_id == ub.org_id {
                return fail(
                    "chat.json",
                    &format!("{prefix}/memberIds"),
                    "ext_dm members must belong to different organizations",
                );
            }
            let pair = canonical_ext_pair((ua.org_id, ua.id), (ub.org_id, ub.id));
            if !contact_pairs.contains(&pair) {
                return fail(
                    "chat.json",
                    &format!("{prefix}/memberIds"),
                    "ext_dm members must have an accepted external contact connection",
                );
            }
            let key = ext_dm_key(ua.org_id, ua.id, ub.org_id, ub.id);
            if !seen_dm_keys.insert(key.clone()) {
                return fail("chat.json", prefix, "duplicate ext_dm pair");
            }
            Ok((None, Some(key)))
        }
    }
}

fn validate_unread(
    prefix: &str,
    raw_unread: &HashMap<String, i64>,
    seen_members: &HashSet<Uuid>,
) -> Result<HashMap<Uuid, i64>, FixtureError> {
    let mut unread = HashMap::with_capacity(raw_unread.len());
    for (raw_uid, &count) in raw_unread {
        let ptr = format!("{prefix}/unreadByUser/{raw_uid}");
        let uid = parse_ref_uuid("chat.json", &ptr, raw_uid)?;
        if !seen_members.contains(&uid) {
            return fail(
                "chat.json",
                &ptr,
                "unreadByUser key must be a conversation member",
            );
        }
        if count < 0 {
            return fail("chat.json", &ptr, "unread count must be non-negative");
        }
        unread.insert(uid, count);
    }
    Ok(unread)
}

fn validate_messages(
    raw_messages: &[RawMessage],
    conversations: &[ConversationSpec],
    user_map: &HashMap<Uuid, &UserSpec>,
    seen_ids: &mut HashSet<Uuid>,
) -> Result<Vec<ChatMessageSpec>, FixtureError> {
    let conv_map: HashMap<Uuid, &ConversationSpec> =
        conversations.iter().map(|c| (c.id, c)).collect();
    let mut messages = Vec::with_capacity(raw_messages.len());

    for (idx, m) in raw_messages.iter().enumerate() {
        let prefix = format!("/messages/{idx}");
        let id = parse_unique_uuid("chat.json", &format!("{prefix}/id"), &m.id, seen_ids)?;
        let conversation_id = parse_ref_uuid(
            "chat.json",
            &format!("{prefix}/conversationId"),
            &m.conversation_id,
        )?;
        let Some(&conv) = conv_map.get(&conversation_id) else {
            return fail(
                "chat.json",
                &format!("{prefix}/conversationId"),
                "unknown conversation",
            );
        };

        let sender_id = parse_ref_uuid("chat.json", &format!("{prefix}/senderId"), &m.sender_id)?;
        let Some(&sender) = user_map.get(&sender_id) else {
            return fail("chat.json", &format!("{prefix}/senderId"), "unknown user");
        };
        if !conv.members_by_org.contains(&(sender.org_id, sender.id)) {
            return fail(
                "chat.json",
                &format!("{prefix}/senderId"),
                "sender must be a member of the conversation",
            );
        }

        let trimmed = m.body.trim();
        let bad_control = trimmed
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t');
        if trimmed.is_empty() || trimmed.chars().count() > MAX_MESSAGE_BODY_LEN || bad_control {
            return fail(
                "chat.json",
                &format!("{prefix}/body"),
                "message body must be 1 to 4000 characters without disallowed control characters",
            );
        }

        messages.push(ChatMessageSpec {
            id,
            conversation_id,
            sender_id,
            sender_org_id: sender.org_id,
            body: trimmed.to_owned(),
        });
    }

    Ok(messages)
}

fn canonical_ext_pair(a: (Uuid, Uuid), b: (Uuid, Uuid)) -> ((Uuid, Uuid), (Uuid, Uuid)) {
    if a <= b { (a, b) } else { (b, a) }
}
