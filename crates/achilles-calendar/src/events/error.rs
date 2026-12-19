//! Calendar event, booking and availability errors.

use std::fmt;

use achilles_contacts::ContactsError;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::meetings::{AvailabilityError, ConferenceError};

/// Why a guest series edit that would rebook a released room slot is refused. Sent with the
/// `permission_denied` code so the caller learns the booking reason, not just the refusal.
const GUEST_ROOM_REBOOKED_MESSAGE: &str = "This change would book a room again for some \
occurrences. Edit single occurrences or remove the room.";

/// Why a guest `following` edit that would start a new meeting for the split series is
/// refused. Sent with the `permission_denied` code, like the room refusal above.
const GUEST_CANNOT_HOST_MESSAGE: &str = "Guests cannot host the new meeting this change \
would start. Change this event or all events instead.";

/// Errors returned by calendar event, room-booking and availability services.
#[derive(Debug)]
pub enum CalendarError {
    Contacts(ContactsError),
    RoomBookingConflict,
    /// A guest `all` or `following` edit would book a room slot again for some occurrences.
    GuestRoomRebooked,
    /// A guest `following` split would start a new meeting the guest cannot host.
    GuestCannotHostMeeting,
    Availability(AvailabilityError),
    ConferenceUnavailable,
    /// A conference storage failure; `message` is for logs only, and `retry` is the
    /// shared classification carried through `ConferenceError`.
    ConferenceInternal {
        message: String,
        retry: achilles_core::error::RetryClass,
    },
}

impl fmt::Display for CalendarError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Contacts(err) => err.fmt(f),
            Self::RoomBookingConflict => f.write_str("room booking conflict"),
            Self::GuestRoomRebooked => f.write_str(GUEST_ROOM_REBOOKED_MESSAGE),
            Self::GuestCannotHostMeeting => f.write_str(GUEST_CANNOT_HOST_MESSAGE),
            Self::Availability(err) => err.fmt(f),
            Self::ConferenceUnavailable => f.write_str("conferencing is unavailable"),
            Self::ConferenceInternal { message, .. } => f.write_str(message),
        }
    }
}

impl std::error::Error for CalendarError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Contacts(err) => Some(err),
            Self::RoomBookingConflict
            | Self::GuestRoomRebooked
            | Self::GuestCannotHostMeeting
            | Self::ConferenceUnavailable
            | Self::ConferenceInternal { .. } => None,
            Self::Availability(err) => Some(err),
        }
    }
}

impl From<ContactsError> for CalendarError {
    fn from(err: ContactsError) -> Self {
        Self::Contacts(err)
    }
}

impl From<AvailabilityError> for CalendarError {
    fn from(err: AvailabilityError) -> Self {
        Self::Availability(err)
    }
}

impl From<ConferenceError> for CalendarError {
    fn from(err: ConferenceError) -> Self {
        match err {
            ConferenceError::Unavailable => Self::ConferenceUnavailable,
            ConferenceError::Invalid(_) => {
                Self::Contacts(ContactsError::Conflict("Event cannot host a meeting."))
            }
            ConferenceError::Internal { message, retry } => {
                Self::ConferenceInternal { message, retry }
            }
        }
    }
}

impl From<sqlx::Error> for CalendarError {
    fn from(err: sqlx::Error) -> Self {
        Self::Contacts(ContactsError::Database(err))
    }
}

impl From<CalendarError> for ApiError {
    fn from(err: CalendarError) -> Self {
        match err {
            CalendarError::Contacts(err) => Self::from(err),
            CalendarError::RoomBookingConflict => Self::new(ErrorCode::RoomBookingConflict),
            CalendarError::GuestRoomRebooked => {
                Self::new(ErrorCode::PermissionDenied).with_message(GUEST_ROOM_REBOOKED_MESSAGE)
            }
            CalendarError::GuestCannotHostMeeting => {
                Self::new(ErrorCode::PermissionDenied).with_message(GUEST_CANNOT_HOST_MESSAGE)
            }
            CalendarError::Availability(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
            CalendarError::ConferenceUnavailable => Self::new(ErrorCode::Unavailable)
                .with_retry_after(60)
                .with_cause("conferencing is unavailable"),
            CalendarError::ConferenceInternal { message, retry } if retry.is_retryable() => {
                Self::new(ErrorCode::Unavailable)
                    .with_cause(message)
                    .with_retry_after(5)
            }
            CalendarError::ConferenceInternal { message, .. } => {
                Self::new(ErrorCode::Internal).with_cause(message)
            }
        }
    }
}
