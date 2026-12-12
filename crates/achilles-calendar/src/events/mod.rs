//! Single calendar events, room bookings, free/busy masking and profile availability.

pub mod conference;
mod conference_link;
pub mod error;
pub mod occurrences;
pub mod queries;
pub mod recurrence;
pub mod retry;
pub mod rrule;
pub mod rsvp;
pub mod rsvp_state;
pub mod service;
pub mod store;
pub mod time;
pub mod types;
pub mod validate;
mod validate_fields;
pub mod visibility;

pub use error::CalendarError;
pub use occurrences::PgConferenceOccurrences;
pub use queries::AvailabilityService;
pub use rsvp::{ProposeTime, RsvpResponse, SetRsvp};
pub use service::EventService;
pub use types::{
    AvailabilityStatus, BusyRow, CalendarEvent, CreateEvent, EditTarget, EventAttendee,
    FreeBusyEntry, FreeBusyRequest, ListEventsQuery, RoomAvailability, RoomAvailabilityRequest,
    RoomConflict, RoomTimelineEntry, RoomTimelineQuery, UpdateEvent,
};
