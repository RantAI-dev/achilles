//! Core meetings service implementing create, list, get, join, and dev-seeding.

use std::sync::Arc;

use achilles_core::meetings::ConferenceSeries;
use achilles_core::time::format_epoch_ms;
use achilles_db::jobs::cancel_job;
use achilles_perm::{
    ObjectRef, ObjectType, PermissionService, PgTupleWriter, Relation, Tuple, TupleSubject,
};
use serde::Serialize;
use sqlx::{PgPool, Postgres, Row, Transaction};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::admission::{AdmissionWrite, NewParticipant, write_admission};
use crate::caller::{Caller, subject_for};
use crate::error::MeetingError;
use crate::join_eligible::check_join_eligible;
use crate::media::{JoinGrant, MediaPlane, RoomConfig};
use crate::queries::{
    EMPTY_REAP_MS, KIND_REAP, MAX_DURATION_MS, fetch_meeting_detail, find_active_org_members,
    list_meetings_page, reap_dedupe_key, schedule_delete_room, schedule_reap,
};
use crate::types::{
    AdmissionState, CreateMeetingInput, JoinMeetingResponse, Meeting, MeetingDetail, MeetingKind,
    MeetingStatus, Page, ParticipantRole, SeedMeetingInput,
};
use crate::validation::{
    MeetingCursor, encode_cursor, field_error, parse_meeting_page, validate_create_input,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JoinTokenMetadata {
    meeting_id: String,
    user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    org_id: Option<String>,
}

/// Service for managing meetings, participant rosters, and LiveKit join tokens.
pub struct MeetingService {
    pub(crate) pool: PgPool,
    pub(crate) perm: Arc<dyn PermissionService>,
    pub(crate) media: Option<Arc<dyn MediaPlane>>,
    pub(crate) series: Option<Arc<dyn ConferenceSeries>>,
    pub(crate) outbox_wake: Option<Arc<Notify>>,
    public_url: String,
}

impl MeetingService {
    /// Creates a new [`MeetingService`].
    #[must_use]
    pub fn new(
        pool: PgPool,
        perm: Arc<dyn PermissionService>,
        media: Option<Arc<dyn MediaPlane>>,
        public_url: impl Into<String>,
    ) -> Self {
        Self {
            pool,
            perm,
            media,
            series: None,
            outbox_wake: None,
            public_url: public_url.into(),
        }
    }

    /// Binds the dispatcher wake notified after each committed meeting write.
    #[must_use]
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    pub(crate) fn wake_outbox(&self) {
        if let Some(wake) = &self.outbox_wake {
            wake.notify_one();
        }
    }

    /// Creates an instant or scheduled meeting in `idle` status with the caller as host.
    pub async fn create_meeting(
        &self,
        caller: &Caller,
        input: CreateMeetingInput,
    ) -> Result<MeetingDetail, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        if caller.is_guest() {
            return Err(MeetingError::PermissionDenied);
        }

        let checked = validate_create_input(caller.user_id, &input);
        let kind = checked.kind;
        let title = checked.title;
        let participant_ids = checked.participant_ids;
        let mut errors = checked.errors;
        let parsed_uids: Vec<Uuid> = participant_ids.iter().map(|(_, uid)| *uid).collect();

        if !parsed_uids.is_empty() {
            let mut conn = self.pool.acquire().await?;
            let active =
                find_active_org_members(&mut conn, caller.org_id, &parsed_uids, false).await?;
            for (idx, uid) in &participant_ids {
                if !active.contains_key(uid) {
                    errors.push(field_error(
                        &format!("/participantIds/{idx}"),
                        "not_found",
                        "User is not an active member of this organization.",
                    ));
                }
            }
        }

        if !errors.is_empty() {
            return Err(MeetingError::Invalid(errors));
        }
        let kind = kind.ok_or_else(|| MeetingError::Internal {
            cause: "validated kind missing".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        })?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;

        let mut lock_ids: Vec<Uuid> = Vec::with_capacity(parsed_uids.len() + 1);
        lock_ids.push(caller.user_id);
        lock_ids.extend_from_slice(&parsed_uids);
        lock_ids.sort_unstable();
        lock_ids.dedup();

        let active = find_active_org_members(&mut tx, caller.org_id, &lock_ids, true).await?;
        let mut tx_errors = Vec::new();
        for (idx, uid) in &participant_ids {
            if !active.contains_key(uid) {
                tx_errors.push(field_error(
                    &format!("/participantIds/{idx}"),
                    "not_found",
                    "User is not an active member of this organization.",
                ));
            }
        }
        if !tx_errors.is_empty() {
            return Err(MeetingError::Invalid(tx_errors));
        }

        let meeting_id = Uuid::now_v7();
        let host_participant_id = Uuid::now_v7();
        let mut participants = Vec::with_capacity(participant_ids.len());
        for (_, uid) in &participant_ids {
            let role = *active.get(uid).ok_or_else(|| MeetingError::Internal {
                cause: "active member missing".to_owned(),
                retry: achilles_core::error::RetryClass::Refused,
            })?;
            participants.push((Uuid::now_v7(), *uid, role));
        }

        insert_meeting_and_tuples(
            &mut tx,
            caller,
            meeting_id,
            host_participant_id,
            kind,
            &title,
            input.is_lobby_enabled,
            &participants,
        )
        .await?;
        crate::status_events::emit_status_changed(&mut tx, meeting_id).await?;

        let fetched = fetch_meeting_detail(&mut tx, meeting_id, caller.org_id, caller.user_id)
            .await?
            .ok_or_else(|| MeetingError::Internal {
                cause: "created meeting missing".to_owned(),
                retry: achilles_core::error::RetryClass::Refused,
            })?;
        tx.commit().await?;
        self.wake_outbox();
        Ok(fetched.detail)
    }

    /// Lists meetings in `caller.org_id` where the caller is a participant, newest first.
    pub async fn list_meetings(
        &self,
        caller: &Caller,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Page<Meeting>, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        let page = parse_meeting_page(limit, cursor)?;

        let meeting_type = ObjectType::new("meeting")?;
        let participant_rel = Relation::new("participant")?;
        let ids = self
            .perm
            .list_objects(
                caller.org()?,
                &caller.subject()?,
                &participant_rel,
                &meeting_type,
            )
            .await?;

        if ids.is_empty() {
            return Ok(Page {
                data: Vec::new(),
                next_cursor: None,
            });
        }

        let fetch_limit = i64::from(page.limit) + 1;
        let mut rows = list_meetings_page(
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
                .map(|row| {
                    encode_cursor(&MeetingCursor {
                        v: 1,
                        ca: row.cursor_ca.clone(),
                        id: row.meeting.id,
                    })
                })
                .transpose()?
        } else {
            None
        };

        let now_ms = rows.first().map_or(0, |r| r.now_ms);
        let mut meetings: Vec<(Meeting, bool)> = rows
            .into_iter()
            .map(|r| (r.meeting, r.is_cancelled))
            .collect();
        {
            let mut refs: Vec<(&mut Meeting, bool)> = meetings
                .iter_mut()
                .map(|(m, is_cancelled)| (m, *is_cancelled))
                .collect();
            self.enrich_meeting_schedules(caller.org_id, &mut refs, now_ms)
                .await;
        }

        Ok(Page {
            data: meetings.into_iter().map(|(m, _)| m).collect(),
            next_cursor,
        })
    }

    /// Fetches a single meeting detail if the caller has `participant` on it in their org.
    pub async fn get_meeting(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
    ) -> Result<MeetingDetail, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        self.require_participant(caller, meeting_id).await?;

        let mut conn = self.pool.acquire().await?;
        let mut fetched =
            fetch_meeting_detail(&mut conn, meeting_id, caller.org_id, caller.user_id)
                .await?
                .ok_or(MeetingError::NotFound)?;
        if fetched.detail.meeting.kind == MeetingKind::Call {
            let Some(conv_id) = fetched.detail.meeting.conversation_id else {
                return Err(MeetingError::NotFound);
            };
            if !crate::calls::queries::is_conversation_member(
                &mut *conn,
                conv_id,
                caller.org_id,
                caller.user_id,
            )
            .await?
            {
                return Err(MeetingError::NotFound);
            }
        }
        drop(conn);
        self.enrich_meeting_detail(
            caller.org_id,
            &mut fetched.detail,
            fetched.is_cancelled,
            fetched.now_ms,
        )
        .await;
        Ok(fetched.detail)
    }

    /// Joins a meeting, transitioning `idle -> live` (or resetting empty timer) and minting a 60 s token.
    pub async fn join_meeting(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
    ) -> Result<JoinMeetingResponse, MeetingError> {
        let media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        self.require_participant(caller, meeting_id).await?;

        let meta_row = sqlx::query(
            "SELECT kind, conversation_id FROM meetings WHERE id = $1 \
             AND (org_id = $2 OR (org_id IS NULL AND kind = 'call' AND EXISTS ( \
                 SELECT 1 FROM meeting_participants mp WHERE mp.meeting_id = meetings.id \
                   AND mp.participant_org_id = $2 AND mp.user_id = $3)))",
        )
        .bind(meeting_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&self.pool)
        .await?;
        let Some(meta_row) = meta_row else {
            return Err(MeetingError::NotFound);
        };
        let pre_kind_str: String = meta_row.try_get("kind")?;
        let pre_kind = MeetingKind::parse(&pre_kind_str).ok_or_else(|| MeetingError::Internal {
            cause: format!("unknown kind: {pre_kind_str}"),
            retry: achilles_core::error::RetryClass::Refused,
        })?;
        let pre_conversation_id: Option<Uuid> = meta_row.try_get("conversation_id")?;

        let mut series_precheck: Option<crate::series_gate::SeriesPrecheck> = None;
        if pre_kind == MeetingKind::Call {
            if pre_conversation_id.is_none() {
                return Err(MeetingError::NotFound);
            }
        } else {
            // Pre-lock check in the exact order: ended -> locked -> rejected -> not_admitted.
            // Only enter the transaction for a pending non-host when lobby is enabled so it moves to waiting.
            let pre_row = sqlx::query(
                "SELECT m.status, m.is_locked, m.is_lobby_enabled, mp.role, mp.admission_state, \
                        m.calendar_event_id, \
                        trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms \
                 FROM meetings m JOIN meeting_participants mp ON mp.meeting_id = m.id \
                 WHERE m.id = $1 AND m.org_id = $2 AND mp.participant_org_id = $2 AND mp.user_id = $3",
            )
            .bind(meeting_id)
            .bind(caller.org_id)
            .bind(caller.user_id)
            .fetch_optional(&self.pool)
            .await?;

            let Some(pre) = pre_row else {
                return Err(MeetingError::NotFound);
            };
            let pre_status: String = pre.try_get("status")?;
            let pre_locked: bool = pre.try_get("is_locked")?;
            let pre_lobby: bool = pre.try_get("is_lobby_enabled")?;
            let pre_role: String = pre.try_get("role")?;
            let pre_adm: String = pre.try_get("admission_state")?;
            let pre_calendar_event_id: Option<Uuid> = pre.try_get("calendar_event_id")?;
            let pre_now_ms: i64 = pre.try_get("now_ms")?;
            // Error order: meeting_ended, then series ended (decided under the row lock,
            // idle meetings only), then locked and admission. When the series answer
            // blocks (ended, or the lookup failed) the pre-lock eligibility check is
            // skipped, so a lobby participant is not moved to waiting by a refused join
            // and a live meeting still ignores the answer under the lock.
            if pre_status == MeetingStatus::Ended.as_str() {
                return Err(MeetingError::MeetingEnded);
            }
            series_precheck = self
                .series_precheck(pre_kind, pre_calendar_event_id, caller.org_id, pre_now_ms)
                .await;
            let gate_blocks = series_precheck
                .as_ref()
                .is_some_and(|precheck| precheck.blocks_precheck());
            let lobby_pending = pre_lobby
                && pre_role != ParticipantRole::Host.as_str()
                && pre_adm == AdmissionState::Pending.as_str()
                && pre_status != MeetingStatus::Ended.as_str()
                && !pre_locked;
            if !gate_blocks && !lobby_pending {
                check_join_eligible(&pre_status, pre_locked, &pre_role, &pre_adm, pre_kind)?;
            }
        }

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        if pre_kind == MeetingKind::Call {
            let conv_id = pre_conversation_id.ok_or(MeetingError::NotFound)?;
            crate::calls::queries::lock_counter(&mut tx, conv_id).await?;
            if !crate::calls::queries::is_conversation_member(
                &mut *tx,
                conv_id,
                caller.org_id,
                caller.user_id,
            )
            .await?
            {
                return Err(MeetingError::NotFound);
            }
            // The pair check takes its locks before the call row (calls lock order).
            if crate::calls::queries::conversation_is_ext_dm(&mut tx, conv_id).await? {
                crate::calls::queries::check_ext_dm_pair(
                    &mut tx,
                    conv_id,
                    caller.org_id,
                    caller.user_id,
                )
                .await?;
            }
            let call_state: Option<String> =
                sqlx::query_scalar("SELECT state FROM calls WHERE meeting_id = $1 FOR UPDATE")
                    .bind(meeting_id)
                    .fetch_optional(&mut *tx)
                    .await?;
            match call_state.as_deref() {
                None => return Err(MeetingError::NotFound),
                Some("ended") => return Err(MeetingError::MeetingEnded),
                Some(_) => {}
            }
        }

        let meeting_row = sqlx::query(
            "SELECT org_id AS meeting_org_id, kind, host_org_id, status, is_locked, is_lobby_enabled, \
                    (cancelled_at IS NOT NULL) AS is_cancelled, \
                    livekit_room_name, reap_epoch, \
                    trunc(extract(epoch FROM now()))::bigint AS now_secs, \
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

        let Some(m_row) = meeting_row else {
            return Err(MeetingError::NotFound);
        };
        let meeting_org_id: Option<Uuid> = m_row.try_get("meeting_org_id")?;
        let kind_str: String = m_row.try_get("kind")?;
        let kind = MeetingKind::parse(&kind_str).ok_or_else(|| MeetingError::Internal {
            cause: format!("unknown kind: {kind_str}"),
            retry: achilles_core::error::RetryClass::Refused,
        })?;
        let host_org_id: Uuid = m_row.try_get("host_org_id")?;
        let status_str: String = m_row.try_get("status")?;
        let is_cancelled: bool = m_row.try_get("is_cancelled")?;
        let is_locked: bool = m_row.try_get("is_locked")?;
        let is_lobby_enabled: bool = m_row.try_get("is_lobby_enabled")?;
        let room_name: String = m_row.try_get("livekit_room_name")?;
        let old_epoch: i32 = m_row.try_get("reap_epoch")?;
        let now_secs: i64 = m_row.try_get("now_secs")?;
        let now_ms: i64 = m_row.try_get("now_ms")?;
        let started_at_ms: Option<i64> = m_row.try_get("started_at_ms")?;

        let p_row = sqlx::query(
            "SELECT mp.id, mp.role, mp.admission_state, u.display_name \
             FROM meeting_participants mp \
             JOIN users u ON u.id = mp.user_id \
             WHERE mp.meeting_id = $1 AND mp.participant_org_id = $2 AND mp.user_id = $3 \
             FOR UPDATE OF mp",
        )
        .bind(meeting_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(p_row) = p_row else {
            return Err(MeetingError::NotFound);
        };
        let participant_id: Uuid = p_row.try_get("id")?;
        let role_str: String = p_row.try_get("role")?;
        let adm_str: String = p_row.try_get("admission_state")?;
        let display_name: String = p_row.try_get("display_name")?;

        if let Some(precheck) = series_precheck {
            precheck.check_locked(&status_str)?;
        }
        // An idle meeting stamped cancelled (left by an older server version that closed a
        // marked meeting back to idle) counts as ended for a join.
        if status_str == MeetingStatus::Idle.as_str() && is_cancelled {
            return Err(MeetingError::MeetingEnded);
        }

        if is_lobby_enabled
            && role_str != ParticipantRole::Host.as_str()
            && adm_str == AdmissionState::Pending.as_str()
            && status_str != MeetingStatus::Ended.as_str()
            && !is_locked
        {
            write_admission(
                &mut tx,
                meeting_id,
                AdmissionWrite::Row {
                    participant_id,
                    state: AdmissionState::Waiting,
                    disconnect: false,
                },
            )
            .await?;
            crate::status_events::emit_roster_changed_to_all(&mut tx, meeting_id).await?;
            tx.commit().await?;
            self.wake_outbox();
            return Err(MeetingError::MeetingNotAdmitted);
        }

        check_join_eligible(&status_str, is_locked, &role_str, &adm_str, kind)?;

        let has_connected: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 FROM meeting_participants \
                 WHERE meeting_id = $1 AND connected_at IS NOT NULL \
             )",
        )
        .bind(meeting_id)
        .fetch_one(&mut *tx)
        .await?;

        let status = MeetingStatus::parse(&status_str).ok_or_else(|| MeetingError::Internal {
            cause: format!("unknown status: {status_str}"),
            retry: achilles_core::error::RetryClass::Refused,
        })?;
        let mut moved_from_idle: Option<i32> = None;

        match status {
            MeetingStatus::Idle => {
                let new_epoch = old_epoch.saturating_add(1);
                sqlx::query(
                    "UPDATE meetings \
                     SET status = 'live', started_at = now(), empty_since = now(), \
                         reap_epoch = $2, updated_at = now() \
                     WHERE id = $1",
                )
                .bind(meeting_id)
                .bind(new_epoch)
                .execute(&mut *tx)
                .await?;
                crate::sessions::sync_running_session(&mut tx, meeting_id).await?;
                schedule_reap(
                    &mut tx,
                    meeting_id,
                    host_org_id,
                    old_epoch,
                    new_epoch,
                    now_ms.saturating_add(EMPTY_REAP_MS),
                )
                .await?;
                moved_from_idle = Some(new_epoch);
            }
            MeetingStatus::Live if !has_connected => {
                let new_epoch = old_epoch.saturating_add(1);
                let started_ms = started_at_ms.ok_or_else(|| MeetingError::Internal {
                    cause: "live meeting missing started_at".to_owned(),
                    retry: achilles_core::error::RetryClass::Refused,
                })?;
                let deadline_ms = now_ms
                    .saturating_add(EMPTY_REAP_MS)
                    .min(started_ms.saturating_add(MAX_DURATION_MS));
                sqlx::query(
                    "UPDATE meetings \
                     SET empty_since = now(), reap_epoch = $2, updated_at = now() \
                     WHERE id = $1",
                )
                .bind(meeting_id)
                .bind(new_epoch)
                .execute(&mut *tx)
                .await?;
                schedule_reap(
                    &mut tx,
                    meeting_id,
                    host_org_id,
                    old_epoch,
                    new_epoch,
                    deadline_ms,
                )
                .await?;
            }
            MeetingStatus::Live => {}
            MeetingStatus::Ended => return Err(MeetingError::MeetingEnded),
        }

        if moved_from_idle.is_some() {
            crate::status_events::emit_status_changed(&mut tx, meeting_id).await?;
        }

        tx.commit().await?;
        self.wake_outbox();

        if let Err(err) = media.create_room(&room_name, RoomConfig::default()).await {
            if let Some(written_epoch) = moved_from_idle {
                match revert_idle_after_create_failure(
                    &self.pool,
                    meeting_id,
                    host_org_id,
                    written_epoch,
                )
                .await
                {
                    Ok(true) => self.wake_outbox(),
                    Ok(false) => {}
                    Err(revert_err) => {
                        tracing::warn!(
                            meeting_id = %meeting_id,
                            error = %revert_err,
                            "failed to revert meeting after create_room failure"
                        );
                    }
                }
            }
            return Err(MeetingError::from(err));
        }

        let identity = participant_id.hyphenated().to_string();
        let metadata = serde_json::to_string(&JoinTokenMetadata {
            meeting_id: meeting_id.hyphenated().to_string(),
            user_id: caller.user_id.hyphenated().to_string(),
            org_id: if meeting_org_id.is_none() && kind == MeetingKind::Call {
                None
            } else {
                Some(caller.org_id.hyphenated().to_string())
            },
        })
        .map_err(|err| MeetingError::Internal {
            cause: format!("serialize join metadata: {err}"),
            retry: achilles_core::error::RetryClass::Refused,
        })?;

        let grant = JoinGrant {
            identity: identity.clone(),
            name: display_name,
            metadata,
        };
        let token = media.issue_join_token(&room_name, &grant, now_secs)?;
        let expires_at = format_epoch_ms(token.expires_at_secs.saturating_mul(1_000));
        let active_recording = crate::queries::fetch_active_recording_for_meeting(
            &self.pool,
            meeting_id,
            caller.org_id,
            caller.user_id,
        )
        .await?;

        Ok(JoinMeetingResponse {
            token: token.token,
            server_url: self.public_url.clone(),
            room_name,
            identity,
            expires_at,
            active_recording,
        })
    }

    /// Seeds a meeting with fixed ids inside an existing transaction, without requiring a media plane.
    pub async fn seed_meeting_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        caller: &Caller,
        input: SeedMeetingInput,
    ) -> Result<MeetingDetail, MeetingError> {
        let participants: Vec<(Uuid, Uuid, achilles_auth::OrgRole)> = input
            .participants
            .into_iter()
            .map(|p| (p.id, p.user_id, p.role))
            .collect();

        insert_meeting_and_tuples(
            tx,
            caller,
            input.id,
            input.host_participant_id,
            input.kind,
            &input.title,
            false,
            &participants,
        )
        .await?;

        fetch_meeting_detail(tx, input.id, caller.org_id, caller.user_id)
            .await?
            .map(|fetched| fetched.detail)
            .ok_or_else(|| MeetingError::Internal {
                cause: "seeded meeting missing".to_owned(),
                retry: achilles_core::error::RetryClass::Refused,
            })
    }

    pub(crate) async fn require_participant(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
    ) -> Result<(), MeetingError> {
        require_participant(self.perm.as_ref(), caller, meeting_id).await
    }

    pub(crate) async fn require_host(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
    ) -> Result<(), MeetingError> {
        require_host(self.perm.as_ref(), caller, meeting_id).await
    }
}

pub(crate) async fn require_participant(
    perm: &dyn PermissionService,
    caller: &Caller,
    meeting_id: Uuid,
) -> Result<(), MeetingError> {
    // `ObjectRef::new` rejects the nil UUID as an invalid argument, which would surface as 500;
    // a nil meeting id cannot exist, so answer NotFound like every other unknown meeting.
    if meeting_id.is_nil() {
        return Err(MeetingError::NotFound);
    }
    let meeting_type = ObjectType::new("meeting")?;
    let meeting_obj = ObjectRef::new(meeting_type, meeting_id)?;
    let participant_rel = Relation::new("participant")?;
    let allowed = perm
        .check(
            caller.org()?,
            &caller.subject()?,
            &participant_rel,
            &meeting_obj,
        )
        .await?;
    if !allowed {
        return Err(MeetingError::NotFound);
    }
    Ok(())
}

pub(crate) async fn require_host(
    perm: &dyn PermissionService,
    caller: &Caller,
    meeting_id: Uuid,
) -> Result<(), MeetingError> {
    if meeting_id.is_nil() {
        return Err(MeetingError::NotFound);
    }
    let meeting_type = ObjectType::new("meeting")?;
    let meeting_obj = ObjectRef::new(meeting_type, meeting_id)?;
    let host_rel = Relation::new("host")?;
    let allowed = perm
        .check(caller.org()?, &caller.subject()?, &host_rel, &meeting_obj)
        .await?;
    if !allowed {
        return Err(MeetingError::PermissionDenied);
    }
    Ok(())
}

async fn revert_idle_after_create_failure(
    pool: &PgPool,
    meeting_id: Uuid,
    host_org_id: Uuid,
    written_epoch: i32,
) -> Result<bool, MeetingError> {
    let pre = sqlx::query("SELECT kind, conversation_id FROM meetings WHERE id = $1")
        .bind(meeting_id)
        .fetch_optional(pool)
        .await?;

    let Some(pre_row) = pre else {
        return Ok(false);
    };
    let kind_str: String = pre_row.try_get("kind")?;
    let conversation_id: Option<Uuid> = pre_row.try_get("conversation_id")?;

    let mut tx = achilles_db::begin_request(pool).await?;
    let mut active_call: Option<(Uuid, Uuid, i32, i64)> = None;
    if kind_str == MeetingKind::Call.as_str()
        && let Some(conv_id) = conversation_id
    {
        crate::calls::queries::lock_counter(&mut tx, conv_id).await?;
        if let Some(call_row) =
            crate::calls::queries::lock_call_by_meeting(&mut tx, meeting_id).await?
            && call_row.state == crate::calls::CallState::Active
        {
            active_call = Some((
                call_row.id,
                call_row.org_id,
                call_row.idle_epoch,
                call_row.now_ms,
            ));
        }
    }

    let maybe = sqlx::query(
        "SELECT status, reap_epoch, livekit_room_name, \
                (cancelled_at IS NOT NULL) AS is_cancelled \
         FROM meetings WHERE id = $1 FOR UPDATE",
    )
    .bind(meeting_id)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(row) = maybe else {
        return Ok(false);
    };
    let status: String = row.try_get("status")?;
    let reap_epoch: i32 = row.try_get("reap_epoch")?;
    if status != "live" || reap_epoch != written_epoch {
        return Ok(false);
    }

    let has_connected: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM meeting_participants WHERE meeting_id = $1 AND connected_at IS NOT NULL)",
    )
    .bind(meeting_id)
    .fetch_one(&mut *tx)
    .await?;
    if has_connected {
        return Ok(false);
    }

    let is_cancelled: bool = row.try_get("is_cancelled")?;
    if is_cancelled {
        // The calendar event was cancelled while this join was creating the room: the
        // meeting ends for good instead of reverting to idle, and its room is deleted. Nobody
        // got in, so `started_at` is cleared and reads answer `event_cancelled`.
        let room_name: String = row.try_get("livekit_room_name")?;
        sqlx::query(
            "UPDATE meetings \
             SET status = 'ended', ended_at = now(), end_reason = 'empty', \
                 started_at = NULL, empty_since = NULL, reap_epoch = reap_epoch + 1, updated_at = now() \
             WHERE id = $1",
        )
        .bind(meeting_id)
        .execute(&mut *tx)
        .await?;

        crate::recordings::stop_active_recording_in_tx(&mut tx, meeting_id).await?;

        cancel_job(
            &mut tx,
            host_org_id,
            KIND_REAP,
            &reap_dedupe_key(meeting_id, written_epoch),
        )
        .await?;

        schedule_delete_room(&mut tx, meeting_id, host_org_id, &room_name).await?;

        crate::status_events::emit_status_changed(&mut tx, meeting_id).await?;

        tx.commit().await?;
        return Ok(true);
    }

    sqlx::query(
        "UPDATE meetings \
         SET status = 'idle', started_at = NULL, empty_since = NULL, \
             reap_epoch = reap_epoch + 1, updated_at = now() \
         WHERE id = $1",
    )
    .bind(meeting_id)
    .execute(&mut *tx)
    .await?;

    crate::recordings::stop_active_recording_in_tx(&mut tx, meeting_id).await?;

    cancel_job(
        &mut tx,
        host_org_id,
        KIND_REAP,
        &reap_dedupe_key(meeting_id, written_epoch),
    )
    .await?;

    if let Some((call_id, call_org_id, old_idle_epoch, now_ms)) = active_call {
        crate::calls::queries::bump_idle_epoch_and_schedule(
            &mut tx,
            call_id,
            call_org_id,
            old_idle_epoch,
            now_ms,
        )
        .await?;
    }

    crate::status_events::emit_status_changed(&mut tx, meeting_id).await?;

    tx.commit().await?;
    Ok(true)
}

#[allow(clippy::too_many_arguments, reason = "internal helper")]
async fn insert_meeting_and_tuples(
    tx: &mut Transaction<'_, Postgres>,
    caller: &Caller,
    meeting_id: Uuid,
    host_participant_id: Uuid,
    kind: MeetingKind,
    title: &str,
    is_lobby_enabled: bool,
    participants: &[(Uuid, Uuid, achilles_auth::OrgRole)],
) -> Result<(), MeetingError> {
    let room_name = format!("m_{meeting_id}");
    sqlx::query(
        "INSERT INTO meetings \
             (id, org_id, host_org_id, host_user_id, kind, status, title, is_lobby_enabled, livekit_room_name) \
         VALUES ($1, $2, $2, $3, $4, 'idle', $5, $6, $7)",
    )
    .bind(meeting_id)
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(kind.as_str())
    .bind(title)
    .bind(is_lobby_enabled)
    .bind(&room_name)
    .execute(&mut **tx)
    .await?;

    let invitee_state = if is_lobby_enabled {
        AdmissionState::Pending
    } else {
        AdmissionState::Admitted
    };
    let mut rows = Vec::with_capacity(1 + participants.len());
    rows.push(NewParticipant {
        id: host_participant_id,
        org_id: caller.org_id,
        user_id: caller.user_id,
        role: ParticipantRole::Host,
        state: AdmissionState::Admitted,
    });
    for (participant_id, user_id, _) in participants {
        rows.push(NewParticipant {
            id: *participant_id,
            org_id: caller.org_id,
            user_id: *user_id,
            role: ParticipantRole::Participant,
            state: invitee_state,
        });
    }
    write_admission(tx, meeting_id, AdmissionWrite::Add(&rows)).await?;

    let meeting_obj = ObjectRef::new(ObjectType::new("meeting")?, meeting_id)?;
    let host_rel = Relation::new("host")?;
    let participant_rel = Relation::new("participant")?;
    let caller_subject = caller.subject()?;

    let mut tuples = Vec::with_capacity(2 + participants.len());
    tuples.push(Tuple {
        object: meeting_obj.clone(),
        relation: host_rel,
        subject: TupleSubject::Subject(caller_subject),
    });
    tuples.push(Tuple {
        object: meeting_obj.clone(),
        relation: participant_rel.clone(),
        subject: TupleSubject::Subject(caller_subject),
    });
    for (_, user_id, role) in participants {
        tuples.push(Tuple {
            object: meeting_obj.clone(),
            relation: participant_rel.clone(),
            subject: TupleSubject::Subject(subject_for(*user_id, *role)?),
        });
    }

    PgTupleWriter::write(tx, caller.org()?, &caller.audit_context()?, &tuples).await?;
    // No status frame here: seed-dev shares this helper and must leave no unpublished outbox row.
    Ok(())
}
