//! Channel creation, conversation listing, single fetch, and roster management.

use std::collections::{BTreeMap, HashMap, HashSet};

use achilles_auth::OrgRole;
use achilles_perm::{OrgId, PgTupleWriter, Tuple, TupleSubject};
use serde::Serialize;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use super::ext_group::{CONTACT_RESOLUTION_MESSAGE, GroupScope, RosterMember};
use super::system_messages::lock_channel_counter;
use super::{MessageService, conversation_object_ref, conversation_object_type, member_relation};
use crate::archive::ensure_writable;
use crate::caller::{Caller, subject_for};
use crate::cursor::{
    ConversationCursor, MemberCursor, encode_cursor, parse_conversation_page, parse_member_page,
};
use crate::error::MessageError;
use crate::history_visibility::join_cut;
use crate::outbox::{NewOutboxEvent, conversation_created_payload, insert_outbox_event};
use crate::queries::{
    active_org_members_map, fetch_conversation, find_accepted_ext_contact_orgs,
    find_active_org_member, list_conversations_page, list_members_page,
};
use crate::roles::GroupRole;
use crate::types::{
    Conversation, ConversationKind, ConversationOutcome, CreateChannelInput, Member, Page,
};
use crate::validation::{
    MAX_ADD_MEMBERS_INPUT, MAX_CHANNEL_MEMBERS_INPUT, compute_channel_request_hash, field_error,
    validate_channel_text, validate_idempotency_key,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MembersAddedPayload {
    pub(super) conversation_id: String,
    pub(super) user_ids: Vec<String>,
}

/// Channel input validated and its members resolved against committed data, ready for
/// [`MessageService::create_channel_with_id_in_tx`]; the seed prepares it before its
/// transaction opens (decision 29).
pub struct PreparedChannel {
    name: String,
    description: String,
    is_external: bool,
    members: Vec<RosterMember>,
    /// `/memberIds/<i>` pointer and resolved org of each member that joined through the contact
    /// path, so [`create_channel_core`] re-runs the acceptance check inside the transaction
    /// (route 2).
    contact_inputs: Vec<(usize, Uuid, Uuid)>,
    /// The validated `Idempotency-Key` of a keyed group create; `None` for every other create.
    request_key: Option<String>,
    /// The request hash stored with `request_key` (W3-32); `None` exactly when there is no key.
    request_hash: Option<[u8; 32]>,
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

        let mut data: Vec<Conversation> = rows.into_iter().map(|r| r.conversation).collect();
        self.attach_active_calls(caller, &mut data).await?;
        Ok(Page { data, next_cursor })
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
        let prepared = self
            .prepare_channel(caller, conversation_id, input, None)
            .await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let (outcome, _) = create_channel_core(&mut tx, caller, conversation_id, prepared).await?;
        tx.commit().await?;
        self.notify.notify_one();
        keyless_created(outcome)
    }

    /// Creates a channel, or returns the first one when `idempotency_key` repeats a key this
    /// creator already used in the org (`Existing`). A repeat writes nothing and sends nothing.
    /// `None` creates a channel as [`Self::create_channel`] does.
    pub async fn create_channel_with_key(
        &self,
        caller: &Caller,
        input: CreateChannelInput,
        idempotency_key: Option<&str>,
    ) -> Result<ConversationOutcome, MessageError> {
        let conversation_id = Uuid::now_v7();
        let prepared = self
            .prepare_channel(caller, conversation_id, input, idempotency_key)
            .await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let (outcome, outbox_id) =
            create_channel_core(&mut tx, caller, conversation_id, prepared).await?;
        tx.commit().await?;
        if outbox_id.is_some() {
            self.notify.notify_one();
        }
        Ok(outcome)
    }

    /// Validates a seed-created channel and resolves its members against committed data. Runs
    /// with no transaction open (decision 29): the write transaction that consumes the result
    /// never waits on a second pool connection.
    pub async fn prepare_channel_with_id(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        input: CreateChannelInput,
    ) -> Result<PreparedChannel, MessageError> {
        self.prepare_channel(caller, conversation_id, input, None)
            .await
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
        let (outcome, outbox_id) =
            create_channel_core(tx, caller, conversation_id, prepared).await?;
        match (outcome, outbox_id) {
            (ConversationOutcome::Created(conv), Some(outbox_id)) => Ok((conv, outbox_id)),
            _ => Err(MessageError::Internal(
                "seed channel create did not insert a row".to_owned(),
            )),
        }
    }

    /// Validates channel input: guest refusal, id, text bounds, the optional `Idempotency-Key`,
    /// and member resolution. An external group resolves its members across orgs (route 2,
    /// docs/chat.md).
    async fn prepare_channel(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        input: CreateChannelInput,
        idempotency_key: Option<&str>,
    ) -> Result<PreparedChannel, MessageError> {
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
        // Optional: a create without the header keeps its old behaviour exactly.
        let request_key =
            idempotency_key.map(|raw| validate_idempotency_key(Some(raw), &mut errors));

        let members = if input.member_ids.len() > MAX_CHANNEL_MEMBERS_INPUT {
            errors.push(field_error(
                "/memberIds",
                "too_many",
                "Provide at most 499 memberIds.",
            ));
            Vec::new()
        } else if input.is_external {
            self.resolve_external_members(
                caller,
                GroupScope::New,
                &input.member_ids,
                "/memberIds",
                true,
                &mut errors,
            )
            .await?
        } else {
            self.resolve_active_org_member_ids(
                caller,
                &input.member_ids,
                "/memberIds",
                true,
                &mut errors,
            )
            .await?
            .into_iter()
            .map(|(user_id, role)| RosterMember {
                user_id,
                org_id: caller.org_id,
                role,
            })
            .collect()
        };

        if !errors.is_empty() {
            return Err(MessageError::Invalid(errors));
        }
        // Contact pairs were resolved against committed data here; create_channel_core re-runs
        // the acceptance check inside the transaction, so it carries each contact member's input
        // pointer and the org resolution picked for it.
        let mut first_input = HashMap::new();
        for (idx, raw) in input.member_ids.iter().enumerate() {
            if let Ok(id) = Uuid::parse_str(raw) {
                first_input.entry(id).or_insert(idx);
            }
        }
        let contact_inputs = members
            .iter()
            .filter(|member| member.org_id != caller.org_id)
            .map(|member| {
                (
                    first_input
                        .get(&member.user_id)
                        .copied()
                        .unwrap_or_default(),
                    member.user_id,
                    member.org_id,
                )
            })
            .collect();
        // The hash covers the request as sent (W3-32): a repeat of the key must match it.
        let request_hash = match request_key {
            Some(_) => Some(compute_channel_request_hash(
                &name,
                &description,
                input.is_external,
                &input.member_ids,
            )?),
            None => None,
        };
        Ok(PreparedChannel {
            name,
            description,
            is_external: input.is_external,
            members,
            contact_inputs,
            request_key,
            request_hash,
        })
    }

    /// Reads one conversation if the caller holds a permission tuple and member row.
    pub async fn get_conversation(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<Conversation, MessageError> {
        self.require_member(caller, conversation_id).await?;
        let conv = fetch_conversation(&self.pool, conversation_id, caller.org_id, caller.user_id)
            .await?
            .ok_or(MessageError::NotFound)?;
        self.attach_active_call(caller, conv).await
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

        if let Some(host_org_id) = self.external_host_org(conversation_id).await? {
            return self
                .add_external_members(caller, conversation_id, host_org_id, raw_user_ids)
                .await;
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

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // The channel counter first (the lock order of every write, docs/chat.md): a send or a
        // "history visible" change cannot interleave, and the cut below reads a stable last_seq.
        lock_channel_counter(&mut tx, conversation_id).await?;
        // The caller's roster row next, FOR SHARE: a leave that removes it commits before or after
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
        ensure_writable(&mut tx, conversation_id).await?;

        let roles = active_org_members_map(&mut *tx, caller.org_id, &sorted_ids).await?;
        let cut = join_cut(&mut tx, conversation_id).await?;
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
                 (id, conversation_id, org_id, user_id, last_read_seq, hidden_through_seq) \
                 VALUES ($1, $2, $3, $4, $5, $5) \
                 ON CONFLICT (conversation_id, user_id) DO NOTHING \
                 RETURNING user_id",
            )
            .bind(Uuid::now_v7())
            .bind(conversation_id)
            .bind(caller.org_id)
            .bind(uid)
            .bind(cut)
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
        Ok(self.attach_active_call_after_write(caller, conv).await)
    }
}

/// A keyless create always inserts, so `Existing` cannot come back from it.
fn keyless_created(outcome: ConversationOutcome) -> Result<Conversation, MessageError> {
    match outcome {
        ConversationOutcome::Created(conv) => Ok(conv),
        ConversationOutcome::Existing(_) => Err(MessageError::Internal(
            "keyless channel create found an existing row".to_owned(),
        )),
    }
}

/// The channel write set on `tx` — a transaction the caller owns and commits: caller role check,
/// the `ON CONFLICT` insert of the conversation, counter and roster rows, permission tuples, and
/// the `conversation.created` outbox row. A repeated `request_key` from the same creator finds the
/// first conversation and writes nothing else (`Existing`, no outbox id). Returns the outcome and
/// the outbox row id of a created channel.
async fn create_channel_core(
    tx: &mut Transaction<'_, Postgres>,
    caller: &Caller,
    conversation_id: Uuid,
    prepared: PreparedChannel,
) -> Result<(ConversationOutcome, Option<Uuid>), MessageError> {
    let PreparedChannel {
        name,
        description,
        is_external,
        members,
        contact_inputs,
        request_key,
        request_hash,
    } = prepared;
    let caller_role = find_active_org_member(&mut **tx, caller.org_id, caller.user_id)
        .await?
        .ok_or(MessageError::PermissionDenied)?;
    if caller_role == OrgRole::Guest {
        return Err(MessageError::PermissionDenied);
    }

    // Contact pairs were accepted before the transaction opened; re-run the acceptance check
    // inside it (route 2), so a pair dropped in between cannot seed the group with a stale
    // external member. The org must still be the one resolution picked, deterministically.
    for (idx, user_id, resolved_org) in &contact_inputs {
        let contact_org = find_accepted_ext_contact_orgs(
            &mut **tx,
            caller.org_id,
            caller.user_id,
            *user_id,
            None,
        )
        .await?
        .into_iter()
        .next();
        if contact_org != Some(*resolved_org) {
            return Err(MessageError::field(
                &format!("/memberIds/{idx}"),
                "invalid",
                CONTACT_RESOLUTION_MESSAGE,
            ));
        }
    }

    // The partial unique index on (org_id, created_by, request_key) turns a repeat into no row.
    // Under READ COMMITTED a concurrent repeat waits for the first insert to commit, then sees
    // no row inserted and loads the committed conversation (the same pattern as dm_key).
    let inserted_id = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO conversations \
         (id, org_id, kind, name, description, dm_key, created_by, is_external, request_key, request_hash) \
         VALUES ($1, $2, 'channel', $3, $4, NULL, $5, $6, $7, $8) \
         ON CONFLICT (org_id, created_by, request_key) WHERE request_key IS NOT NULL DO NOTHING \
         RETURNING id",
    )
    .bind(conversation_id)
    .bind(caller.org_id)
    .bind(&name)
    .bind(&description)
    .bind(caller.user_id)
    .bind(is_external)
    .bind(request_key.as_deref())
    .bind(request_hash.as_ref().map(|hash| hash.as_slice()))
    .fetch_optional(&mut **tx)
    .await?;

    if inserted_id.is_none() {
        // A concurrent loser reads the winner's committed hash here, so it compares like a later repeat.
        let (existing_id, stored_hash) = sqlx::query_as::<_, (Uuid, Option<Vec<u8>>)>(
            "SELECT id, request_hash FROM conversations \
             WHERE org_id = $1 AND created_by = $2 AND request_key = $3",
        )
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(request_key.as_deref())
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| {
            MessageError::Internal("no conversation for a request key that conflicted".to_owned())
        })?;
        if stored_hash.as_deref() != request_hash.as_ref().map(|hash| hash.as_slice()) {
            return Err(MessageError::Conflict(
                "Idempotency-Key was already used for a different request.",
            ));
        }
        let conv = fetch_conversation(&mut **tx, existing_id, caller.org_id, caller.user_id)
            .await?
            .ok_or(MessageError::NotFound)?;
        return Ok((ConversationOutcome::Existing(conv), None));
    }

    sqlx::query("INSERT INTO chat_channel_counters (conversation_id, last_seq) VALUES ($1, 0)")
        .bind(conversation_id)
        .execute(&mut **tx)
        .await?;

    let mut roster: Vec<RosterMember> = Vec::with_capacity(members.len() + 1);
    let mut seen = HashSet::with_capacity(members.len() + 1);
    seen.insert(caller.user_id);
    roster.push(RosterMember {
        user_id: caller.user_id,
        org_id: caller.org_id,
        role: caller_role,
    });
    for member in members {
        if seen.insert(member.user_id) {
            roster.push(member);
        }
    }
    roster.sort_unstable_by_key(|member| member.user_id);

    let conv_ref = conversation_object_ref(conversation_id)?;
    let member_rel = member_relation()?;
    // One tuple write per org: each member's tuple lives in the org their roster row is in.
    let mut tuples_by_org: BTreeMap<Uuid, Vec<Tuple>> = BTreeMap::new();

    for member in &roster {
        // The creator owns the channel; everyone else joins as a plain member.
        let group_role = if member.user_id == caller.user_id {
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
        .bind(member.org_id)
        .bind(member.user_id)
        .bind(group_role.as_str())
        .execute(&mut **tx)
        .await?;

        tuples_by_org.entry(member.org_id).or_default().push(Tuple {
            object: conv_ref.clone(),
            relation: member_rel.clone(),
            subject: TupleSubject::Subject(subject_for(member.user_id, member.role)?),
        });
    }

    for (org_id, tuples) in &tuples_by_org {
        PgTupleWriter::write(
            &mut *tx,
            OrgId::new(*org_id)?,
            &caller.audit_context()?,
            tuples,
        )
        .await?;
    }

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

    Ok((ConversationOutcome::Created(conv), Some(outbox_id)))
}
