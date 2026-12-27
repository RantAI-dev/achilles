//! Host start and stop controls for meeting recordings.

use std::fmt;
use std::sync::Arc;

use achilles_audit::{AuditEvent, Outcome};
use achilles_core::config::RecordingConfig;
use achilles_perm::PermissionService;
use serde_json::json;
use sqlx::{PgPool, Row};
use tokio::sync::Notify;
use uuid::Uuid;

use super::consent::{check_connection_id, insert_host_stay};
use super::finish::valid_egress_id;
use super::log_crypto::LogKeyring;
use super::start_limits::check_rust_start_limits;
use super::transitions::{
    NewRecording, ReasonRule, RecordingRow, StartBackend, bind_egress_id, fetch_recording_row,
    insert_starting, lock_recording, lock_recording_for_meeting, to_failed, to_recording,
    to_stopping,
};
use super::types::{MeetingRecording, RecorderBackend, RecordingEndReason, RecordingStatus};
use crate::caller::Caller;
use crate::egress::{EgressJob, EgressPlane, EgressStatus};
use crate::error::MeetingError;
use crate::media::MediaError;
use crate::queries::find_active_org_members;
use crate::service::{require_host, require_participant};
use crate::types::{MeetingKind, MeetingStatus};

/// Worker and outbox wakes triggered by recording lifecycle transitions.
#[derive(Clone, Debug, Default)]
pub struct RecordingWakes {
    pub reconcile: Arc<Notify>,
    pub hash: Arc<Notify>,
    pub outbox: Option<Arc<Notify>>,
}

impl RecordingWakes {
    /// Creates a [`RecordingWakes`] wired to an optional outbox dispatcher notify.
    #[must_use]
    pub fn new(outbox: Option<Arc<Notify>>) -> Self {
        Self {
            reconcile: Arc::new(Notify::new()),
            hash: Arc::new(Notify::new()),
            outbox,
        }
    }

    pub(crate) fn wake_reconcile(&self) {
        self.reconcile.notify_one();
    }

    pub(crate) fn wake_hash(&self) {
        self.hash.notify_one();
    }

    pub(crate) fn wake_outbox(&self) {
        if let Some(wake) = &self.outbox {
            wake.notify_one();
        }
    }
}

/// Service starting and stopping the recordings of live meetings.
#[derive(Clone)]
pub struct RecordingService {
    pub(super) pool: PgPool,
    pub(super) perm: Arc<dyn PermissionService>,
    egress: Option<Arc<dyn EgressPlane>>,
    config: RecordingConfig,
    pub(super) wakes: RecordingWakes,
    /// Set when new recordings use the `rust` recorder.
    rust_keyring: Option<Arc<LogKeyring>>,
}

impl fmt::Debug for RecordingService {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecordingService")
            .field("pool", &self.pool)
            .field("egress_configured", &self.egress.is_some())
            .field("starts_rust", &self.rust_keyring.is_some())
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl RecordingService {
    /// Builds a [`RecordingService`] from the database pool, permission service, optional Egress
    /// plane, recording config, and worker wakes.
    #[must_use]
    pub fn new(
        pool: PgPool,
        perm: Arc<dyn PermissionService>,
        egress: Option<Arc<dyn EgressPlane>>,
        config: &RecordingConfig,
        wakes: RecordingWakes,
    ) -> Self {
        Self {
            pool,
            perm,
            egress,
            config: *config,
            wakes,
            rust_keyring: None,
        }
    }

    /// Makes new recordings use the `rust` recorder, whose logs are sealed with keys derived from
    /// `keyring`. They need no Egress plane, and the Egress switch does not apply to them.
    #[must_use]
    pub fn with_rust_recorder(mut self, keyring: Arc<LogKeyring>) -> Self {
        self.rust_keyring = Some(keyring);
        self
    }

    /// Starts recording a live meeting (host only) and stores no answer for the host.
    pub async fn start(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
    ) -> Result<MeetingRecording, MeetingError> {
        self.start_from_connection(caller, meeting_id, None).await
    }

    /// Starts recording a live meeting (host only). With the host's `connection_id` the start
    /// also stores that the host stays, because the host asked for the recording.
    pub async fn start_from_connection(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        connection_id: Option<&str>,
    ) -> Result<MeetingRecording, MeetingError> {
        connection_id.map_or(Ok(()), check_connection_id)?;
        // Only a recording of Go Egress needs the switch and a plane to call.
        let egress = if self.rust_keyring.is_some() {
            None
        } else {
            if !self.config.egress_enabled {
                return Err(MeetingError::Unavailable);
            }
            Some(Arc::clone(
                self.egress.as_ref().ok_or(MeetingError::Unavailable)?,
            ))
        };

        require_participant(self.perm.as_ref(), caller, meeting_id).await?;
        require_host(self.perm.as_ref(), caller, meeting_id).await?;

        let row = self
            .begin_start_tx1(caller, meeting_id, connection_id)
            .await?;
        // A `rust` recorder finds its work in the database, so the start is complete.
        let Some(egress) = egress else {
            return Ok(row.to_meeting_recording());
        };

        // Run the Egress RPC and TX 2 in a spawned task so dropping the request future cannot skip
        // recording the returned egress_id or settling the starting row.
        let pool = self.pool.clone();
        let wakes = self.wakes.clone();
        let handle = tokio::spawn(async move {
            finish_start_after_tx1(
                pool,
                egress,
                wakes,
                row.id,
                row.livekit_room_name,
                row.storage_key,
            )
            .await
        });
        handle.await.map_err(|err| MeetingError::Internal {
            cause: format!("recording start task failed: {err}"),
            retry: achilles_core::error::RetryClass::Refused,
        })?
    }

    async fn begin_start_tx1(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        connection_id: Option<&str>,
    ) -> Result<RecordingRow, MeetingError> {
        let sealing = match &self.rust_keyring {
            Some(keyring) => {
                let salt = keyring.new_salt().map_err(|err| MeetingError::Internal {
                    cause: err.to_string(),
                    retry: achilles_core::error::RetryClass::Refused,
                })?;
                Some((salt, keyring.master_key_id()))
            }
            None => None,
        };
        let backend = match &sealing {
            Some((key_salt, master_key_id)) => StartBackend::Rust {
                key_salt,
                master_key_id,
            },
            None => StartBackend::Egress,
        };
        let mut tx = achilles_db::begin_request(&self.pool).await?;

        // As for an answer: holds back a deactivation of the caller, which locks the membership
        // before the meeting.
        let active =
            find_active_org_members(&mut tx, caller.org_id, &[caller.user_id], true).await?;
        if active.is_empty() {
            return Err(MeetingError::NotFound);
        }

        let pre_row = sqlx::query(
            "SELECT org_id, kind \
             FROM meetings \
             WHERE id = $1 \
               AND (org_id = $2 OR (org_id IS NULL AND kind = 'call'))",
        )
        .bind(meeting_id)
        .bind(caller.org_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(pre_row) = pre_row else {
            return Err(MeetingError::NotFound);
        };
        let pre_org_id: Option<Uuid> = pre_row.try_get("org_id")?;
        let pre_kind: String = pre_row.try_get("kind")?;
        if pre_kind == MeetingKind::Call.as_str() {
            return Err(MeetingError::call_meeting_conflict());
        }
        let Some(org_id) = pre_org_id else {
            return Err(MeetingError::NotFound);
        };

        let org_exists: Option<Uuid> =
            sqlx::query_scalar("SELECT id FROM organizations WHERE id = $1 FOR KEY SHARE")
                .bind(org_id)
                .fetch_optional(&mut *tx)
                .await?;
        if org_exists.is_none() {
            return Err(MeetingError::NotFound);
        }

        let m_row = sqlx::query(
            "SELECT kind, status, livekit_room_name \
             FROM meetings \
             WHERE id = $1 AND org_id = $2 \
             FOR UPDATE",
        )
        .bind(meeting_id)
        .bind(org_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(m_row) = m_row else {
            return Err(MeetingError::NotFound);
        };
        let kind: String = m_row.try_get("kind")?;
        let status: String = m_row.try_get("status")?;
        let room_name: String = m_row.try_get("livekit_room_name")?;

        if kind == MeetingKind::Call.as_str() {
            return Err(MeetingError::call_meeting_conflict());
        }
        if status == MeetingStatus::Ended.as_str() {
            return Err(MeetingError::MeetingEnded);
        }
        if status != MeetingStatus::Live.as_str() {
            return Err(MeetingError::MeetingNotLiveForRecording);
        }

        crate::sessions::sync_running_session(&mut tx, meeting_id).await?;
        let session_number: i32 =
            sqlx::query_scalar("SELECT session_number FROM meetings WHERE id = $1")
                .bind(meeting_id)
                .fetch_one(&mut *tx)
                .await?;

        let recording_id = Uuid::now_v7();
        let inserted = insert_starting(
            &mut tx,
            &NewRecording {
                id: recording_id,
                org_id,
                meeting_id,
                session_number,
                livekit_room_name: room_name,
                started_by: Some(caller.user_id),
            },
            backend,
        )
        .await?;
        if !inserted {
            let active_meeting_id: Option<Uuid> = sqlx::query_scalar(
                "SELECT meeting_id \
                 FROM meeting_recordings \
                 WHERE status IN ('starting', 'recording', 'stopping') \
                 LIMIT 1",
            )
            .fetch_optional(&mut *tx)
            .await?;
            if active_meeting_id == Some(meeting_id) {
                return Err(MeetingError::RecordingAlreadyActive);
            }
            return Err(MeetingError::RecordingBusy);
        }

        let used_bytes: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(size_bytes), 0)::bigint \
             FROM meeting_recordings \
             WHERE org_id = $1 AND status IN ('processing', 'ready')",
        )
        .bind(org_id)
        .fetch_one(&mut *tx)
        .await?;
        let used = u64::try_from(used_bytes.max(0)).unwrap_or(u64::MAX);
        if used >= self.config.org_quota_bytes {
            return Err(MeetingError::RecordingStorageLimitReached);
        }
        if sealing.is_some() {
            check_rust_start_limits(&mut tx).await?;
        }

        if let Some(connection_id) = connection_id {
            insert_host_stay(
                &mut tx,
                caller,
                org_id,
                meeting_id,
                recording_id,
                connection_id,
            )
            .await?;
        }

        achilles_audit::record(
            &mut tx,
            &AuditEvent {
                org_id: Some(org_id),
                actor: caller.actor()?,
                request_id: caller.request_id.clone(),
                action: "meeting.recording_started".to_owned(),
                object_type: Some("meeting_recording".to_owned()),
                object_id: Some(recording_id),
                outcome: Outcome::Succeeded,
                metadata: json!({
                    "meetingId": meeting_id.hyphenated().to_string(),
                    "sessionNumber": session_number,
                }),
            },
        )
        .await?;

        let row = fetch_recording_row(&mut tx, recording_id)
            .await?
            .ok_or(MeetingError::NotFound)?;
        tx.commit().await?;
        self.wakes.wake_outbox();
        Ok(row)
    }

    /// Stops an active recording of `meeting_id` (host only, idempotent once `stopping`).
    pub async fn stop(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        recording_id: Uuid,
    ) -> Result<MeetingRecording, MeetingError> {
        require_participant(self.perm.as_ref(), caller, meeting_id).await?;
        let host_check = require_host(self.perm.as_ref(), caller, meeting_id).await;

        let mut tx = achilles_db::begin_request(&self.pool).await?;

        let pre_row = sqlx::query(
            "SELECT org_id, kind \
             FROM meetings \
             WHERE id = $1 \
               AND (org_id = $2 OR (org_id IS NULL AND kind = 'call'))",
        )
        .bind(meeting_id)
        .bind(caller.org_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(pre_row) = pre_row else {
            return Err(MeetingError::NotFound);
        };
        let pre_org_id: Option<Uuid> = pre_row.try_get("org_id")?;
        let pre_kind: String = pre_row.try_get("kind")?;
        if pre_kind == MeetingKind::Call.as_str() {
            host_check?;
            return Err(MeetingError::call_meeting_conflict());
        }
        let Some(org_id) = pre_org_id else {
            return Err(MeetingError::NotFound);
        };

        let org_exists: Option<Uuid> =
            sqlx::query_scalar("SELECT id FROM organizations WHERE id = $1 FOR KEY SHARE")
                .bind(org_id)
                .fetch_optional(&mut *tx)
                .await?;
        if org_exists.is_none() {
            return Err(MeetingError::NotFound);
        }

        let m_row = sqlx::query(
            "SELECT kind \
             FROM meetings \
             WHERE id = $1 AND org_id = $2 \
             FOR UPDATE",
        )
        .bind(meeting_id)
        .bind(org_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(m_row) = m_row else {
            return Err(MeetingError::NotFound);
        };
        let kind: String = m_row.try_get("kind")?;
        if kind == MeetingKind::Call.as_str() {
            host_check?;
            return Err(MeetingError::call_meeting_conflict());
        }

        let Some(row) =
            lock_recording_for_meeting(&mut tx, org_id, meeting_id, recording_id).await?
        else {
            return Err(MeetingError::NotFound);
        };
        host_check?;
        // The row's recorder decides, not the setting. Only a recording of Go Egress needs a
        // plane: a `rust` recorder reads the stop from the database.
        let egress = match row.recorder_backend {
            RecorderBackend::Egress => Some(Arc::clone(
                self.egress.as_ref().ok_or(MeetingError::Unavailable)?,
            )),
            RecorderBackend::Rust => None,
        };

        let (final_row, transitioned) = match row.status {
            RecordingStatus::Starting | RecordingStatus::Recording => {
                let changed =
                    to_stopping(&mut tx, recording_id, RecordingEndReason::HostStopped).await?;
                if changed {
                    achilles_audit::record(
                        &mut tx,
                        &AuditEvent {
                            org_id: Some(org_id),
                            actor: caller.actor()?,
                            request_id: caller.request_id.clone(),
                            action: "meeting.recording_stopped".to_owned(),
                            object_type: Some("meeting_recording".to_owned()),
                            object_id: Some(recording_id),
                            outcome: Outcome::Succeeded,
                            metadata: json!({
                                "meetingId": meeting_id.hyphenated().to_string(),
                                "sessionNumber": row.session_number,
                            }),
                        },
                    )
                    .await?;
                }
                let updated = fetch_recording_row(&mut tx, recording_id)
                    .await?
                    .ok_or(MeetingError::NotFound)?;
                (updated, changed)
            }
            RecordingStatus::Stopping => (row, false),
            RecordingStatus::Composing
            | RecordingStatus::Processing
            | RecordingStatus::Ready
            | RecordingStatus::Failed => {
                return Err(MeetingError::RecordingNotActive);
            }
        };

        tx.commit().await?;
        if transitioned {
            self.wakes.wake_outbox();
        }

        match (&egress, &final_row.egress_id) {
            (Some(egress), Some(egress_id)) => {
                stop_egress_logged(egress, egress_id, Some(&self.wakes)).await;
            }
            _ => self.wakes.wake_reconcile(),
        }

        Ok(final_row.to_meeting_recording())
    }
}

pub(crate) enum AmbiguousError {
    Timeout(String),
    Unavailable,
    UpstreamFailed(String),
}

impl AmbiguousError {
    fn into_meeting_error(self) -> MeetingError {
        match self {
            Self::Timeout(cause) => MeetingError::Timeout(cause),
            Self::Unavailable => MeetingError::Unavailable,
            Self::UpstreamFailed(cause) => MeetingError::UpstreamFailed(cause),
        }
    }
}

pub(crate) enum StartAnswer {
    Job(EgressJob),
    CertainRefusal(String),
    Ambiguous(AmbiguousError),
}

pub(crate) fn classify_start_result(res: Result<EgressJob, MediaError>) -> StartAnswer {
    match res {
        Ok(job) => {
            if valid_egress_id(&job.egress_id).is_some() {
                StartAnswer::Job(job)
            } else {
                StartAnswer::Ambiguous(AmbiguousError::UpstreamFailed(
                    "egress start returned an invalid egress_id".to_owned(),
                ))
            }
        }
        Err(MediaError::NotFound) => {
            StartAnswer::CertainRefusal("egress start returned not found".to_owned())
        }
        Err(MediaError::Upstream(status))
            if (400..500).contains(&status) && status != 408 && status != 429 =>
        {
            StartAnswer::CertainRefusal(format!("upstream status {status}"))
        }
        Err(MediaError::Timeout) => {
            StartAnswer::Ambiguous(AmbiguousError::Timeout("egress start timed out".to_owned()))
        }
        Err(MediaError::Upstream(429 | 503)) => StartAnswer::Ambiguous(AmbiguousError::Unavailable),
        Err(err) => StartAnswer::Ambiguous(AmbiguousError::UpstreamFailed(err.to_string())),
    }
}

async fn finish_start_after_tx1(
    pool: PgPool,
    egress: Arc<dyn EgressPlane>,
    wakes: RecordingWakes,
    recording_id: Uuid,
    room_name: String,
    storage_key: String,
) -> Result<MeetingRecording, MeetingError> {
    let answer = classify_start_result(egress.start(&room_name, &storage_key).await);

    let mut tx = achilles_db::begin_request(&pool).await?;
    let Some(locked) = lock_recording(&mut tx, recording_id).await? else {
        drop(tx);
        if let StartAnswer::Job(ref job) = answer {
            stop_egress_logged(&egress, &job.egress_id, None).await;
        }
        return Err(MeetingError::NotFound);
    };

    match answer {
        StartAnswer::Job(job) => {
            let mut stop_after_commit = false;
            let mut changed = false;
            let bound_ok = match locked.row.egress_id.as_deref() {
                None => bind_egress_id(&mut tx, recording_id, &job.egress_id).await?,
                Some(existing) => existing == job.egress_id,
            };

            if bound_ok {
                match locked.row.status {
                    RecordingStatus::Starting => {
                        if locked.meeting_is_live_in_room {
                            // Once the first start failed, or its retry is claimed, the first
                            // job's answer must not activate the recording.
                            if job.status == EgressStatus::Active
                                && !locked.row.first_start_superseded()
                            {
                                changed = to_recording(&mut tx, recording_id).await?;
                            }
                        } else {
                            changed = to_stopping(
                                &mut tx,
                                recording_id,
                                RecordingEndReason::MeetingEnded,
                            )
                            .await?;
                            stop_after_commit = true;
                        }
                    }
                    RecordingStatus::Stopping => {
                        stop_after_commit = true;
                    }
                    RecordingStatus::Recording => {}
                    RecordingStatus::Composing
                    | RecordingStatus::Processing
                    | RecordingStatus::Ready
                    | RecordingStatus::Failed => {
                        if !job.status.is_terminal() {
                            stop_after_commit = true;
                        }
                    }
                }
            } else if !job.status.is_terminal() {
                // The answered job is not this row's. It must not run on, unless another row owns
                // it: that row stops it.
                let owned_by_a_row: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM meeting_recordings WHERE egress_id = $1)",
                )
                .bind(&job.egress_id)
                .fetch_one(&mut *tx)
                .await?;
                stop_after_commit = !owned_by_a_row;
            }

            let final_row = fetch_recording_row(&mut tx, recording_id)
                .await?
                .ok_or(MeetingError::NotFound)?;
            tx.commit().await?;
            if changed {
                wakes.wake_outbox();
            }
            if stop_after_commit {
                let wake = (final_row.status == RecordingStatus::Stopping).then_some(&wakes);
                stop_egress_logged(&egress, &job.egress_id, wake).await;
            }
            if final_row.status == RecordingStatus::Failed {
                return Err(MeetingError::UpstreamFailed("recording failed".to_owned()));
            }
            Ok(final_row.to_meeting_recording())
        }
        StartAnswer::CertainRefusal(cause) => {
            let changed = if matches!(
                locked.row.status,
                RecordingStatus::Starting | RecordingStatus::Stopping
            ) && locked.row.egress_id.is_none()
            {
                to_failed(
                    &mut tx,
                    recording_id,
                    RecordingEndReason::StartTimeout,
                    ReasonRule::KeepFirst,
                )
                .await?
            } else {
                false
            };
            let final_row = fetch_recording_row(&mut tx, recording_id)
                .await?
                .ok_or(MeetingError::NotFound)?;
            tx.commit().await?;
            if changed {
                wakes.wake_outbox();
            }
            if matches!(
                final_row.status,
                RecordingStatus::Recording | RecordingStatus::Processing | RecordingStatus::Ready
            ) {
                return Ok(final_row.to_meeting_recording());
            }
            Err(MeetingError::UpstreamFailed(cause))
        }
        StartAnswer::Ambiguous(amb) => {
            let changed = match locked.row.status {
                RecordingStatus::Starting => {
                    to_stopping(&mut tx, recording_id, RecordingEndReason::StartTimeout).await?
                }
                RecordingStatus::Stopping => false,
                RecordingStatus::Recording
                | RecordingStatus::Composing
                | RecordingStatus::Processing
                | RecordingStatus::Ready => {
                    tx.commit().await?;
                    return Ok(locked.row.to_meeting_recording());
                }
                RecordingStatus::Failed => {
                    tx.commit().await?;
                    return Err(MeetingError::UpstreamFailed("recording failed".to_owned()));
                }
            };
            tx.commit().await?;
            if changed {
                wakes.wake_outbox();
            }
            wakes.wake_reconcile();
            Err(amb.into_meeting_error())
        }
    }
}

async fn stop_egress_logged(
    egress: &Arc<dyn EgressPlane>,
    egress_id: &str,
    wake_on_err: Option<&RecordingWakes>,
) {
    if let Err(err) = egress.stop(egress_id).await {
        tracing::warn!(
            egress_id = %egress_id,
            error = %err,
            "egress.stop failed; leaving cleanup to reconcile"
        );
        if let Some(wakes) = wake_on_err {
            wakes.wake_reconcile();
        }
    }
}
