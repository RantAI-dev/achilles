//! The exit codes by which a child says what was wrong with its input.

use crate::error::OfficeError;

const INVALID: u8 = 65;
const TOO_LARGE: u8 = 66;
const UNSUPPORTED: u8 = 67;
const UNSAFE_XML: u8 = 68;
const INTERNAL: u8 = 70;

/// The exit code of a child whose task failed with `error`.
#[must_use]
pub const fn exit_code(error: &OfficeError) -> u8 {
    match error {
        OfficeError::Invalid => INVALID,
        OfficeError::PayloadTooLarge => TOO_LARGE,
        OfficeError::UnsupportedMediaType => UNSUPPORTED,
        OfficeError::UnsafeXml => UNSAFE_XML,
        OfficeError::Overloaded { .. }
        | OfficeError::NotFound
        | OfficeError::Conflict
        | OfficeError::PermissionDenied
        | OfficeError::StorageLimitReached
        | OfficeError::TooManyJobs { .. }
        | OfficeError::Internal(_) => INTERNAL,
    }
}

/// The error a non-zero exit code stands for.
pub(super) fn error_of(code: i32) -> OfficeError {
    match u8::try_from(code) {
        Ok(INVALID) => OfficeError::Invalid,
        Ok(TOO_LARGE) => OfficeError::PayloadTooLarge,
        Ok(UNSUPPORTED) => OfficeError::UnsupportedMediaType,
        Ok(UNSAFE_XML) => OfficeError::UnsafeXml,
        _ => OfficeError::Internal(format!("office child ended with exit code {code}")),
    }
}
