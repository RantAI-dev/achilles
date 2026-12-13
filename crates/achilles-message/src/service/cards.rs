//! Card messages: posting a card (route 26, `post_card`, `post_card_in_tx`) and acting on one
//! (route 27, `card_action`). The handlers in [`crate::cards`] hold the card rules. This file holds
//! the access checks, the locks, the idempotency path and the writes.

use achilles_core::error::FieldError;
use serde::Serialize;
use serde_json::Value;
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

use super::MessageService;
use super::messages::{PreparedSend, send_core};
use crate::archive::ensure_writable;
use crate::caller::Caller;
use crate::cards::{
    CardActionContext, CardActionInput, CardCreateContext, CardError, CardOutcome,
    check_payload_size, check_view_limits,
};
use crate::error::MessageError;
use crate::history_visibility::caller_cut;
use crate::hydrate::hydrate_one_message;
use crate::outbox::insert_message_updated_event;
use crate::queries::{
    active_org_members_map, check_payload_database_limit, fetch_message_by_id,
    is_ext_dm_send_allowed,
};
use crate::types::{CardView, ConversationKind, Message};
use crate::validation::{compute_card_request_hash, validate_idempotency_key};

/// The version written to `payload.v`.
const CARD_PAYLOAD_VERSION: u8 = 1;

/// The stored shape of a card payload: `{ v, cardType, state, view }`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredCard<'a> {
    v: u8,
    card_type: &'a str,
    state: &'a Value,
    view: &'a CardView,
}

/// A card create as the HTTP layer parsed it. `pre_errors` holds the body-shape errors found
/// before the service runs; they are reported together with the key and type errors.
struct CardPost {
    card_type: String,
    input: Value,
    idempotency_key: Option<String>,
    pre_errors: Vec<FieldError>,
}

impl MessageService {
    /// Creates a card message (route 26). Only card types that clients may create are accepted.
    pub async fn post_card(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        card_type: &str,
        input: Value,
        idempotency_key: Option<String>,
    ) -> Result<Message, MessageError> {
        self.post_card_with_pre_errors(
            caller,
            conversation_id,
            card_type,
            input,
            idempotency_key,
            Vec::new(),
        )
        .await
    }

    /// Route 26 with the body-shape errors the HTTP layer found. They join the idempotency-key and
    /// card-type errors in one `400`, as docs/chat.md requires.
    pub async fn post_card_with_pre_errors(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        card_type: &str,
        input: Value,
        idempotency_key: Option<String>,
        pre_errors: Vec<FieldError>,
    ) -> Result<Message, MessageError> {
        let host_org_id = self.card_access(caller, conversation_id).await?;
        let post = CardPost {
            card_type: card_type.to_owned(),
            input,
            idempotency_key,
            pre_errors,
        };
        let prepared = self.prepare_card(caller, conversation_id, host_org_id, post, true)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let (message, _, _) = send_core(
            &mut tx,
            caller,
            conversation_id,
            None,
            prepared,
            host_org_id,
        )
        .await?;
        tx.commit().await?;
        self.notify.notify_one();
        Ok(message)
    }

    /// Creates a card message inside the caller's transaction, for server modules (W6). Unlike
    /// route 26 it does not require `is_client_creatable`.
    pub async fn post_card_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        caller: &Caller,
        conversation_id: Uuid,
        card_type: &str,
        input: Value,
        idempotency_key: Option<String>,
    ) -> Result<Message, MessageError> {
        self.ensure_member_row(&mut **tx, conversation_id, caller)
            .await?;
        let (kind, host_org_id) = self
            .load_conversation_meta(&mut **tx, caller, conversation_id)
            .await?;
        if kind == ConversationKind::ExtDm
            && !is_ext_dm_send_allowed(tx, conversation_id, caller.org_id, caller.user_id).await?
        {
            return Err(MessageError::PermissionDenied);
        }
        let post = CardPost {
            card_type: card_type.to_owned(),
            input,
            idempotency_key,
            pre_errors: Vec::new(),
        };
        let prepared = self.prepare_card(caller, conversation_id, host_org_id, post, false)?;
        let (message, _, _) =
            send_core(tx, caller, conversation_id, None, prepared, host_org_id).await?;
        Ok(message)
    }

    /// Checks what route 26 checks before it reads the body: the caller is a member (`404`), is
    /// not a guest (`403`), and is not in an `ext_dm` whose contact pair is inactive (`403`).
    pub async fn check_card_access(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(), MessageError> {
        self.card_access(caller, conversation_id).await.map(|_| ())
    }

    /// Checks what route 27 checks before it reads the body: the caller is a member (`404`), the
    /// message exists in the conversation (`404`), an `ext_dm` contact pair is active (`403`), and
    /// the message is a card (`409`). Guests may act on cards.
    pub async fn check_card_action_access(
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
        let (kind, _) = self
            .load_message_conversation_meta(caller, conversation_id, message_id)
            .await?;
        if kind == ConversationKind::ExtDm {
            let mut conn = self.pool.acquire().await?;
            if !is_ext_dm_send_allowed(&mut conn, conversation_id, caller.org_id, caller.user_id)
                .await?
            {
                return Err(MessageError::PermissionDenied);
            }
        }
        let cut = caller_cut(&self.pool, conversation_id, caller).await?;
        let message_kind: String = sqlx::query_scalar(
            "SELECT kind FROM messages WHERE conversation_id = $1 AND id = $2 AND seq > $3 AND thread_seq > $3",
        )
        .bind(conversation_id)
        .bind(message_id)
        .bind(cut)
        .fetch_optional(&self.pool)
                .await?
                .ok_or(MessageError::NotFound)?;
        if message_kind != "card" {
            return Err(MessageError::Conflict("Only card messages take actions."));
        }
        Ok(())
    }

    /// Applies one action to a card message (route 27). An action that changes nothing answers
    /// with the current message, writes nothing and emits nothing.
    pub async fn card_action(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
        action_id: String,
        value: Option<Value>,
    ) -> Result<Message, MessageError> {
        self.check_card_action_access(caller, conversation_id, message_id)
            .await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;

        // Lock order (docs/chat.md): the message row, the caller's roster row, the handler's own
        // rows, then the message update.
        let cut = caller_cut(&mut *tx, conversation_id, caller).await?;
        let row = sqlx::query(
            "SELECT kind, sender_org_id, sender_id, payload \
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
        let kind: String = row.try_get("kind")?;
        if kind != "card" {
            return Err(MessageError::Conflict("Only card messages take actions."));
        }
        let author_org_id: Uuid = row.try_get("sender_org_id")?;
        let author_id: Uuid = row.try_get("sender_id")?;
        let payload: Option<Value> = row.try_get("payload")?;
        let (card_type, state, view) = stored_card(payload)?;

        let roster_row: Option<i32> = sqlx::query_scalar(
            "SELECT 1 FROM conversation_members \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 \
               AND hidden_through_seq <= $4 \
             FOR SHARE",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        // A rejoin since `cut` was read can raise the cut and hide the message: treat it as unknown.
        .bind(cut)
        .fetch_optional(&mut *tx)
        .await?;
        if roster_row.is_none() {
            return Err(MessageError::NotFound);
        }

        if !view.actions.iter().any(|action| action.id == action_id) {
            return Err(MessageError::field(
                "/actionId",
                "invalid",
                "Must be an action of this card.",
            ));
        }
        let handler = self.cards.get(&card_type).ok_or(MessageError::Conflict(
            "No handler is registered for this card type.",
        ))?;
        // An action changes the card's content, which an archived (W2-10) or dissolved (W2-11) group
        // refuses: after the access checks and `/actionId`, before the handler reads or writes
        // anything.
        ensure_writable(&mut tx, conversation_id).await?;

        let host_org_id: Option<Uuid> =
            sqlx::query_scalar("SELECT org_id FROM conversations WHERE id = $1")
                .bind(conversation_id)
                .fetch_one(&mut *tx)
                .await?;
        let actor_role_in_host_org = match host_org_id {
            Some(host) => active_org_members_map(&mut *tx, host, &[caller.user_id])
                .await?
                .get(&caller.user_id)
                .copied(),
            None => None,
        };

        let ctx = CardActionContext {
            conversation_id,
            message_id,
            host_org_id,
            author_org_id,
            author_id,
            actor_org_id: caller.org_id,
            actor_id: caller.user_id,
            actor_role: caller.role,
            actor_role_in_host_org,
            actor_is_guest: caller.is_guest(),
        };
        let input = CardActionInput { action_id, value };
        // A refusal or an error here drops `tx`, which rolls back the handler's own writes too.
        let outcome = handler
            .act(&mut tx, &ctx, &state, &input)
            .await
            .map_err(map_card_error)?;

        match outcome {
            CardOutcome::Unchanged => {
                tx.rollback().await?;
                let mut conn = self.pool.acquire().await?;
                let cut = caller_cut(&mut *conn, conversation_id, caller).await?;
                let raw = fetch_message_by_id(&mut *conn, conversation_id, message_id, cut)
                    .await?
                    .ok_or(MessageError::NotFound)?;
                hydrate_one_message(&mut conn, raw, cut).await
            }
            CardOutcome::Changed(render) => {
                let payload = check_card_limits(&card_type, &render.state, &render.view)?;
                // The database measure (ck_messages_payload_size), before the update: a breach
                // drops `tx` and rolls the handler's own writes above back with it.
                check_payload_database_limit(&mut *tx, &payload).await?;
                sqlx::query(
                    "UPDATE messages \
                     SET payload = $3, body = $4, rev = rev + 1, updated_at = clock_timestamp() \
                     WHERE conversation_id = $1 AND id = $2",
                )
                .bind(conversation_id)
                .bind(message_id)
                .bind(payload)
                .bind(&render.view.title)
                .execute(&mut *tx)
                .await?;

                let cut = caller_cut(&mut *tx, conversation_id, caller).await?;

                let raw = fetch_message_by_id(&mut *tx, conversation_id, message_id, cut)
                    .await?
                    .ok_or(MessageError::NotFound)?;
                let message = hydrate_one_message(&mut tx, raw, cut).await?;
                insert_message_updated_event(&mut tx, host_org_id, conversation_id, &message, true)
                    .await?;
                tx.commit().await?;
                self.notify.notify_one();
                Ok(message)
            }
        }
    }

    /// The shared access rules of route 26 (steps 2 to 4). Returns the conversation's host org.
    async fn card_access(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<Option<Uuid>, MessageError> {
        self.require_member(caller, conversation_id).await?;
        let (kind, host_org_id) = self
            .load_conversation_meta(&self.pool, caller, conversation_id)
            .await?;
        if caller.is_guest() {
            return Err(MessageError::PermissionDenied);
        }
        if kind == ConversationKind::ExtDm {
            let mut conn = self.pool.acquire().await?;
            if !is_ext_dm_send_allowed(&mut conn, conversation_id, caller.org_id, caller.user_id)
                .await?
            {
                return Err(MessageError::PermissionDenied);
            }
        }
        Ok(host_org_id)
    }

    /// Route 26 steps 5 and 6: the key, the body shape and the card type are checked together,
    /// then the handler validates the input. Writes nothing and reads no rows.
    fn prepare_card(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        host_org_id: Option<Uuid>,
        post: CardPost,
        require_creatable: bool,
    ) -> Result<PreparedSend, MessageError> {
        let CardPost {
            card_type,
            input,
            idempotency_key,
            pre_errors,
        } = post;
        let mut errors = pre_errors;
        let client_msg_id = validate_idempotency_key(idempotency_key.as_deref(), &mut errors);

        let has_type_error = errors.iter().any(|e| e.field == "/cardType");
        let handler = if has_type_error {
            None
        } else {
            match self.cards.get(&card_type) {
                Some(handler) if !require_creatable || handler.is_client_creatable() => {
                    Some(handler)
                }
                _ => {
                    errors.push(FieldError {
                        field: "/cardType".to_owned(),
                        code: "invalid".to_owned(),
                        message: "Must be a card type that clients can create.".to_owned(),
                    });
                    None
                }
            }
        };
        if !errors.is_empty() {
            return Err(MessageError::Invalid(errors));
        }
        let handler = handler.ok_or_else(|| {
            MessageError::Internal("card handler missing after validation".to_owned())
        })?;

        let ctx = CardCreateContext {
            conversation_id,
            host_org_id,
            author_org_id: caller.org_id,
            author_id: caller.user_id,
            author_role: caller.role,
        };
        let created = handler.create(&ctx, &input).map_err(map_card_error)?;
        let payload = check_card_limits(&card_type, &created.state, &created.view)?;
        let request_hash = compute_card_request_hash(&card_type, &created.normalized_input)?;
        Ok(PreparedSend::for_card(
            client_msg_id,
            request_hash,
            payload,
            created.view,
        ))
    }
}

/// Builds the stored payload and checks the view and payload limits. A breach is `Internal` and
/// nothing is written.
pub(crate) fn check_card_limits(
    card_type: &str,
    state: &Value,
    view: &CardView,
) -> Result<Value, MessageError> {
    check_view_limits(view)
        .map_err(|cause| MessageError::Internal(format!("card view breaks its limits: {cause}")))?;
    let payload = serde_json::to_value(StoredCard {
        v: CARD_PAYLOAD_VERSION,
        card_type,
        state,
        view,
    })
    .map_err(|err| MessageError::Internal(format!("serialize card payload: {err}")))?;
    check_payload_size(&payload)
        .map_err(|cause| MessageError::Internal(format!("card payload too large: {cause}")))?;
    Ok(payload)
}

/// Reads `cardType`, `state` and `view` from a stored card payload.
pub(crate) fn stored_card(
    payload: Option<Value>,
) -> Result<(String, Value, CardView), MessageError> {
    let payload =
        payload.ok_or_else(|| MessageError::Internal("card message has no payload".to_owned()))?;
    let card_type = payload
        .get("cardType")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| MessageError::Internal("card payload has no cardType".to_owned()))?;
    let state = payload.get("state").cloned().unwrap_or(Value::Null);
    let view = payload
        .get("view")
        .cloned()
        .ok_or_else(|| MessageError::Internal("card payload has no view".to_owned()))?;
    let view = serde_json::from_value::<CardView>(view)
        .map_err(|err| MessageError::Internal(format!("card payload view: {err}")))?;
    Ok((card_type, state, view))
}

fn map_card_error(err: CardError) -> MessageError {
    match err {
        CardError::Invalid(errors) => MessageError::Invalid(errors),
        CardError::Forbidden => MessageError::PermissionDenied,
        CardError::Conflict(message) => MessageError::Conflict(message),
        CardError::Internal(cause) => MessageError::Internal(cause),
    }
}
