//! Channel creation, conversation listing, single fetch, and roster management.

use std::collections::HashSet;

use achilles_auth::OrgRole;
use achilles_perm::{PgTupleWriter, Tuple, TupleSubject};
use serde::Serialize;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use super::{MessageService, conversation_object_ref, conversation_object_type, member_relation};
use crate::archive::ensure_not_archived;
use crate::caller::{Caller, subject_for};
use crate::cursor::{
    ConversationCursor, MemberCursor, encode_cursor, parse_conversation_page, parse_member_page,
};
use crate::error::MessageError;
use crate::outbox::{NewOutboxEvent, conversation_created_payload, insert_outbox_event};
use crate::queries::{
    active_org_members_map, fetch_conversation, find_active_org_member, list_conversations_page,
    list_members_page,
};
use crate::roles::GroupRole;
use crate::types::{Conversation, ConversationKind, CreateChannelInput, Member, Page};
use crate::validation::{
    MAX_ADD_MEMBERS_INPUT, MAX_CHANNEL_MEMBERS_INPUT, field_error, validate_channel_text,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MembersAddedPayload {
    conversation_id: String,
    user_ids: Vec<String>,
}

/// Channel input validated and its members resolved against committed data, ready for
/// [`MessageService::create_channel_with_id_in_tx`]; the seed prepares it before its
/// transaction opens (decision 29).
pub struct PreparedChannel {
    name: String,
    description: String,
    member_roles: Vec<(Uuid, OrgRole)>,
}

impl MessageService {
    /// Lists conversations the caller is a member of, newest activity first.
    pub async fn list_conversations(
        &self,
        caller: &Caller,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Page<Conversation>, MessageError> {
        let page = parse_conversation_page(limit, cursor)?;
        let conv_type = conversation_object_type()?;
        let member_rel = member_relation()?;
        let ids = self
            .perm
            .list_objects(caller.org()?, &caller.subject()?, &member_rel, &conv_type)
            .await?;

        if ids.is_empty() {
            return Ok(Page {
                data: Vec::new(),
                next_cursor: None,
            });
        }

        let fetch_limit = i64::from(page.limit) + 1;
        let mut rows = list_conversations_page(
            &self.pool,
            caller.org_id,
            caller.user_id,
            &ids,
            page.cursor.as_ref(),
            fetch_limit,
        )
        .await?;

        let limit_usize = usize::try_from(page.limit).unwrap_or(usize::MAX);
        let next_cursor = if rows.len() > limit_usize {
            rows.truncate(limit_usize);
            rows.last()
                .map(|last| {
                    encode_cursor(&ConversationCursor {
                        v: 1,
                        lma: last.cursor_lma.clone(),
                        ca: last.cursor_ca.clone(),
                        id: last.conversation.id,
                    })
                })
                .transpose()?
        } else {
            None
        };

        Ok(Page {
            data: rows.into_iter().map(|r| r.conversation).collect(),
            next_cursor,
        })
    }

    /// Creates a channel in the caller's org. Guests are refused with `403 permission_denied`.
    pub async fn create_channel(
        &self,
        caller: &Caller,
        input: CreateChannelInput,
    ) -> Result<Conversation, MessageError> {
        self.create_channel_with_id(caller, Uuid::now_v7(), input)
            .await
    }

    /// Creates a channel with a caller-supplied id (for `seed-dev`).
    pub async fn create_channel_with_id(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        input: CreateChannelInput,
    ) -> Result<Conversation, MessageError> {
        let (name, description, member_roles) =
            self.prepare_channel(caller, conversation_id, input).await?;
        let mut tx = self.pool.begin().await?;
        let (conv, _) = create_channel_core(
            &mut tx,
            caller,
            conversation_id,
            name,
            description,
            member_roles,
        )
        .await?;
        tx.commit().await?;
        self.notify.notify_one();
        Ok(conv)
    }

    /// Validates channel input for a seed-created channel and resolves its members against
    /// committed data. Runs with no transaction open (decision 29): the write transaction that
    /// consumes the result never waits on a second pool connection.
    pub async fn prepare_channel_with_id(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        input: CreateChannelInput,
    ) -> Result<PreparedChannel, MessageError> {
        let (name, description, member_roles) =
            self.prepare_channel(caller, conversation_id, input).await?;
        Ok(PreparedChannel {
            name,
            description,
            member_roles,
        })
    }

    /// Seed-only channel write set inside the caller's transaction, from data prepared by
    /// [`Self::prepare_channel_with_id`]: the same SQL, tuples, and outbox insert; no commit, no
    /// `Notify`, and no pool read. Returns the conversation and the outbox row id.
    pub async fn create_channel_with_id_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        caller: &Caller,
        conversation_id: Uuid,
        prepared: PreparedChannel,
    ) -> Result<(Conversation, Uuid), MessageError> {
        let PreparedChannel {
            name,
            description,
            member_roles,
        } = prepared;
        create_channel_core(tx, caller, conversation_id, name, description, member_roles).await
    }

    /// Validates channel input: guest refusal, id, text bounds, and member resolution.
    async fn prepare_channel(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        input: CreateChannelInput,
    ) -> Result<(String, String, Vec<(Uuid, OrgRole)>), MessageError> {
        if caller.is_guest() {
            return Err(MessageError::PermissionDenied);
        }
        if conversation_id.is_nil() {
            return Err(MessageError::field(
                "id",
                "invalid",
                "Conversation id must not be nil.",
            ));
        }

        let mut errors = Vec::new();
        let (name, description) =
            validate_channel_text(&input.name, &input.description, &mut errors);

        let member_roles = if input.member_ids.len() > MAX_CHANNEL_MEMBERS_INPUT {
            errors.push(field_error(
                "/memberIds",
                "too_many",
                "Provide at most 499 memberIds.",
            ));
            Vec::new()
        } else {
            self.resolve_active_org_member_ids(
                caller,
                &input.member_ids,
                "/memberIds",
                true,
                &mut errors,
            )
            .await?
        };

        if !errors.is_empty() {
            return Err(MessageError::Invalid(errors));
        }
        Ok((name, description, member_roles))
    }

    /// Reads one conversation if the caller holds a permission tuple and member row.
    pub async fn get_conversation(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<Conversation, MessageError> {
        self.require_member(caller, conversation_id).await?;
        fetch_conversation(&self.pool, conversation_id, caller.org_id, caller.user_id)
            .await?
            .ok_or(MessageError::NotFound)
    }

    /// Lists every roster member of a conversation (including deactivated members), sorted by
    /// `lower(display_name)` then `user_id`.
    pub async fn list_members(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Page<Member>, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;
        let page = parse_member_page(conversation_id, limit, cursor)?;
        let fetch_limit = i64::from(page.limit) + 1;

        let mut rows = list_members_page(
            &self.pool,
            conversation_id,
            caller.org_id,
            page.cursor.as_ref(),
            fetch_limit,
            None,
        )
        .await?;

        let limit_usize = usize::try_from(page.limit).unwrap_or(usize::MAX);
        let next_cursor = if rows.len() > limit_usize {
            rows.truncate(limit_usize);
            rows.last()
                .map(|last| {
                    encode_cursor(&MemberCursor {
                        v: 1,
                        cid: conversation_id,
                        name: last.sort_name.clone(),
                        uid: last.member.user_id,
                    })
                })
                .transpose()?
        } else {
            None
        };

        Ok(Page {
            data: rows.into_iter().map(|r| r.member).collect(),
            next_cursor,
        })
    }

    /// Adds active org members to a channel. Guests are refused with 403; `dm`/`ext_dm` refuse
    /// with 409.
    pub async fn add_members(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        raw_user_ids: &[String],
    ) -> Result<Conversation, MessageError> {
        if conversation_id.is_nil() {
            return Err(MessageError::NotFound);
        }
        if caller.is_guest() {
            return Err(MessageError::PermissionDenied);
        }
        self.require_member(caller, conversation_id).await?;

        let (kind, conv_org_id) = self
            .load_conversation_meta(&self.pool, caller, conversation_id)
            .await?;
        if kind != ConversationKind::Channel {
            return Err(MessageError::Conflict(
                "Members can only be added to channels.",
            ));
        }

        if raw_user_ids.is_empty() || raw_user_ids.len() > MAX_ADD_MEMBERS_INPUT {
            return Err(MessageError::field(
                "/userIds",
                "invalid",
                "Provide between 1 and 100 userIds.",
            ));
        }

        let mut errors = Vec::new();
        let resolved = self
            .resolve_active_org_member_ids(caller, raw_user_ids, "/userIds", false, &mut errors)
            .await?;
        if !errors.is_empty() {
            return Err(MessageError::Invalid(errors));
        }

        let mut sorted_ids: Vec<Uuid> = resolved.into_iter().map(|(uid, _)| uid).collect();
        sorted_ids.sort_unstable();
        sorted_ids.dedup();

        let mut tx = self.pool.begin().await?;
        // The caller's roster row first, FOR SHARE: a leave that removes it commits before or after
        // this add, never in the middle. The archive check then sees the state the add would write to.
        let caller_on_roster = sqlx::query_scalar::<_, i32>(
            "SELECT 1 FROM conversation_members \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 \
             FOR SHARE",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?;
        if caller_on_roster.is_none() {
            return Err(MessageError::NotFound);
        }
        ensure_not_archived(&mut tx, conversation_id).await?;

        let roles = active_org_members_map(&mut *tx, caller.org_id, &sorted_ids).await?;
        let conv_ref = conversation_object_ref(conversation_id)?;
        let member_rel = member_relation()?;
        let mut added_ids = Vec::new();
        let mut tuples = Vec::new();

        for uid in sorted_ids {
            let Some(&role) = roles.get(&uid) else {
                return Err(MessageError::field(
                    "/userIds",
                    "invalid",
                    "Every user must be an active member of this organization.",
                ));
            };
            let inserted = sqlx::query_scalar::<_, Uuid>(
                "INSERT INTO conversation_members \
                 (id, conversation_id, org_id, user_id, last_read_seq) \
                 VALUES ($1, $2, $3, $4, 0) \
                 ON CONFLICT (conversation_id, user_id) DO NOTHING \
                 RETURNING user_id",
            )
            .bind(Uuid::now_v7())
            .bind(conversation_id)
            .bind(caller.org_id)
            .bind(uid)
            .fetch_optional(&mut *tx)
            .await?;

            if let Some(added_uid) = inserted {
                added_ids.push(added_uid);
                tuples.push(Tuple {
                    object: conv_ref.clone(),
                    relation: member_rel.clone(),
                    subject: TupleSubject::Subject(subject_for(added_uid, role)?),
                });
            }
        }

        let wrote_outbox = !added_ids.is_empty();
        if wrote_outbox {
            PgTupleWriter::write(&mut tx, caller.org()?, &caller.audit_context()?, &tuples).await?;
            let payload = serde_json::to_value(MembersAddedPayload {
                conversation_id: conversation_id.hyphenated().to_string(),
                user_ids: added_ids
                    .iter()
                    .map(|id| id.hyphenated().to_string())
                    .collect(),
            })
            .map_err(|err| MessageError::Internal(format!("serialize members_added: {err}")))?;

            insert_outbox_event(
                &mut tx,
                NewOutboxEvent {
                    id: Uuid::now_v7(),
                    org_id: conv_org_id,
                    event_type: "conversation.members_added",
                    conversation_id,
                    target: None,
                    payload,
                    timestamp_from_send_lock: false,
                },
            )
            .await?;
        }

        let conv = fetch_conversation(&mut *tx, conversation_id, caller.org_id, caller.user_id)
            .await?
            .ok_or(MessageError::NotFound)?;

        tx.commit().await?;
        if wrote_outbox {
            self.notify.notify_one();
        }
        Ok(conv)
    }
}

/// The channel write set on `tx` — a transaction the caller owns and commits: caller role check,
/// conversation and counter rows, roster rows, permission tuples, the `conversation.created`
/// outbox row, and the rendered conversation. Returns the conversation and the outbox row id.
async fn create_channel_core(
    tx: &mut Transaction<'_, Postgres>,
    caller: &Caller,
    conversation_id: Uuid,
    name: String,
    description: String,
    member_roles: Vec<(Uuid, OrgRole)>,
) -> Result<(Conversation, Uuid), MessageError> {
    let caller_role = find_active_org_member(&mut **tx, caller.org_id, caller.user_id)
        .await?
        .ok_or(MessageError::PermissionDenied)?;
    if caller_role == OrgRole::Guest {
        return Err(MessageError::PermissionDenied);
    }

    sqlx::query(
        "INSERT INTO conversations \
         (id, org_id, kind, name, description, dm_key, created_by) \
         VALUES ($1, $2, 'channel', $3, $4, NULL, $5)",
    )
    .bind(conversation_id)
    .bind(caller.org_id)
    .bind(&name)
    .bind(&description)
    .bind(caller.user_id)
    .execute(&mut **tx)
    .await?;

    sqlx::query("INSERT INTO chat_channel_counters (conversation_id, last_seq) VALUES ($1, 0)")
        .bind(conversation_id)
        .execute(&mut **tx)
        .await?;

    let mut roster: Vec<(Uuid, OrgRole)> = Vec::with_capacity(member_roles.len() + 1);
    let mut seen = HashSet::with_capacity(member_roles.len() + 1);
    seen.insert(caller.user_id);
    roster.push((caller.user_id, caller_role));
    for (uid, role) in member_roles {
        if seen.insert(uid) {
            roster.push((uid, role));
        }
    }
    roster.sort_unstable_by_key(|(uid, _)| *uid);

    let conv_ref = conversation_object_ref(conversation_id)?;
    let member_rel = member_relation()?;
    let mut tuples = Vec::with_capacity(roster.len());

    for (uid, role) in &roster {
        // The creator owns the channel; everyone else joins as a plain member.
        let group_role = if *uid == caller.user_id {
            GroupRole::Owner
        } else {
            GroupRole::Member
        };
        sqlx::query(
            "INSERT INTO conversation_members \
             (id, conversation_id, org_id, user_id, last_read_seq, role) \
             VALUES ($1, $2, $3, $4, 0, $5)",
        )
        .bind(Uuid::now_v7())
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(*uid)
        .bind(group_role.as_str())
        .execute(&mut **tx)
        .await?;

        tuples.push(Tuple {
            object: conv_ref.clone(),
            relation: member_rel.clone(),
            subject: TupleSubject::Subject(subject_for(*uid, *role)?),
        });
    }

    PgTupleWriter::write(&mut *tx, caller.org()?, &caller.audit_context()?, &tuples).await?;

    let outbox_id = Uuid::now_v7();
    insert_outbox_event(
        tx,
        NewOutboxEvent {
            id: outbox_id,
            org_id: Some(caller.org_id),
            event_type: "conversation.created",
            conversation_id,
            target: None,
            payload: conversation_created_payload(conversation_id),
            timestamp_from_send_lock: false,
        },
    )
    .await?;

    let conv = fetch_conversation(&mut **tx, conversation_id, caller.org_id, caller.user_id)
        .await?
        .ok_or_else(|| {
            MessageError::Internal("created channel not visible to creator".to_owned())
        })?;

    Ok((conv, outbox_id))
}
