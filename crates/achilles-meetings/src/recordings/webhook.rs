//! Recording webhook handlers (`egress_*` and recorder `participant_*`).

use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::finish::{apply_job, parse_recording_key, valid_egress_id};
use super::transitions::{
    LockedRecording, bind_egress_id, clear_recorder_left, lock_recording, set_recorder_left,
};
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

    let by_egress: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM meeting_recordings WHERE egress_id = $1")
            .bind(egress_id)
            .fetch_optional(&mut *tx)
            .await?;

    if let Some(rec_id) = by_egress
        && let Some(locked) = lock_recording(tx, rec_id).await?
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

    let Some(locked) = lock_recording(tx, key_rec_id).await? else {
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

    Ok(RecordingWebhookEffect::default())
}

/// Applies a recorder `participant_joined` event: clears `recorder_left_at` and binds `egress_id`
/// if still null, without changing recording status.
pub(crate) async fn handle_recorder_joined(
    tx: &mut PgConnection,
    room_name: Option<&str>,
    identity: &str,
) -> Result<RecordingWebhookEffect, MeetingError> {
    if let Some(locked) = lock_active_recorder_target(tx, room_name, identity).await? {
        clear_recorder_left(tx, locked.row.id).await?;
        if locked.row.egress_id.is_none()
            && let Some(egress_id) = valid_egress_id(identity)
        {
            bind_egress_id(tx, locked.row.id, egress_id).await?;
        }
    }
    Ok(RecordingWebhookEffect::default())
}

/// Applies a recorder `participant_left` event: stamps `recorder_left_at` if null on its active
/// row and requests a reconcile wake.
pub(crate) async fn handle_recorder_left(
    tx: &mut PgConnection,
    room_name: Option<&str>,
    identity: &str,
) -> Result<RecordingWebhookEffect, MeetingError> {
    if let Some(locked) = lock_active_recorder_target(tx, room_name, identity).await? {
        set_recorder_left(tx, locked.row.id).await?;
        return Ok(RecordingWebhookEffect {
            wake_reconcile: true,
            wake_hash: false,
        });
    }
    Ok(RecordingWebhookEffect::default())
}

async fn lock_active_recorder_target(
    tx: &mut PgConnection,
    room_name: Option<&str>,
    identity: &str,
) -> Result<Option<LockedRecording>, MeetingError> {
    let candidates = egress_id_candidates(identity);

    let mut rec_id: Option<Uuid> = None;
    if !candidates.is_empty() {
        let candidate_refs: Vec<String> = candidates.iter().map(|s| (*s).to_owned()).collect();
        rec_id = sqlx::query_scalar(
            "SELECT id \
             FROM meeting_recordings \
             WHERE egress_id = ANY($1) \
               AND status IN ('starting', 'recording', 'stopping') \
             LIMIT 1",
        )
        .bind(&candidate_refs)
        .fetch_optional(&mut *tx)
        .await?;
    }

    if rec_id.is_none()
        && let Some(room) = room_name
    {
        rec_id = sqlx::query_scalar(
            "SELECT id \
             FROM meeting_recordings \
             WHERE livekit_room_name = $1 \
               AND status IN ('starting', 'recording', 'stopping') \
             LIMIT 1",
        )
        .bind(room)
        .fetch_optional(&mut *tx)
        .await?;
    }

    let Some(rec_id) = rec_id else {
        return Ok(None);
    };
    let Some(locked) = lock_recording(tx, rec_id).await? else {
        return Ok(None);
    };
    if !locked.row.status.is_active() {
        return Ok(None);
    }

    let egress_matches = locked
        .row
        .egress_id
        .as_deref()
        .is_some_and(|eid| candidates.contains(&eid));
    let room_matches = room_name.is_some_and(|rn| locked.row.livekit_room_name == rn);
    if !egress_matches && !room_matches {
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
