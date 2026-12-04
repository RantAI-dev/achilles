//! Message sending (idempotency & contiguous seq), history paging, read cursors, and attachments.

use std::collections::HashMap;

use achilles_core::error::FieldError;
use achilles_perm::{ObjectRef, ObjectType, Relation};
use serde::Serialize;
use sqlx::{PgConnection, Postgres, Row, Transaction};
use uuid::Uuid;

use super::MessageService;
use super::threads::{apply_reply, emit_reply_events, lock_and_validate_root};
use crate::caller::Caller;
use crate::cursor::{MessageCursor, MessageDirection, encode_cursor, parse_message_page};
use crate::error::MessageError;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::queries::{
    fetch_message_by_id, fetch_message_rows, hydrate_one_message, hydrate_page_messages,
    is_ext_dm_send_allowed,
};
use crate::types::{
    Attachment, AttachmentTarget, ConversationKind, Message, MessageListParams, Page, ReadState,
    SendMessageInput,
};
use crate::validation::{
    compute_request_hash, field_error, parse_attachment_ids, parse_thread_root_id,
    validate_idempotency_key, validate_message_body,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageCreatedPayload<'a> {
    conversation_id: String,
    message: &'a Message,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationReadPayload {
    conversation_id: String,
    last_read_seq: i64,
    unread_count: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationMemberReadPayload {
    conversation_id: String,
    user_id: String,
    last_read_seq: i64,
}

/// A send validated against committed data (idempotency key, body, and attachments), ready for
/// [`MessageService::send_with_id_in_tx`]; the seed prepares it before its transaction opens
/// (decision 29).
pub struct PreparedSend {
    client_msg_id: String,
    stored_body: String,
    attachments: Vec<Attachment>,
    thread_root_id: Option<Uuid>,
    request_hash: [u8; 32],
}

impl MessageService {
    /// Sends a message with `Idempotency-Key` replay/conflict handling and contiguous `seq`.
    pub async fn send_message(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        input: SendMessageInput,
    ) -> Result<Message, MessageError> {
        self.send_inner(caller, conversation_id, None, input).await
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
        let input = SendMessageInput {
            body,
            attachment_ids,
            idempotency_key: Some(message_id.hyphenated().to_string()),
            thread_root_id: None,
        };
        self.send_inner(caller, conversation_id, Some(message_id), input)
            .await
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
        let input = SendMessageInput {
            body,
            attachment_ids,
            idempotency_key: Some(message_id.hyphenated().to_string()),
            thread_root_id: None,
        };
        self.prepare_send(caller, input).await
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
        send_core(
            tx,
            caller,
            conversation_id,
            Some(message_id),
            prepared,
            conv_org_id,
        )
        .await
    }

    async fn send_inner(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        fixed_message_id: Option<Uuid>,
        input: SendMessageInput,
    ) -> Result<Message, MessageError> {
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

        let prepared = self.prepare_send(caller, input).await?;
        let mut tx = self.pool.begin().await?;
        let (message, _) = send_core(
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
        Ok(message)
    }

    /// Validates a send: idempotency key, body, and attachments. Shared by the pool and the
    /// transactional form; the seed passes no attachments, so its blob reads stay off the
    /// uncommitted seed data.
    async fn prepare_send(
        &self,
        caller: &Caller,
        input: SendMessageInput,
    ) -> Result<PreparedSend, MessageError> {
        let mut errors = Vec::new();
        let client_msg_id = validate_idempotency_key(input.idempotency_key.as_deref(), &mut errors);
        let parsed_attachments = parse_attachment_ids(&input.attachment_ids, &mut errors);
        let has_attachments = !input.attachment_ids.is_empty();
        let stored_body = validate_message_body(&input.body, has_attachments, &mut errors);
        let thread_root_id = parse_thread_root_id(input.thread_root_id.as_deref(), &mut errors);

        let attachments = self
            .validate_and_load_attachments(caller, &parsed_attachments, &mut errors)
            .await?;

        if !errors.is_empty() {
            return Err(MessageError::Invalid(errors));
        }

        let attachment_ids: Vec<Uuid> = attachments.iter().map(|a| a.blob_id).collect();
        let request_hash = compute_request_hash(&stored_body, &attachment_ids, thread_root_id)?;
        Ok(PreparedSend {
            client_msg_id,
            stored_body,
            attachments,
            thread_root_id,
            request_hash,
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

        let mut rows = fetch_message_rows(
            &self.pool,
            conversation_id,
            ascending,
            page.seq,
            fetch_limit,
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

        let data = hydrate_page_messages(&self.pool, rows).await?;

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

    /// Advances the caller's read cursor monotonically, clamped to `lastSeq`.
    pub async fn mark_read(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        last_read_seq: i64,
    ) -> Result<ReadState, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;

        if last_read_seq < 0 {
            return Err(MessageError::field(
                "/lastReadSeq",
                "invalid",
                "lastReadSeq must be a non-negative integer.",
            ));
        }

        let mut tx = self.pool.begin().await?;
        let current = sqlx::query_scalar::<_, i64>(
            "SELECT last_read_seq \
             FROM conversation_members \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 \
             FOR UPDATE",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MessageError::NotFound)?;

        let (last_seq, conv_org_id) = sqlx::query_as::<_, (i64, Option<Uuid>)>(
            "SELECT COALESCE(ccc.last_seq, 0), c.org_id \
             FROM conversations c \
             LEFT JOIN chat_channel_counters ccc ON ccc.conversation_id = c.id \
             WHERE c.id = $1",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MessageError::NotFound)?;

        let target = last_read_seq.min(last_seq);
        let next_seq = current.max(target);
        let unread_count = (last_seq - next_seq).max(0);
        let moved = next_seq > current;

        if moved {
            sqlx::query(
                "UPDATE conversation_members \
                 SET last_read_seq = $4, updated_at = now() \
                 WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3",
            )
            .bind(conversation_id)
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(next_seq)
            .execute(&mut *tx)
            .await?;

            let conv_id_str = conversation_id.hyphenated().to_string();
            let read_payload = serde_json::to_value(ConversationReadPayload {
                conversation_id: conv_id_str.clone(),
                last_read_seq: next_seq,
                unread_count,
            })
            .map_err(|err| MessageError::Internal(format!("serialize conversation.read: {err}")))?;

            insert_outbox_event(
                &mut tx,
                NewOutboxEvent {
                    id: Uuid::now_v7(),
                    org_id: conv_org_id,
                    event_type: "conversation.read",
                    conversation_id,
                    target: Some((caller.org_id, caller.user_id)),
                    payload: read_payload,
                    timestamp_from_send_lock: false,
                },
            )
            .await?;

            let member_read_payload = serde_json::to_value(ConversationMemberReadPayload {
                conversation_id: conv_id_str,
                user_id: caller.user_id.hyphenated().to_string(),
                last_read_seq: next_seq,
            })
            .map_err(|err| {
                MessageError::Internal(format!("serialize conversation.member_read: {err}"))
            })?;

            insert_outbox_event(
                &mut tx,
                NewOutboxEvent {
                    id: Uuid::now_v7(),
                    org_id: conv_org_id,
                    event_type: "conversation.member_read",
                    conversation_id,
                    target: None,
                    payload: member_read_payload,
                    timestamp_from_send_lock: false,
                },
            )
            .await?;
        }

        tx.commit().await?;
        if moved {
            self.notify.notify_one();
        }

        Ok(ReadState {
            conversation_id,
            last_read_seq: next_seq,
            unread_count,
        })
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

        let blob_org_id = sqlx::query_scalar::<_, Uuid>(
            "SELECT blob_org_id \
             FROM message_attachments \
             WHERE conversation_id = $1 AND blob_id = $2 \
             LIMIT 1",
        )
        .bind(conversation_id)
        .bind(blob_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(MessageError::NotFound)?;

        Ok(AttachmentTarget {
            blob_id,
            blob_org_id,
        })
    }

    /// Seed-only setter: writes `last_read_seq` directly without `GREATEST` or emitting an outbox
    /// row (decision 13).
    pub async fn seed_set_last_read_seq(
        &self,
        conversation_id: Uuid,
        org_id: Uuid,
        user_id: Uuid,
        last_read_seq: i64,
    ) -> Result<(), MessageError> {
        if last_read_seq < 0 {
            return Err(MessageError::field(
                "/lastReadSeq",
                "invalid",
                "lastReadSeq must be a non-negative integer.",
            ));
        }
        let result = sqlx::query(
            "UPDATE conversation_members \
             SET last_read_seq = $4, updated_at = now() \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3",
        )
        .bind(conversation_id)
        .bind(org_id)
        .bind(user_id)
        .bind(last_read_seq)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 0 {
            return Err(MessageError::NotFound);
        }
        Ok(())
    }

    /// Seed-only setter inside the caller's transaction: the same direct `last_read_seq` write
    /// without `GREATEST` or an outbox row (decision 13).
    pub async fn seed_set_last_read_seq_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        conversation_id: Uuid,
        org_id: Uuid,
        user_id: Uuid,
        last_read_seq: i64,
    ) -> Result<(), MessageError> {
        if last_read_seq < 0 {
            return Err(MessageError::field(
                "/lastReadSeq",
                "invalid",
                "lastReadSeq must be a non-negative integer.",
            ));
        }
        let result = sqlx::query(
            "UPDATE conversation_members \
             SET last_read_seq = $4, updated_at = now() \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3",
        )
        .bind(conversation_id)
        .bind(org_id)
        .bind(user_id)
        .bind(last_read_seq)
        .execute(&mut **tx)
        .await?;
        if result.rows_affected() == 0 {
            return Err(MessageError::NotFound);
        }
        Ok(())
    }

    /// Seed-only helper inside the caller's transaction: marks exactly the given outbox rows —
    /// the ids this seed run produced — as `published`, so a live user's `pending` or `failed`
    /// row is never touched and the dispatcher never sees a seeded row pending (decision 13).
    pub async fn seed_mark_outbox_published_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        outbox_ids: &[Uuid],
    ) -> Result<(), MessageError> {
        if outbox_ids.is_empty() {
            return Ok(());
        }
        sqlx::query(
            "UPDATE outbox_events \
             SET status = 'published', published_at = COALESCE(published_at, now()), updated_at = now() \
             WHERE id = ANY($1) AND status <> 'published'",
        )
        .bind(outbox_ids)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    async fn validate_and_load_attachments(
        &self,
        caller: &Caller,
        parsed: &[(usize, Option<Uuid>)],
        errors: &mut Vec<FieldError>,
    ) -> Result<Vec<Attachment>, MessageError> {
        let candidate_ids: Vec<Uuid> = parsed.iter().filter_map(|(_, id)| *id).collect();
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
                },
            );
        }

        let org = caller.org()?;
        let subject = caller.subject()?;
        let viewer_rel = Relation::new("viewer").map_err(MessageError::from)?;
        let blob_type = ObjectType::new("blob").map_err(MessageError::from)?;

        let mut valid_attachments = Vec::with_capacity(candidate_ids.len());
        for (idx, maybe_id) in parsed {
            let Some(blob_id) = *maybe_id else {
                continue;
            };
            let Some(att) = ready_by_id.remove(&blob_id) else {
                errors.push(field_error(
                    &format!("/attachmentIds/{idx}"),
                    "invalid",
                    "Attachment must be a ready blob in your organization.",
                ));
                continue;
            };
            let obj = ObjectRef::new(blob_type.clone(), blob_id)?;
            if !self.perm.check(org, &subject, &viewer_rel, &obj).await? {
                errors.push(field_error(
                    &format!("/attachmentIds/{idx}"),
                    "invalid",
                    "Caller lacks viewer permission on this blob.",
                ));
                continue;
            }
            valid_attachments.push(att);
        }

        Ok(valid_attachments)
    }
}

/// The counter lock, idempotency replay, message insert, and outbox insert on `conn` — a
/// transaction the caller owns and commits. Decision 6 locks the counter first; decision 7
/// generates the outbox id after the lock so id order equals seq order. Returns the message and
/// the inserted outbox row id (`None` on an idempotent replay, which writes nothing).
async fn send_core(
    conn: &mut PgConnection,
    caller: &Caller,
    conversation_id: Uuid,
    fixed_message_id: Option<Uuid>,
    prepared: PreparedSend,
    conv_org_id: Option<Uuid>,
) -> Result<(Message, Option<Uuid>), MessageError> {
    let PreparedSend {
        client_msg_id,
        stored_body,
        attachments,
        thread_root_id,
        request_hash,
    } = prepared;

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
        lock_and_validate_root(conn, conversation_id, root_id).await?;
    }

    let existing = sqlx::query(
        "SELECT id, request_hash \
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
        let raw = fetch_message_by_id(&mut *conn, conversation_id, msg_id)
            .await?
            .ok_or(MessageError::NotFound)?;
        let message = hydrate_one_message(conn, raw).await?;
        return Ok((message, None));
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

    let created_at = sqlx::query_scalar::<_, String>(
        "INSERT INTO messages \
         (id, conversation_id, seq, sender_org_id, sender_id, client_msg_id, request_hash, \
          kind, body, payload, thread_root_id, created_at, updated_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'text', $8, NULL, $9, \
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
    .bind(&stored_body)
    .bind(thread_root_id)
    .fetch_one(&mut *conn)
    .await?;

    for (pos, att) in attachments.iter().enumerate() {
        let pos_i16 = i16::try_from(pos)
            .map_err(|_| MessageError::Internal("attachment position overflow".to_owned()))?;
        sqlx::query(
            "INSERT INTO message_attachments \
             (id, message_id, conversation_id, blob_id, blob_org_id, position) \
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(Uuid::now_v7())
        .bind(message_id)
        .bind(conversation_id)
        .bind(att.blob_id)
        .bind(caller.org_id)
        .bind(pos_i16)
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

    let message = Message {
        id: message_id,
        conversation_id,
        seq,
        sender_id: caller.user_id,
        body: stored_body,
        attachments,
        created_at,
        thread_root_id,
        reply_count: 0,
        last_reply_at: None,
        reactions: Vec::new(),
        pinned_at: None,
        pinned_by: None,
        rev: 0,
    };

    let payload = serde_json::to_value(MessageCreatedPayload {
        conversation_id: conversation_id.hyphenated().to_string(),
        message: &message,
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

    Ok((message, Some(outbox_id)))
}
