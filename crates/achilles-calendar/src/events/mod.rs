//! Single calendar events, room bookings, free/busy masking and profile availability.

pub mod conference;
mod conference_link;
mod conference_occurrence;
pub mod error;
pub(crate) mod idempotency;
mod linked_meeting;
pub(crate) mod meeting_notice;
pub mod queries;
pub mod recurrence;
pub mod retry;
mod room_series;
pub mod rrule;
pub mod rsvp;
pub mod rsvp_state;
pub mod series;
pub(crate) mod series_meetings;
pub mod service;
pub mod store;
mod team_removal;
pub mod time;
pub mod types;
pub mod validate;
mod validate_fields;
pub mod visibility;

pub use error::CalendarError;
pub use linked_meeting::PgLinkedMeetingReader;
pub use queries::AvailabilityService;
pub use rsvp::{ProposeTime, RsvpResponse, SetRsvp};
pub use series::PgConferenceSeries;
pub use service::EventService;
pub use team_removal::PgTeamEventsRemoval;
pub use types::{
    AvailabilityStatus, BusyRow, CalendarEvent, CreateEvent, EditTarget, EventAttendee,
    FreeBusyEntry, FreeBusyRequest, ListEventsQuery, RoomAvailability, RoomAvailabilityRequest,
    RoomConflict, RoomTimelineEntry, RoomTimelineQuery, UpdateEvent,
};
