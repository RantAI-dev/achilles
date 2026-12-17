//! Message sending (idempotency & contiguous seq), history paging, read cursors, and attachments.

use std::collections::HashMap;

use achilles_core::error::FieldError;
use achilles_perm::{ObjectRef, ObjectType, Relation};
use serde::Serialize;
use sqlx::{PgConnection, Postgres, Row, Transaction};
use uuid::Uuid;

use super::MessageService;
use super::mentions::{
    drop_deleted_mention_groups, emit_mention_events, plan_group_mentions, resolve_stored_mentions,
};
use super::quote_reply::{check_quote_target, emit_quote_event};
use super::threads::{apply_reply, emit_reply_events, lock_and_validate_root};
use crate::archive::ensure_writable;
use crate::attachment_input::{AttachmentInput, compute_send_request_hash, parse_attachment_ids};
use crate::caller::Caller;
use crate::cursor::{MessageCursor, MessageDirection, encode_cursor, parse_message_page};
use crate::error::MessageError;
use crate::history_visibility::caller_cut;
use crate::hydrate::{hydrate_one_message, hydrate_page_messages};
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::queries::{
    active_direct_members, check_payload_database_limit, fetch_message_by_id, fetch_message_rows,
    is_ext_dm_send_allowed,
};
use crate::quotes::{outbox_view, quote_for_reader};
use crate::types::{
    Attachment, AttachmentTarget, CardView, ConversationKind, GroupMentionNotice, Message,
    MessageKind, MessageListParams, Page, ResolvedMentionGroup, SendMessageInput, SendOutcome,
};
use crate::validation::{
    field_error, parse_mention_user_ids, parse_reply_to_message_id, parse_thread_root_id,
    validate_idempotency_key, validate_message_body,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageCreatedPayload<'a> {
    conversation_id: String,
    message: &'a Message,
}

/// A send validated against committed data (idempotency key, body, and attachments), ready for
/// [`MessageService::send_with_id_in_tx`]; the seed prepares it before its transaction opens
/// (decision 29).
pub struct PreparedSend {
    client_msg_id: String,
    stored_body: String,
    attachments: Vec<Attachment>,
    thread_root_id: Option<Uuid>,
    mention_user_ids: Vec<Uuid>,
    mention_groups: Vec<ResolvedMentionGroup>,
    has_mention_all: bool,
    request_hash: [u8; 32],
    card: Option<CardPayload>,
    /// The message this send quotes (W2-17). Checked inside the send transaction, not here.
    reply_to: Option<Uuid>,
}

/// The stored payload of a card message and the view it was built from.
pub(super) struct CardPayload {
    pub(super) payload: serde_json::Value,
    pub(super) view: CardView,
}

impl PreparedSend {
    /// A card message. Cards carry no attachments, mentions or thread: the schema forbids them.
    pub(super) fn for_card(
        client_msg_id: String,
        request_hash: [u8; 32],
        payload: serde_json::Value,
        view: CardView,
    ) -> Self {
        Self {
            client_msg_id,
            stored_body: view.title.clone(),
            attachments: Vec::new(),
            thread_root_id: None,
            mention_user_ids: Vec::new(),
            mention_groups: Vec::new(),
            has_mention_all: false,
            request_hash,
            card: Some(CardPayload { payload, view }),
            reply_to: None,
        }
    }
}

impl MessageService {
    /// Sends a message with `Idempotency-Key` replay/conflict handling and contiguous `seq`.
    pub async fn send_message(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        input: SendMessageInput,
    ) -> Result<Message, MessageError> {
        self.send_inner(caller, conversation_id, None, input, Vec::new(), None)
            .await
            .map(|outcome| outcome.message)
    }

    /// HTTP entry point for route 8 carrying any JSON type errors from `Option<Value>` fields.
    pub async fn send_message_with_pre_errors(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        input: SendMessageInput,
        pre_errors: Vec<FieldError>,
    ) -> Result<Message, MessageError> {
        self.send_message_with_pre_errors_outcome(caller, conversation_id, input, pre_errors)
            .await
            .map(|outcome| outcome.message)
    }

    /// The active direct member user ids of a conversation. The HTTP handler reads them before a
    /// send to resolve mentioned groups in one query (W2-12). A non-member gets the same error a
    /// send would.
    pub async fn conversation_member_user_ids(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<Vec<Uuid>, MessageError> {
        self.require_member(caller, conversation_id).await?;
        let mut conn = self.pool.acquire().await?;
        let members = active_direct_members(&mut conn, conversation_id).await?;
        Ok(members.into_iter().map(|(_, user_id)| user_id).collect())
    }

    /// The HTTP send: the committed message plus the sender-only group hints (W2-12).
    pub async fn send_message_with_pre_errors_outcome(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        input: SendMessageInput,
        pre_errors: Vec<FieldError>,
    ) -> Result<SendOutcome, MessageError> {
        self.send_inner(caller, conversation_id, None, input, pre_errors, None)
            .await
    }

    /// The HTTP send of route 8 with `replyToMessageId` (W2-17). `reply_to` is the raw string the
    /// client sent, parsed here with the other field errors. `None` means no quote.
    pub async fn send_message_quoting_outcome(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        input: SendMessageInput,
        pre_errors: Vec<FieldError>,
        reply_to: Option<String>,
    ) -> Result<SendOutcome, MessageError> {
        self.send_inner(caller, conversation_id, None, input, pre_errors, reply_to)
            .await
    }

    /// Sends a message with a fixed id (for `seed-dev`), using the same seq, idempotency, and
    /// outbox path. The `Idempotency-Key` is the message id itself.
    pub async fn send_with_id(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
        body: String,
        attachment_ids: Vec<String>,
    ) -> Result<Message, MessageError> {
        if message_id.is_nil() {
            return Err(MessageError::field(
                "id",
                "invalid",
                "Message id must not be nil.",
            ));
        }
        let mut errors = Vec::new();
        let attachments = parse_attachment_ids(&attachment_ids, &mut errors);
        let input = SendMessageInput {
            body,
            attachment_ids: attachments,
            idempotency_key: Some(message_id.hyphenated().to_string()),
            thread_root_id: None,
            mention_user_ids: Vec::new(),
            mention_groups: Vec::new(),
            has_mention_all: false,
        };
        self.send_inner(
            caller,
            conversation_id,
            Some(message_id),
            input,
            errors,
            None,
        )
        .await
        .map(|outcome| outcome.message)
    }

    /// Validates a seed send (idempotency key = the message id, body, and attachments) against
    /// committed data. Runs with no transaction open (decision 29): the write transaction that
    /// consumes the result never waits on a second pool connection.
    pub async fn prepare_send_with_id(
        &self,
        caller: &Caller,
        message_id: Uuid,
        body: String,
        attachment_ids: Vec<String>,
    ) -> Result<PreparedSend, MessageError> {
        if message_id.is_nil() {
            return Err(MessageError::field(
                "id",
                "invalid",
                "Message id must not be nil.",
            ));
        }
        let mut errors = Vec::new();
        let attachments = parse_attachment_ids(&attachment_ids, &mut errors);
        let input = SendMessageInput {
            body,
            attachment_ids: attachments,
            idempotency_key: Some(message_id.hyphenated().to_string()),
            thread_root_id: None,
            mention_user_ids: Vec::new(),
            mention_groups: Vec::new(),
            has_mention_all: false,
        };
        self.prepare_send(caller, input, errors, None).await
    }

    /// Seed-only send inside the caller's transaction, from data prepared by
    /// [`Self::prepare_send_with_id`]: the same SQL, seq, idempotency, and outbox insert, but no
    /// commit and no `Notify` — the seed marks the row `published` before its single commit, so
    /// the dispatcher never sees it pending. Returns the message and the inserted outbox row id
    /// (`None` on an idempotent replay, which inserts no row). Membership is checked against the
    /// roster on the same transaction, because the pool-backed permission service cannot see
    /// tuples written earlier in it.
    pub async fn send_with_id_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
        prepared: PreparedSend,
    ) -> Result<(Message, Option<Uuid>), MessageError> {
        self.ensure_member_row(&mut **tx, conversation_id, caller)
            .await?;
        let (kind, conv_org_id) = self
            .load_conversation_meta(&mut **tx, caller, conversation_id)
            .await?;
        if kind == ConversationKind::ExtDm
            && !is_ext_dm_send_allowed(tx, conversation_id, caller.org_id, caller.user_id).await?
        {
            return Err(MessageError::PermissionDenied);
        }
        // The seed sends no mentions, so there are no group hints to return.
        let (message, outbox_id, _) = send_core(
            tx,
            caller,
            conversation_id,
            Some(message_id),
            prepared,
            conv_org_id,
        )
        .await?;
        Ok((message, outbox_id))
    }

    async fn send_inner(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        fixed_message_id: Option<Uuid>,
        input: SendMessageInput,
        pre_errors: Vec<FieldError>,
        reply_to: Option<String>,
    ) -> Result<SendOutcome, MessageError> {
        self.require_member(caller, conversation_id).await?;
        let (kind, conv_org_id) = self
            .load_conversation_meta(&self.pool, caller, conversation_id)
            .await?;

        if kind == ConversationKind::ExtDm {
            let mut conn = self.pool.acquire().await?;
            if !is_ext_dm_send_allowed(&mut conn, conversation_id, caller.org_id, caller.user_id)
                .await?
            {
                return Err(MessageError::PermissionDenied);
            }
        }

        if caller.is_guest() && input.has_mention_all {
            return Err(MessageError::PermissionDenied);
        }

        let prepared = self
            .prepare_send(caller, input, pre_errors, reply_to)
            .await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let (message, _, group_mention_notices) = send_core(
            &mut tx,
            caller,
            conversation_id,
            fixed_message_id,
            prepared,
            conv_org_id,
        )
        .await?;
        tx.commit().await?;
        self.notify.notify_one();
        Ok(SendOutcome {
            message,
            group_mention_notices,
        })
    }

    /// Validates a send: idempotency key, body, attachments, thread root, and mentions. Shared by
    /// the pool and the transactional form; the seed passes no attachments, so its blob reads stay
    /// off the uncommitted seed data.
    async fn prepare_send(
        &self,
        caller: &Caller,
        input: SendMessageInput,
        pre_errors: Vec<FieldError>,
        reply_to: Option<String>,
    ) -> Result<PreparedSend, MessageError> {
        let mut errors = pre_errors;
        let reply_to_id = parse_reply_to_message_id(reply_to.as_deref(), &mut errors);
        let has_mention_type_error = errors.iter().any(|e| e.field == "/mentionUserIds");
        let client_msg_id = validate_idempotency_key(input.idempotency_key.as_deref(), &mut errors);
        let has_attachments = !input.attachment_ids.is_empty();
        let stored_body = validate_message_body(&input.body, has_attachments, &mut errors);
        let thread_root_id = parse_thread_root_id(input.thread_root_id.as_deref(), &mut errors);
        let mention_user_ids = if has_mention_type_error {
            Vec::new()
        } else {
            parse_mention_user_ids(&input.mention_user_ids, &mut errors)
        };

        let attachments = self
            .validate_and_load_attachments(caller, &input.attachment_ids, &mut errors)
            .await?;

        if !errors.is_empty() {
            return Err(MessageError::Invalid(errors));
        }

        let group_ids: Vec<Uuid> = input.mention_groups.iter().map(|g| g.group_id).collect();
        let request_hash = compute_send_request_hash(
            &stored_body,
            &attachments,
            thread_root_id,
            &mention_user_ids,
            &group_ids,
            input.has_mention_all,
            reply_to_id,
        )?;
        Ok(PreparedSend {
            client_msg_id,
            stored_body,
            attachments,
            thread_root_id,
            mention_user_ids,
            mention_groups: input.mention_groups,
            has_mention_all: input.has_mention_all,
            request_hash,
            card: None,
            reply_to: reply_to_id,
        })
    }

    /// Pages message history by `afterSeq`, `beforeSeq`, or opaque `cursor`, always ascending by `seq`.
    pub async fn list_messages(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        params: &MessageListParams,
    ) -> Result<Page<Message>, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;

        let page = parse_message_page(conversation_id, params)?;
        let fetch_limit = i64::from(page.limit) + 1;
        let ascending = page.direction == MessageDirection::Forward;

        let cut = caller_cut(&self.pool, conversation_id, caller).await?;
        let mut rows = fetch_message_rows(
            &self.pool,
            conversation_id,
            ascending,
            page.seq,
            fetch_limit,
            cut,
        )
        .await?;

        let limit_usize = usize::try_from(page.limit).unwrap_or(usize::MAX);
        let has_more = rows.len() > limit_usize;
        if has_more {
            rows.truncate(limit_usize);
        }
        if !ascending {
            rows.reverse();
        }

        let mut conn = self.pool.acquire().await?;
        let data = hydrate_page_messages(&mut conn, rows, cut).await?;

        let next_cursor = if has_more {
            let anchor = match page.direction {
                MessageDirection::Forward => data.last().map(|m| m.seq),
                MessageDirection::Backward => data.first().map(|m| m.seq),
            };
            anchor
                .map(|seq| {
                    encode_cursor(&MessageCursor {
                        v: 1,
                        cid: conversation_id,
                        dir: page.direction,
                        seq,
                    })
                })
                .transpose()?
        } else {
            None
        };

        Ok(Page { data, next_cursor })
    }

    /// Resolves an attachment linked to `conversation_id` after verifying the caller's membership.
    pub async fn resolve_attachment_download(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        blob_id: Uuid,
    ) -> Result<AttachmentTarget, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;
        if blob_id.is_nil() {
            return Err(MessageError::NotFound);
        }

        // A blob attached only to messages the caller cannot see reads as unknown (W2-13).
        let cut = caller_cut(&self.pool, conversation_id, caller).await?;
        let blob_org_id = sqlx::query_scalar::<_, Uuid>(
            "SELECT ma.blob_org_id \
             FROM message_attachments ma \
             JOIN messages m ON m.id = ma.message_id \
             WHERE ma.conversation_id = $1 AND ma.blob_id = $2 \
               AND m.seq > $3 AND m.thread_seq > $3 \
             LIMIT 1",
        )
        .bind(conversation_id)
        .bind(blob_id)
        .bind(cut)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(MessageError::NotFound)?;

        Ok(AttachmentTarget {
            blob_id,
            blob_org_id,
        })
    }

    async fn validate_and_load_attachments(
        &self,
        caller: &Caller,
        inputs: &[AttachmentInput],
        errors: &mut Vec<FieldError>,
    ) -> Result<Vec<Attachment>, MessageError> {
        let candidate_ids: Vec<Uuid> = inputs.iter().filter_map(|input| input.blob_id).collect();
        if candidate_ids.is_empty() {
            return Ok(Vec::new());
        }

        let rows = sqlx::query_as::<_, (Uuid, String, String, i64)>(
            "SELECT id, filename, content_type, size \
             FROM blobs \
             WHERE org_id = $1 AND id = ANY($2) AND status = 'ready'",
        )
        .bind(caller.org_id)
        .bind(&candidate_ids)
        .fetch_all(&self.pool)
        .await?;

        let mut ready_by_id: HashMap<Uuid, Attachment> = HashMap::with_capacity(rows.len());
        for (blob_id, filename, content_type, size_bytes) in rows {
            ready_by_id.insert(
                blob_id,
                Attachment {
                    blob_id,
                    filename,
                    content_type,
                    size_bytes,
                    duration_ms: None,
                    waveform: None,
                },
            );
        }

        let org = caller.org()?;
        let subject = caller.subject()?;
        let viewer_rel = Relation::new("viewer").map_err(MessageError::from)?;
        let blob_type = ObjectType::new("blob").map_err(MessageError::from)?;

        let mut valid_attachments = Vec::with_capacity(candidate_ids.len());
        for input in inputs {
            let Some(blob_id) = input.blob_id else {
                continue;
            };
            let Some(mut att) = ready_by_id.remove(&blob_id) else {
                errors.push(field_error(
                    &input.field.blob_id_path(),
                    "invalid",
                    "Attachment must be a ready blob in your organization.",
                ));
                continue;
            };
            let obj = ObjectRef::new(blob_type.clone(), blob_id)?;
            if !self.perm.check(org, &subject, &viewer_rel, &obj).await? {
                errors.push(field_error(
                    &input.field.blob_id_path(),
                    "invalid",
                    "Caller lacks viewer permission on this blob.",
                ));
                continue;
            }
            // The declared content type decides. A sniffed type can be None for valid audio.
            if (input.duration_ms.is_some() || input.waveform.is_some())
                && !att.content_type.starts_with("audio/")
            {
                errors.push(field_error(
                    &input.field.item_path(),
                    "invalid",
                    "durationMs and waveform need an audio attachment.",
                ));
                continue;
            }
            att.duration_ms = input.duration_ms;
            att.waveform.clone_from(&input.waveform);
            valid_attachments.push(att);
        }

        Ok(valid_attachments)
    }
}

/// The counter lock, idempotency replay, message insert, and outbox insert on `conn` — a
/// transaction the caller owns and commits. Decision 6 locks the counter first; decision 7
/// generates the outbox id after the lock so id order equals seq order. Returns the message, the
/// inserted outbox row id (`None` on an idempotent replay, which writes nothing), and the sender's
/// group hints. A replay returns the hints the first send stored (W2-15).
pub(super) async fn send_core(
    conn: &mut PgConnection,
    caller: &Caller,
    conversation_id: Uuid,
    fixed_message_id: Option<Uuid>,
    prepared: PreparedSend,
    conv_org_id: Option<Uuid>,
) -> Result<(Message, Option<Uuid>, Vec<GroupMentionNotice>), MessageError> {
    let PreparedSend {
        client_msg_id,
        stored_body,
        attachments,
        thread_root_id,
        mention_user_ids,
        mention_groups,
        has_mention_all,
        request_hash,
        card,
        reply_to,
    } = prepared;
    let (kind, payload, card_view) = match card {
        Some(CardPayload { payload, view }) => (MessageKind::Card, Some(payload), Some(view)),
        None => (MessageKind::Text, None, None),
    };

    // A group deleted after the handler resolved it is dropped before the counter lock, under a
    // share lock that a concurrent delete must wait for (W2-15). The request hash was computed
    // before this, so a replay still matches the first send.
    let mention_groups = drop_deleted_mention_groups(conn, caller.org_id, mention_groups).await?;

    // Decision 6 / 10: lock the counter row first, validate/lock the thread root if replying
    // (before idempotency lookup, decision 6), then run the idempotency lookup.
    let counter_exists = sqlx::query_scalar::<_, i64>(
        "SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE",
    )
    .bind(conversation_id)
    .fetch_optional(&mut *conn)
    .await?;
    if counter_exists.is_none() {
        return Err(MessageError::NotFound);
    }

    if let Some(root_id) = thread_root_id {
        let cut = caller_cut(&mut *conn, conversation_id, caller).await?;
        lock_and_validate_root(conn, conversation_id, root_id, cut).await?;
    }

    let existing = sqlx::query(
        "SELECT id, request_hash, mention_group_notices \
         FROM messages \
         WHERE conversation_id = $1 AND sender_id = $2 AND client_msg_id = $3",
    )
    .bind(conversation_id)
    .bind(caller.user_id)
    .bind(&client_msg_id)
    .fetch_optional(&mut *conn)
    .await?;

    if let Some(row) = existing {
        let existing_hash: Vec<u8> = row.try_get("request_hash")?;
        if existing_hash.as_slice() != request_hash.as_slice() {
            return Err(MessageError::Conflict(
                "Idempotency-Key was already used for a different message.",
            ));
        }
        let msg_id: Uuid = row.try_get("id")?;
        let stored_notices: serde_json::Value = row.try_get("mention_group_notices")?;
        // An unreadable stored hint must not fail the replay of a message that was stored fine:
        // the replay then returns no hints, which is what a send without groups returns.
        let notices: Vec<GroupMentionNotice> =
            serde_json::from_value(stored_notices).unwrap_or_else(|err| {
                tracing::warn!(error = %err, %msg_id, "stored group mention notices are unreadable");
                Vec::new()
            });
        // A replay returns the message even when the sender's cut now hides it: the send committed
        // while they could see it (docs/chat.md, W2-13).
        let raw = fetch_message_by_id(&mut *conn, conversation_id, msg_id, 0)
            .await?
            .ok_or(MessageError::NotFound)?;
        // The quote is shown for the sender's current view (decision 4).
        let cut = caller_cut(&mut *conn, conversation_id, caller).await?;
        let message = hydrate_one_message(conn, raw, cut).await?;
        return Ok((message, None, notices));
    }

    // A replay of a send that committed before the archive returned above; a new write is refused.
    ensure_writable(conn, conversation_id).await?;

    // A quote target is checked after the replay, so a replay answers with the first message even
    // when the sender can no longer see the target (decision 4).
    let quote = match reply_to {
        Some(target_id) => Some(
            check_quote_target(conn, caller, conversation_id, target_id, thread_root_id).await?,
        ),
        None => None,
    };

    // The database stores jsonb and ck_messages_payload_size measures octet_length(payload::text),
    // which puts a space after every ',' and ':', so it is longer than the compact JSON the card handler
    // checks measure. Check the way the database does, before any write, so a breach is a clean
    // Internal that consumes no seq and writes nothing.
    if let Some(payload) = &payload {
        check_payload_database_limit(&mut *conn, payload).await?;
    }

    let seq = sqlx::query_scalar::<_, i64>(
        "UPDATE chat_channel_counters \
         SET last_seq = last_seq + 1, updated_at = clock_timestamp() \
         WHERE conversation_id = $1 \
         RETURNING last_seq",
    )
    .bind(conversation_id)
    .fetch_one(&mut *conn)
    .await?;

    // Decision 7: outbox id is generated AFTER the counter lock so id order matches seq order.
    let outbox_id = Uuid::now_v7();
    let message_id = fixed_message_id.unwrap_or_else(Uuid::now_v7);

    let needs_members =
        !mention_user_ids.is_empty() || has_mention_all || mention_groups.iter().any(|g| g.visible);
    let (active_members, stored_mentions) = if needs_members {
        let active = active_direct_members(conn, conversation_id).await?;
        let stored = resolve_stored_mentions(&active, caller.user_id, &mention_user_ids);
        (active, stored)
    } else {
        (Vec::new(), Vec::new())
    };
    let (group_recipients, group_mention_notices) =
        plan_group_mentions(&active_members, caller.user_id, &mention_groups);
    let stored_group_ids: Vec<Uuid> = mention_groups
        .iter()
        .filter(|g| g.visible)
        .map(|g| g.group_id)
        .collect();
    let stored_notices = serde_json::to_value(&group_mention_notices)
        .map_err(|err| MessageError::Internal(format!("serialize group notices: {err}")))?;

    let created_at = sqlx::query_scalar::<_, String>(
        "INSERT INTO messages \
         (id, conversation_id, seq, sender_org_id, sender_id, client_msg_id, request_hash, \
          kind, body, payload, thread_root_id, mention_user_ids, mention_group_ids, has_mention_all, \
          mention_group_notices, reply_to_message_id, created_at, updated_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, \
                 clock_timestamp(), clock_timestamp()) \
         RETURNING to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .bind(message_id)
    .bind(conversation_id)
    .bind(seq)
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(&client_msg_id)
    .bind(request_hash.as_slice())
    .bind(kind.as_str())
    .bind(&stored_body)
    .bind(payload)
    .bind(thread_root_id)
    .bind(&stored_mentions)
    .bind(&stored_group_ids)
    .bind(has_mention_all)
    .bind(stored_notices)
    .bind(quote.as_ref().map(|q| q.id))
    .fetch_one(&mut *conn)
    .await?;

    for (pos, att) in attachments.iter().enumerate() {
        let pos_i16 = i16::try_from(pos)
            .map_err(|_| MessageError::Internal("attachment position overflow".to_owned()))?;
        sqlx::query(
            "INSERT INTO message_attachments \
             (id, message_id, conversation_id, blob_id, blob_org_id, position, duration_ms, waveform) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        )
        .bind(Uuid::now_v7())
        .bind(message_id)
        .bind(conversation_id)
        .bind(att.blob_id)
        .bind(caller.org_id)
        .bind(pos_i16)
        .bind(att.duration_ms)
        .bind(att.waveform.as_deref())
        .execute(&mut *conn)
        .await?;
    }

    let updated_root = match thread_root_id {
        Some(root_id) => Some(apply_reply(conn, conversation_id, root_id, message_id).await?),
        None => None,
    };

    let updated_member = sqlx::query(
        "UPDATE conversation_members \
         SET last_read_seq = GREATEST(last_read_seq, $4), updated_at = clock_timestamp() \
         WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3",
    )
    .bind(conversation_id)
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(seq)
    .execute(&mut *conn)
    .await?;
    if updated_member.rows_affected() == 0 {
        return Err(MessageError::NotFound);
    }

    sqlx::query(
        "UPDATE conversations \
         SET last_message_at = GREATEST(last_message_at, clock_timestamp()), \
             updated_at = clock_timestamp() \
         WHERE id = $1",
    )
    .bind(conversation_id)
    .execute(&mut *conn)
    .await?;

    let quoted_message = match &quote {
        Some(q) => Some(quote_for_reader(conn, q.id, q.cut).await?),
        None => None,
    };

    let message = Message {
        id: message_id,
        conversation_id,
        seq,
        sender_id: caller.user_id,
        kind,
        body: stored_body,
        attachments,
        created_at,
        thread_root_id,
        reply_count: 0,
        last_reply_at: None,
        reactions: Vec::new(),
        pinned_at: None,
        pinned_by: None,
        mention_user_ids: stored_mentions.clone(),
        mention_group_ids: stored_group_ids.clone(),
        has_mention_all,
        buzzed_at: None,
        rev: 0,
        card: card_view,
        system: None,
        quoted_message,
    };

    // The outbox carries the quote for a reader with no cut; the dispatcher narrows it per recipient.
    let outbox_message = outbox_view(conn, &message).await?;
    let payload = serde_json::to_value(MessageCreatedPayload {
        conversation_id: conversation_id.hyphenated().to_string(),
        message: &outbox_message,
    })
    .map_err(|err| MessageError::Internal(format!("serialize message.created: {err}")))?;

    insert_outbox_event(
        conn,
        NewOutboxEvent {
            id: outbox_id,
            org_id: conv_org_id,
            event_type: "message.created",
            conversation_id,
            target: None,
            payload,
            timestamp_from_send_lock: true,
        },
    )
    .await?;

    if let Some(ref root_msg) = updated_root {
        emit_reply_events(
            conn,
            caller,
            conversation_id,
            conv_org_id,
            root_msg,
            message.id,
            &message.body,
        )
        .await?;
    }

    emit_mention_events(
        conn,
        caller,
        conversation_id,
        conv_org_id,
        message.id,
        &message.body,
        &stored_mentions,
        &group_recipients,
        has_mention_all,
        &active_members,
    )
    .await?;

    if let Some(quote) = &quote {
        emit_quote_event(
            conn,
            caller,
            conversation_id,
            conv_org_id,
            message.id,
            &message.body,
            quote,
        )
        .await?;
    }

    Ok((message, Some(outbox_id), group_mention_notices))
}
