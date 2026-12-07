//! Calendar event, booking and availability errors.

use std::fmt;

use achilles_contacts::ContactsError;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::meetings::AvailabilityError;

/// Errors returned by calendar event, room-booking and availability services.
#[derive(Debug)]
pub enum CalendarError {
    Contacts(ContactsError),
    RoomBookingConflict,
    Availability(AvailabilityError),
}

impl fmt::Display for CalendarError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Contacts(err) => err.fmt(f),
            Self::RoomBookingConflict => f.write_str("room booking conflict"),
            Self::Availability(err) => err.fmt(f),
        }
    }
}

impl std::error::Error for CalendarError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Contacts(err) => Some(err),
            Self::RoomBookingConflict => None,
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
            CalendarError::Availability(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
        }
    }
}
