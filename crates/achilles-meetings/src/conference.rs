//! The real `ConferenceProvisioner` and `LiveMeetingAvailability` (W3-6) that `achilles-server` binds
//! for Calendar.

use std::collections::HashSet;
use std::sync::Arc;

use achilles_audit::{Actor, ActorType, AuditContext};
use achilles_auth::OrgRole;
use achilles_core::meetings::{
    AvailabilityError, BoxFuture, CalendarNotice, ConferenceError, ConferenceLink,
    ConferenceProvisioner, KIND_CALENDAR_NOTICE, LinkedMeetingReader, LiveMeetingAvailability,
    MeetingEnd, ProvisionConferenceRequest, not_stored_dedupe_key,
};
use achilles_db::jobs::{NewScheduledJob, cancel_job, schedule_job};
use achilles_perm::{ObjectRef, ObjectType, OrgId, PgTupleWriter, Relation, Tuple, TupleSubject};
use sqlx::{PgConnection, PgPool, Postgres, Row, Transaction};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::admission::{AdmissionWrite, NewParticipant, write_admission};
use crate::calendar_notice::settle_on;
use crate::caller::subject_for;
use crate::error::MeetingError;
use crate::queries::{KIND_REAP, find_active_org_members, reap_dedupe_key, schedule_delete_room};
use crate::roster::{evict_removed_participants, load_existing_participants};
use crate::types::{AdmissionState, ParticipantRole};
use crate::validation::MAX_TITLE_CHARS;

const MAX_PROVISION_ATTEMPTS: usize = 3;

/// Makes the scheduled meeting behind a calendar event or series, keeps its roster in step with
/// the event's attendees, and applies a whole-event cancel: an idle meeting ends at once, while
/// a live one is only stamped `cancelled_at` and ends at its next close.
#[derive(Clone)]
pub struct MeetingsConferenceProvisioner {
    pool: PgPool,
    web_origin: String,
    reader: Option<std::sync::Arc<dyn LinkedMeetingReader<PgConnection>>>,
    outbox_wake: Option<Arc<Notify>>,
}

impl std::fmt::Debug for MeetingsConferenceProvisioner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MeetingsConferenceProvisioner")
            .field("pool", &self.pool)
            .field("web_origin", &self.web_origin)
            .field("reader_bound", &self.reader.is_some())
            .finish()
    }
}

impl MeetingsConferenceProvisioner {
    /// `web_origin` is `ACHILLES_WEB_ORIGIN`; join URLs are `{web_origin}/meetings/{id}`.
    #[must_use]
    pub fn new(pool: PgPool, web_origin: impl Into<String>) -> Self {
        Self {
            pool,
            web_origin: web_origin.into(),
            reader: None,
            outbox_wake: None,
        }
    }

    /// Binds the shared outbox dispatcher wake, notified after a commit that deleted tuples.
    #[must_use]
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    fn wake_outbox(&self) {
        if let Some(wake) = &self.outbox_wake {
            wake.notify_one();
        }
    }

    /// Binds the calendar reader: `deliver` and `sync_roster` then settle against
    /// the calendar in their own transaction, and a new meeting gets a durable
    /// `NotStored` notice. Unbound, everything behaves as before.
    #[must_use]
    pub fn with_calendar(
        mut self,
        reader: std::sync::Arc<dyn LinkedMeetingReader<PgConnection>>,
    ) -> Self {
        self.reader = Some(reader);
        self
    }

    /// Runs one notice through the settle in its own transaction.
    async fn settle_in_tx(
        &self,
        org_id: Uuid,
        notice: &CalendarNotice,
    ) -> Result<(), ConferenceError> {
        let Some(reader) = &self.reader else {
            return Ok(());
        };
        let mut tx = achilles_db::begin_request(&self.pool)
            .await
            .map_err(db_err)?;
        settle_on(&mut tx, reader.as_ref(), org_id, notice, false).await?;
        tx.commit().await.map_err(db_err)?;
        self.wake_outbox();
        Ok(())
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
        Box::pin(async move {
            if self.reader.is_some() {
                // Bound: the pushed title and roster are ignored; the calendar is
                // read again inside the settle.
                let notice = CalendarNotice {
                    meeting_id,
                    ended: None,
                };
                return self.settle_in_tx(request.org_id, &notice).await;
            }
            sync_roster_impl(self, meeting_id, request).await
        })
    }

    fn deliver<'a>(
        &'a self,
        org_id: Uuid,
        notice: CalendarNotice,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move {
            if self.reader.is_some() {
                return self.settle_in_tx(org_id, &notice).await;
            }
            match notice.ended {
                Some(MeetingEnd::LinkRemoved | MeetingEnd::NotStored) => {
                    cancel_impl(&self.pool, org_id, notice.meeting_id).await
                }
                Some(MeetingEnd::EventCancelled { .. }) => {
                    event_cancelled_impl(&self.pool, org_id, notice.meeting_id).await
                }
                None => Ok(()),
            }
        })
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

pub(crate) struct LockedMeeting {
    pub(crate) id: Uuid,
    pub(crate) status: String,
    pub(crate) host_user_id: Uuid,
    pub(crate) host_org_id: Uuid,
    pub(crate) org_id: Option<Uuid>,
    pub(crate) calendar_event_id: Option<Uuid>,
    pub(crate) cancelled_stamp: bool,
    pub(crate) is_lobby_enabled: bool,
    pub(crate) livekit_room_name: String,
    pub(crate) reap_epoch: i32,
    pub(crate) started_at_ms: Option<i64>,
    pub(crate) now_ms: i64,
}

/// The meeting row locked FOR UPDATE, with every field the roster and ending
/// helpers read, or `None` when it does not exist.
pub(crate) async fn lock_meeting_for_update(
    conn: &mut PgConnection,
    meeting_id: Uuid,
) -> Result<Option<LockedMeeting>, ConferenceError> {
    let maybe_row = sqlx::query(
        "SELECT id, status, host_user_id, host_org_id, org_id, calendar_event_id, \
                (cancelled_at IS NOT NULL) AS cancelled_stamp, \
                is_lobby_enabled, livekit_room_name, reap_epoch, \
                trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms \
         FROM meetings \
         WHERE id = $1 \
         FOR UPDATE",
    )
    .bind(meeting_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    match maybe_row {
        Some(row) => Ok(Some(locked_meeting_from_row(&row)?)),
        None => Ok(None),
    }
}

pub(crate) fn locked_meeting_from_row(
    row: &sqlx::postgres::PgRow,
) -> Result<LockedMeeting, ConferenceError> {
    Ok(LockedMeeting {
        id: row.try_get("id").map_err(db_err)?,
        status: row.try_get("status").map_err(db_err)?,
        host_user_id: row.try_get("host_user_id").map_err(db_err)?,
        host_org_id: row.try_get("host_org_id").map_err(db_err)?,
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

/// The trimmed meeting title: 1 to 200 characters after trimming. Provision, sync and the
/// calendar notice settle all apply this one check to the title they write.
pub(crate) fn checked_title(raw: &str) -> Result<String, ConferenceError> {
    let title = raw.trim().to_owned();
    if title.is_empty() || title.chars().count() > MAX_TITLE_CHARS {
        return Err(ConferenceError::Invalid(
            "title must be between 1 and 200 characters".to_owned(),
        ));
    }
    Ok(title)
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
    let title = checked_title(&request.title)?;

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

/// The perm/audit values a roster write for one meeting needs, built once for provision,
/// sync and settle alike.
pub(crate) struct RosterContext {
    pub(crate) org: OrgId,
    pub(crate) ctx: AuditContext,
    pub(crate) meeting_obj: ObjectRef,
    pub(crate) host_rel: Relation,
    pub(crate) participant_rel: Relation,
}

pub(crate) fn roster_context(
    meeting_id: Uuid,
    org_id: Uuid,
    host_user_id: Uuid,
) -> Result<RosterContext, ConferenceError> {
    Ok(RosterContext {
        org: OrgId::new(org_id).map_err(internal_err)?,
        ctx: AuditContext {
            actor: Actor::new(ActorType::User, host_user_id).map_err(internal_err)?,
            request_id: None,
        },
        meeting_obj: ObjectRef::new(
            ObjectType::new("meeting").map_err(internal_err)?,
            meeting_id,
        )
        .map_err(internal_err)?,
        host_rel: Relation::new("host").map_err(internal_err)?,
        participant_rel: Relation::new("participant").map_err(internal_err)?,
    })
}

async fn provision_impl(
    provisioner: &MeetingsConferenceProvisioner,
    request: ProvisionConferenceRequest,
) -> Result<ConferenceLink, ConferenceError> {
    let (title, attendees, member_ids) = normalize_request(&request)?;

    let mut tx = achilles_db::begin_request(&provisioner.pool)
        .await
        .map_err(db_err)?;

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

    let rc = roster_context(meeting.id, request.org_id, request.host_user_id)?;

    let mut synced_existing = false;
    if is_new {
        insert_new_roster(
            &mut tx,
            meeting.id,
            request.org_id,
            (request.host_user_id, host_role),
            &active_attendees,
            rc.org,
            &rc.ctx,
            &rc.meeting_obj,
            &rc.host_rel,
            &rc.participant_rel,
        )
        .await?;
        crate::status_events::emit_status_changed(&mut tx, meeting.id)
            .await
            .map_err(meeting_err)?;
        if provisioner.reader.is_some() {
            // A process that dies before the calendar stores the link must leave
            // no orphan: the notice ends this meeting if it is still unlinked
            // when it runs (the calendar cancels it once it stores the link).
            let payload = serde_json::to_value(CalendarNotice {
                meeting_id: meeting.id,
                ended: Some(MeetingEnd::NotStored),
            })
            .map_err(internal_err)?;
            schedule_job(
                &mut tx,
                &NewScheduledJob {
                    id: Uuid::now_v7(),
                    org_id: request.org_id,
                    kind: KIND_CALENDAR_NOTICE.to_owned(),
                    run_at_ms: meeting.now_ms.saturating_add(60_000),
                    payload,
                    dedupe_key: Some(not_stored_dedupe_key(meeting.id)),
                },
            )
            .await
            .map_err(db_err)?;
        }
    } else if provisioner.reader.is_some() {
        // Bound and existing: the host checks above stand, but no roster write
        // and no settle here; the store that follows carries its own notice.
    } else {
        synced_existing = true;
        sync_existing_roster(
            &mut tx,
            &meeting,
            request.org_id,
            &title,
            &active_attendees,
            rc.org,
            &rc.ctx,
            &rc.meeting_obj,
            &rc.participant_rel,
        )
        .await?;
    }

    tx.commit().await.map_err(db_err)?;
    if synced_existing {
        provisioner.wake_outbox();
    }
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
    provisioner: &MeetingsConferenceProvisioner,
    meeting_id: Uuid,
    request: ProvisionConferenceRequest,
) -> Result<(), ConferenceError> {
    let (title, attendees, member_ids) = normalize_request(&request)?;

    let mut tx = achilles_db::begin_request(&provisioner.pool)
        .await
        .map_err(db_err)?;

    let active_members = find_active_org_members(&mut tx, request.org_id, &member_ids, true)
        .await
        .map_err(meeting_err)?;
    let active_attendees: Vec<(Uuid, OrgRole)> = attendees
        .iter()
        .filter_map(|uid| active_members.get(uid).map(|role| (*uid, *role)))
        .collect();

    let Some(meeting) = lock_meeting_for_update(&mut tx, meeting_id).await? else {
        return Ok(());
    };
    if meeting.org_id != Some(request.org_id)
        || meeting.status == "ended"
        || meeting.cancelled_stamp
        || meeting.calendar_event_id != Some(request.calendar_event_id)
        || meeting.host_user_id != request.host_user_id
    {
        return Ok(());
    }

    let rc = roster_context(meeting.id, request.org_id, request.host_user_id)?;

    sync_existing_roster(
        &mut tx,
        &meeting,
        request.org_id,
        &title,
        &active_attendees,
        rc.org,
        &rc.ctx,
        &rc.meeting_obj,
        &rc.participant_rel,
    )
    .await?;

    tx.commit().await.map_err(db_err)?;
    provisioner.wake_outbox();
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
            "SELECT id, status, host_user_id, host_org_id, org_id, calendar_event_id, \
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

    Err(ConferenceError::Internal {
        message: "meeting could not be locked after concurrent cancel".to_owned(),
        retry: achilles_core::error::RetryClass::Refused,
    })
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
    let mut rows = Vec::with_capacity(1 + attendees.len());
    rows.push(NewParticipant {
        id: Uuid::now_v7(),
        org_id,
        user_id: host.0,
        role: ParticipantRole::Host,
        state: AdmissionState::Admitted,
    });
    for (uid, _) in attendees {
        rows.push(NewParticipant {
            id: Uuid::now_v7(),
            org_id,
            user_id: *uid,
            role: ParticipantRole::Participant,
            state: AdmissionState::Admitted,
        });
    }
    write_admission(tx, meeting_id, AdmissionWrite::Add(&rows))
        .await
        .map_err(db_err)?;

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
        .map_err(perm_err)
}

#[allow(clippy::too_many_arguments, reason = "transaction roster sync helper")]
pub(crate) async fn sync_existing_roster(
    tx: &mut PgConnection,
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
        .execute(&mut *tx)
        .await
        .map_err(db_err)?;

    let existing = load_existing_participants(tx, meeting.id).await?;
    let existing_org_users: HashSet<Uuid> = existing
        .iter()
        .filter(|p| p.participant_org_id == org_id)
        .map(|p| p.user_id)
        .collect();

    let admission_state = if meeting.is_lobby_enabled {
        AdmissionState::Pending
    } else {
        AdmissionState::Admitted
    };
    let mut new_rows = Vec::new();
    let mut tuples_to_write = Vec::new();
    let mut inserted_any = false;
    for (uid, role) in active_attendees {
        if existing_org_users.contains(uid) {
            continue;
        }
        inserted_any = true;
        new_rows.push(NewParticipant {
            id: Uuid::now_v7(),
            org_id,
            user_id: *uid,
            role: ParticipantRole::Participant,
            state: admission_state,
        });
        tuples_to_write.push(Tuple {
            object: meeting_obj.clone(),
            relation: participant_rel.clone(),
            subject: TupleSubject::Subject(subject_for(*uid, *role).map_err(meeting_err)?),
        });
    }
    if !new_rows.is_empty() {
        write_admission(tx, meeting.id, AdmissionWrite::Add(&new_rows))
            .await
            .map_err(db_err)?;
    }
    if !tuples_to_write.is_empty() {
        PgTupleWriter::write(tx, org, ctx, &tuples_to_write)
            .await
            .map_err(perm_err)?;
    }

    let wanted: HashSet<Uuid> = active_attendees.iter().map(|(uid, _)| *uid).collect();
    let removed_any = evict_removed_participants(
        tx,
        meeting,
        org_id,
        &wanted,
        org,
        ctx,
        meeting_obj,
        participant_rel,
    )
    .await?;
    if !removed_any && inserted_any {
        crate::status_events::emit_roster_changed_to_all(tx, meeting.id)
            .await
            .map_err(meeting_err)?;
    }
    Ok(())
}

pub(crate) struct CancelRow {
    pub(crate) status: String,
    pub(crate) host_org_id: Uuid,
    pub(crate) room_name: String,
    pub(crate) reap_epoch: i32,
}

impl From<&LockedMeeting> for CancelRow {
    fn from(meeting: &LockedMeeting) -> Self {
        Self {
            status: meeting.status.clone(),
            host_org_id: meeting.host_org_id,
            room_name: meeting.livekit_room_name.clone(),
            reap_epoch: meeting.reap_epoch,
        }
    }
}

/// Ends a meeting now (the shared end behind link removal and an idle calendar cancel):
/// a live meeting disconnects everyone, cancels its reap job and deletes its room; an idle
/// one simply ends. `mark_cancelled` also stamps `cancelled_at` on the idle branch.
pub(crate) async fn end_meeting_now_in_tx(
    tx: &mut PgConnection,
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
        .execute(&mut *tx)
        .await
        .map_err(db_err)?;

        sqlx::query(
            "UPDATE meetings \
             SET status = 'ended', ended_at = now(), end_reason = 'host_ended', \
                 empty_since = NULL, reap_epoch = reap_epoch + 1, updated_at = now() \
             WHERE id = $1",
        )
        .bind(meeting_id)
        .execute(&mut *tx)
        .await
        .map_err(db_err)?;

        crate::recordings::stop_active_recording_in_tx(tx, meeting_id)
            .await
            .map_err(meeting_err)?;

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
        .execute(&mut *tx)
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

    let mut tx = achilles_db::begin_request(pool).await.map_err(db_err)?;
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

    let mut tx = achilles_db::begin_request(pool).await.map_err(db_err)?;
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

pub(crate) fn db_err(err: sqlx::Error) -> ConferenceError {
    ConferenceError::Internal {
        retry: achilles_db::retry_class(&err),
        message: err.to_string(),
    }
}

pub(crate) fn internal_err(err: impl std::fmt::Display) -> ConferenceError {
    ConferenceError::Internal {
        message: err.to_string(),
        retry: achilles_core::error::RetryClass::Refused,
    }
}

/// A permission-engine failure from a tuple write: a storage failure keeps the
/// class computed where its database error was known, so a failover here
/// reruns like every other statement of the caller's transaction.
pub(crate) fn perm_err(err: achilles_perm::PermError) -> ConferenceError {
    match err {
        achilles_perm::PermError::Storage { cause, retry } => ConferenceError::Internal {
            message: cause,
            retry,
        },
        other => ConferenceError::Internal {
            message: other.to_string(),
            retry: achilles_core::error::RetryClass::Refused,
        },
    }
}

pub(crate) fn meeting_err(err: MeetingError) -> ConferenceError {
    match err {
        MeetingError::Internal { cause, retry } => ConferenceError::Internal {
            message: cause,
            retry,
        },
        other => ConferenceError::Internal {
            message: other.to_string(),
            retry: achilles_core::error::RetryClass::Refused,
        },
    }
}
