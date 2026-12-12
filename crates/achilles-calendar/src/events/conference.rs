//! "Add Achilles Meeting" (`POST`/`DELETE /v1/calendar/events/{eventId}/conference`) and
//! post-commit lifecycle sync for Achilles-linked calendar events.

use achilles_contacts::{Caller, ContactsError};
use achilles_core::meetings::{ConferenceLink, ConferenceProvisioner, ProvisionConferenceRequest};
use serde_json::{Value, json};
use uuid::Uuid;

use super::conference_link::{
    clear_series_conference_for_meeting, store_series_conference, strip_achilles_conference_for_ooo,
};
use super::error::CalendarError;
use super::recurrence::{fetch_addressed_series_id, fetch_series_exceptions_for_update};
use super::series_meetings::{SeriesFollowUps, read_family, run_series_follow_ups};
use super::service::EventService;
use super::store::{
    EventRow, fetch_event_attendees, fetch_event_row, is_team_member, load_caller_tz,
    load_event_by_id,
};
use super::types::{CalendarEvent, EventAttendee};
use super::validate::ValidatedEvent;
use super::visibility::{EventAccess, event_access};

/// Follow-up work to run after a calendar event mutation commits.
pub(crate) enum PostCommitConference {
    None,
    Cancel {
        meeting_id: Uuid,
    },
    SyncRoster {
        event_id: Uuid,
        organizer_id: Uuid,
        title: String,
        attendee_ids: Vec<Uuid>,
    },
    ProvisionSplit {
        new_master_id: Uuid,
    },
    /// The derived calls of one family write (see `series_meetings::compare`), plus the
    /// split provision that runs after them when a `following` edit kept the link.
    Series {
        follow_up: SeriesFollowUps,
        provision_split: Option<Uuid>,
    },
}

pub(crate) use super::conference_link::achilles_meeting_id;

fn achilles_conference_value(link: &ConferenceLink) -> Value {
    json!({
        "provider": "achilles",
        "meetingId": link.meeting_id.to_string(),
        "joinUrl": link.join_url,
    })
}

fn non_org_attendee_ids(attendees: &[EventAttendee], organizer_id: Uuid) -> Vec<Uuid> {
    let mut ids: Vec<Uuid> = attendees
        .iter()
        .filter(|a| a.user_id != organizer_id)
        .map(|a| a.user_id)
        .collect();
    ids.sort();
    ids
}

fn sorted_ids(ids: &[Uuid]) -> Vec<Uuid> {
    let mut out = ids.to_vec();
    out.sort();
    out
}

pub(crate) async fn cancel_quietly(
    provisioner: &dyn ConferenceProvisioner,
    org_id: Uuid,
    meeting_id: Uuid,
) {
    if let Err(err) = provisioner.cancel(org_id, meeting_id).await {
        tracing::error!(meeting_id = %meeting_id, error = %err, "calendar conference cancel failed");
    }
}

pub(crate) async fn event_cancelled_quietly(
    provisioner: &dyn ConferenceProvisioner,
    org_id: Uuid,
    meeting_id: Uuid,
) {
    if let Err(err) = provisioner.event_cancelled(org_id, meeting_id).await {
        tracing::error!(meeting_id = %meeting_id, error = %err, "calendar conference event-cancelled call failed");
    }
}

/// Applies D13/item-27 rules before updating a single event or series master in place, and returns
/// the post-commit conference action.
pub(super) fn prepare_in_place_conference(
    existing: &EventRow,
    valid: &mut ValidatedEvent,
    attendees_changed: bool,
) -> PostCommitConference {
    let old_meeting_id = achilles_meeting_id(existing.conference.as_ref());
    strip_achilles_conference_for_ooo(valid);
    let Some(meeting_id) = old_meeting_id else {
        return PostCommitConference::None;
    };
    if achilles_meeting_id(valid.conference.as_ref()) != Some(meeting_id) {
        return PostCommitConference::Cancel { meeting_id };
    }
    if valid.title != existing.title || attendees_changed {
        return PostCommitConference::SyncRoster {
            event_id: existing.id,
            organizer_id: existing.organizer_id,
            title: valid.title.clone(),
            attendee_ids: sorted_ids(&valid.attendee_ids),
        };
    }
    PostCommitConference::None
}

/// Applies item-27 rules before inserting the new master of a `following` split at `k > 0`.
pub(super) fn prepare_split_conference(
    old_master: &EventRow,
    valid: &mut ValidatedEvent,
    new_master_id: Uuid,
) -> PostCommitConference {
    if achilles_meeting_id(old_master.conference.as_ref()).is_some()
        && valid.conference == old_master.conference
    {
        valid.conference = None;
        if valid.kind == "event" {
            return PostCommitConference::ProvisionSplit { new_master_id };
        }
    }
    PostCommitConference::None
}

/// Runs the post-commit conference follow-up; failures are logged and never fail the request.
pub(crate) async fn run_post_commit_conference(
    svc: &EventService,
    caller: &Caller,
    follow_up: PostCommitConference,
    ev: CalendarEvent,
) -> Result<CalendarEvent, CalendarError> {
    match follow_up {
        PostCommitConference::None => Ok(ev),
        PostCommitConference::Cancel { meeting_id } => {
            cancel_quietly(&*svc.conference, caller.org_id, meeting_id).await;
            Ok(ev)
        }
        PostCommitConference::SyncRoster {
            event_id,
            organizer_id,
            title,
            attendee_ids,
        } => {
            if let Err(err) = svc
                .conference
                .provision(ProvisionConferenceRequest {
                    org_id: caller.org_id,
                    host_user_id: organizer_id,
                    calendar_event_id: event_id,
                    title,
                    attendee_user_ids: attendee_ids,
                })
                .await
            {
                tracing::error!(event_id = %event_id, error = %err, "calendar conference sync failed");
            }
            Ok(ev)
        }
        PostCommitConference::Series {
            follow_up,
            provision_split,
        } => {
            run_series_follow_ups(svc, caller.org_id, &follow_up).await;
            match provision_split {
                Some(new_master_id) => run_provision_split(svc, caller, new_master_id, ev).await,
                None => Ok(ev),
            }
        }
        PostCommitConference::ProvisionSplit { new_master_id } => {
            run_provision_split(svc, caller, new_master_id, ev).await
        }
    }
}

/// Provisions the split's new master meeting, then reloads the returned event with its
/// new link when provisioning stored one.
async fn run_provision_split(
    svc: &EventService,
    caller: &Caller,
    new_master_id: Uuid,
    ev: CalendarEvent,
) -> Result<CalendarEvent, CalendarError> {
    if provision_split_master(svc, caller, new_master_id).await {
        let mut conn = match svc.pool.acquire().await {
            Ok(conn) => conn,
            Err(err) => {
                tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference reload failed");
                return Ok(ev);
            }
        };
        let caller_tz = match load_caller_tz(&mut conn, caller.org_id, caller.user_id).await {
            Ok(tz) => tz,
            Err(err) => {
                tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference reload failed");
                return Ok(ev);
            }
        };
        match load_event_by_id(&mut conn, caller.org_id, new_master_id, &caller_tz).await {
            Ok(Some(updated)) => return Ok(updated),
            Ok(None) => {
                tracing::error!(new_master_id = %new_master_id, error = "event not found", "calendar split conference reload failed");
                return Ok(ev);
            }
            Err(err) => {
                tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference reload failed");
                return Ok(ev);
            }
        }
    }
    Ok(ev)
}

async fn provision_split_master(svc: &EventService, caller: &Caller, new_master_id: Uuid) -> bool {
    let (step1_title, step1_attendees, organizer_id) = {
        let mut conn = match svc.pool.acquire().await {
            Ok(conn) => conn,
            Err(err) => {
                tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference pool acquire failed");
                return false;
            }
        };
        let row = match fetch_event_row(&mut conn, caller.org_id, new_master_id, false).await {
            Ok(Some(row)) => row,
            Ok(None) => {
                tracing::error!(new_master_id = %new_master_id, error = "event not found", "calendar split conference event read failed");
                return false;
            }
            Err(err) => {
                tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference event read failed");
                return false;
            }
        };
        if row.cancelled_at.is_some() || row.kind != "event" || row.conference.is_some() {
            return false;
        }
        let family = match read_family(&mut conn, caller.org_id, new_master_id).await {
            Ok(family) => family,
            Err(err) => {
                tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference attendee read failed");
                return false;
            }
        };
        let roster = family.roster_after_linking(row.conference.as_ref());
        (row.title, roster, row.organizer_id)
    };

    let link = match svc
        .conference
        .provision(ProvisionConferenceRequest {
            org_id: caller.org_id,
            host_user_id: organizer_id,
            calendar_event_id: new_master_id,
            title: step1_title.clone(),
            attendee_user_ids: step1_attendees.clone(),
        })
        .await
    {
        Ok(link) => link,
        Err(err) => {
            tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference provision failed");
            return false;
        }
    };

    let mut tx = match svc.pool.begin().await {
        Ok(tx) => tx,
        Err(err) => {
            tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference tx begin failed");
            cancel_quietly(&*svc.conference, caller.org_id, link.meeting_id).await;
            return false;
        }
    };
    let locked = match fetch_event_row(&mut tx, caller.org_id, new_master_id, true).await {
        Ok(Some(locked)) => locked,
        Ok(None) => {
            let _ = tx.rollback().await;
            tracing::error!(new_master_id = %new_master_id, error = "event not found", "calendar split conference locked read failed");
            cancel_quietly(&*svc.conference, caller.org_id, link.meeting_id).await;
            return false;
        }
        Err(err) => {
            let _ = tx.rollback().await;
            tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference locked read failed");
            cancel_quietly(&*svc.conference, caller.org_id, link.meeting_id).await;
            return false;
        }
    };
    if let Err(err) =
        fetch_series_exceptions_for_update(&mut tx, caller.org_id, new_master_id).await
    {
        tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference exceptions read failed");
        let _ = tx.rollback().await;
        cancel_quietly(&*svc.conference, caller.org_id, link.meeting_id).await;
        return false;
    }

    if locked.cancelled_at.is_some() || locked.kind != "event" || locked.conference.is_some() {
        let already_held = achilles_meeting_id(locked.conference.as_ref()) == Some(link.meeting_id);
        let _ = tx.rollback().await;
        if !already_held {
            cancel_quietly(&*svc.conference, caller.org_id, link.meeting_id).await;
        }
        return false;
    }

    let conf_val = achilles_conference_value(&link);
    if let Err(err) = store_series_conference(
        &mut tx,
        caller.org_id,
        new_master_id,
        locked.conference.as_ref(),
        &conf_val,
    )
    .await
    {
        let _ = tx.rollback().await;
        tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference store failed");
        cancel_quietly(&*svc.conference, caller.org_id, link.meeting_id).await;
        return false;
    }

    let current_attendees = match fetch_event_attendees(&mut tx, new_master_id).await {
        Ok(attendees) => attendees,
        Err(err) => {
            let _ = tx.rollback().await;
            tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference attendee read failed");
            cancel_quietly(&*svc.conference, caller.org_id, link.meeting_id).await;
            return false;
        }
    };
    let family = match read_family(&mut tx, caller.org_id, new_master_id).await {
        Ok(family) => family,
        Err(err) => {
            let _ = tx.rollback().await;
            tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference attendee read failed");
            cancel_quietly(&*svc.conference, caller.org_id, link.meeting_id).await;
            return false;
        }
    };
    let current_roster = family
        .meeting_roster(link.meeting_id)
        .unwrap_or_else(|| non_org_attendee_ids(&current_attendees, locked.organizer_id));
    if let Err(err) = tx.commit().await {
        tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference commit failed");
        cancel_quietly(&*svc.conference, caller.org_id, link.meeting_id).await;
        return false;
    }

    let current_non_org = current_roster;
    if (locked.title != step1_title || current_non_org != step1_attendees)
        && let Err(err) = svc
            .conference
            .provision(ProvisionConferenceRequest {
                org_id: caller.org_id,
                host_user_id: locked.organizer_id,
                calendar_event_id: new_master_id,
                title: locked.title,
                attendee_user_ids: current_non_org,
            })
            .await
    {
        tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference resync failed");
    }

    true
}

impl EventService {
    /// Provisions an Achilles meeting for a single event or series master and links every row in
    /// the series to it.
    pub async fn add_conference(
        &self,
        caller: &Caller,
        event_id: Uuid,
    ) -> Result<CalendarEvent, CalendarError> {
        let (step1_conf, step1_title, step1_attendees, organizer_id) = {
            let mut conn = self.pool.acquire().await?;
            let Some(row) = fetch_event_row(&mut conn, caller.org_id, event_id, false).await?
            else {
                return Err(ContactsError::NotFound.into());
            };
            let attendees = fetch_event_attendees(&mut conn, event_id).await?;
            let is_attendee = attendees.iter().any(|a| a.user_id == caller.user_id);
            let in_team = match row.team_id {
                Some(tid) if row.layer == "team" && row.visibility == "default" => {
                    is_team_member(&mut conn, caller.org_id, tid, caller.user_id).await?
                }
                _ => false,
            };
            if event_access(
                caller,
                row.organizer_id,
                is_attendee,
                &row.layer,
                &row.visibility,
                in_team,
            ) == EventAccess::None
            {
                return Err(ContactsError::NotFound.into());
            }
            if row.organizer_id != caller.user_id {
                return Err(ContactsError::PermissionDenied.into());
            }
            if row.series_id.is_some() || row.kind == "ooo" {
                return Err(ContactsError::field(
                    "eventId",
                    "invalid",
                    "Cannot attach an Achilles meeting to this event.",
                )
                .into());
            }
            if row.cancelled_at.is_some() {
                return Err(ContactsError::Conflict(
                    "Cancelled events cannot attach an Achilles meeting.",
                )
                .into());
            }
            let family = read_family(&mut conn, caller.org_id, event_id).await?;
            let roster = family.roster_after_linking(row.conference.as_ref());
            (row.conference, row.title, roster, row.organizer_id)
        };

        let link = self
            .conference
            .provision(ProvisionConferenceRequest {
                org_id: caller.org_id,
                host_user_id: organizer_id,
                calendar_event_id: event_id,
                title: step1_title.clone(),
                attendee_user_ids: step1_attendees.clone(),
            })
            .await?;
        let new_conf_val = achilles_conference_value(&link);
        let step1_held = achilles_meeting_id(step1_conf.as_ref()) == Some(link.meeting_id);

        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;

        let Some(locked) = fetch_event_row(&mut tx, caller.org_id, event_id, true).await? else {
            tx.rollback().await?;
            if !step1_held {
                cancel_quietly(&*self.conference, caller.org_id, link.meeting_id).await;
            }
            return Err(ContactsError::NotFound.into());
        };
        let _exceptions =
            fetch_series_exceptions_for_update(&mut tx, caller.org_id, event_id).await?;

        if locked.cancelled_at.is_some() || locked.kind == "ooo" {
            let already_held =
                achilles_meeting_id(locked.conference.as_ref()) == Some(link.meeting_id);
            tx.rollback().await?;
            if !already_held {
                cancel_quietly(&*self.conference, caller.org_id, link.meeting_id).await;
            }
            return Err(
                ContactsError::Conflict("Event can no longer attach an Achilles meeting.").into(),
            );
        }

        let same_as_step1 = locked.conference == step1_conf;
        let same_as_new = locked.conference.as_ref() == Some(&new_conf_val);
        if !same_as_step1 && !same_as_new {
            tx.rollback().await?;
            if !step1_held {
                cancel_quietly(&*self.conference, caller.org_id, link.meeting_id).await;
            }
            return Err(
                ContactsError::Conflict("Event conference was modified concurrently.").into(),
            );
        }

        store_series_conference(
            &mut tx,
            caller.org_id,
            event_id,
            locked.conference.as_ref(),
            &new_conf_val,
        )
        .await?;

        caller
            .audit(
                &mut tx,
                "calendar.conference_added",
                "calendar_event",
                event_id,
                json!({ "meetingId": link.meeting_id.to_string() }),
            )
            .await?;

        let current_attendees = fetch_event_attendees(&mut tx, event_id).await?;
        let family = read_family(&mut tx, caller.org_id, event_id).await?;
        let current_roster = family
            .meeting_roster(link.meeting_id)
            .unwrap_or_else(|| non_org_attendee_ids(&current_attendees, locked.organizer_id));
        tx.commit().await?;

        let current_non_org = current_roster;
        if (locked.title != step1_title || current_non_org != step1_attendees)
            && let Err(err) = self
                .conference
                .provision(ProvisionConferenceRequest {
                    org_id: caller.org_id,
                    host_user_id: locked.organizer_id,
                    calendar_event_id: event_id,
                    title: locked.title,
                    attendee_user_ids: current_non_org,
                })
                .await
        {
            tracing::error!(event_id = %event_id, error = %err, "calendar conference resync failed");
        }

        let mut conn = self.pool.acquire().await?;
        let caller_tz = load_caller_tz(&mut conn, caller.org_id, caller.user_id).await?;
        load_event_by_id(&mut conn, caller.org_id, event_id, &caller_tz)
            .await?
            .ok_or_else(|| ContactsError::NotFound.into())
    }

    /// Clears an Achilles meeting link from a single event or series master and cancels the
    /// underlying meeting. Idempotent when nothing is linked.
    pub async fn remove_conference(
        &self,
        caller: &Caller,
        event_id: Uuid,
    ) -> Result<(), CalendarError> {
        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;

        let Some(addressed_series_id) =
            fetch_addressed_series_id(&mut tx, caller.org_id, event_id).await?
        else {
            return Err(ContactsError::NotFound.into());
        };
        let master_id = addressed_series_id.unwrap_or(event_id);

        let Some(master_row) = fetch_event_row(&mut tx, caller.org_id, master_id, true).await?
        else {
            return Err(ContactsError::NotFound.into());
        };
        let exceptions =
            fetch_series_exceptions_for_update(&mut tx, caller.org_id, master_id).await?;

        let row = if event_id == master_id {
            master_row
        } else {
            exceptions
                .into_iter()
                .find(|e| e.id == event_id)
                .ok_or(ContactsError::NotFound)?
        };

        let attendees = fetch_event_attendees(&mut tx, event_id).await?;
        let is_attendee = attendees.iter().any(|a| a.user_id == caller.user_id);
        let in_team = match row.team_id {
            Some(tid) if row.layer == "team" && row.visibility == "default" => {
                is_team_member(&mut tx, caller.org_id, tid, caller.user_id).await?
            }
            _ => false,
        };
        if event_access(
            caller,
            row.organizer_id,
            is_attendee,
            &row.layer,
            &row.visibility,
            in_team,
        ) == EventAccess::None
        {
            return Err(ContactsError::NotFound.into());
        }
        if row.organizer_id != caller.user_id {
            return Err(ContactsError::PermissionDenied.into());
        }
        if row.series_id.is_some() || row.kind == "ooo" {
            return Err(ContactsError::field(
                "eventId",
                "invalid",
                "Cannot remove an Achilles meeting from this event.",
            )
            .into());
        }
        if row.cancelled_at.is_some() {
            return Err(ContactsError::Conflict(
                "Cancelled events cannot remove an Achilles meeting.",
            )
            .into());
        }

        let meeting_id = achilles_meeting_id(row.conference.as_ref());
        if let Some(meeting_id) = meeting_id {
            clear_series_conference_for_meeting(&mut tx, caller.org_id, event_id, meeting_id)
                .await?;

            caller
                .audit(
                    &mut tx,
                    "calendar.conference_removed",
                    "calendar_event",
                    event_id,
                    json!({ "meetingId": meeting_id.to_string() }),
                )
                .await?;
        }

        tx.commit().await?;
        if let Some(meeting_id) = meeting_id {
            cancel_quietly(&*self.conference, caller.org_id, meeting_id).await;
        }
        Ok(())
    }
}
