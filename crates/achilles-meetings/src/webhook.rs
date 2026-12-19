//! LiveKit webhook event parsing, deduplication, and transactional state updates.

use serde::Deserialize;
use serde_json::Value;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::error::MeetingError;
use crate::livekit::egress::is_recorder_participant;
use crate::queries::{
    EMPTY_REAP_MS, MAX_DURATION_MS, schedule_delete_room, schedule_reap,
    schedule_remove_participant,
};
use crate::recordings::webhook::{
    RecordingWebhookEffect, handle_egress_event, handle_recorder_joined, handle_recorder_left,
};

const MAX_EVENT_ID_CHARS: usize = 200;
const MAX_SID_CHARS: usize = 128;

/// Outcome of applying a verified LiveKit webhook body.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WebhookOutcome {
    /// Body was not valid JSON, lacked `id` or `event`, or had an `id` outside 1..=200 chars.
    Invalid,
    /// Event was deduplicated, ignored, or applied cleanly.
    Handled,
}

/// Outcome of applying a verified LiveKit webhook body, plus worker wake hints.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WebhookApplied {
    pub outcome: WebhookOutcome,
    pub wake_reconcile: bool,
    pub wake_hash: bool,
}

#[derive(Deserialize)]
struct LiveKitWebhookEvent {
    id: String,
    event: String,
    room: Option<WebhookRoom>,
    participant: Option<WebhookParticipant>,
    #[serde(rename = "egressInfo", alias = "egress_info")]
    egress_info: Option<Value>,
}

#[derive(Deserialize)]
struct WebhookRoom {
    name: Option<String>,
}

#[derive(Deserialize)]
struct WebhookParticipant {
    identity: Option<String>,
    sid: Option<String>,
    kind: Option<Value>,
    permission: Option<WebhookParticipantPermission>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WebhookParticipantPermission {
    hidden: Option<Value>,
}

/// Parses a verified LiveKit webhook payload and applies its effects in one transaction.
pub async fn apply_livekit_webhook(
    pool: &PgPool,
    body: &[u8],
) -> Result<WebhookOutcome, MeetingError> {
    apply_livekit_webhook_event(pool, body)
        .await
        .map(|applied| applied.outcome)
}

/// Parses a verified LiveKit webhook payload, applies its effects in one transaction, and returns
/// worker wake hints alongside the outcome.
pub async fn apply_livekit_webhook_event(
    pool: &PgPool,
    body: &[u8],
) -> Result<WebhookApplied, MeetingError> {
    let Ok(evt) = serde_json::from_slice::<LiveKitWebhookEvent>(body) else {
        return Ok(WebhookApplied {
            outcome: WebhookOutcome::Invalid,
            wake_reconcile: false,
            wake_hash: false,
        });
    };
    let id_len = evt.id.chars().count();
    if id_len == 0 || id_len > MAX_EVENT_ID_CHARS || evt.event.is_empty() {
        return Ok(WebhookApplied {
            outcome: WebhookOutcome::Invalid,
            wake_reconcile: false,
            wake_hash: false,
        });
    }

    let mut tx = achilles_db::begin_request(pool).await?;

    let inserted = sqlx::query(
        "INSERT INTO livekit_webhook_events (event_id) VALUES ($1) ON CONFLICT (event_id) DO NOTHING",
    )
    .bind(&evt.id)
    .execute(&mut *tx)
    .await?;

    if inserted.rows_affected() == 0 {
        tx.commit().await?;
        return Ok(WebhookApplied {
            outcome: WebhookOutcome::Handled,
            wake_reconcile: false,
            wake_hash: false,
        });
    }

    sqlx::query(
        "DELETE FROM livekit_webhook_events \
         WHERE event_id IN ( \
             SELECT event_id FROM livekit_webhook_events \
             WHERE received_at < now() - interval '1 day' \
             ORDER BY received_at ASC \
             LIMIT 100 \
             FOR UPDATE SKIP LOCKED \
         )",
    )
    .execute(&mut *tx)
    .await?;

    let mut effect = RecordingWebhookEffect::default();
    match evt.event.as_str() {
        "participant_joined" => {
            if let Some(p) = evt.participant.as_ref().filter(|p| is_recorder(p)) {
                let identity = p.identity.as_deref().unwrap_or("");
                effect = handle_recorder_joined(&mut tx, identity).await?;
            } else {
                handle_participant_joined(&mut tx, &evt).await?;
            }
        }
        "participant_left" => {
            if let Some(p) = evt.participant.as_ref().filter(|p| is_recorder(p)) {
                let identity = p.identity.as_deref().unwrap_or("");
                effect = handle_recorder_left(&mut tx, identity).await?;
            } else {
                handle_participant_left(&mut tx, &evt).await?;
            }
        }
        "room_finished" => handle_room_finished(&mut tx, &evt).await?,
        "egress_started" | "egress_updated" | "egress_ended" => {
            effect = handle_egress_event(&mut tx, &evt.event, evt.egress_info).await?;
        }
        _ => {}
    }

    tx.commit().await?;
    Ok(WebhookApplied {
        outcome: WebhookOutcome::Handled,
        wake_reconcile: effect.wake_reconcile,
        wake_hash: effect.wake_hash,
    })
}

fn is_recorder(p: &WebhookParticipant) -> bool {
    let identity = p.identity.as_deref().unwrap_or("");
    let hidden = p
        .permission
        .as_ref()
        .and_then(|perm| perm.hidden.as_ref())
        .and_then(Value::as_bool)
        .unwrap_or(false);
    is_recorder_participant(p.kind.as_ref(), hidden, identity)
}

fn non_empty_room_name(evt: &LiveKitWebhookEvent) -> Option<&str> {
    evt.room
        .as_ref()
        .and_then(|r| r.name.as_deref())
        .filter(|s| !s.is_empty())
}

fn participant_identity_and_sid(evt: &LiveKitWebhookEvent) -> Option<(Uuid, &str)> {
    let p = evt.participant.as_ref()?;
    let identity = p
        .identity
        .as_deref()
        .and_then(|s| Uuid::parse_str(s).ok())?;
    let sid = p
        .sid
        .as_deref()
        .filter(|s| !s.is_empty() && s.chars().count() <= MAX_SID_CHARS)?;
    Some((identity, sid))
}

async fn handle_participant_joined(
    tx: &mut PgConnection,
    evt: &LiveKitWebhookEvent,
) -> Result<(), MeetingError> {
    let Some(room_name) = non_empty_room_name(evt) else {
        return Ok(());
    };
    let Some((participant_id, sid)) = participant_identity_and_sid(evt) else {
        return Ok(());
    };

    // Lock order: plain read to resolve meeting & participant -> org_members FOR SHARE -> meetings -> participants.
    let meeting_id: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM meetings WHERE livekit_room_name = $1")
            .bind(room_name)
            .fetch_optional(&mut *tx)
            .await?;

    let Some(meeting_id) = meeting_id else {
        return Ok(());
    };

    let mp_info = sqlx::query(
        "SELECT participant_org_id, user_id \
         FROM meeting_participants \
         WHERE id = $1 AND meeting_id = $2",
    )
    .bind(participant_id)
    .bind(meeting_id)
    .fetch_optional(&mut *tx)
    .await?;

    let is_active = if let Some(mp_row) = mp_info {
        let participant_org_id: Uuid = mp_row.try_get("participant_org_id")?;
        let user_id: Uuid = mp_row.try_get("user_id")?;
        sqlx::query_scalar::<_, bool>(
            "SELECT (om.deactivated_at IS NULL AND u.status = 'active') AS is_active \
             FROM org_members om \
             JOIN users u ON u.id = om.user_id \
             WHERE om.org_id = $1 AND om.user_id = $2 \
             FOR SHARE OF om",
        )
        .bind(participant_org_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or(false)
    } else {
        false
    };

    let m_row = sqlx::query(
        "SELECT host_org_id, status, livekit_room_name, reap_epoch, \
                trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms \
         FROM meetings \
         WHERE id = $1 \
         FOR UPDATE",
    )
    .bind(meeting_id)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(m_row) = m_row else {
        return Ok(());
    };
    let host_org_id: Uuid = m_row.try_get("host_org_id")?;
    let status: String = m_row.try_get("status")?;
    let current_room: String = m_row.try_get("livekit_room_name")?;
    let old_epoch: i32 = m_row.try_get("reap_epoch")?;
    let started_at_ms: Option<i64> = m_row.try_get("started_at_ms")?;

    if current_room != room_name {
        return Ok(());
    }

    if status == "idle" || status == "ended" {
        schedule_delete_room(tx, meeting_id, host_org_id, room_name).await?;
        return Ok(());
    }

    let adm_state: Option<String> = sqlx::query_scalar(
        "SELECT admission_state \
         FROM meeting_participants \
         WHERE id = $1 AND meeting_id = $2 \
         FOR UPDATE",
    )
    .bind(participant_id)
    .bind(meeting_id)
    .fetch_optional(&mut *tx)
    .await?;

    let identity = participant_id.hyphenated().to_string();
    let Some(adm_state) = adm_state else {
        schedule_remove_participant(tx, meeting_id, host_org_id, room_name, &identity, false)
            .await?;
        return Ok(());
    };

    if adm_state != "admitted" || !is_active {
        schedule_remove_participant(tx, meeting_id, host_org_id, room_name, &identity, false)
            .await?;
        return Ok(());
    }

    sqlx::query(
        "UPDATE meeting_participants \
         SET livekit_sid = $2, connected_at = now(), updated_at = now() \
         WHERE id = $1",
    )
    .bind(participant_id)
    .bind(sid)
    .execute(&mut *tx)
    .await?;

    crate::sessions::sync_running_session(tx, meeting_id).await?;

    crate::status_events::emit_roster_changed_to_all(tx, meeting_id).await?;

    let new_epoch = old_epoch.saturating_add(1);
    sqlx::query(
        "UPDATE meetings \
         SET empty_since = NULL, reap_epoch = $2, updated_at = now() \
         WHERE id = $1",
    )
    .bind(meeting_id)
    .bind(new_epoch)
    .execute(&mut *tx)
    .await?;

    let started_ms = started_at_ms.ok_or_else(|| MeetingError::Internal {
        cause: "live meeting missing started_at".to_owned(),
        retry: achilles_core::error::RetryClass::Refused,
    })?;
    schedule_reap(
        tx,
        meeting_id,
        host_org_id,
        old_epoch,
        new_epoch,
        started_ms.saturating_add(MAX_DURATION_MS),
    )
    .await?;

    Ok(())
}

async fn handle_participant_left(
    tx: &mut PgConnection,
    evt: &LiveKitWebhookEvent,
) -> Result<(), MeetingError> {
    let Some(room_name) = non_empty_room_name(evt) else {
        return Ok(());
    };
    let Some((participant_id, sid)) = participant_identity_and_sid(evt) else {
        return Ok(());
    };

    let m_row = sqlx::query(
        "SELECT id, host_org_id, status, reap_epoch, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms, \
                trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms \
         FROM meetings \
         WHERE livekit_room_name = $1 \
         FOR UPDATE",
    )
    .bind(room_name)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(m_row) = m_row else {
        return Ok(());
    };
    let meeting_id: Uuid = m_row.try_get("id")?;
    let host_org_id: Uuid = m_row.try_get("host_org_id")?;
    let status: String = m_row.try_get("status")?;
    let old_epoch: i32 = m_row.try_get("reap_epoch")?;
    let now_ms: i64 = m_row.try_get("now_ms")?;
    let started_at_ms: Option<i64> = m_row.try_get("started_at_ms")?;

    let current_sid: Option<Option<String>> = sqlx::query_scalar(
        "SELECT livekit_sid FROM meeting_participants WHERE id = $1 AND meeting_id = $2 FOR UPDATE",
    )
    .bind(participant_id)
    .bind(meeting_id)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(Some(stored_sid)) = current_sid else {
        return Ok(());
    };
    if stored_sid != sid {
        return Ok(());
    }

    sqlx::query(
        "UPDATE meeting_participants \
         SET livekit_sid = NULL, connected_at = NULL, updated_at = now() \
         WHERE id = $1",
    )
    .bind(participant_id)
    .execute(&mut *tx)
    .await?;

    crate::status_events::emit_roster_changed_to_all(tx, meeting_id).await?;

    let any_connected: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM meeting_participants \
             WHERE meeting_id = $1 AND connected_at IS NOT NULL \
         )",
    )
    .bind(meeting_id)
    .fetch_one(&mut *tx)
    .await?;

    if !any_connected && status == "live" {
        let new_epoch = old_epoch.saturating_add(1);
        sqlx::query(
            "UPDATE meetings \
             SET empty_since = now(), reap_epoch = $2, updated_at = now() \
             WHERE id = $1",
        )
        .bind(meeting_id)
        .bind(new_epoch)
        .execute(&mut *tx)
        .await?;

        let started_ms = started_at_ms.ok_or_else(|| MeetingError::Internal {
            cause: "live meeting missing started_at".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        })?;
        let deadline_ms = now_ms
            .saturating_add(EMPTY_REAP_MS)
            .min(started_ms.saturating_add(MAX_DURATION_MS));
        schedule_reap(
            tx,
            meeting_id,
            host_org_id,
            old_epoch,
            new_epoch,
            deadline_ms,
        )
        .await?;
    }

    Ok(())
}

async fn handle_room_finished(
    tx: &mut PgConnection,
    evt: &LiveKitWebhookEvent,
) -> Result<(), MeetingError> {
    let Some(room_name) = non_empty_room_name(evt) else {
        return Ok(());
    };

    let m_row = sqlx::query(
        "SELECT id, host_org_id, status, reap_epoch, \
                trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms \
         FROM meetings \
         WHERE livekit_room_name = $1 \
         FOR UPDATE",
    )
    .bind(room_name)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(m_row) = m_row else {
        return Ok(());
    };
    let meeting_id: Uuid = m_row.try_get("id")?;
    let host_org_id: Uuid = m_row.try_get("host_org_id")?;
    let status: String = m_row.try_get("status")?;
    let old_epoch: i32 = m_row.try_get("reap_epoch")?;
    let started_at_ms: Option<i64> = m_row.try_get("started_at_ms")?;

    if status != "live" {
        return Ok(());
    }

    let cleared = sqlx::query(
        "UPDATE meeting_participants \
         SET livekit_sid = NULL, connected_at = NULL, updated_at = now() \
         WHERE meeting_id = $1 AND connected_at IS NOT NULL",
    )
    .bind(meeting_id)
    .execute(&mut *tx)
    .await?;

    if cleared.rows_affected() > 0 {
        crate::status_events::emit_roster_changed_to_all(tx, meeting_id).await?;
    }

    let new_epoch = old_epoch.saturating_add(1);
    let empty_since_ms: i64 = sqlx::query_scalar(
        "UPDATE meetings \
         SET empty_since = COALESCE(empty_since, now()), reap_epoch = $2, updated_at = now() \
         WHERE id = $1 \
         RETURNING trunc(extract(epoch FROM empty_since) * 1000)::bigint",
    )
    .bind(meeting_id)
    .bind(new_epoch)
    .fetch_one(&mut *tx)
    .await?;

    let started_ms = started_at_ms.ok_or_else(|| MeetingError::Internal {
        cause: "live meeting missing started_at".to_owned(),
        retry: achilles_core::error::RetryClass::Refused,
    })?;
    let deadline_ms = empty_since_ms
        .saturating_add(EMPTY_REAP_MS)
        .min(started_ms.saturating_add(MAX_DURATION_MS));
    schedule_reap(
        tx,
        meeting_id,
        host_org_id,
        old_epoch,
        new_epoch,
        deadline_ms,
    )
    .await?;

    Ok(())
}
