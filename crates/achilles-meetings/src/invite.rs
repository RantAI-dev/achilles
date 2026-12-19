//! Adding people to an existing meeting: `POST /v1/meetings/{id}/participants`
//! (docs/calendar-meetings.md "Meetings"). Only the host adds, and only active members of the
//! caller's own org.

use std::collections::{HashMap, HashSet};

use achilles_audit::{AuditEvent, Outcome};
use achilles_perm::{ObjectRef, ObjectType, PgTupleWriter, Relation, Tuple, TupleSubject};
use serde_json::json;
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

use crate::admission::{AdmissionWrite, NewParticipant, write_admission};
use crate::caller::{Caller, subject_for};
use crate::error::MeetingError;
use crate::invite_events::{emit_meeting_invited, emit_roster_changed};
use crate::queries::{FetchedMeetingDetail, fetch_meeting_detail, find_active_org_members};
use crate::service::MeetingService;
use crate::types::{AdmissionState, MeetingDetail, MeetingKind, MeetingStatus, ParticipantRole};
use crate::validation::{field_error, validate_add_user_ids};

/// A meeting holds at most this many `meeting_participants` rows, the host included. It matches
/// the calendar attendee limit and the create limit (99 invitees plus the host).
const MAX_ROSTER_ROWS: usize = 100;

/// Body of `POST /v1/meetings/{id}/participants`, before validation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AddParticipantsInput {
    /// Raw user ids as the client sent them.
    pub user_ids: Vec<String>,
}

/// One roster row, read under the meeting's row lock.
struct RosterRow {
    user_id: Uuid,
    org_id: Uuid,
    state: String,
}

impl MeetingService {
    /// Adds people to a meeting the caller hosts. A person already admitted, pending or waiting is
    /// skipped; a person whose row is `rejected` is invited again. Returns the detail after the write.
    pub async fn add_participants(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        input: AddParticipantsInput,
    ) -> Result<MeetingDetail, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        let checked = validate_add_user_ids(caller.user_id, &input.user_ids);
        if !checked.errors.is_empty() {
            return Err(MeetingError::Invalid(checked.errors));
        }
        self.require_participant(caller, meeting_id).await?;
        self.require_host(caller, meeting_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let mut fetched = add_in_tx(&mut tx, caller, meeting_id, &checked.ids).await?;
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
}

async fn add_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    caller: &Caller,
    meeting_id: Uuid,
    invitees: &[(usize, Uuid)],
) -> Result<FetchedMeetingDetail, MeetingError> {
    // Lock order as conference.rs: org_members FOR SHARE in id order, then the meeting row, then its
    // participant rows. Two adds of one id therefore serialize on the meeting row.
    let mut sorted: Vec<Uuid> = invitees.iter().map(|(_, uid)| *uid).collect();
    sorted.sort_unstable();
    let active = find_active_org_members(tx, caller.org_id, &sorted, true).await?;

    let mut errors = Vec::new();
    for (idx, uid) in invitees {
        if !active.contains_key(uid) {
            errors.push(field_error(
                &format!("/userIds/{idx}"),
                "not_found",
                "User is not an active member of this organization.",
            ));
        }
    }
    if !errors.is_empty() {
        return Err(MeetingError::Invalid(errors));
    }

    let meeting = sqlx::query(
        "SELECT kind, status, title, is_lobby_enabled, \
                (calendar_event_id IS NOT NULL) AS is_calendar_linked \
         FROM meetings \
         WHERE id = $1 AND (org_id = $2 OR (org_id IS NULL AND kind = 'call')) \
         FOR UPDATE",
    )
    .bind(meeting_id)
    .bind(caller.org_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(MeetingError::NotFound)?;
    let kind: String = meeting.try_get("kind")?;
    if kind == MeetingKind::Call.as_str() {
        return Err(MeetingError::call_meeting_conflict());
    }
    let is_calendar_linked: bool = meeting.try_get("is_calendar_linked")?;
    if is_calendar_linked {
        return Err(MeetingError::ManagedByCalendar);
    }
    let status: String = meeting.try_get("status")?;
    if status == MeetingStatus::Ended.as_str() {
        return Err(MeetingError::MeetingEnded);
    }
    let title: String = meeting.try_get("title")?;
    let is_lobby_enabled: bool = meeting.try_get("is_lobby_enabled")?;
    let lobby_state = if is_lobby_enabled {
        AdmissionState::Pending
    } else {
        AdmissionState::Admitted
    };

    let roster_rows = sqlx::query(
        "SELECT user_id, participant_org_id, admission_state \
         FROM meeting_participants \
         WHERE meeting_id = $1 \
         ORDER BY user_id \
         FOR UPDATE",
    )
    .bind(meeting_id)
    .fetch_all(&mut **tx)
    .await?;
    let mut roster = Vec::with_capacity(roster_rows.len());
    for row in roster_rows {
        roster.push(RosterRow {
            user_id: row.try_get("user_id")?,
            org_id: row.try_get("participant_org_id")?,
            state: row.try_get("admission_state")?,
        });
    }
    let row_of: HashMap<Uuid, &RosterRow> = roster.iter().map(|r| (r.user_id, r)).collect();

    let mut new_ids = Vec::new();
    let mut rejected_ids = Vec::new();
    for (_, uid) in invitees {
        match row_of.get(uid) {
            None => new_ids.push(*uid),
            Some(row) => match AdmissionState::parse(&row.state) {
                Some(AdmissionState::Rejected) => rejected_ids.push(*uid),
                Some(
                    AdmissionState::Admitted | AdmissionState::Pending | AdmissionState::Waiting,
                ) => {}
                None => {
                    return Err(MeetingError::Internal {
                        cause: format!("unknown admission state: {}", row.state),
                        retry: achilles_core::error::RetryClass::Refused,
                    });
                }
            },
        }
    }

    // A re-invite reuses the row and the tuple that kick left behind, so it adds no row.
    if roster.len() + new_ids.len() > MAX_ROSTER_ROWS {
        return Err(MeetingError::ParticipantLimitReached);
    }

    let mut added = Vec::with_capacity(new_ids.len() + rejected_ids.len());
    let mut new_rows = Vec::with_capacity(new_ids.len());
    let mut tuples = Vec::with_capacity(new_ids.len());
    let meeting_obj = ObjectRef::new(ObjectType::new("meeting")?, meeting_id)?;
    let participant_rel = Relation::new("participant")?;
    for uid in &new_ids {
        let role = *active.get(uid).ok_or_else(|| MeetingError::Internal {
            cause: "active member missing".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        })?;
        new_rows.push(NewParticipant {
            id: Uuid::now_v7(),
            org_id: caller.org_id,
            user_id: *uid,
            role: ParticipantRole::Participant,
            state: lobby_state,
        });
        tuples.push(Tuple {
            object: meeting_obj.clone(),
            relation: participant_rel.clone(),
            subject: TupleSubject::Subject(subject_for(*uid, role)?),
        });
        added.push(*uid);
    }
    if !new_rows.is_empty() {
        write_admission(tx, meeting_id, AdmissionWrite::Add(&new_rows)).await?;
    }
    if !rejected_ids.is_empty() {
        let people: Vec<(Uuid, Uuid)> = rejected_ids
            .iter()
            .map(|uid| (caller.org_id, *uid))
            .collect();
        write_admission(
            tx,
            meeting_id,
            AdmissionWrite::People {
                people: &people,
                state: lobby_state,
            },
        )
        .await?;
        added.extend(rejected_ids.iter().copied());
    }

    if added.is_empty() {
        return load_detail(tx, caller, meeting_id).await;
    }

    if !tuples.is_empty() {
        PgTupleWriter::write(tx, caller.org()?, &caller.audit_context()?, &tuples).await?;
    }

    let added_ids: Vec<String> = added
        .iter()
        .map(|uid| uid.hyphenated().to_string())
        .collect();
    achilles_audit::record(
        tx,
        &AuditEvent {
            org_id: Some(caller.org_id),
            actor: caller.actor()?,
            request_id: caller.request_id.clone(),
            action: "meeting.participants_added".to_owned(),
            object_type: Some("meeting".to_owned()),
            object_id: Some(meeting_id),
            outcome: Outcome::Succeeded,
            metadata: json!({ "userIds": added_ids }),
        },
    )
    .await?;

    for uid in &added {
        emit_meeting_invited(tx, caller.org_id, meeting_id, &title, caller.user_id, *uid).await?;
    }

    // Everyone who can see the meeting after the write, except the host who made the change.
    // Rejected rows are left out.
    let reinvited: HashSet<Uuid> = rejected_ids.iter().copied().collect();
    let mut audience: Vec<(Uuid, Uuid)> = Vec::new();
    for row in &roster {
        let state = if reinvited.contains(&row.user_id) {
            Some(lobby_state)
        } else {
            AdmissionState::parse(&row.state)
        };
        let can_see = matches!(
            state,
            Some(AdmissionState::Admitted | AdmissionState::Pending | AdmissionState::Waiting)
        );
        if can_see && row.user_id != caller.user_id {
            audience.push((row.org_id, row.user_id));
        }
    }
    for uid in &new_ids {
        if *uid != caller.user_id {
            audience.push((caller.org_id, *uid));
        }
    }
    for (org_id, uid) in audience {
        emit_roster_changed(tx, org_id, meeting_id, uid).await?;
    }

    load_detail(tx, caller, meeting_id).await
}

async fn load_detail(
    tx: &mut Transaction<'_, Postgres>,
    caller: &Caller,
    meeting_id: Uuid,
) -> Result<FetchedMeetingDetail, MeetingError> {
    fetch_meeting_detail(tx, meeting_id, caller.org_id, caller.user_id)
        .await?
        .ok_or(MeetingError::NotFound)
}
