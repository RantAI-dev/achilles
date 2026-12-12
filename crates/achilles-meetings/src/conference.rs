//! The real `ConferenceProvisioner` and `LiveMeetingAvailability` (W3-6) that `achilles-server` binds
//! for Calendar.

use std::collections::{HashMap, HashSet};
use std::str::FromStr;

use achilles_audit::{Actor, ActorType, AuditContext};
use achilles_auth::OrgRole;
use achilles_core::meetings::{
    AvailabilityError, BoxFuture, ConferenceError, ConferenceLink, ConferenceProvisioner,
    LiveMeetingAvailability, ProvisionConferenceRequest,
};
use achilles_db::jobs::cancel_job;
use achilles_perm::{ObjectRef, ObjectType, OrgId, PgTupleWriter, Relation, Tuple, TupleSubject};
use sqlx::{PgConnection, PgPool, Postgres, Row, Transaction};
use uuid::Uuid;

use crate::caller::subject_for;
use crate::error::MeetingError;
use crate::presence::{ReapClock, any_connected, restart_empty_timer};
use crate::queries::{
    KIND_REAP, find_active_org_members, reap_dedupe_key, schedule_delete_room,
    schedule_remove_participant,
};
use crate::validation::MAX_TITLE_CHARS;

const MAX_PROVISION_ATTEMPTS: usize = 3;

/// Makes the scheduled meeting behind a calendar event or series, keeps its roster in step with
/// the event's attendees, and applies a whole-event cancel: an idle meeting ends at once, while
/// a live one is only stamped `cancelled_at` and ends at its next close.
#[derive(Clone, Debug)]
pub struct MeetingsConferenceProvisioner {
    pool: PgPool,
    web_origin: String,
}

impl MeetingsConferenceProvisioner {
    /// `web_origin` is `ACHILLES_WEB_ORIGIN`; join URLs are `{web_origin}/meetings/{id}`.
    #[must_use]
    pub fn new(pool: PgPool, web_origin: impl Into<String>) -> Self {
        Self {
            pool,
            web_origin: web_origin.into(),
        }
    }

    fn join_url(&self, meeting_id: Uuid) -> String {
        let origin = self.web_origin.trim_end_matches('/');
        format!("{origin}/meetings/{meeting_id}")
    }
}

impl ConferenceProvisioner for MeetingsConferenceProvisioner {
    fn provision<'a>(
        &'a self,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        Box::pin(async move { provision_impl(self, request).await })
    }

    fn sync_roster<'a>(
        &'a self,
        meeting_id: Uuid,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move { sync_roster_impl(&self.pool, meeting_id, request).await })
    }

    fn cancel<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move { cancel_impl(&self.pool, org_id, meeting_id).await })
    }

    fn event_cancelled<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move { event_cancelled_impl(&self.pool, org_id, meeting_id).await })
    }
}

struct LockedMeeting {
    id: Uuid,
    status: String,
    host_user_id: Uuid,
    org_id: Option<Uuid>,
    calendar_event_id: Option<Uuid>,
    cancelled_stamp: bool,
    is_lobby_enabled: bool,
    livekit_room_name: String,
    reap_epoch: i32,
    started_at_ms: Option<i64>,
    now_ms: i64,
}

fn locked_meeting_from_row(row: &sqlx::postgres::PgRow) -> Result<LockedMeeting, ConferenceError> {
    Ok(LockedMeeting {
        id: row.try_get("id").map_err(db_err)?,
        status: row.try_get("status").map_err(db_err)?,
        host_user_id: row.try_get("host_user_id").map_err(db_err)?,
        org_id: row.try_get("org_id").map_err(db_err)?,
        calendar_event_id: row.try_get("calendar_event_id").map_err(db_err)?,
        cancelled_stamp: row.try_get("cancelled_stamp").map_err(db_err)?,
        is_lobby_enabled: row.try_get("is_lobby_enabled").map_err(db_err)?,
        livekit_room_name: row.try_get("livekit_room_name").map_err(db_err)?,
        reap_epoch: row.try_get("reap_epoch").map_err(db_err)?,
        started_at_ms: row.try_get("started_at_ms").map_err(db_err)?,
        now_ms: row.try_get("now_ms").map_err(db_err)?,
    })
}

struct ExistingParticipant {
    id: Uuid,
    participant_org_id: Uuid,
    user_id: Uuid,
    role: String,
    is_connected: bool,
}

/// Validates a provision or sync request and normalizes its roster: the trimmed title, the
/// sorted attendee ids without nils or the host, and every member id whose row must be locked.
fn normalize_request(
    request: &ProvisionConferenceRequest,
) -> Result<(String, Vec<Uuid>, Vec<Uuid>), ConferenceError> {
    if request.org_id.is_nil() {
        return Err(ConferenceError::Invalid(
            "org_id must not be nil".to_owned(),
        ));
    }
    if request.host_user_id.is_nil() {
        return Err(ConferenceError::Invalid(
            "host_user_id must not be nil".to_owned(),
        ));
    }
    if request.calendar_event_id.is_nil() {
        return Err(ConferenceError::Invalid(
            "calendar_event_id must not be nil".to_owned(),
        ));
    }
    let title = request.title.trim().to_owned();
    if title.is_empty() || title.chars().count() > MAX_TITLE_CHARS {
        return Err(ConferenceError::Invalid(
            "title must be between 1 and 200 characters".to_owned(),
        ));
    }

    let mut attendees: Vec<Uuid> = request
        .attendee_user_ids
        .iter()
        .copied()
        .filter(|id| !id.is_nil() && *id != request.host_user_id)
        .collect();
    attendees.sort();
    attendees.dedup();

    let mut member_ids = attendees.clone();
    member_ids.push(request.host_user_id);
    member_ids.sort();
    member_ids.dedup();
    Ok((title, attendees, member_ids))
}

async fn provision_impl(
    provisioner: &MeetingsConferenceProvisioner,
    request: ProvisionConferenceRequest,
) -> Result<ConferenceLink, ConferenceError> {
    let (title, attendees, member_ids) = normalize_request(&request)?;

    let mut tx = provisioner.pool.begin().await.map_err(db_err)?;

    // Lock order: org_members FOR SHARE (sorted), then meetings insert/select FOR UPDATE, then participants.
    let active_members = find_active_org_members(&mut tx, request.org_id, &member_ids, true)
        .await
        .map_err(meeting_err)?;
    let Some(&host_role) = active_members.get(&request.host_user_id) else {
        return Err(ConferenceError::Invalid(
            "host is not an active member of the organization".to_owned(),
        ));
    };
    if host_role == OrgRole::Guest {
        return Err(ConferenceError::Invalid(
            "guest cannot host a scheduled meeting".to_owned(),
        ));
    }

    let active_attendees: Vec<(Uuid, OrgRole)> = attendees
        .iter()
        .filter_map(|uid| active_members.get(uid).map(|role| (*uid, *role)))
        .collect();

    let (meeting, is_new) = insert_or_lock_meeting(
        &mut tx,
        request.org_id,
        request.host_user_id,
        request.calendar_event_id,
        &title,
    )
    .await?;

    if meeting.host_user_id != request.host_user_id {
        return Err(ConferenceError::Invalid(
            "host does not match existing meeting".to_owned(),
        ));
    }

    let org = OrgId::new(request.org_id).map_err(internal_err)?;
    let meeting_obj = ObjectRef::new(
        ObjectType::new("meeting").map_err(internal_err)?,
        meeting.id,
    )
    .map_err(internal_err)?;
    let host_rel = Relation::new("host").map_err(internal_err)?;
    let participant_rel = Relation::new("participant").map_err(internal_err)?;
    let ctx = AuditContext {
        actor: Actor::new(ActorType::User, request.host_user_id).map_err(internal_err)?,
        request_id: None,
    };

    if is_new {
        insert_new_roster(
            &mut tx,
            meeting.id,
            request.org_id,
            (request.host_user_id, host_role),
            &active_attendees,
            org,
            &ctx,
            &meeting_obj,
            &host_rel,
            &participant_rel,
        )
        .await?;
        crate::status_events::emit_status_changed(&mut tx, meeting.id)
            .await
            .map_err(meeting_err)?;
    } else {
        sync_existing_roster(
            &mut tx,
            &meeting,
            request.org_id,
            &title,
            &active_attendees,
            org,
            &ctx,
            &meeting_obj,
            &participant_rel,
        )
        .await?;
    }

    tx.commit().await.map_err(db_err)?;
    Ok(ConferenceLink {
        meeting_id: meeting.id,
        join_url: provisioner.join_url(meeting.id),
    })
}

/// The roster sync behind a calendar edit: reconciles an existing meeting only, in the same
/// lock order as `provision` (org members FOR SHARE sorted, then the meeting, then participants).
/// A missing, ended, other-org or wrong-event meeting, one stamped by a whole-event cancel, or
/// one with another host is left untouched, and nothing is ever created here. The host's role
/// and activity are intentionally not checked, unlike `provision`.
async fn sync_roster_impl(
    pool: &PgPool,
    meeting_id: Uuid,
    request: ProvisionConferenceRequest,
) -> Result<(), ConferenceError> {
    let (title, attendees, member_ids) = normalize_request(&request)?;

    let mut tx = pool.begin().await.map_err(db_err)?;

    let active_members = find_active_org_members(&mut tx, request.org_id, &member_ids, true)
        .await
        .map_err(meeting_err)?;
    let active_attendees: Vec<(Uuid, OrgRole)> = attendees
        .iter()
        .filter_map(|uid| active_members.get(uid).map(|role| (*uid, *role)))
        .collect();

    let maybe_row = sqlx::query(
        "SELECT id, status, host_user_id, org_id, calendar_event_id, \
                (cancelled_at IS NOT NULL) AS cancelled_stamp, \
                is_lobby_enabled, livekit_room_name, reap_epoch, \
                trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms \
         FROM meetings \
         WHERE id = $1 \
         FOR UPDATE",
    )
    .bind(meeting_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db_err)?;

    let Some(row) = maybe_row else {
        return Ok(());
    };
    let meeting = locked_meeting_from_row(&row)?;
    if meeting.org_id != Some(request.org_id)
        || meeting.status == "ended"
        || meeting.cancelled_stamp
        || meeting.calendar_event_id != Some(request.calendar_event_id)
        || meeting.host_user_id != request.host_user_id
    {
        return Ok(());
    }

    let org = OrgId::new(request.org_id).map_err(internal_err)?;
    let meeting_obj = ObjectRef::new(
        ObjectType::new("meeting").map_err(internal_err)?,
        meeting.id,
    )
    .map_err(internal_err)?;
    let participant_rel = Relation::new("participant").map_err(internal_err)?;
    let ctx = AuditContext {
        actor: Actor::new(ActorType::User, request.host_user_id).map_err(internal_err)?,
        request_id: None,
    };

    sync_existing_roster(
        &mut tx,
        &meeting,
        request.org_id,
        &title,
        &active_attendees,
        org,
        &ctx,
        &meeting_obj,
        &participant_rel,
    )
    .await?;

    tx.commit().await.map_err(db_err)?;
    Ok(())
}

async fn insert_or_lock_meeting(
    tx: &mut Transaction<'_, Postgres>,
    org_id: Uuid,
    host_user_id: Uuid,
    calendar_event_id: Uuid,
    title: &str,
) -> Result<(LockedMeeting, bool), ConferenceError> {
    for _ in 0..MAX_PROVISION_ATTEMPTS {
        let candidate_id = Uuid::now_v7();
        let room_name = format!("m_{candidate_id}");
        sqlx::query(
            "INSERT INTO meetings \
                 (id, org_id, host_org_id, host_user_id, kind, status, title, calendar_event_id, livekit_room_name) \
             VALUES ($1, $2, $2, $3, 'scheduled', 'idle', $4, $5, $6) \
             ON CONFLICT (org_id, calendar_event_id) \
                 WHERE calendar_event_id IS NOT NULL AND status <> 'ended' \
             DO NOTHING",
        )
        .bind(candidate_id)
        .bind(org_id)
        .bind(host_user_id)
        .bind(title)
        .bind(calendar_event_id)
        .bind(&room_name)
        .execute(&mut **tx)
        .await
        .map_err(db_err)?;

        let maybe_row = sqlx::query(
            "SELECT id, status, host_user_id, org_id, calendar_event_id, \
                    (cancelled_at IS NOT NULL) AS cancelled_stamp, \
                    is_lobby_enabled, livekit_room_name, reap_epoch, \
                    trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms, \
                    trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms \
             FROM meetings \
             WHERE org_id = $1 AND calendar_event_id = $2 AND status <> 'ended' \
             FOR UPDATE",
        )
        .bind(org_id)
        .bind(calendar_event_id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(db_err)?;

        if let Some(row) = maybe_row {
            let locked = locked_meeting_from_row(&row)?;
            let id = locked.id;
            return Ok((locked, id == candidate_id));
        }
    }

    Err(ConferenceError::Internal(
        "meeting could not be locked after concurrent cancel".to_owned(),
    ))
}

#[allow(clippy::too_many_arguments, reason = "transaction roster helper")]
async fn insert_new_roster(
    tx: &mut Transaction<'_, Postgres>,
    meeting_id: Uuid,
    org_id: Uuid,
    host: (Uuid, OrgRole),
    attendees: &[(Uuid, OrgRole)],
    org: OrgId,
    ctx: &AuditContext,
    meeting_obj: &ObjectRef,
    host_rel: &Relation,
    participant_rel: &Relation,
) -> Result<(), ConferenceError> {
    sqlx::query(
        "INSERT INTO meeting_participants \
             (id, meeting_id, participant_org_id, user_id, role, admission_state) \
         VALUES ($1, $2, $3, $4, 'host', 'admitted')",
    )
    .bind(Uuid::now_v7())
    .bind(meeting_id)
    .bind(org_id)
    .bind(host.0)
    .execute(&mut **tx)
    .await
    .map_err(db_err)?;

    for (uid, _) in attendees {
        sqlx::query(
            "INSERT INTO meeting_participants \
                 (id, meeting_id, participant_org_id, user_id, role, admission_state) \
             VALUES ($1, $2, $3, $4, 'participant', 'admitted')",
        )
        .bind(Uuid::now_v7())
        .bind(meeting_id)
        .bind(org_id)
        .bind(uid)
        .execute(&mut **tx)
        .await
        .map_err(db_err)?;
    }

    let host_subject = subject_for(host.0, host.1).map_err(meeting_err)?;
    let mut tuples = Vec::with_capacity(2 + attendees.len());
    tuples.push(Tuple {
        object: meeting_obj.clone(),
        relation: host_rel.clone(),
        subject: TupleSubject::Subject(host_subject),
    });
    tuples.push(Tuple {
        object: meeting_obj.clone(),
        relation: participant_rel.clone(),
        subject: TupleSubject::Subject(host_subject),
    });
    for (uid, role) in attendees {
        tuples.push(Tuple {
            object: meeting_obj.clone(),
            relation: participant_rel.clone(),
            subject: TupleSubject::Subject(subject_for(*uid, *role).map_err(meeting_err)?),
        });
    }
    PgTupleWriter::write(tx, org, ctx, &tuples)
        .await
        .map_err(internal_err)
}

#[allow(clippy::too_many_arguments, reason = "transaction roster sync helper")]
async fn sync_existing_roster(
    tx: &mut Transaction<'_, Postgres>,
    meeting: &LockedMeeting,
    org_id: Uuid,
    title: &str,
    active_attendees: &[(Uuid, OrgRole)],
    org: OrgId,
    ctx: &AuditContext,
    meeting_obj: &ObjectRef,
    participant_rel: &Relation,
) -> Result<(), ConferenceError> {
    sqlx::query("UPDATE meetings SET title = $2, updated_at = now() WHERE id = $1")
        .bind(meeting.id)
        .bind(title)
        .execute(&mut **tx)
        .await
        .map_err(db_err)?;

    let existing_rows = sqlx::query(
        "SELECT id, participant_org_id, user_id, role, (connected_at IS NOT NULL) AS is_connected \
         FROM meeting_participants \
         WHERE meeting_id = $1 \
         ORDER BY user_id ASC \
         FOR UPDATE",
    )
    .bind(meeting.id)
    .fetch_all(&mut **tx)
    .await
    .map_err(db_err)?;

    let mut existing = Vec::with_capacity(existing_rows.len());
    let mut existing_org_users = HashSet::with_capacity(existing_rows.len());
    for row in existing_rows {
        let participant_org_id: Uuid = row.try_get("participant_org_id").map_err(db_err)?;
        let user_id: Uuid = row.try_get("user_id").map_err(db_err)?;
        if participant_org_id == org_id {
            existing_org_users.insert(user_id);
        }
        existing.push(ExistingParticipant {
            id: row.try_get("id").map_err(db_err)?,
            participant_org_id,
            user_id,
            role: row.try_get("role").map_err(db_err)?,
            is_connected: row.try_get("is_connected").map_err(db_err)?,
        });
    }

    let admission_state = if meeting.is_lobby_enabled {
        "pending"
    } else {
        "admitted"
    };
    let mut tuples_to_write = Vec::new();
    let mut inserted_any = false;
    for (uid, role) in active_attendees {
        if existing_org_users.contains(uid) {
            continue;
        }
        inserted_any = true;
        sqlx::query(
            "INSERT INTO meeting_participants \
                 (id, meeting_id, participant_org_id, user_id, role, admission_state) \
             VALUES ($1, $2, $3, $4, 'participant', $5)",
        )
        .bind(Uuid::now_v7())
        .bind(meeting.id)
        .bind(org_id)
        .bind(uid)
        .bind(admission_state)
        .execute(&mut **tx)
        .await
        .map_err(db_err)?;
        tuples_to_write.push(Tuple {
            object: meeting_obj.clone(),
            relation: participant_rel.clone(),
            subject: TupleSubject::Subject(subject_for(*uid, *role).map_err(meeting_err)?),
        });
    }
    if !tuples_to_write.is_empty() {
        PgTupleWriter::write(tx, org, ctx, &tuples_to_write)
            .await
            .map_err(internal_err)?;
    }

    let wanted: HashSet<Uuid> = active_attendees.iter().map(|(uid, _)| *uid).collect();
    let removed: Vec<ExistingParticipant> = existing
        .into_iter()
        .filter(|p| {
            p.role != "host" && !(p.participant_org_id == org_id && wanted.contains(&p.user_id))
        })
        .collect();

    if removed.is_empty() {
        if inserted_any {
            crate::status_events::emit_roster_changed_to_all(tx, meeting.id)
                .await
                .map_err(meeting_err)?;
        }
        return Ok(());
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
        .execute(&mut **tx)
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

    Ok(())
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
        let role = OrgRole::from_str(&role_str)
            .map_err(|_| ConferenceError::Internal(format!("unknown org role: {role_str}")))?;
        map.insert(uid, role);
    }
    Ok(map)
}

struct CancelRow {
    status: String,
    host_org_id: Uuid,
    room_name: String,
    reap_epoch: i32,
}

/// Ends a meeting now (the shared end behind link removal and an idle calendar cancel):
/// a live meeting disconnects everyone, cancels its reap job and deletes its room; an idle
/// one simply ends. `mark_cancelled` also stamps `cancelled_at` on the idle branch.
async fn end_meeting_now_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    meeting_id: Uuid,
    row: &CancelRow,
    mark_cancelled: bool,
) -> Result<(), ConferenceError> {
    if row.status == "live" {
        sqlx::query(
            "UPDATE meeting_participants \
             SET livekit_sid = NULL, connected_at = NULL, updated_at = now() \
             WHERE meeting_id = $1 AND connected_at IS NOT NULL",
        )
        .bind(meeting_id)
        .execute(&mut **tx)
        .await
        .map_err(db_err)?;

        sqlx::query(
            "UPDATE meetings \
             SET status = 'ended', ended_at = now(), end_reason = 'host_ended', \
                 empty_since = NULL, reap_epoch = reap_epoch + 1, updated_at = now() \
             WHERE id = $1",
        )
        .bind(meeting_id)
        .execute(&mut **tx)
        .await
        .map_err(db_err)?;

        cancel_job(
            tx,
            row.host_org_id,
            KIND_REAP,
            &reap_dedupe_key(meeting_id, row.reap_epoch),
        )
        .await
        .map_err(db_err)?;

        schedule_delete_room(tx, meeting_id, row.host_org_id, &row.room_name)
            .await
            .map_err(db_err)?;
    } else {
        sqlx::query(
            "UPDATE meetings \
             SET status = 'ended', ended_at = now(), end_reason = 'host_ended', \
                 cancelled_at = CASE WHEN $2 THEN now() ELSE cancelled_at END, \
                 updated_at = now() \
             WHERE id = $1",
        )
        .bind(meeting_id)
        .bind(mark_cancelled)
        .execute(&mut **tx)
        .await
        .map_err(db_err)?;
    }

    crate::status_events::emit_status_changed(tx, meeting_id)
        .await
        .map_err(meeting_err)?;

    Ok(())
}

async fn lock_meeting_for_cancel(
    tx: &mut Transaction<'_, Postgres>,
    org_id: Uuid,
    meeting_id: Uuid,
) -> Result<Option<CancelRow>, ConferenceError> {
    let maybe_row = sqlx::query(
        "SELECT status, host_org_id, livekit_room_name, reap_epoch \
         FROM meetings \
         WHERE id = $1 AND org_id = $2 \
         FOR UPDATE",
    )
    .bind(meeting_id)
    .bind(org_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(db_err)?;

    let Some(row) = maybe_row else {
        return Ok(None);
    };
    Ok(Some(CancelRow {
        status: row.try_get("status").map_err(db_err)?,
        host_org_id: row.try_get("host_org_id").map_err(db_err)?,
        room_name: row.try_get("livekit_room_name").map_err(db_err)?,
        reap_epoch: row.try_get("reap_epoch").map_err(db_err)?,
    }))
}

async fn cancel_impl(pool: &PgPool, org_id: Uuid, meeting_id: Uuid) -> Result<(), ConferenceError> {
    if org_id.is_nil() || meeting_id.is_nil() {
        return Ok(());
    }

    let mut tx = pool.begin().await.map_err(db_err)?;
    let Some(row) = lock_meeting_for_cancel(&mut tx, org_id, meeting_id).await? else {
        return Ok(());
    };
    if row.status == "ended" {
        return Ok(());
    }

    end_meeting_now_in_tx(&mut tx, meeting_id, &row, false).await?;

    tx.commit().await.map_err(db_err)?;
    Ok(())
}

async fn event_cancelled_impl(
    pool: &PgPool,
    org_id: Uuid,
    meeting_id: Uuid,
) -> Result<(), ConferenceError> {
    if org_id.is_nil() || meeting_id.is_nil() {
        return Ok(());
    }

    let mut tx = pool.begin().await.map_err(db_err)?;
    let Some(row) = lock_meeting_for_cancel(&mut tx, org_id, meeting_id).await? else {
        return Ok(());
    };

    match row.status.as_str() {
        "ended" => Ok(()),
        "live" => {
            // The session runs on untouched; the mark makes its eventual close end the
            // meeting for good. A repeat cancel changes nothing.
            sqlx::query(
                "UPDATE meetings \
                 SET cancelled_at = now(), updated_at = now() \
                 WHERE id = $1 AND cancelled_at IS NULL",
            )
            .bind(meeting_id)
            .execute(&mut *tx)
            .await
            .map_err(db_err)?;
            tx.commit().await.map_err(db_err)?;
            Ok(())
        }
        _ => {
            end_meeting_now_in_tx(&mut tx, meeting_id, &row, true).await?;
            tx.commit().await.map_err(db_err)?;
            Ok(())
        }
    }
}

/// Reads who is connected to a live meeting now, for profile-card availability.
#[derive(Clone, Debug)]
pub struct PgLiveMeetingAvailability {
    pool: PgPool,
}

impl PgLiveMeetingAvailability {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl LiveMeetingAvailability for PgLiveMeetingAvailability {
    fn users_in_meeting<'a>(
        &'a self,
        org_id: Uuid,
        user_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, AvailabilityError>> {
        Box::pin(async move {
            if user_ids.is_empty() {
                return Ok(Vec::new());
            }
            sqlx::query_scalar::<_, Uuid>(
                "SELECT DISTINCT mp.user_id \
                 FROM meeting_participants mp \
                 JOIN meetings m ON m.id = mp.meeting_id \
                 WHERE mp.participant_org_id = $1 \
                   AND mp.user_id = ANY($2) \
                   AND mp.connected_at IS NOT NULL \
                   AND m.status = 'live' \
                   AND (m.org_id IS NULL OR m.org_id = $1) \
                 ORDER BY mp.user_id ASC",
            )
            .bind(org_id)
            .bind(user_ids)
            .fetch_all(&self.pool)
            .await
            .map_err(|err| AvailabilityError(err.to_string()))
        })
    }
}

fn db_err(err: sqlx::Error) -> ConferenceError {
    ConferenceError::Internal(err.to_string())
}

fn internal_err(err: impl std::fmt::Display) -> ConferenceError {
    ConferenceError::Internal(err.to_string())
}

fn meeting_err(err: MeetingError) -> ConferenceError {
    ConferenceError::Internal(err.to_string())
}
