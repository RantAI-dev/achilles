//! Org calendar settings, holidays and meeting rooms (docs/calendar-meetings.md "Calendar").
//!
//! No HTTP here: the server maps errors onto the error envelope through `ApiError::from`.

pub mod date;
pub mod holidays;
pub mod rooms;
pub mod settings;

pub use achilles_contacts::{Caller, ContactsError, Page, PageRequest};
pub use holidays::{CreateHoliday, Holiday, HolidayService, ListHolidaysQuery, UpdateHoliday};
pub use rooms::{CreateRoom, MeetingRoom, RoomService, UpdateRoom};
pub use settings::{CalendarSettings, SettingsService, UpdateCalendarSettings};
