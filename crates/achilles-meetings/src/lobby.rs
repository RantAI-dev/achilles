//! Lobby and meeting settings transitions (lock, lobby toggle, chat toggle, admit, deny).

use achilles_audit::{AuditEvent, Outcome};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

use crate::admission::{AdmissionWrite, write_admission};
use crate::caller::Caller;
use crate::error::MeetingError;
use crate::queries::fetch_meeting_detail;
use crate::service::MeetingService;
use crate::types::{AdmissionState, MeetingDetail, MeetingStatus, UpdateMeetingSettingsInput};

impl MeetingService {
    /// Updates `is_locked`, `is_lobby_enabled`, and/or `is_chat_enabled` on a meeting (host only).
    pub async fn update_settings(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        input: UpdateMeetingSettingsInput,
    ) -> Result<MeetingDetail, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        self.require_participant(caller, meeting_id).await?;
        self.require_host(caller, meeting_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let m_row = sqlx::query(
            "SELECT kind, status, is_locked, is_lobby_enabled, is_chat_enabled \
             FROM meetings \
             WHERE id = $1 AND (org_id = $2 OR (org_id IS NULL AND kind = 'call')) \
             FOR UPDATE",
        )
        .bind(meeting_id)
        .bind(caller.org_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(m_row) = m_row else {
            return Err(MeetingError::NotFound);
        };
        let kind: String = m_row.try_get("kind")?;
        if kind == crate::types::MeetingKind::Call.as_str() {
            return Err(MeetingError::call_meeting_conflict());
        }
        let status: String = m_row.try_get("status")?;
        if status == MeetingStatus::Ended.as_str() {
            return Err(MeetingError::MeetingEnded);
        }

        let cur_locked: bool = m_row.try_get("is_locked")?;
        let cur_lobby: bool = m_row.try_get("is_lobby_enabled")?;
        let cur_chat: bool = m_row.try_get("is_chat_enabled")?;
        let next_locked = input.is_locked.unwrap_or(cur_locked);
        let next_lobby = input.is_lobby_enabled.unwrap_or(cur_lobby);
        let next_chat = input.is_chat_enabled.unwrap_or(cur_chat);

        let mut admission_changed = false;
        if !cur_lobby && next_lobby {
            let flipped = write_admission(&mut tx, meeting_id, AdmissionWrite::LobbyOn).await?;
            admission_changed = flipped > 0;
        } else if cur_lobby && !next_lobby {
            let flipped = write_admission(&mut tx, meeting_id, AdmissionWrite::LobbyOff).await?;
            admission_changed = flipped > 0;
        }

        if next_locked != cur_locked || next_lobby != cur_lobby || next_chat != cur_chat {
            sqlx::query(
                "UPDATE meetings \
                 SET is_locked = $2, is_lobby_enabled = $3, is_chat_enabled = $4, updated_at = now() \
                 WHERE id = $1",
            )
            .bind(meeting_id)
            .bind(next_locked)
            .bind(next_lobby)
            .bind(next_chat)
            .execute(&mut *tx)
            .await?;
        }

        if next_chat != cur_chat {
            achilles_audit::record(
                &mut tx,
                &AuditEvent {
                    org_id: Some(caller.org_id),
                    actor: caller.actor()?,
                    request_id: caller.request_id.clone(),
                    action: "meeting.chat_setting_changed".to_owned(),
                    object_type: Some("meeting".to_owned()),
                    object_id: Some(meeting_id),
                    outcome: Outcome::Succeeded,
                    metadata: json!({ "isChatEnabled": next_chat }),
                },
            )
            .await?;
            crate::status_events::emit_settings_changed(&mut tx, meeting_id, next_chat).await?;
        }

        if admission_changed {
            crate::status_events::emit_roster_changed_to_all(&mut tx, meeting_id).await?;
        }

        let mut fetched = fetch_meeting_detail(&mut tx, meeting_id, caller.org_id, caller.user_id)
            .await?
            .ok_or(MeetingError::NotFound)?;
        tx.commit().await?;
        self.wake_outbox();
        self.enrich_meeting_detail(
            caller.org_id,
            &mut fetched.detail,
            fetched.is_cancelled,
            fetched.now_ms,
        )
        .await;
        Ok(fetched.detail)
    }

    /// Admits a participant (`pending | waiting | rejected -> admitted`), host only.
    pub async fn admit_participant(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<MeetingDetail, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        self.require_participant(caller, meeting_id).await?;
        self.require_host(caller, meeting_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let m_row = sqlx::query(
            "SELECT kind, status FROM meetings WHERE id = $1 AND (org_id = $2 OR (org_id IS NULL AND kind = 'call')) FOR UPDATE",
        )
        .bind(meeting_id)
        .bind(caller.org_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(m_row) = m_row else {
            return Err(MeetingError::NotFound);
        };
        let kind: String = m_row.try_get("kind")?;
        if kind == crate::types::MeetingKind::Call.as_str() {
            return Err(MeetingError::call_meeting_conflict());
        }
        let status: String = m_row.try_get("status")?;
        if status == MeetingStatus::Ended.as_str() {
            return Err(MeetingError::MeetingEnded);
        }

        let p_row = sqlx::query(
            "SELECT id, role, admission_state \
             FROM meeting_participants \
             WHERE meeting_id = $1 AND user_id = $2 \
             FOR UPDATE",
        )
        .bind(meeting_id)
        .bind(target_user_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(p_row) = p_row else {
            return Err(MeetingError::NotFound);
        };
        let participant_id: Uuid = p_row.try_get("id")?;
        let role: String = p_row.try_get("role")?;
        let admission_state: String = p_row.try_get("admission_state")?;

        if role == "host" {
            return Err(MeetingError::Conflict("Cannot admit the meeting host."));
        }

        if admission_state != AdmissionState::Admitted.as_str() {
            write_admission(
                &mut tx,
                meeting_id,
                AdmissionWrite::Row {
                    participant_id,
                    state: AdmissionState::Admitted,
                    disconnect: false,
                },
            )
            .await?;
            crate::status_events::emit_roster_changed_to_all(&mut tx, meeting_id).await?;
        }

        let mut fetched = fetch_meeting_detail(&mut tx, meeting_id, caller.org_id, caller.user_id)
            .await?
            .ok_or(MeetingError::NotFound)?;
        tx.commit().await?;
        self.wake_outbox();
        self.enrich_meeting_detail(
            caller.org_id,
            &mut fetched.detail,
            fetched.is_cancelled,
            fetched.now_ms,
        )
        .await;
        Ok(fetched.detail)
    }

    /// Denies a waiting/pending participant (`pending | waiting -> rejected`), host only.
    pub async fn deny_participant(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<MeetingDetail, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        self.require_participant(caller, meeting_id).await?;
        self.require_host(caller, meeting_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let m_row = sqlx::query(
            "SELECT kind, status FROM meetings WHERE id = $1 AND (org_id = $2 OR (org_id IS NULL AND kind = 'call')) FOR UPDATE",
        )
        .bind(meeting_id)
        .bind(caller.org_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(m_row) = m_row else {
            return Err(MeetingError::NotFound);
        };
        let kind: String = m_row.try_get("kind")?;
        if kind == crate::types::MeetingKind::Call.as_str() {
            return Err(MeetingError::call_meeting_conflict());
        }
        let status: String = m_row.try_get("status")?;
        if status == MeetingStatus::Ended.as_str() {
            return Err(MeetingError::MeetingEnded);
        }

        let p_row = sqlx::query(
            "SELECT id, role, admission_state \
             FROM meeting_participants \
             WHERE meeting_id = $1 AND user_id = $2 \
             FOR UPDATE",
        )
        .bind(meeting_id)
        .bind(target_user_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(p_row) = p_row else {
            return Err(MeetingError::NotFound);
        };
        let participant_id: Uuid = p_row.try_get("id")?;
        let role: String = p_row.try_get("role")?;
        let admission_state: String = p_row.try_get("admission_state")?;

        if role == "host" {
            return Err(MeetingError::Conflict("Cannot deny the meeting host."));
        }
        if admission_state == AdmissionState::Admitted.as_str() {
            return Err(MeetingError::Conflict(
                "Cannot deny an admitted participant; use kick instead.",
            ));
        }

        if admission_state != AdmissionState::Rejected.as_str() {
            write_admission(
                &mut tx,
                meeting_id,
                AdmissionWrite::Row {
                    participant_id,
                    state: AdmissionState::Rejected,
                    disconnect: false,
                },
            )
            .await?;
            crate::status_events::emit_roster_changed_to_all(&mut tx, meeting_id).await?;
        }

        let mut fetched = fetch_meeting_detail(&mut tx, meeting_id, caller.org_id, caller.user_id)
            .await?
            .ok_or(MeetingError::NotFound)?;
        tx.commit().await?;
        self.wake_outbox();
        self.enrich_meeting_detail(
            caller.org_id,
            &mut fetched.detail,
            fetched.is_cancelled,
            fetched.now_ms,
        )
        .await;
        Ok(fetched.detail)
    }
}
