//! Calendar event reminder scheduling and `calendar.reminder` job handler
//! (docs/calendar-meetings.md "Calendar").

mod handler;
mod schedule;

/// Scheduled job kind for calendar event reminders.
pub const KIND_CALENDAR_REMINDER: &str = "calendar.reminder";

pub use handler::{CalendarReminderHandler, register_job_handlers};
pub(crate) use schedule::{cancel_event_reminder, recompute_event_reminder};
