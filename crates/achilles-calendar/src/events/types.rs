//! Domain types for single calendar events, room availability, rooms timeline, free/busy and
//! profile availability.

use serde_json::Value;
use uuid::Uuid;

/// Raw input to create a single calendar event. Validation reports JSON Pointers.
#[derive(Clone, Debug, Default)]
pub struct CreateEvent {
    pub title: String,
    pub layer: Option<String>,
    pub team_id: Option<String>,
    pub kind: Option<String>,
    pub show_as: Option<String>,
    pub visibility: Option<String>,
    pub description: Option<String>,
    pub location: Option<String>,
    pub color: Option<String>,
    pub room_id: Option<String>,
    pub agenda_doc_id: Option<String>,
    pub conference: Option<Value>,
    pub attendee_ids: Option<Vec<String>>,
    pub is_all_day: Option<bool>,
    pub start_local: Option<String>,
    pub time_zone: Option<String>,
    pub duration_minutes: Option<i64>,
    pub start_on: Option<String>,
    pub end_on: Option<String>,
    pub rrule: Option<String>,
    /// Minutes before an occurrence starts that its reminder fires; `None` means no reminder.
    pub reminder_minutes: Option<i64>,
}

/// Partial update to a single calendar event: `None` is absent, `Some(None)` is explicit `null`.
#[derive(Clone, Debug, Default)]
pub struct UpdateEvent {
    pub title: Option<Option<String>>,
    pub layer: Option<Option<String>>,
    pub team_id: Option<Option<String>>,
    pub kind: Option<Option<String>>,
    pub show_as: Option<Option<String>>,
    pub visibility: Option<Option<String>>,
    pub description: Option<Option<String>>,
    pub location: Option<Option<String>>,
    pub color: Option<Option<String>>,
    pub room_id: Option<Option<String>>,
    pub agenda_doc_id: Option<Option<String>>,
    pub conference: Option<Option<Value>>,
    pub attendee_ids: Option<Option<Vec<String>>>,
    pub is_all_day: Option<Option<bool>>,
    pub start_local: Option<Option<String>>,
    pub time_zone: Option<Option<String>>,
    pub duration_minutes: Option<Option<i64>>,
    pub start_on: Option<Option<String>>,
    pub end_on: Option<Option<String>>,
    pub rrule: Option<Option<String>>,
    pub reminder_minutes: Option<Option<i64>>,
    pub edit_scope: Option<String>,
    pub instance_start: Option<String>,
}

/// Scope and occurrence target for cancelling a recurring event.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EditTarget {
    pub edit_scope: Option<String>,
    pub instance_start: Option<String>,
}

/// An attendee on a calendar event, sorted by `user_id` on responses.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventAttendee {
    pub user_id: Uuid,
    pub display_name: String,
    pub rsvp: String,
    pub proposed_start_at: Option<String>,
    pub proposed_end_at: Option<String>,
}

/// A single calendar event projected for a caller.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CalendarEvent {
    pub id: Uuid,
    pub organizer_id: Uuid,
    pub organizer_display_name: String,
    pub layer: String,
    pub team_id: Option<Uuid>,
    pub kind: String,
    pub show_as: String,
    pub visibility: String,
    pub title: String,
    pub description: String,
    pub location: String,
    pub color: String,
    pub room_id: Option<Uuid>,
    pub conference: Option<Value>,
    pub agenda_doc_id: Option<Uuid>,
    pub is_all_day: bool,
    pub start_local: Option<String>,
    pub time_zone: Option<String>,
    pub duration_minutes: Option<i32>,
    pub start_at: String,
    pub end_at: String,
    pub start_on: Option<String>,
    pub end_on: Option<String>,
    pub attendees: Vec<EventAttendee>,
    pub cancelled_at: Option<String>,
    /// Who cancelled the event; both cancelled-by fields are null on a live event. An occurrence
    /// expanded from a cancelled master carries the master's values.
    pub cancelled_by_id: Option<Uuid>,
    pub cancelled_by_display_name: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub rrule: Option<String>,
    pub series_id: Option<Uuid>,
    pub recurrence_instance_start: Option<String>,
    /// The series master's value on an occurrence or exception row.
    pub reminder_minutes: Option<i32>,
}

/// Query parameters for `GET /v1/calendar/events`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ListEventsQuery {
    pub from_at: String,
    pub to_at: String,
    pub from_ts: jiff::Timestamp,
    pub to_ts: jiff::Timestamp,
    pub limit: u32,
    pub after: Option<(String, Uuid)>,
    /// Include cancelled rows the caller organized or attends (minus their removals).
    pub include_cancelled: bool,
}

/// Request to check room availability for one timed slot.
#[derive(Clone, Debug)]
pub struct RoomAvailabilityRequest {
    pub room_id: String,
    pub start_local: String,
    pub time_zone: String,
    pub duration_minutes: i64,
    pub exclude_event_id: Option<String>,
    pub rrule: Option<String>,
    pub edit_scope: Option<String>,
    pub instance_start: Option<String>,
}

/// A conflicting hold on a meeting room (booker only, never event title or id).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoomConflict {
    pub start_at: String,
    pub end_at: String,
    pub booked_by_id: Uuid,
    pub booked_by_display_name: String,
}

/// Room availability answer for one slot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoomAvailability {
    pub room_id: Uuid,
    pub is_available: bool,
    pub conflicts: Vec<RoomConflict>,
}

/// Query parameters for `GET /v1/calendar/rooms/timeline`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoomTimelineQuery {
    pub from_at: String,
    pub to_at: String,
    pub room_id: Option<Uuid>,
    pub limit: u32,
    pub after: Option<(String, Uuid)>,
}

/// One room booking entry on the rooms timeline.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoomTimelineEntry {
    pub room_id: Uuid,
    pub start_at: String,
    pub end_at: String,
    pub booked_by_id: Uuid,
    pub booked_by_display_name: String,
    pub event_id: Option<Uuid>,
    pub title: Option<String>,
}

/// Request for `POST /v1/calendar/free-busy`.
#[derive(Clone, Debug)]
pub struct FreeBusyRequest {
    pub user_ids: Vec<String>,
    pub from_at: String,
    pub to_at: String,
}

/// One masked busy interval on a user's calendar.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BusyRow {
    pub start_at: String,
    pub end_at: String,
    pub show_as: String,
    pub owner_id: Uuid,
    pub owner_display_name: String,
}

/// Free/busy response entry for one queried user.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FreeBusyEntry {
    pub user_id: Uuid,
    pub visibility: &'static str,
    pub busy: Vec<BusyRow>,
}

/// Current availability status for a user's profile card.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AvailabilityStatus {
    Available,
    InMeeting,
    Busy,
    Ooo,
    Unknown,
}

impl AvailabilityStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Available => "available",
            Self::InMeeting => "in_meeting",
            Self::Busy => "busy",
            Self::Ooo => "ooo",
            Self::Unknown => "unknown",
        }
    }
}
