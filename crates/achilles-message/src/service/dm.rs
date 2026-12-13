//! Same-org DM and cross-org external DM creation/retrieval.

use achilles_auth::OrgRole;
use achilles_perm::{OrgId, PgTupleWriter, Tuple, TupleSubject};
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use super::{MessageService, conversation_object_ref, conversation_object_type, member_relation};
use crate::caller::{Caller, subject_for};
use crate::error::MessageError;
use crate::outbox::{NewOutboxEvent, conversation_created_payload, insert_outbox_event};
use crate::queries::{
    fetch_conversation, find_accepted_ext_contact_orgs, find_active_org_member, shares_conversation,
};
use crate::types::ConversationOutcome;
use crate::validation::{ext_dm_key, org_dm_key, parse_dm_target};

/// DM target validated, its role resolved, and the `dm_key` computed against committed data,
/// ready for [`MessageService::create_dm_with_id_in_tx`]; the seed prepares it before its
/// transaction opens (decision 29).
pub struct PreparedDm {
    target_user_id: Uuid,
    target_role: OrgRole,
    dm_key: String,
}

/// ext_dm target validated against the accepted-contact pair on committed data, ready for
/// [`MessageService::create_ext_dm_with_id_in_tx`]; the seed prepares it before its transaction
/// opens (decision 29).
pub struct PreparedExtDm {
    target_org_id: Uuid,
    target_user_id: Uuid,
    dm_key: String,
}

impl MessageService {
    /// Creates or retrieves an existing same-org 1:1 DM.
    pub async fn create_or_get_dm(
        &self,
        caller: &Caller,
        raw_user_id: Option<&str>,
    ) -> Result<ConversationOutcome, MessageError> {
        let target_user_id = parse_dm_target(raw_user_id, caller.user_id)?;
        self.create_dm_with_id(caller, Uuid::now_v7(), target_user_id)
            .await
    }

    /// Creates or retrieves a same-org 1:1 DM with a caller-supplied conversation id (for
    /// `seed-dev`).
    pub async fn create_dm_with_id(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<ConversationOutcome, MessageError> {
        let (target_role, dm_key) = self
            .prepare_dm(caller, conversation_id, target_user_id)
            .await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let (outcome, _) = create_dm_core(
            &mut tx,
            caller,
            conversation_id,
            &dm_key,
            target_user_id,
            target_role,
        )
        .await?;
        tx.commit().await?;
        if matches!(outcome, ConversationOutcome::Created(_)) {
            self.notify.notify_one();
        }
        let outcome = match outcome {
            ConversationOutcome::Created(conv) => ConversationOutcome::Created(conv),
            ConversationOutcome::Existing(conv) => ConversationOutcome::Existing(
                self.attach_active_call_after_write(caller, conv).await,
            ),
        };
        Ok(outcome)
    }

    /// Validates a seed-created DM's target, guest sharing rule, and `dm_key` against committed
    /// data. Runs with no transaction open (decision 29): the write transaction that consumes
    /// the result never waits on a second pool connection.
    pub async fn prepare_dm_with_id(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<PreparedDm, MessageError> {
        let (target_role, dm_key) = self
            .prepare_dm(caller, conversation_id, target_user_id)
            .await?;
        Ok(PreparedDm {
            target_user_id,
            target_role,
            dm_key,
        })
    }

    /// Seed-only DM write set inside the caller's transaction, from data prepared by
    /// [`Self::prepare_dm_with_id`]: the same SQL, tuples, and outbox insert; no commit, no
    /// `Notify`, and no pool read. Returns the outcome and the outbox row id (`None` when an
    /// existing conversation was returned).
    pub async fn create_dm_with_id_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        caller: &Caller,
        conversation_id: Uuid,
        prepared: PreparedDm,
    ) -> Result<(ConversationOutcome, Option<Uuid>), MessageError> {
        let PreparedDm {
            target_user_id,
            target_role,
            dm_key,
        } = prepared;
        create_dm_core(
            tx,
            caller,
            conversation_id,
            &dm_key,
            target_user_id,
            target_role,
        )
        .await
    }

    /// Validates DM input: ids, target membership, guest sharing rule, and the `dm_key`.
    async fn prepare_dm(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<(OrgRole, String), MessageError> {
        if conversation_id.is_nil() {
            return Err(MessageError::field(
                "id",
                "invalid",
                "Conversation id must not be nil.",
            ));
        }
        if target_user_id == caller.user_id {
            return Err(MessageError::field(
                "/userId",
                "invalid",
                "Cannot start a direct message with yourself.",
            ));
        }
        if target_user_id.is_nil() {
            return Err(MessageError::NotFound);
        }

        let target_role = find_active_org_member(&self.pool, caller.org_id, target_user_id)
            .await?
            .ok_or(MessageError::NotFound)?;

        if caller.is_guest() {
            if target_role == OrgRole::Guest {
                return Err(MessageError::NotFound);
            }
            let conv_type = conversation_object_type()?;
            let member_rel = member_relation()?;
            let guest_conv_ids = self
                .perm
                .list_objects(caller.org()?, &caller.subject()?, &member_rel, &conv_type)
                .await?;
            if !shares_conversation(&self.pool, &guest_conv_ids, caller.org_id, target_user_id)
                .await?
            {
                return Err(MessageError::NotFound);
            }
        }

        let dm_key = org_dm_key(caller.org_id, caller.user_id, target_user_id);
        Ok((target_role, dm_key))
    }

    /// Creates or retrieves an existing external DM between accepted external contacts.
    pub async fn create_or_get_ext_dm(
        &self,
        caller: &Caller,
        raw_user_id: Option<&str>,
    ) -> Result<ConversationOutcome, MessageError> {
        if caller.is_guest() {
            return Err(MessageError::PermissionDenied);
        }
        let target_user_id = parse_dm_target(raw_user_id, caller.user_id)?;
        self.create_ext_dm_with_id(caller, Uuid::now_v7(), target_user_id)
            .await
    }

    /// Creates or retrieves an external DM with a caller-supplied conversation id (for `seed-dev`).
    pub async fn create_ext_dm_with_id(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<ConversationOutcome, MessageError> {
        let target_org_id = self
            .prepare_ext_dm(caller, conversation_id, target_user_id)
            .await?;
        let dm_key = ext_dm_key(caller.org_id, caller.user_id, target_org_id, target_user_id);
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let (outcome, _) = create_ext_dm_core(
            &mut tx,
            caller,
            conversation_id,
            &dm_key,
            target_org_id,
            target_user_id,
        )
        .await?;
        tx.commit().await?;
        if matches!(outcome, ConversationOutcome::Created(_)) {
            self.notify.notify_one();
        }
        let outcome = match outcome {
            ConversationOutcome::Created(conv) => ConversationOutcome::Created(conv),
            ConversationOutcome::Existing(conv) => ConversationOutcome::Existing(
                self.attach_active_call_after_write(caller, conv).await,
            ),
        };
        Ok(outcome)
    }

    /// Validates a seed-created ext_dm's accepted-contact pair against committed data. Runs with
    /// no transaction open (decision 29): the write transaction that consumes the result never
    /// waits on a second pool connection.
    pub async fn prepare_ext_dm_with_id(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<PreparedExtDm, MessageError> {
        let target_org_id = self
            .prepare_ext_dm(caller, conversation_id, target_user_id)
            .await?;
        let dm_key = ext_dm_key(caller.org_id, caller.user_id, target_org_id, target_user_id);
        Ok(PreparedExtDm {
            target_org_id,
            target_user_id,
            dm_key,
        })
    }

    /// Seed-only ext_dm write set inside the caller's transaction, from data prepared by
    /// [`Self::prepare_ext_dm_with_id`]: the same SQL, tuples, and outbox insert; no commit, no
    /// `Notify`, and no pool read. Returns the outcome and the outbox row id (`None` when an
    /// existing conversation was returned).
    pub async fn create_ext_dm_with_id_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        caller: &Caller,
        conversation_id: Uuid,
        prepared: PreparedExtDm,
    ) -> Result<(ConversationOutcome, Option<Uuid>), MessageError> {
        let PreparedExtDm {
            target_org_id,
            target_user_id,
            dm_key,
        } = prepared;
        create_ext_dm_core(
            tx,
            caller,
            conversation_id,
            &dm_key,
            target_org_id,
            target_user_id,
        )
        .await
    }

    /// Validates ext_dm input: guest refusal, ids, and the accepted-contact pair.
    async fn prepare_ext_dm(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<Uuid, MessageError> {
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
        if target_user_id == caller.user_id {
            return Err(MessageError::field(
                "/userId",
                "invalid",
                "Cannot start a direct message with yourself.",
            ));
        }
        if target_user_id.is_nil() {
            return Err(MessageError::NotFound);
        }
        find_accepted_ext_contact_orgs(
            &self.pool,
            caller.org_id,
            caller.user_id,
            target_user_id,
            None,
        )
        .await?
        .into_iter()
        .next()
        .ok_or(MessageError::NotFound)
    }
}

/// The `dm` write set on `tx` — a transaction the caller owns and commits. The `ON CONFLICT`
/// insert decides between `Created` (conversation, counter, members, tuples, outbox row) and
/// `Existing` (read only). Returns the outcome and the outbox row id.
async fn create_dm_core(
    tx: &mut Transaction<'_, Postgres>,
    caller: &Caller,
    conversation_id: Uuid,
    dm_key: &str,
    target_user_id: Uuid,
    target_role: OrgRole,
) -> Result<(ConversationOutcome, Option<Uuid>), MessageError> {
    let caller_role = find_active_org_member(&mut **tx, caller.org_id, caller.user_id)
        .await?
        .ok_or(MessageError::NotFound)?;

    let inserted_id = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO conversations \
         (id, org_id, kind, name, description, dm_key, created_by) \
         VALUES ($1, $2, 'dm', NULL, '', $3, $4) \
         ON CONFLICT (dm_key) DO NOTHING \
         RETURNING id",
    )
    .bind(conversation_id)
    .bind(caller.org_id)
    .bind(dm_key)
    .bind(caller.user_id)
    .fetch_optional(&mut **tx)
    .await?;

    if let Some(id) = inserted_id {
        sqlx::query("INSERT INTO chat_channel_counters (conversation_id, last_seq) VALUES ($1, 0)")
            .bind(id)
            .execute(&mut **tx)
            .await?;

        let mut pair = [(caller.user_id, caller_role), (target_user_id, target_role)];
        pair.sort_unstable_by_key(|(uid, _)| *uid);

        let conv_ref = conversation_object_ref(id)?;
        let member_rel = member_relation()?;
        let mut tuples = Vec::with_capacity(2);
        for (uid, role) in pair {
            sqlx::query(
                "INSERT INTO conversation_members \
                 (id, conversation_id, org_id, user_id, last_read_seq) \
                 VALUES ($1, $2, $3, $4, 0)",
            )
            .bind(Uuid::now_v7())
            .bind(id)
            .bind(caller.org_id)
            .bind(uid)
            .execute(&mut **tx)
            .await?;

            tuples.push(Tuple {
                object: conv_ref.clone(),
                relation: member_rel.clone(),
                subject: TupleSubject::Subject(subject_for(uid, role)?),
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
                conversation_id: id,
                target: None,
                payload: conversation_created_payload(id),
                timestamp_from_send_lock: false,
            },
        )
        .await?;

        let conv = fetch_conversation(&mut **tx, id, caller.org_id, caller.user_id)
            .await?
            .ok_or_else(|| {
                MessageError::Internal("created dm not visible to creator".to_owned())
            })?;

        Ok((ConversationOutcome::Created(conv), Some(outbox_id)))
    } else {
        let existing_id =
            sqlx::query_scalar::<_, Uuid>("SELECT id FROM conversations WHERE dm_key = $1")
                .bind(dm_key)
                .fetch_one(&mut **tx)
                .await?;
        let conv = fetch_conversation(&mut **tx, existing_id, caller.org_id, caller.user_id)
            .await?
            .ok_or(MessageError::NotFound)?;
        Ok((ConversationOutcome::Existing(conv), None))
    }
}

/// The `ext_dm` write set on `tx` — a transaction the caller owns and commits. The `ON CONFLICT`
/// insert decides between `Created` (conversation, counter, members, tuples in each member's
/// own org, outbox row) and `Existing` (read only). Returns the outcome and the outbox row id.
async fn create_ext_dm_core(
    tx: &mut Transaction<'_, Postgres>,
    caller: &Caller,
    conversation_id: Uuid,
    dm_key: &str,
    target_org_id: Uuid,
    target_user_id: Uuid,
) -> Result<(ConversationOutcome, Option<Uuid>), MessageError> {
    let inserted_id = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO conversations \
         (id, org_id, kind, name, description, dm_key, created_by) \
         VALUES ($1, NULL, 'ext_dm', NULL, '', $2, $3) \
         ON CONFLICT (dm_key) DO NOTHING \
         RETURNING id",
    )
    .bind(conversation_id)
    .bind(dm_key)
    .bind(caller.user_id)
    .fetch_optional(&mut **tx)
    .await?;

    if let Some(id) = inserted_id {
        sqlx::query("INSERT INTO chat_channel_counters (conversation_id, last_seq) VALUES ($1, 0)")
            .bind(id)
            .execute(&mut **tx)
            .await?;

        let mut pair = [
            (caller.org_id, caller.user_id),
            (target_org_id, target_user_id),
        ];
        pair.sort_unstable();

        let conv_ref = conversation_object_ref(id)?;
        let member_rel = member_relation()?;
        let audit_ctx = caller.audit_context()?;

        for (org_id, uid) in pair {
            sqlx::query(
                "INSERT INTO conversation_members \
                 (id, conversation_id, org_id, user_id, last_read_seq) \
                 VALUES ($1, $2, $3, $4, 0)",
            )
            .bind(Uuid::now_v7())
            .bind(id)
            .bind(org_id)
            .bind(uid)
            .execute(&mut **tx)
            .await?;

            let tuple = Tuple {
                object: conv_ref.clone(),
                relation: member_rel.clone(),
                subject: TupleSubject::Subject(subject_for(uid, OrgRole::Member)?),
            };
            PgTupleWriter::write(&mut *tx, OrgId::new(org_id)?, &audit_ctx, &[tuple]).await?;
        }

        let outbox_id = Uuid::now_v7();
        insert_outbox_event(
            tx,
            NewOutboxEvent {
                id: outbox_id,
                org_id: None,
                event_type: "conversation.created",
                conversation_id: id,
                target: None,
                payload: conversation_created_payload(id),
                timestamp_from_send_lock: false,
            },
        )
        .await?;

        let conv = fetch_conversation(&mut **tx, id, caller.org_id, caller.user_id)
            .await?
            .ok_or_else(|| {
                MessageError::Internal("created ext_dm not visible to creator".to_owned())
            })?;

        Ok((ConversationOutcome::Created(conv), Some(outbox_id)))
    } else {
        let existing_id =
            sqlx::query_scalar::<_, Uuid>("SELECT id FROM conversations WHERE dm_key = $1")
                .bind(dm_key)
                .fetch_one(&mut **tx)
                .await?;
        let conv = fetch_conversation(&mut **tx, existing_id, caller.org_id, caller.user_id)
            .await?
            .ok_or(MessageError::NotFound)?;
        Ok((ConversationOutcome::Existing(conv), None))
    }
}
