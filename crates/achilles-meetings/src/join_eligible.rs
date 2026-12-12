//! Join eligibility from the meeting and participant rows: ended, locked, rejected and
//! not admitted, in that order.

use crate::error::MeetingError;
use crate::types::{AdmissionState, MeetingKind, MeetingStatus, ParticipantRole};

pub(crate) fn check_join_eligible(
    status: &str,
    is_locked: bool,
    role: &str,
    admission_state: &str,
    kind: MeetingKind,
) -> Result<(), MeetingError> {
    if status == MeetingStatus::Ended.as_str() {
        return Err(MeetingError::MeetingEnded);
    }
    let is_host = role == ParticipantRole::Host.as_str();
    if is_locked && !is_host {
        return Err(MeetingError::MeetingLocked);
    }
    if !is_host || kind == MeetingKind::Call {
        if admission_state == AdmissionState::Rejected.as_str() {
            return Err(MeetingError::MeetingRejected);
        }
        if admission_state != AdmissionState::Admitted.as_str() {
            return Err(MeetingError::MeetingNotAdmitted);
        }
    }
    Ok(())
}
