//! The calendar side of the meetings settle port: whether the calendar still links
//! one meeting, read in the single `read_family` statement (master resolved inside
//! it), so the answer is one snapshot with no calendar lock held.

use achilles_core::meetings::{BoxFuture, ConferenceError, LinkedMeeting, LinkedMeetingReader};
use sqlx::PgConnection;
use uuid::Uuid;

use super::series_meetings::read_family;

/// Stateless reader bound by `achilles-server`; the connection carries all state.
#[derive(Clone, Copy, Debug, Default)]
pub struct PgLinkedMeetingReader;

impl PgLinkedMeetingReader {
    #[must_use]
    pub fn new() -> Self {
        Self
    }
}

impl LinkedMeetingReader<PgConnection> for PgLinkedMeetingReader {
    fn linked<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        calendar_event_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<Option<LinkedMeeting>, ConferenceError>> {
        Box::pin(async move {
            let snapshot = read_family(conn, org_id, calendar_event_id)
                .await
                .map_err(|err| ConferenceError::Internal {
                    retry: achilles_db::retry_class(&err),
                    message: err.to_string(),
                })?;
            Ok(snapshot.linked_meeting(meeting_id).map(
                |(host_user_id, title, attendee_user_ids)| LinkedMeeting {
                    host_user_id,
                    title,
                    attendee_user_ids,
                },
            ))
        })
    }
}
