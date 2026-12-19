//! Participant loading and eviction shared by the roster sync and the calendar
//! notice settle: who is on a meeting, and removing whoever a new roster (or a
//! cancel's last roster) leaves out, with the same live-call eviction either way.

use std::collections::{HashMap, HashSet};
use std::str::FromStr;

use achilles_audit::AuditContext;
use achilles_auth::OrgRole;
use achilles_core::meetings::ConferenceError;
use achilles_perm::{ObjectRef, OrgId, PgTupleWriter, Relation, Tuple, TupleSubject};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::caller::subject_for;
use crate::conference::{LockedMeeting, db_err, internal_err, meeting_err};
use crate::presence::{ReapClock, any_connected, restart_empty_timer};
use crate::queries::schedule_remove_participant;

pub(crate) struct ExistingParticipant {
    pub(crate) id: Uuid,
    pub(crate) participant_org_id: Uuid,
    pub(crate) user_id: Uuid,
    pub(crate) role: String,
    pub(crate) is_connected: bool,
}

/// Every participant row of `meeting_id`, locked FOR UPDATE in user order.
pub(crate) async fn load_existing_participants(
    tx: &mut PgConnection,
    meeting_id: Uuid,
) -> Result<Vec<ExistingParticipant>, ConferenceError> {
    let rows = sqlx::query(
        "SELECT id, participant_org_id, user_id, role, (connected_at IS NOT NULL) AS is_connected \
         FROM meeting_participants \
         WHERE meeting_id = $1 \
         ORDER BY user_id ASC \
         FOR UPDATE",
    )
    .bind(meeting_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(db_err)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(ExistingParticipant {
            id: row.try_get("id").map_err(db_err)?,
            participant_org_id: row.try_get("participant_org_id").map_err(db_err)?,
            user_id: row.try_get("user_id").map_err(db_err)?,
            role: row.try_get("role").map_err(db_err)?,
            is_connected: row.try_get("is_connected").map_err(db_err)?,
        });
    }
    Ok(out)
}

/// Removes every non-host participant outside `wanted` (in `org_id`): participant
/// tuples and rows go, live removals are scheduled and the empty timer restarts when
/// the last connected person leaves, and the roster change is emitted. Adds nobody.
/// Answers whether anyone was removed.
#[allow(clippy::too_many_arguments, reason = "transaction roster helper")]
pub(crate) async fn evict_removed_participants(
    tx: &mut PgConnection,
    meeting: &LockedMeeting,
    org_id: Uuid,
    wanted: &HashSet<Uuid>,
    org: OrgId,
    ctx: &AuditContext,
    meeting_obj: &ObjectRef,
    participant_rel: &Relation,
) -> Result<bool, ConferenceError> {
    let existing = load_existing_participants(tx, meeting.id).await?;
    let removed: Vec<ExistingParticipant> = existing
        .into_iter()
        .filter(|p| {
            p.role != "host" && !(p.participant_org_id == org_id && wanted.contains(&p.user_id))
        })
        .collect();
    if removed.is_empty() {
        return Ok(false);
    }

    let removed_user_ids: Vec<Uuid> = removed.iter().map(|p| p.user_id).collect();
    let role_map = load_member_roles(&mut *tx, org_id, &removed_user_ids).await?;

    let mut tuples_to_delete = Vec::with_capacity(removed.len());
    for p in &removed {
        if let Some(&role) = role_map.get(&p.user_id) {
            tuples_to_delete.push(Tuple {
                object: meeting_obj.clone(),
                relation: participant_rel.clone(),
                subject: TupleSubject::Subject(subject_for(p.user_id, role).map_err(meeting_err)?),
            });
        }
    }
    if !tuples_to_delete.is_empty() {
        PgTupleWriter::delete(tx, org, ctx, &tuples_to_delete)
            .await
            .map_err(internal_err)?;
    }

    let removed_ids: Vec<Uuid> = removed.iter().map(|p| p.id).collect();
    sqlx::query("DELETE FROM meeting_participants WHERE id = ANY($1)")
        .bind(&removed_ids)
        .execute(&mut *tx)
        .await
        .map_err(db_err)?;

    if meeting.status == "live" {
        let mut any_was_connected = false;
        for p in &removed {
            any_was_connected |= p.is_connected;
            schedule_remove_participant(
                tx,
                meeting.id,
                org_id,
                &meeting.livekit_room_name,
                &p.id.hyphenated().to_string(),
                false,
            )
            .await
            .map_err(db_err)?;
        }
        if any_was_connected && !any_connected(tx, meeting.id).await.map_err(db_err)? {
            restart_empty_timer(
                tx,
                meeting.id,
                &ReapClock {
                    host_org_id: org_id,
                    reap_epoch: meeting.reap_epoch,
                    now_ms: meeting.now_ms,
                    started_at_ms: meeting.started_at_ms,
                },
            )
            .await
            .map_err(meeting_err)?;
        }
    }

    crate::status_events::emit_roster_changed_to_all(tx, meeting.id)
        .await
        .map_err(meeting_err)?;

    Ok(true)
}

async fn load_member_roles(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_ids: &[Uuid],
) -> Result<HashMap<Uuid, OrgRole>, ConferenceError> {
    if user_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query_as::<_, (Uuid, String)>(
        "SELECT user_id, role FROM org_members WHERE org_id = $1 AND user_id = ANY($2)",
    )
    .bind(org_id)
    .bind(user_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    let mut map = HashMap::with_capacity(rows.len());
    for (uid, role_str) in rows {
        let role = OrgRole::from_str(&role_str).map_err(|_| ConferenceError::Internal {
            message: format!("unknown org role: {role_str}"),
            retry: achilles_core::error::RetryClass::Refused,
        })?;
        map.insert(uid, role);
    }
    Ok(map)
}
