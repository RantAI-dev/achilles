//! Recording webhook handlers (`egress_*` and recorder `participant_*`).

use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::finish::{apply_job, parse_recording_key, valid_egress_id};
use super::transitions::{LockedRecording, clear_recorder_left, lock_recording, set_recorder_left};
use super::types::RecorderBackend;
use crate::egress::EgressJob;
use crate::error::MeetingError;
use crate::livekit::egress::EgressInfoWire;

/// Worker wakes requested by recording webhook processing.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct RecordingWebhookEffect {
    pub wake_reconcile: bool,
    pub wake_hash: bool,
}

/// Applies an `egress_started`, `egress_updated`, or `egress_ended` LiveKit webhook event.
///
/// Missing or malformed `egressInfo` and keys outside our strict format are ignored cleanly so
/// the webhook stays `Handled` and commits its deduplication row.
///
/// Only a recording made by Egress is found here. An event that names a recording of another
/// recorder is answered like an event for a recording that does not exist.
pub(crate) async fn handle_egress_event(
    tx: &mut PgConnection,
    event_name: &str,
    egress_info: Option<Value>,
) -> Result<RecordingWebhookEffect, MeetingError> {
    let Some(val) = egress_info.filter(|v| !v.is_null()) else {
        return Ok(RecordingWebhookEffect::default());
    };
    let wire: EgressInfoWire = match serde_json::from_value(val) {
        Ok(wire) => wire,
        Err(err) => {
            tracing::warn!(
                event = %event_name,
                error = %err,
                "ignoring malformed egressInfo webhook"
            );
            return Ok(RecordingWebhookEffect::default());
        }
    };
    let job = EgressJob::from(wire);
    let Some(egress_id) = valid_egress_id(&job.egress_id) else {
        return Ok(RecordingWebhookEffect::default());
    };
    let is_ended_event = event_name == "egress_ended";

    let by_egress: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM meeting_recordings WHERE egress_id = $1 AND recorder_backend = 'egress'",
    )
    .bind(egress_id)
    .fetch_optional(&mut *tx)
    .await?;

    if let Some(rec_id) = by_egress
        && let Some(locked) = lock_recording(tx, rec_id).await?
        && locked.row.recorder_backend == RecorderBackend::Egress
        && locked.row.egress_id.as_deref() == Some(egress_id)
    {
        let eff = apply_job(tx, &locked, &job, is_ended_event).await?;
        return Ok(RecordingWebhookEffect {
            wake_reconcile: eff.wake_reconcile,
            wake_hash: eff.wake_hash,
        });
    }

    let Some(requested_key) = job.requested_key.as_deref() else {
        return Ok(RecordingWebhookEffect::default());
    };
    let Some((_, key_rec_id)) = parse_recording_key(requested_key) else {
        return Ok(RecordingWebhookEffect::default());
    };

    let locked = lock_recording(tx, key_rec_id)
        .await?
        .filter(|locked| locked.row.recorder_backend == RecorderBackend::Egress);
    let Some(locked) = locked else {
        if is_ended_event {
            sqlx::query(
                "INSERT INTO meeting_recording_orphan_keys (storage_key) \
                 VALUES ($1) \
                 ON CONFLICT (storage_key) DO NOTHING",
            )
            .bind(requested_key)
            .execute(&mut *tx)
            .await?;
            return Ok(RecordingWebhookEffect {
                wake_reconcile: false,
                wake_hash: true,
            });
        }
        return Ok(RecordingWebhookEffect::default());
    };

    if locked.row.egress_id.is_none()
        && locked.row.storage_key == requested_key
        && locked.row.livekit_room_name == job.room_name
    {
        let eff = apply_job(tx, &locked, &job, is_ended_event).await?;
        return Ok(RecordingWebhookEffect {
            wake_reconcile: eff.wake_reconcile,
            wake_hash: eff.wake_hash,
        });
    }

    // A start this row gave up on (an ambiguous or refused retry) may still have produced a job
    // that nothing names. Its file under this recording's key is an orphan. The orphan drain deletes
    // the file once no row owns the key, which happens 24 hours after a failed row ends. The drain
    // and `egress_gc` both apply the rule in `ownership.rs` (`OWNS_STORAGE_KEY`).
    if is_ended_event
        && job.finished_file().is_some()
        && locked.row.storage_key == requested_key
        && locked.row.egress_id.as_deref() != Some(egress_id)
        && (abandoned_start(&locked.row) || retry_pending_after_failed_first(&locked.row))
    {
        sqlx::query(
            "INSERT INTO meeting_recording_orphan_keys (storage_key) \
             VALUES ($1) \
             ON CONFLICT (storage_key) DO NOTHING",
        )
        .bind(requested_key)
        .execute(&mut *tx)
        .await?;
        return Ok(RecordingWebhookEffect {
            wake_reconcile: false,
            wake_hash: true,
        });
    }

    Ok(RecordingWebhookEffect::default())
}

/// Whether the row ended, or is ending, as a start it gave up on. Its own job never produces a
/// file once it failed to start, so any file under its key belongs to another job.
fn abandoned_start(row: &super::transitions::RecordingRow) -> bool {
    matches!(
        row.status,
        super::types::RecordingStatus::Stopping | super::types::RecordingStatus::Failed
    ) && matches!(
        row.end_reason,
        Some(
            super::types::RecordingEndReason::StartTimeout
                | super::types::RecordingEndReason::StartFailed
        )
    )
}

/// Whether the row is still starting on a first job that failed, and its retry is claimed but not
/// answered. The retry's own job may be the unnamed one: a late answer can bind it, or leave it
/// unnamed. The bound job must still be the failed one, so a retry already bound to a new job
/// does not match.
fn retry_pending_after_failed_first(row: &super::transitions::RecordingRow) -> bool {
    row.status == super::types::RecordingStatus::Starting
        && row.start_retry_started_at_ms.is_some()
        && row.start_failed_egress_id.is_some()
        && row.start_failed_egress_id == row.egress_id
}

/// Applies a recorder `participant_joined` event: clears `recorder_left_at` on the active row that
/// owns the recorder's `egress_id`. A participant identity never stores an `egress_id`; the id
/// comes only from the start answer, an `egress_*` event, or `ListEgress`, all checked against our
/// storage key.
pub(crate) async fn handle_recorder_joined(
    tx: &mut PgConnection,
    identity: &str,
) -> Result<RecordingWebhookEffect, MeetingError> {
    if let Some(locked) = lock_active_recorder_target(tx, identity).await? {
        clear_recorder_left(tx, locked.row.id).await?;
    }
    Ok(RecordingWebhookEffect::default())
}

/// Applies a recorder `participant_left` event: stamps `recorder_left_at` if null on the active row
/// that owns the recorder's `egress_id`. Even without a matching row the left still asks for a
/// comparing pass, since a recorder we can no longer attribute may have been recording.
pub(crate) async fn handle_recorder_left(
    tx: &mut PgConnection,
    identity: &str,
) -> Result<RecordingWebhookEffect, MeetingError> {
    if let Some(locked) = lock_active_recorder_target(tx, identity).await? {
        set_recorder_left(tx, locked.row.id).await?;
    }
    Ok(RecordingWebhookEffect {
        wake_reconcile: true,
        wake_hash: false,
    })
}

/// Finds the active recording row owning this recorder identity by `egress_id` alone; a room name
/// cannot prove which recording the job belongs to.
async fn lock_active_recorder_target(
    tx: &mut PgConnection,
    identity: &str,
) -> Result<Option<LockedRecording>, MeetingError> {
    let candidates = egress_id_candidates(identity);
    if candidates.is_empty() {
        return Ok(None);
    }
    let candidate_refs: Vec<String> = candidates.iter().map(|s| (*s).to_owned()).collect();
    let rec_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT id \
         FROM meeting_recordings \
         WHERE egress_id = ANY($1) \
           AND recorder_backend = 'egress' \
           AND status IN ('starting', 'recording', 'stopping') \
         LIMIT 1",
    )
    .bind(&candidate_refs)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(rec_id) = rec_id else {
        return Ok(None);
    };
    let Some(locked) = lock_recording(tx, rec_id).await? else {
        return Ok(None);
    };
    let egress_still_matches = locked
        .row
        .egress_id
        .as_deref()
        .is_some_and(|eid| candidates.contains(&eid));
    let is_egress = locked.row.recorder_backend == RecorderBackend::Egress;
    if !is_egress || !locked.row.status.is_active() || !egress_still_matches {
        return Ok(None);
    }
    Ok(Some(locked))
}

fn egress_id_candidates(identity: &str) -> Vec<&str> {
    let mut out = Vec::with_capacity(2);
    if let Some(id) = valid_egress_id(identity) {
        out.push(id);
    }
    if let Some(stripped) = identity.strip_prefix("EG_").and_then(valid_egress_id)
        && !out.contains(&stripped)
    {
        out.push(stripped);
    }
    out
}
