//! Recording library queries (`list`, `find_for_download`) and deletion (`delete`).

use achilles_audit::{AuditEvent, Outcome};
use serde_json::json;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::access::{find_readable_recording, list_readable_recordings};
use super::events::emit_recording_deleted;
use super::service::RecordingService;
use super::transitions::lock_recording_for_meeting;
use super::types::{MeetingRecording, RecordingStatus};
use crate::caller::Caller;
use crate::error::MeetingError;
use crate::service::{require_host, require_participant};
use crate::types::{MeetingKind, Page};
use crate::validation::{MeetingCursor, encode_cursor, parse_meeting_page};

async fn require_non_call_meeting(
    pool: &PgPool,
    caller_org_id: Uuid,
    meeting_id: Uuid,
) -> Result<(), MeetingError> {
    let kind: Option<String> = sqlx::query_scalar(
        "SELECT kind \
         FROM meetings \
         WHERE id = $1 \
           AND (org_id = $2 OR (org_id IS NULL AND kind = 'call'))",
    )
    .bind(meeting_id)
    .bind(caller_org_id)
    .fetch_optional(pool)
    .await?;

    let Some(kind) = kind else {
        return Err(MeetingError::NotFound);
    };
    if kind == MeetingKind::Call.as_str() {
        return Err(MeetingError::call_meeting_conflict());
    }
    Ok(())
}

impl RecordingService {
    /// Lists recordings of `meeting_id` visible to `caller`, newest first by `(created_at, id)`.
    pub async fn list(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        limit: Option<String>,
        cursor: Option<String>,
    ) -> Result<Page<MeetingRecording>, MeetingError> {
        let page_req = parse_meeting_page(limit.as_deref(), cursor.as_deref())?;

        require_participant(self.perm.as_ref(), caller, meeting_id).await?;
        require_non_call_meeting(&self.pool, caller.org_id, meeting_id).await?;

        let limit_usize =
            usize::try_from(page_req.limit).map_err(|err| MeetingError::Internal {
                cause: format!("recording limit conversion: {err}"),
                retry: achilles_core::error::RetryClass::Refused,
            })?;
        let fetch_limit = i64::from(page_req.limit) + 1;

        let mut conn = self.pool.acquire().await?;
        let mut rows = list_readable_recordings(
            &mut conn,
            caller.org_id,
            caller.user_id,
            meeting_id,
            page_req.cursor.as_ref().map(|c| (c.ca.as_str(), c.id)),
            fetch_limit,
        )
        .await?;

        let has_more = rows.len() > limit_usize;
        if has_more {
            rows.truncate(limit_usize);
        }

        let next_cursor = if has_more {
            let last = rows.last().ok_or_else(|| MeetingError::Internal {
                cause: "truncated page missing last row".to_owned(),
                retry: achilles_core::error::RetryClass::Refused,
            })?;
            Some(encode_cursor(&MeetingCursor {
                v: 1,
                ca: last.cursor_created_at.clone(),
                id: last.recording.id,
            })?)
        } else {
            None
        };

        Ok(Page {
            data: rows.into_iter().map(|r| r.recording).collect(),
            next_cursor,
        })
    }

    /// Resolves a readable, `ready` recording of `meeting_id` together with its `blob_id` for download.
    pub async fn find_for_download(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        recording_id: Uuid,
    ) -> Result<(MeetingRecording, Uuid), MeetingError> {
        require_participant(self.perm.as_ref(), caller, meeting_id).await?;
        require_non_call_meeting(&self.pool, caller.org_id, meeting_id).await?;

        let mut conn = self.pool.acquire().await?;
        let Some(readable) = find_readable_recording(
            &mut conn,
            caller.org_id,
            caller.user_id,
            meeting_id,
            recording_id,
        )
        .await?
        else {
            return Err(MeetingError::NotFound);
        };

        if readable.recording.status != RecordingStatus::Ready {
            return Err(MeetingError::Conflict(
                "Recording is not ready for download.",
            ));
        }

        let blob_id = readable.blob_id.ok_or_else(|| MeetingError::Internal {
            cause: "ready recording missing blob_id".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        })?;
        Ok((readable.recording, blob_id))
    }

    /// Deletes a `ready` or `failed` recording of `meeting_id` (host only) and schedules blob/S3 cleanup.
    pub async fn delete(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        recording_id: Uuid,
    ) -> Result<(), MeetingError> {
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

        let m_kind: Option<String> = sqlx::query_scalar(
            "SELECT kind \
             FROM meetings \
             WHERE id = $1 AND org_id = $2 \
             FOR UPDATE",
        )
        .bind(meeting_id)
        .bind(org_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(kind) = m_kind else {
            return Err(MeetingError::NotFound);
        };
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

        match row.status {
            RecordingStatus::Starting | RecordingStatus::Recording | RecordingStatus::Stopping => {
                return Err(MeetingError::Conflict(
                    "Stop the active recording before deleting it.",
                ));
            }
            RecordingStatus::Processing => {
                return Err(MeetingError::Conflict(
                    "Recording cannot be deleted while it is processing.",
                ));
            }
            // A composing recording has ended, and its file may still be days away.
            RecordingStatus::Composing | RecordingStatus::Ready | RecordingStatus::Failed => {}
        }

        sqlx::query(
            "DELETE FROM meeting_recordings \
             WHERE id = $1 AND org_id = $2 AND meeting_id = $3",
        )
        .bind(recording_id)
        .bind(org_id)
        .bind(meeting_id)
        .execute(&mut *tx)
        .await?;

        if let Some(blob_id) = row.blob_id {
            achilles_blobs::schedule_blob_reclaim(&mut tx, org_id, blob_id).await?;
        } else {
            sqlx::query(
                "INSERT INTO meeting_recording_orphan_keys (storage_key) \
                 VALUES ($1) \
                 ON CONFLICT (storage_key) DO NOTHING",
            )
            .bind(&row.storage_key)
            .execute(&mut *tx)
            .await?;
        }

        achilles_audit::record(
            &mut tx,
            &AuditEvent {
                org_id: Some(org_id),
                actor: caller.actor()?,
                request_id: caller.request_id.clone(),
                action: "meeting.recording_deleted".to_owned(),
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

        emit_recording_deleted(
            &mut tx,
            org_id,
            meeting_id,
            recording_id,
            row.session_number,
        )
        .await?;

        tx.commit().await?;
        if row.blob_id.is_none() {
            self.wakes.wake_hash();
        }
        Ok(())
    }
}
