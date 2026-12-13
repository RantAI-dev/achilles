//! Org calendar settings, holidays, meeting rooms, single events, room bookings and free/busy
//! (docs/calendar-meetings.md "Calendar").
//!
//! No HTTP here: the server maps errors onto the error envelope through `ApiError::from`.

pub mod date;
pub mod events;
pub mod holidays;
pub mod reminders;
pub mod room_media;
pub mod room_media_thumbnail;
pub mod rooms;
pub mod settings;

pub use achilles_contacts::{Caller, ContactsError, Page, PageRequest};
pub use events::{
    AvailabilityService, AvailabilityStatus, BusyRow, CalendarError, CalendarEvent, CreateEvent,
    EditTarget, EventService, FreeBusyEntry, FreeBusyRequest, ListEventsQuery, PgConferenceSeries,
    PgLinkedMeetingReader, PgTeamEventsRemoval, ProposeTime, RoomAvailability,
    RoomAvailabilityRequest, RoomConflict, RoomTimelineEntry, RoomTimelineQuery, RsvpResponse,
    SetRsvp, UpdateEvent,
};
pub use holidays::{CreateHoliday, Holiday, HolidayService, ListHolidaysQuery, UpdateHoliday};
pub use room_media::{MediaKind, MediaPageRequest, RoomMedia, RoomMediaPage, RoomMediaService};
pub use room_media_thumbnail::{DownloadVariant, MAX_THUMBNAIL_BYTES};
pub use rooms::{CreateRoom, MeetingRoom, RoomService, UpdateRoom};
pub use settings::{CalendarSettings, SettingsService, UpdateCalendarSettings};
