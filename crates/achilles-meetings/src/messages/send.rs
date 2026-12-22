//! Sending chat messages inside a live meeting (`POST /v1/meetings/{id}/messages`).

use achilles_message::{compute_request_hash, validate_idempotency_key, validate_message_body};
use sqlx::Row;
use uuid::Uuid;

use super::outbox::insert_message_created_event;
use super::types::{MeetingMessage, SendMeetingMessageInput, parse_message_row};
use crate::caller::Caller;
use crate::error::MeetingError;
use crate::service::MeetingService;
use crate::session_repair::repair_one_meeting;
use crate::types::{AdmissionState, MeetingKind, MeetingStatus, ParticipantRole};

impl MeetingService {
    /// Checks that the caller holds `participant` on a non-call meeting in their org and has an
    /// active membership, returning `started_at::text` when the meeting is live (`None` otherwise).
    /// Called before body parsing in HTTP and before validation in `send`.
    pub async fn check_message_access(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
    ) -> Result<Option<String>, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        self.require_participant(caller, meeting_id).await?;

        let row = sqlx::query(
            "SELECT m.kind, \
                    CASE WHEN m.status = 'live' THEN m.started_at::text END AS started_at \
             FROM meetings m \
             JOIN meeting_participants mp \
               ON mp.meeting_id = m.id \
              AND mp.participant_org_id = $2 \
              AND mp.user_id = $3 \
             JOIN org_members om \
               ON om.org_id = mp.participant_org_id \
              AND om.user_id = mp.user_id \
             JOIN users u ON u.id = om.user_id \
             WHERE m.id = $1 \
               AND (m.org_id = $2 OR (m.org_id IS NULL AND m.kind = 'call')) \
               AND om.deactivated_at IS NULL \
               AND u.status = 'active'",
        )
        .bind(meeting_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(MeetingError::NotFound)?;

        let kind: String = row.try_get("kind")?;
        if kind == MeetingKind::Call.as_str() {
            return Err(MeetingError::call_meeting_conflict());
        }
        let started_at: Option<String> = row.try_get("started_at")?;
        Ok(started_at)
    }

    /// Sends a chat message inside `meeting_id` with `Idempotency-Key` replay/conflict handling
    /// and contiguous `seq` across sessions.
    pub async fn send_meeting_message(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        input: SendMeetingMessageInput,
    ) -> Result<MeetingMessage, MeetingError> {
        let expected_started_at = self.check_message_access(caller, meeting_id).await?;

        let mut errors = Vec::new();
        let stored_body = validate_message_body(&input.body, false, &mut errors);
        let client_msg_id = validate_idempotency_key(input.idempotency_key.as_deref(), &mut errors);
        if !errors.is_empty() {
            return Err(MeetingError::Invalid(errors));
        }

        let request_hash = compute_request_hash(&stored_body, &[], None, &[], &[], false, None)?;

        let outcome = self
            .send_in_tx(
                caller,
                meeting_id,
                expected_started_at.as_deref(),
                &stored_body,
                &client_msg_id,
                &request_hash,
            )
            .await?;

        if outcome.wrote {
            self.wake_outbox();
        }
        Ok(outcome.message)
    }

    async fn send_in_tx(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        expected_started_at: Option<&str>,
        stored_body: &str,
        client_msg_id: &str,
        request_hash: &[u8; 32],
    ) -> Result<SendResult, MeetingError> {
        // An uncounted live session started by an older server version is repaired once outside
        // this transaction before retrying.
        for attempt in 0..2 {
            let mut tx = achilles_db::begin_request(&self.pool).await?;

            // 1. Sender's org_members row FOR SHARE first (matches deactivation lock order).
            let active_member: Option<String> = sqlx::query_scalar(
                "SELECT om.role \
                 FROM org_members om \
                 JOIN users u ON u.id = om.user_id \
                 WHERE om.org_id = $1 \
                   AND om.user_id = $2 \
                   AND om.deactivated_at IS NULL \
                   AND u.status = 'active' \
                 FOR SHARE OF om",
            )
            .bind(caller.org_id)
            .bind(caller.user_id)
            .fetch_optional(&mut *tx)
            .await?;
            if active_member.is_none() {
                return Err(MeetingError::NotFound);
            }

            // 2. Meeting row FOR SHARE (holds back start, close, kick, deny, lobby, switch).
            let m_row = sqlx::query(
                "SELECT kind, status, is_chat_enabled, session_number, \
                        started_at::text AS started_at, \
                        (status = 'live' AND session_opened_at IS DISTINCT FROM started_at) AS needs_repair \
                 FROM meetings \
                 WHERE id = $1 \
                   AND (org_id = $2 OR (org_id IS NULL AND kind = 'call')) \
                 FOR SHARE",
            )
            .bind(meeting_id)
            .bind(caller.org_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(MeetingError::NotFound)?;

            let kind_str: String = m_row.try_get("kind")?;
            if kind_str == MeetingKind::Call.as_str() {
                return Err(MeetingError::call_meeting_conflict());
            }
            let needs_repair: bool = m_row.try_get("needs_repair")?;
            if needs_repair {
                if attempt == 0 {
                    drop(tx);
                    repair_one_meeting(&self.pool, meeting_id).await?;
                    continue;
                }
                return Err(MeetingError::Internal {
                    cause: "meeting session repair did not settle".to_owned(),
                    retry: achilles_core::error::RetryClass::Refused,
                });
            }

            let status_str: String = m_row.try_get("status")?;
            let status =
                MeetingStatus::parse(&status_str).ok_or_else(|| MeetingError::Internal {
                    cause: format!("unknown status: {status_str}"),
                    retry: achilles_core::error::RetryClass::Refused,
                })?;
            let is_chat_enabled: bool = m_row.try_get("is_chat_enabled")?;
            let session_number: i32 = m_row.try_get("session_number")?;
            let started_at: Option<String> = m_row.try_get("started_at")?;

            // 3. Participant row without a lock (meeting FOR SHARE freezes admission_state).
            let p_row = sqlx::query(
                "SELECT role, admission_state \
                 FROM meeting_participants \
                 WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3",
            )
            .bind(meeting_id)
            .bind(caller.org_id)
            .bind(caller.user_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(MeetingError::NotFound)?;

            let role_str: String = p_row.try_get("role")?;
            let role = ParticipantRole::parse(&role_str).ok_or_else(|| MeetingError::Internal {
                cause: format!("unknown participant role: {role_str}"),
                retry: achilles_core::error::RetryClass::Refused,
            })?;
            let adm_str: String = p_row.try_get("admission_state")?;
            let admission_state =
                AdmissionState::parse(&adm_str).ok_or_else(|| MeetingError::Internal {
                    cause: format!("unknown admission state: {adm_str}"),
                    retry: achilles_core::error::RetryClass::Refused,
                })?;

            // Contract step 5: rejected is refused before replay lookup.
            if admission_state == AdmissionState::Rejected {
                return Err(MeetingError::MeetingRejected);
            }

            // 4. Counter row: insert with 0 on first send, no-op update to lock it either way.
            let last_seq: i64 = sqlx::query_scalar(
                "INSERT INTO meeting_message_counters (meeting_id, last_seq) \
                 VALUES ($1, 0) \
                 ON CONFLICT (meeting_id) \
                 DO UPDATE SET last_seq = meeting_message_counters.last_seq \
                 RETURNING last_seq",
            )
            .bind(meeting_id)
            .fetch_one(&mut *tx)
            .await?;

            // 5. Stored message for (meeting_id, sender_id, client_msg_id) after counter lock.
            let existing = sqlx::query(
                "SELECT id, meeting_id, session_number, seq, sender_id, request_hash, body, \
                        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                 FROM meeting_messages \
                 WHERE meeting_id = $1 AND sender_id = $2 AND client_msg_id = $3",
            )
            .bind(meeting_id)
            .bind(caller.user_id)
            .bind(client_msg_id)
            .fetch_optional(&mut *tx)
            .await?;

            if let Some(row) = existing {
                let existing_hash: Vec<u8> = row.try_get("request_hash")?;
                if existing_hash.as_slice() != request_hash.as_slice() {
                    return Err(MeetingError::Conflict(
                        "Idempotency-Key was already used for a different message.",
                    ));
                }
                let message = parse_message_row(&row)?;
                tx.rollback().await?;
                return Ok(SendResult {
                    message,
                    wrote: false,
                });
            }

            // 6. Live, admission, and switch checks in the contract's order.
            match status {
                MeetingStatus::Ended => return Err(MeetingError::MeetingEnded),
                MeetingStatus::Idle => return Err(MeetingError::MeetingNotLive),
                MeetingStatus::Live => {
                    // Refuse if the meeting was idle at request start or reopened into a later session.
                    if expected_started_at.is_none() || started_at.as_deref() != expected_started_at
                    {
                        return Err(MeetingError::MeetingNotLive);
                    }
                }
            }
            if role != ParticipantRole::Host && admission_state != AdmissionState::Admitted {
                return Err(MeetingError::MeetingNotAdmitted);
            }
            if role != ParticipantRole::Host && !is_chat_enabled {
                return Err(MeetingError::MeetingChatDisabled);
            }

            // 7. Mint id and seq under the counter lock, insert message, bump counter, emit outbox.
            let seq = last_seq + 1;
            let message_id = Uuid::now_v7();
            let created_at: String = sqlx::query_scalar(
                "INSERT INTO meeting_messages \
                     (id, org_id, meeting_id, session_number, seq, sender_id, \
                      client_msg_id, request_hash, body, created_at, updated_at) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp(), clock_timestamp()) \
                 RETURNING to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
            )
            .bind(message_id)
            .bind(caller.org_id)
            .bind(meeting_id)
            .bind(session_number)
            .bind(seq)
            .bind(caller.user_id)
            .bind(client_msg_id)
            .bind(request_hash.as_slice())
            .bind(stored_body)
            .fetch_one(&mut *tx)
            .await?;

            sqlx::query(
                "UPDATE meeting_message_counters \
                 SET last_seq = $2, updated_at = clock_timestamp() \
                 WHERE meeting_id = $1",
            )
            .bind(meeting_id)
            .bind(seq)
            .execute(&mut *tx)
            .await?;

            let message = MeetingMessage {
                id: message_id,
                meeting_id,
                session_number,
                seq,
                sender_id: caller.user_id,
                body: stored_body.to_owned(),
                created_at,
            };
            insert_message_created_event(&mut tx, caller.org_id, &message)
                .await
                .map_err(|err| MeetingError::Internal {
                    cause: err.to_string(),
                    retry: match &err {
                        achilles_db::outbox::OutboxError::Db(db) => achilles_db::retry_class(db),
                        _ => achilles_core::error::RetryClass::Refused,
                    },
                })?;

            // 8. Commit, then caller wakes the outbox dispatcher.
            tx.commit().await?;
            return Ok(SendResult {
                message,
                wrote: true,
            });
        }

        Err(MeetingError::Internal {
            cause: "meeting send exhausted session repair retry".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        })
    }
}

struct SendResult {
    message: MeetingMessage,
    wrote: bool,
}
