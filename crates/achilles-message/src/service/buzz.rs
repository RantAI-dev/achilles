//! Urgent/Buzz domain operations: sending buzzes, reading receipts, acknowledging, and listing
//! pending buzzes (docs/chat.md "W2-1 additions (PR3a)", routes 21-24).

use std::collections::{HashMap, HashSet};

use achilles_core::error::FieldError;
use serde::Serialize;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::MessageService;
use crate::archive::ensure_writable;
use crate::buzz_queries::{fetch_buzz_by_id, list_message_buzzes, list_pending_buzz_rows};
use crate::caller::Caller;
use crate::cursor::encode_cursor;
use crate::cursor_w2::{PendingBuzzCursor, parse_pending_buzz_page};
use crate::error::MessageError;
use crate::history_visibility::{caller_cut, hidden_members};
use crate::hydrate::hydrate_one_message;
use crate::outbox::{NewOutboxEvent, insert_message_updated_event, insert_outbox_event};
use crate::queries::{active_direct_members, fetch_message_by_id, is_ext_dm_send_allowed};
use crate::types::{
    Buzz, BuzzAck, ConversationKind, MessageKind, Page, PendingBuzz, event_preview,
};
use crate::validation::{
    MAX_BUZZ_RECIPIENTS, MAX_BUZZES_PER_MESSAGE, compute_buzz_request_hash, field_error,
    parse_buzz_recipients, validate_idempotency_key,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageBuzzedPayload {
    conversation_id: String,
    message_id: String,
    sender_id: String,
    buzz_id: String,
    recipient_id: String,
    preview: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageBuzzAcknowledgedPayload {
    conversation_id: String,
    message_id: String,
    buzz_id: String,
    user_id: String,
    acknowledged_at: String,
}

impl MessageService {
    /// Checks steps 2, 4, 5, 6, 7, 8 of `POST .../buzzes` before parsing or validating the body.
    pub async fn check_buzz_write_access(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
    ) -> Result<(), MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;
        if message_id.is_nil() {
            return Err(MessageError::NotFound);
        }

        let cut = caller_cut(&self.pool, conversation_id, caller).await?;
        let row = sqlx::query_as::<_, (String, Uuid, String)>(
            "SELECT c.kind, m.sender_id, m.kind \
             FROM messages m \
             JOIN conversations c ON c.id = m.conversation_id \
             WHERE m.conversation_id = $1 AND m.id = $2 AND m.seq > $3 AND m.thread_seq > $3",
        )
        .bind(conversation_id)
        .bind(message_id)
        .bind(cut)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(MessageError::NotFound)?;

        let conv_kind = ConversationKind::parse(&row.0)
            .ok_or_else(|| MessageError::Internal(format!("unknown kind: {}", row.0)))?;
        let msg_sender_id = row.1;
        let msg_kind = MessageKind::parse(&row.2)
            .ok_or_else(|| MessageError::Internal(format!("unknown message kind: {}", row.2)))?;

        if caller.is_guest() {
            return Err(MessageError::PermissionDenied);
        }
        if conv_kind == ConversationKind::ExtDm {
            let mut conn = self.pool.acquire().await?;
            if !is_ext_dm_send_allowed(&mut conn, conversation_id, caller.org_id, caller.user_id)
                .await?
            {
                return Err(MessageError::PermissionDenied);
            }
        }
        if msg_sender_id != caller.user_id {
            return Err(MessageError::PermissionDenied);
        }
        if msg_kind == MessageKind::System {
            return Err(MessageError::Conflict("System messages cannot be buzzed."));
        }
        Ok(())
    }

    /// Creates or replays an Urgent/Buzz on `message_id` (route 21).
    pub async fn buzz_message(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
        recipient_ids: Vec<String>,
        is_all: bool,
        idempotency_key: Option<String>,
    ) -> Result<Buzz, MessageError> {
        let has_recipient_ids = !recipient_ids.is_empty();
        self.buzz_message_with_pre_errors(
            caller,
            conversation_id,
            message_id,
            recipient_ids,
            has_recipient_ids,
            is_all,
            idempotency_key,
            Vec::new(),
        )
        .await
    }

    /// HTTP entry point for route 21 carrying any JSON type errors from `Option<Value>` fields.
    #[allow(
        clippy::too_many_arguments,
        reason = "mirrors buzz_message plus raw presence flag and pre-validation errors"
    )]
    pub async fn buzz_message_with_pre_errors(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
        recipient_ids: Vec<String>,
        has_recipient_ids: bool,
        is_all: bool,
        idempotency_key: Option<String>,
        pre_errors: Vec<FieldError>,
    ) -> Result<Buzz, MessageError> {
        self.check_buzz_write_access(caller, conversation_id, message_id)
            .await?;

        let mut errors = pre_errors;
        let has_recipient_type_error = errors.iter().any(|e| e.field == "/recipientIds");
        let has_is_all_type_error = errors.iter().any(|e| e.field == "/isAll");
        let client_key = validate_idempotency_key(idempotency_key.as_deref(), &mut errors);

        if has_recipient_ids && is_all && !has_is_all_type_error {
            errors.push(field_error(
                "/isAll",
                "conflict",
                "Provide either recipientIds or isAll, not both.",
            ));
        } else if !has_recipient_ids && !is_all && !has_is_all_type_error {
            errors.push(field_error(
                "/recipientIds",
                "required",
                "Provide recipientIds or isAll: true.",
            ));
        }

        let parsed_recipients = if has_recipient_ids && !has_recipient_type_error {
            parse_buzz_recipients(&recipient_ids, &mut errors)
        } else {
            Vec::new()
        };

        if !errors.is_empty() {
            return Err(MessageError::Invalid(errors));
        }

        let request_hash = compute_buzz_request_hash(is_all, &parsed_recipients)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;

        // Lock order (docs/chat.md): counter row -> message row -> caller's roster row (FOR SHARE)
        // -> conversation (FOR SHARE) -> buzz recipient rows.
        let counter_exists = sqlx::query_scalar::<_, i64>(
            "SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
        if counter_exists.is_none() {
            return Err(MessageError::NotFound);
        }

        let cut = caller_cut(&mut *tx, conversation_id, caller).await?;

        let msg_row = sqlx::query(
            "SELECT seq, sender_id, kind, body \
             FROM messages \
             WHERE conversation_id = $1 AND id = $2 AND seq > $3 AND thread_seq > $3 \
             FOR UPDATE",
        )
        .bind(conversation_id)
        .bind(message_id)
        .bind(cut)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MessageError::NotFound)?;

        let msg_seq: i64 = msg_row.try_get("seq")?;
        let msg_sender_id: Uuid = msg_row.try_get("sender_id")?;
        let msg_kind_raw: String = msg_row.try_get("kind")?;
        let msg_body: String = msg_row.try_get("body")?;

        let member_still_present = sqlx::query_scalar::<_, i32>(
            "SELECT 1 \
             FROM conversation_members \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 \
             FOR SHARE",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?
        .is_some();
        if !member_still_present {
            return Err(MessageError::NotFound);
        }

        let conv_row = sqlx::query_as::<_, (String, Option<Uuid>)>(
            "SELECT kind, org_id FROM conversations WHERE id = $1 FOR SHARE",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MessageError::NotFound)?;
        let conv_kind = ConversationKind::parse(&conv_row.0)
            .ok_or_else(|| MessageError::Internal(format!("unknown kind: {}", conv_row.0)))?;
        let conv_org_id = conv_row.1;

        if conv_kind == ConversationKind::ExtDm
            && !is_ext_dm_send_allowed(&mut tx, conversation_id, caller.org_id, caller.user_id)
                .await?
        {
            return Err(MessageError::PermissionDenied);
        }
        if msg_sender_id != caller.user_id {
            return Err(MessageError::PermissionDenied);
        }
        if MessageKind::parse(&msg_kind_raw) == Some(MessageKind::System) {
            return Err(MessageError::Conflict("System messages cannot be buzzed."));
        }

        // Step 10: idempotency replay/conflict before recipient membership and 5-buzz checks.
        let existing = sqlx::query_as::<_, (Uuid, Vec<u8>)>(
            "SELECT id, request_hash \
             FROM message_buzzes \
             WHERE message_id = $1 AND sender_id = $2 AND client_key = $3",
        )
        .bind(message_id)
        .bind(caller.user_id)
        .bind(&client_key)
        .fetch_optional(&mut *tx)
        .await?;

        if let Some((existing_id, existing_hash)) = existing {
            if existing_hash.as_slice() != request_hash.as_slice() {
                return Err(MessageError::Conflict(
                    "Idempotency-Key was already used for a different buzz.",
                ));
            }
            let buzz = fetch_buzz_by_id(&mut tx, existing_id, msg_seq)
                .await?
                .ok_or(MessageError::NotFound)?;
            tx.commit().await?;
            return Ok(buzz);
        }

        // Steps 11 and 12: resolve targets against active direct members inside the lock. A bad
        // recipient is a 400, which comes before the archive rule; the limits below come after it.
        let active = active_direct_members(&mut tx, conversation_id).await?;
        // A member whose cut hides the message is no recipient: `@all` skips them and a named one
        // is a 400 (docs/chat.md, W2-13).
        let hidden = hidden_members(&mut *tx, conversation_id, message_id).await?;
        let targets = match resolve_buzz_targets(
            caller.user_id,
            is_all,
            &parsed_recipients,
            &active,
            &hidden,
        ) {
            Err(err @ MessageError::Invalid(_)) => return Err(err),
            other => other,
        };
        ensure_writable(&mut tx, conversation_id).await?;
        let targets = targets?;

        // Step 13: at most 5 buzzes per message.
        let buzz_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*)::bigint FROM message_buzzes WHERE message_id = $1")
                .bind(message_id)
                .fetch_one(&mut *tx)
                .await?;
        if buzz_count >= MAX_BUZZES_PER_MESSAGE {
            return Err(MessageError::Conflict(
                "Messages can be buzzed at most 5 times.",
            ));
        }

        let buzz_id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO message_buzzes \
             (id, conversation_id, message_id, sender_org_id, sender_id, is_all, client_key, request_hash) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        )
        .bind(buzz_id)
        .bind(conversation_id)
        .bind(message_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(is_all)
        .bind(&client_key)
        .bind(request_hash.as_slice())
        .execute(&mut *tx)
        .await?;

        for &(rec_org_id, rec_user_id) in &targets {
            sqlx::query(
                "INSERT INTO message_buzz_recipients \
                 (id, buzz_id, conversation_id, message_id, org_id, user_id) \
                 VALUES ($1, $2, $3, $4, $5, $6)",
            )
            .bind(Uuid::now_v7())
            .bind(buzz_id)
            .bind(conversation_id)
            .bind(message_id)
            .bind(rec_org_id)
            .bind(rec_user_id)
            .execute(&mut *tx)
            .await?;
        }

        sqlx::query(
            "UPDATE messages \
             SET buzzed_at = clock_timestamp(), rev = rev + 1, updated_at = clock_timestamp() \
             WHERE id = $1",
        )
        .bind(message_id)
        .execute(&mut *tx)
        .await?;

        let cut = caller_cut(&mut *tx, conversation_id, caller).await?;

        let raw = fetch_message_by_id(&mut *tx, conversation_id, message_id, cut)
            .await?
            .ok_or(MessageError::NotFound)?;
        let message = hydrate_one_message(&mut tx, raw, cut).await?;

        insert_message_updated_event(&mut tx, conv_org_id, conversation_id, &message, true).await?;

        emit_buzzed_events(
            &mut tx,
            caller,
            conversation_id,
            conv_org_id,
            message_id,
            buzz_id,
            &msg_body,
            &targets,
        )
        .await?;

        let buzz = fetch_buzz_by_id(&mut tx, buzz_id, msg_seq)
            .await?
            .ok_or_else(|| MessageError::Internal("inserted buzz missing".to_owned()))?;

        tx.commit().await?;
        self.notify.notify_one();
        Ok(buzz)
    }

    /// Lists buzzes and receipts for `message_id`, visible only to the sender and recipients
    /// (route 22).
    pub async fn list_buzzes(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
    ) -> Result<Page<Buzz>, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;
        if message_id.is_nil() {
            return Err(MessageError::NotFound);
        }
        let cut = caller_cut(&self.pool, conversation_id, caller).await?;
        fetch_message_by_id(&self.pool, conversation_id, message_id, cut)
            .await?
            .ok_or(MessageError::NotFound)?;

        let buzzes = list_message_buzzes(
            &self.pool,
            conversation_id,
            message_id,
            caller.org_id,
            caller.user_id,
        )
        .await?;

        Ok(Page {
            data: buzzes,
            next_cursor: None,
        })
    }

    /// Acknowledges every pending buzz for `caller` on `message_id` (route 23).
    ///
    /// Takes the caller's roster row `FOR SHARE`, then the caller's recipient rows `FOR UPDATE`,
    /// never locking the `messages` row (docs/chat.md).
    pub async fn ack_buzz(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
    ) -> Result<BuzzAck, MessageError> {
        self.require_member(caller, conversation_id).await?;
        if message_id.is_nil() {
            return Err(MessageError::NotFound);
        }

        let mut tx = achilles_db::begin_request(&self.pool).await?;

        let roster_present = sqlx::query_scalar::<_, i32>(
            "SELECT 1 \
             FROM conversation_members \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 \
             FOR SHARE",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?
        .is_some();
        if !roster_present {
            return Err(MessageError::NotFound);
        }
        let cut = caller_cut(&mut *tx, conversation_id, caller).await?;
        fetch_message_by_id(&mut *tx, conversation_id, message_id, cut)
            .await?
            .ok_or(MessageError::NotFound)?;

        let rows = sqlx::query(
            "SELECT mbr.id, \
                    mbr.buzz_id, \
                    mb.sender_id, \
                    mbr.acknowledged_at IS NULL AS is_pending, \
                    to_char(mbr.acknowledged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ack_str, \
                    extract(epoch FROM mbr.acknowledged_at)::double precision AS ack_epoch \
             FROM message_buzz_recipients mbr \
             JOIN message_buzzes mb ON mb.id = mbr.buzz_id \
             JOIN conversation_members cm \
               ON cm.conversation_id = mbr.conversation_id \
              AND cm.org_id = mbr.org_id \
              AND cm.user_id = mbr.user_id \
             WHERE mbr.conversation_id = $1 \
               AND mbr.message_id = $2 \
               AND mbr.org_id = $3 \
               AND mbr.user_id = $4 \
               AND mbr.created_at >= cm.created_at \
             ORDER BY mbr.id ASC \
             FOR UPDATE OF mbr",
        )
        .bind(conversation_id)
        .bind(message_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_all(&mut *tx)
        .await?;

        if rows.is_empty() {
            return Err(MessageError::NotFound);
        }

        let mut pending: Vec<(Uuid, Uuid, Uuid)> = Vec::new();
        let mut latest_ack: Option<(f64, String)> = None;

        for row in rows {
            let is_pending: bool = row.try_get("is_pending")?;
            if is_pending {
                pending.push((
                    row.try_get("id")?,
                    row.try_get("buzz_id")?,
                    row.try_get("sender_id")?,
                ));
            } else {
                let ack_str: Option<String> = row.try_get("ack_str")?;
                let ack_epoch: Option<f64> = row.try_get("ack_epoch")?;
                if let (Some(s), Some(ep)) = (ack_str, ack_epoch)
                    && latest_ack.as_ref().is_none_or(|(best, _)| ep >= *best)
                {
                    latest_ack = Some((ep, s));
                }
            }
        }

        if pending.is_empty() {
            let acknowledged_at = latest_ack
                .map(|(_, s)| s)
                .ok_or_else(|| MessageError::Internal("missing acknowledged_at".to_owned()))?;
            tx.commit().await?;
            return Ok(BuzzAck {
                message_id,
                acknowledged_at,
            });
        }

        let conv_org_id =
            sqlx::query_scalar::<_, Option<Uuid>>("SELECT org_id FROM conversations WHERE id = $1")
                .bind(conversation_id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or(MessageError::NotFound)?;

        let pending_ids: Vec<Uuid> = pending.iter().map(|(id, _, _)| *id).collect();
        let ack_rows = sqlx::query_scalar::<_, String>(
            "WITH ts AS (SELECT clock_timestamp() AS t) \
             UPDATE message_buzz_recipients mbr \
             SET acknowledged_at = ts.t \
             FROM ts \
             WHERE mbr.id = ANY($1) \
             RETURNING to_char(mbr.acknowledged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
        )
        .bind(&pending_ids)
        .fetch_all(&mut *tx)
        .await?;

        let acknowledged_at = ack_rows
            .into_iter()
            .next()
            .ok_or_else(|| MessageError::Internal("missing updated acknowledged_at".to_owned()))?;

        let active = active_direct_members(&mut tx, conversation_id).await?;
        let active_org_by_user: HashMap<Uuid, Uuid> = active
            .into_iter()
            .map(|(org_id, uid)| (uid, org_id))
            .collect();

        let conv_id_str = conversation_id.hyphenated().to_string();
        let msg_id_str = message_id.hyphenated().to_string();
        let user_id_str = caller.user_id.hyphenated().to_string();

        for &(_, buzz_id, sender_id) in &pending {
            let payload = serde_json::to_value(MessageBuzzAcknowledgedPayload {
                conversation_id: conv_id_str.clone(),
                message_id: msg_id_str.clone(),
                buzz_id: buzz_id.hyphenated().to_string(),
                user_id: user_id_str.clone(),
                acknowledged_at: acknowledged_at.clone(),
            })
            .map_err(|err| {
                MessageError::Internal(format!("serialize message.buzz_acknowledged: {err}"))
            })?;

            if sender_id != caller.user_id
                && let Some(&sender_org_id) = active_org_by_user.get(&sender_id)
            {
                insert_outbox_event(
                    &mut tx,
                    NewOutboxEvent {
                        id: Uuid::now_v7(),
                        org_id: conv_org_id,
                        event_type: "message.buzz_acknowledged",
                        conversation_id,
                        target: Some((sender_org_id, sender_id)),
                        payload: payload.clone(),
                        timestamp_from_send_lock: false,
                    },
                )
                .await?;
            }

            insert_outbox_event(
                &mut tx,
                NewOutboxEvent {
                    id: Uuid::now_v7(),
                    org_id: conv_org_id,
                    event_type: "message.buzz_acknowledged",
                    conversation_id,
                    target: Some((caller.org_id, caller.user_id)),
                    payload,
                    timestamp_from_send_lock: false,
                },
            )
            .await?;
        }

        tx.commit().await?;
        self.notify.notify_one();

        Ok(BuzzAck {
            message_id,
            acknowledged_at,
        })
    }

    /// Lists the caller's pending unacknowledged buzzes, newest first (route 24).
    pub async fn list_pending_buzzes(
        &self,
        caller: &Caller,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Page<PendingBuzz>, MessageError> {
        let page = parse_pending_buzz_page(caller.org_id, caller.user_id, limit, cursor)?;
        let fetch_limit = i64::from(page.limit) + 1;

        let mut rows = list_pending_buzz_rows(
            &self.pool,
            caller.org_id,
            caller.user_id,
            page.cursor.as_ref(),
            fetch_limit,
        )
        .await?;

        let limit_usize = usize::try_from(page.limit).unwrap_or(usize::MAX);
        let has_more = rows.len() > limit_usize;
        if has_more {
            rows.truncate(limit_usize);
        }

        let last_row_id = rows.last().map(|(_, row_id)| *row_id);
        let data: Vec<PendingBuzz> = rows.into_iter().map(|(pb, _)| pb).collect();
        let next_cursor = if has_more {
            last_row_id
                .map(|id| {
                    encode_cursor(&PendingBuzzCursor {
                        v: 1,
                        oid: caller.org_id,
                        uid: caller.user_id,
                        id,
                    })
                })
                .transpose()?
        } else {
            None
        };

        Ok(Page { data, next_cursor })
    }
}

fn resolve_buzz_targets(
    caller_id: Uuid,
    is_all: bool,
    parsed_recipients: &[Uuid],
    active: &[(Uuid, Uuid)],
    hidden: &HashSet<Uuid>,
) -> Result<Vec<(Uuid, Uuid)>, MessageError> {
    if is_all {
        let mut seen = HashSet::with_capacity(active.len());
        let targets: Vec<(Uuid, Uuid)> = active
            .iter()
            .copied()
            .filter(|(_, uid)| *uid != caller_id && !hidden.contains(uid) && seen.insert(*uid))
            .collect();
        if targets.is_empty() {
            return Err(MessageError::Conflict(
                "No other active members to buzz in this conversation.",
            ));
        }
        if targets.len() > MAX_BUZZ_RECIPIENTS {
            return Err(MessageError::Conflict(
                "Buzzes can target at most 499 recipients.",
            ));
        }
        return Ok(targets);
    }

    let org_by_user: HashMap<Uuid, Uuid> = active.iter().map(|&(org, uid)| (uid, org)).collect();
    let mut errors = Vec::new();
    let mut targets = Vec::with_capacity(parsed_recipients.len());
    for (idx, &uid) in parsed_recipients.iter().enumerate() {
        if uid == caller_id {
            errors.push(field_error(
                &format!("/recipientIds/{idx}"),
                "invalid",
                "Cannot buzz yourself.",
            ));
            continue;
        }
        match org_by_user.get(&uid) {
            Some(_) if hidden.contains(&uid) => errors.push(field_error(
                &format!("/recipientIds/{idx}"),
                "invalid",
                "Recipient must be an active member of this conversation.",
            )),
            Some(&org_id) => targets.push((org_id, uid)),
            None => errors.push(field_error(
                &format!("/recipientIds/{idx}"),
                "invalid",
                "Recipient must be an active member of this conversation.",
            )),
        }
    }
    if errors.is_empty() {
        Ok(targets)
    } else {
        Err(MessageError::Invalid(errors))
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "internal helper emitting targeted message.buzzed rows"
)]
async fn emit_buzzed_events(
    conn: &mut PgConnection,
    caller: &Caller,
    conversation_id: Uuid,
    conv_org_id: Option<Uuid>,
    message_id: Uuid,
    buzz_id: Uuid,
    msg_body: &str,
    targets: &[(Uuid, Uuid)],
) -> Result<(), MessageError> {
    let conv_id_str = conversation_id.hyphenated().to_string();
    let msg_id_str = message_id.hyphenated().to_string();
    let sender_id_str = caller.user_id.hyphenated().to_string();
    let buzz_id_str = buzz_id.hyphenated().to_string();
    let preview = event_preview(msg_body);

    for &(target_org_id, recipient_id) in targets {
        let payload = serde_json::to_value(MessageBuzzedPayload {
            conversation_id: conv_id_str.clone(),
            message_id: msg_id_str.clone(),
            sender_id: sender_id_str.clone(),
            buzz_id: buzz_id_str.clone(),
            recipient_id: recipient_id.hyphenated().to_string(),
            preview: preview.clone(),
        })
        .map_err(|err| MessageError::Internal(format!("serialize message.buzzed: {err}")))?;

        insert_outbox_event(
            conn,
            NewOutboxEvent {
                id: Uuid::now_v7(),
                org_id: conv_org_id,
                event_type: "message.buzzed",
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
