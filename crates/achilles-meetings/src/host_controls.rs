//! Host controls for kicking, ending, muting one participant, and muting all.

use std::time::Duration;

use sqlx::Row;
use uuid::Uuid;

use crate::admission::{AdmissionWrite, write_admission};
use crate::caller::Caller;
use crate::error::MeetingError;
use crate::media::MediaError;
use crate::presence::{ReapClock, any_connected, restart_empty_timer};
use crate::queries::{close_meeting_in_tx, fetch_meeting_detail, schedule_remove_participant};
use crate::service::MeetingService;
use crate::types::{AdmissionState, EndReason, MeetingDetail, MeetingKind, MeetingStatus};

const MUTE_ALL_TIMEOUT: Duration = Duration::from_secs(15);

impl MeetingService {
    /// Kicks a participant: sets `rejected`, clears connection, and queues eviction when `live`.
    pub async fn kick_participant(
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
            "SELECT kind, host_org_id, status, livekit_room_name, reap_epoch, \
                    trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms, \
                    trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms \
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
        if kind == MeetingKind::Call.as_str() {
            return Err(MeetingError::call_meeting_conflict());
        }
        let host_org_id: Uuid = m_row.try_get("host_org_id")?;
        let status: String = m_row.try_get("status")?;
        let room_name: String = m_row.try_get("livekit_room_name")?;
        let old_epoch: i32 = m_row.try_get("reap_epoch")?;
        let now_ms: i64 = m_row.try_get("now_ms")?;
        let started_at_ms: Option<i64> = m_row.try_get("started_at_ms")?;

        if status == MeetingStatus::Ended.as_str() {
            return Err(MeetingError::MeetingEnded);
        }

        let p_row = sqlx::query(
            "SELECT id, role, (connected_at IS NOT NULL) AS was_connected \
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
        let was_connected: bool = p_row.try_get("was_connected")?;

        if role == "host" {
            return Err(MeetingError::Conflict("Cannot kick the meeting host."));
        }

        write_admission(
            &mut tx,
            meeting_id,
            AdmissionWrite::Row {
                participant_id,
                state: AdmissionState::Rejected,
                disconnect: true,
            },
        )
        .await?;

        crate::status_events::emit_roster_changed_to_all(&mut tx, meeting_id).await?;

        if status == MeetingStatus::Live.as_str() {
            let identity = participant_id.hyphenated().to_string();
            schedule_remove_participant(
                &mut tx,
                meeting_id,
                host_org_id,
                &room_name,
                &identity,
                true,
            )
            .await?;

            if was_connected && !any_connected(&mut tx, meeting_id).await? {
                let clock = ReapClock {
                    host_org_id,
                    reap_epoch: old_epoch,
                    now_ms,
                    started_at_ms,
                };
                restart_empty_timer(&mut tx, meeting_id, &clock).await?;
            }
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

    /// Ends a meeting session (host only). A scheduled meeting returns to `idle` unless its
    /// event was cancelled, which ends it for good; instant end for good.
    pub async fn end_meeting(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
    ) -> Result<MeetingDetail, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        self.require_participant(caller, meeting_id).await?;
        self.require_host(caller, meeting_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let m_row = sqlx::query(
            "SELECT host_org_id, kind, status, livekit_room_name, reap_epoch \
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
        let host_org_id: Uuid = m_row.try_get("host_org_id")?;
        let kind_str: String = m_row.try_get("kind")?;
        let status_str: String = m_row.try_get("status")?;
        let room_name: String = m_row.try_get("livekit_room_name")?;
        let old_epoch: i32 = m_row.try_get("reap_epoch")?;

        let kind = MeetingKind::parse(&kind_str).ok_or_else(|| MeetingError::Internal {
            cause: format!("unknown kind: {kind_str}"),
            retry: achilles_core::error::RetryClass::Refused,
        })?;
        if kind == MeetingKind::Call {
            return Err(MeetingError::call_meeting_conflict());
        }
        let status = MeetingStatus::parse(&status_str).ok_or_else(|| MeetingError::Internal {
            cause: format!("unknown status: {status_str}"),
            retry: achilles_core::error::RetryClass::Refused,
        })?;

        match status {
            MeetingStatus::Live => {
                close_meeting_in_tx(
                    &mut tx,
                    meeting_id,
                    host_org_id,
                    kind,
                    &room_name,
                    old_epoch,
                    EndReason::HostEnded,
                )
                .await?;
            }
            MeetingStatus::Idle if kind != MeetingKind::Scheduled => {
                sqlx::query(
                    "UPDATE meetings \
                     SET status = 'ended', ended_at = now(), end_reason = 'host_ended', \
                         updated_at = now() \
                     WHERE id = $1",
                )
                .bind(meeting_id)
                .execute(&mut *tx)
                .await?;
                crate::status_events::emit_status_changed(&mut tx, meeting_id).await?;
            }
            MeetingStatus::Idle | MeetingStatus::Ended => {}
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

    /// Mutes one participant's published microphone tracks in a live meeting (host only).
    pub async fn mute_participant(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<(), MeetingError> {
        let media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        self.require_participant(caller, meeting_id).await?;
        self.require_host(caller, meeting_id).await?;

        let m_row = sqlx::query(
            "SELECT kind, status, livekit_room_name \
             FROM meetings \
             WHERE id = $1 AND (org_id = $2 OR (org_id IS NULL AND kind = 'call'))",
        )
        .bind(meeting_id)
        .bind(caller.org_id)
        .fetch_optional(&self.pool)
        .await?;

        let Some(m_row) = m_row else {
            return Err(MeetingError::NotFound);
        };
        let kind: String = m_row.try_get("kind")?;
        if kind == MeetingKind::Call.as_str() {
            return Err(MeetingError::call_meeting_conflict());
        }
        let status: String = m_row.try_get("status")?;
        let room_name: String = m_row.try_get("livekit_room_name")?;

        if status == MeetingStatus::Ended.as_str() {
            return Err(MeetingError::MeetingEnded);
        }

        let participant_id: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
        )
        .bind(meeting_id)
        .bind(target_user_id)
        .fetch_optional(&self.pool)
        .await?;

        let Some(participant_id) = participant_id else {
            return Err(MeetingError::NotFound);
        };

        if status != MeetingStatus::Live.as_str() {
            return Err(MeetingError::Conflict("Meeting is not live."));
        }

        let identity = participant_id.hyphenated().to_string();
        match media.mute_participant(&room_name, &identity).await {
            Ok(()) | Err(MediaError::NotFound) => Ok(()),
            Err(err) => Err(MeetingError::from(err)),
        }
    }

    /// Mutes every non-host participant in a live meeting within a 15 s deadline (host only).
    pub async fn mute_all(&self, caller: &Caller, meeting_id: Uuid) -> Result<(), MeetingError> {
        let media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        self.require_participant(caller, meeting_id).await?;
        self.require_host(caller, meeting_id).await?;

        let m_row = sqlx::query(
            "SELECT kind, status, livekit_room_name \
             FROM meetings \
             WHERE id = $1 AND (org_id = $2 OR (org_id IS NULL AND kind = 'call'))",
        )
        .bind(meeting_id)
        .bind(caller.org_id)
        .fetch_optional(&self.pool)
        .await?;

        let Some(m_row) = m_row else {
            return Err(MeetingError::NotFound);
        };
        let kind: String = m_row.try_get("kind")?;
        if kind == MeetingKind::Call.as_str() {
            return Err(MeetingError::call_meeting_conflict());
        }
        let status: String = m_row.try_get("status")?;
        let room_name: String = m_row.try_get("livekit_room_name")?;

        if status == MeetingStatus::Ended.as_str() {
            return Err(MeetingError::MeetingEnded);
        }
        if status != MeetingStatus::Live.as_str() {
            return Err(MeetingError::Conflict("Meeting is not live."));
        }

        let host_participant_id: Uuid = sqlx::query_scalar(
            "SELECT id FROM meeting_participants WHERE meeting_id = $1 AND role = 'host'",
        )
        .bind(meeting_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or_else(|| MeetingError::Internal {
            cause: "meeting host participant missing".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        })?;

        let keep_identity = host_participant_id.hyphenated().to_string();
        let outcome =
            tokio::time::timeout(MUTE_ALL_TIMEOUT, media.mute_all(&room_name, &keep_identity))
                .await
                .map_err(|_| MeetingError::Timeout("mute all timed out".to_owned()))?;

        match outcome {
            Ok(()) | Err(MediaError::NotFound) => Ok(()),
            Err(err) => Err(MeetingError::from(err)),
        }
    }
}
