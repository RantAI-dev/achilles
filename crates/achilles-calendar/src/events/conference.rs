//! "Add Achilles Meeting" (`POST`/`DELETE /v1/calendar/events/{eventId}/conference`) and
//! post-commit lifecycle sync for Achilles-linked calendar events.

use achilles_contacts::{Caller, ContactsError};
use achilles_core::meetings::{ConferenceLink, MeetingEnd, ProvisionConferenceRequest};
use serde_json::{Value, json};
use uuid::Uuid;

use super::conference_link::{clear_series_conference_for_meeting, store_series_conference};
use super::error::CalendarError;
use super::meeting_notice::{
    PendingNotice, cancel_not_stored_notice, deliver_not_stored, insert_pending_notices,
    meeting_is_open, try_pending_notices,
};
use super::recurrence::{fetch_addressed_series_id, fetch_series_exceptions_for_update};
use super::series_meetings::{MeetingSync, SeriesFollowUps, read_family, run_series_follow_ups};
use super::service::EventService;
use super::store::{
    EventRow, fetch_event_attendees, fetch_event_row, is_team_member, load_caller_tz,
    load_event_by_id,
};
use super::types::CalendarEvent;
use super::validate::ValidatedEvent;
use super::visibility::{EventAccess, event_access};

/// Follow-up work to run after a calendar event mutation commits. Cancels and roster
/// syncs of in-place edits are derived from the family before/after difference
/// (`series_meetings::compare`); only the split's new-meeting provision is decided
/// ahead of the write, because the new master does not exist yet.
pub(crate) enum PostCommitConference {
    None,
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
        PostCommitConference::Series {
            follow_up,
            provision_split,
        } => {
            let wake = !follow_up.notices.is_empty() || provision_split.is_some();
            run_series_follow_ups(svc, caller.org_id, &follow_up).await;
            let result = match provision_split {
                Some(new_master_id) => run_provision_split(svc, caller, new_master_id, ev).await,
                None => Ok(ev),
            };
            if wake {
                svc.wake_outbox();
            }
            result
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

    // At most three provisions, as on the add path. A first-pass lock timeout tries
    // once more: nothing durable retries this provision later.
    for attempt in 0..3 {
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
                if attempt == 0 && achilles_core::error::is_lock_timeout(&err.to_string()) {
                    continue;
                }
                return false;
            }
        };

        // No second try after a begin failure: opening the transaction waits for no lock.
        let mut tx = match achilles_db::begin_request(&svc.pool).await {
            Ok(tx) => tx,
            Err(err) => {
                tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference tx begin failed");
                deliver_not_stored(svc, caller.org_id, link.meeting_id).await;
                return false;
            }
        };
        let locked = match fetch_event_row(&mut tx, caller.org_id, new_master_id, true).await {
            Ok(Some(locked)) => locked,
            Ok(None) => {
                let _ = tx.rollback().await;
                tracing::error!(new_master_id = %new_master_id, error = "event not found", "calendar split conference locked read failed");
                deliver_not_stored(svc, caller.org_id, link.meeting_id).await;
                return false;
            }
            Err(err) => {
                let _ = tx.rollback().await;
                tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference locked read failed");
                if attempt == 0 && achilles_core::error::is_lock_timeout(&err.to_string()) {
                    continue;
                }
                deliver_not_stored(svc, caller.org_id, link.meeting_id).await;
                return false;
            }
        };
        if let Err(err) =
            fetch_series_exceptions_for_update(&mut tx, caller.org_id, new_master_id).await
        {
            tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference exceptions read failed");
            let _ = tx.rollback().await;
            if attempt == 0 && achilles_core::error::is_lock_timeout(&err.to_string()) {
                continue;
            }
            deliver_not_stored(svc, caller.org_id, link.meeting_id).await;
            return false;
        }

        if locked.cancelled_at.is_some() || locked.kind != "event" || locked.conference.is_some() {
            let already_held =
                achilles_meeting_id(locked.conference.as_ref()) == Some(link.meeting_id);
            let _ = tx.rollback().await;
            if !already_held {
                deliver_not_stored(svc, caller.org_id, link.meeting_id).await;
            }
            return false;
        }

        // Store guard: a meeting this request provisioned that is no
        // longer open must not be stored; provision again instead, and
        // deliver nothing for the meeting that failed the check. The split
        // edit is already saved, so a third failure only logs.
        match meeting_is_open(svc, &mut tx, caller.org_id, link.meeting_id).await {
            Ok(true) => {}
            Ok(false) => {
                let _ = tx.rollback().await;
                if attempt < 2 {
                    continue;
                }
                tracing::error!(new_master_id = %new_master_id, meeting_id = %link.meeting_id, "calendar split conference provision failed the open check");
                return false;
            }
            Err(err) => {
                let _ = tx.rollback().await;
                tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference open check failed");
                if attempt == 0 && achilles_core::error::is_lock_timeout(&err.to_string()) {
                    continue;
                }
                deliver_not_stored(svc, caller.org_id, link.meeting_id).await;
                return false;
            }
        }

        let conf_val = achilles_conference_value(&link);
        // No second try after a store failure: the rows it writes are locked already.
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
            deliver_not_stored(svc, caller.org_id, link.meeting_id).await;
            return false;
        }

        let family = match read_family(&mut tx, caller.org_id, new_master_id).await {
            Ok(family) => family,
            Err(err) => {
                let _ = tx.rollback().await;
                tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference attendee read failed");
                deliver_not_stored(svc, caller.org_id, link.meeting_id).await;
                return false;
            }
        };
        let current_roster = family.meeting_roster(link.meeting_id).unwrap_or_default();
        // The store's notice and the pending NotStored cancellation ride in this
        // transaction, after the store itself.
        let store_notice = PendingNotice::none(
            link.meeting_id,
            (locked.title != step1_title || current_roster != step1_attendees).then(|| {
                MeetingSync {
                    meeting_id: link.meeting_id,
                    master_id: new_master_id,
                    owner_event_id: new_master_id,
                    organizer_id: locked.organizer_id,
                    title: locked.title.clone(),
                    attendee_ids: current_roster,
                }
            }),
        );
        let store_notices = [store_notice];
        if let Err(err) = insert_pending_notices(&mut tx, caller.org_id, &store_notices).await {
            let _ = tx.rollback().await;
            tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference notice insert failed");
            deliver_not_stored(svc, caller.org_id, link.meeting_id).await;
            return false;
        }
        if let Err(err) = cancel_not_stored_notice(&mut tx, caller.org_id, link.meeting_id).await {
            let _ = tx.rollback().await;
            tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference notice cancel failed");
            deliver_not_stored(svc, caller.org_id, link.meeting_id).await;
            return false;
        }
        if let Err(err) = tx.commit().await {
            tracing::error!(new_master_id = %new_master_id, error = %err, "calendar split conference commit failed");
            deliver_not_stored(svc, caller.org_id, link.meeting_id).await;
            return false;
        }

        try_pending_notices(svc, caller.org_id, &store_notices).await;
        svc.wake_outbox();
        return true;
    }
    false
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

        // At most three provisions: a guard failure rolls back and provisions
        // again, and the third failure answers 409 conflict.
        for attempt in 0..3 {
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

            let mut tx = achilles_db::begin_request(&self.pool).await?;
            caller.recheck(&mut tx).await?;

            let Some(locked) = fetch_event_row(&mut tx, caller.org_id, event_id, true).await?
            else {
                tx.rollback().await?;
                if !step1_held {
                    deliver_not_stored(self, caller.org_id, link.meeting_id).await;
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
                    deliver_not_stored(self, caller.org_id, link.meeting_id).await;
                }
                return Err(ContactsError::Conflict(
                    "Event can no longer attach an Achilles meeting.",
                )
                .into());
            }

            let same_as_step1 = locked.conference == step1_conf;
            let same_as_new = locked.conference.as_ref() == Some(&new_conf_val);
            if !same_as_step1 && !same_as_new {
                tx.rollback().await?;
                if !step1_held {
                    deliver_not_stored(self, caller.org_id, link.meeting_id).await;
                }
                return Err(
                    ContactsError::Conflict("Event conference was modified concurrently.").into(),
                );
            }

            // Store guard: a meeting this request provisioned that is no
            // longer open must not be stored; provision again instead, and
            // deliver nothing for the meeting that failed the check.
            if !meeting_is_open(self, &mut tx, caller.org_id, link.meeting_id).await? {
                tx.rollback().await?;
                if attempt < 2 {
                    continue;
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

            let family = read_family(&mut tx, caller.org_id, event_id).await?;
            let current_roster = family.meeting_roster(link.meeting_id).unwrap_or_default();
            // The store's notice and the pending NotStored cancellation ride in
            // this transaction, after the store itself.
            let store_notice = PendingNotice::none(
                link.meeting_id,
                (locked.title != step1_title || current_roster != step1_attendees).then(|| {
                    MeetingSync {
                        meeting_id: link.meeting_id,
                        master_id: event_id,
                        owner_event_id: event_id,
                        organizer_id: locked.organizer_id,
                        title: locked.title.clone(),
                        attendee_ids: current_roster,
                    }
                }),
            );
            let store_notices = [store_notice];
            insert_pending_notices(&mut tx, caller.org_id, &store_notices).await?;
            cancel_not_stored_notice(&mut tx, caller.org_id, link.meeting_id).await?;
            let caller_tz = load_caller_tz(&mut tx, caller.org_id, caller.user_id).await?;
            let event = load_event_by_id(&mut tx, caller.org_id, event_id, &caller_tz)
                .await?
                .ok_or(ContactsError::NotFound)?;
            tx.commit().await?;

            try_pending_notices(self, caller.org_id, &store_notices).await;
            self.wake_outbox();
            return Ok(event);
        }
        Err(ContactsError::Conflict("Event conference was modified concurrently.").into())
    }

    /// Whether the caller organizes the addressed event in their organization. A plain
    /// read for the HTTP guest gate on `DELETE /conference`; the write paths keep their
    /// own organizer checks under lock.
    pub async fn organizes(&self, caller: &Caller, event_id: Uuid) -> Result<bool, CalendarError> {
        let mut conn = self.pool.acquire().await?;
        Ok(fetch_event_row(&mut conn, caller.org_id, event_id, false)
            .await?
            .is_some_and(|row| row.organizer_id == caller.user_id))
    }

    /// Clears an Achilles meeting link from a single event or series master and cancels the
    /// underlying meeting. Idempotent when nothing is linked.
    pub async fn remove_conference(
        &self,
        caller: &Caller,
        event_id: Uuid,
    ) -> Result<(), CalendarError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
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
        let mut removal_notice: Option<PendingNotice> = None;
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

            removal_notice = Some(PendingNotice::ended(meeting_id, MeetingEnd::LinkRemoved));
            insert_pending_notices(&mut tx, caller.org_id, removal_notice.as_slice()).await?;
        }

        tx.commit().await?;
        if let Some(notice) = &removal_notice {
            try_pending_notices(self, caller.org_id, std::slice::from_ref(notice)).await;
            self.wake_outbox();
        }
        Ok(())
    }
}
