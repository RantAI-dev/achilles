//! Read-only preflight classification for starter meetings.

use std::collections::BTreeSet;

use sqlx::PgConnection;
use sqlx::types::Uuid;

use super::super::fixtures::MeetingSpec;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::seed_dev) enum MeetingAction {
    Create,
    Skip,
}

type StoredMeetingRow = (Uuid, Uuid, String, String);

pub(super) async fn classify_meeting(
    conn: &mut PgConnection,
    meeting: &MeetingSpec,
) -> Result<MeetingAction, String> {
    let existing = sqlx::query_as::<_, StoredMeetingRow>(
        "SELECT host_org_id, host_user_id, kind, title FROM meetings WHERE id = $1",
    )
    .bind(meeting.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some((host_org_id, host_user_id, kind, title)) = existing else {
        return Ok(MeetingAction::Create);
    };

    if host_org_id != meeting.host_org_id
        || host_user_id != meeting.host_id
        || kind != meeting.kind.as_str()
        || title != meeting.title
    {
        return Err(format!(
            "conflict: meeting {} fields do not match fixture",
            meeting.id
        ));
    }

    let rows = sqlx::query_as::<_, (Uuid, Uuid, String)>(
        "SELECT participant_org_id, user_id, role FROM meeting_participants WHERE meeting_id = $1",
    )
    .bind(meeting.id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let expected: BTreeSet<(Uuid, Uuid, String)> = meeting
        .roster
        .iter()
        .map(|&(org_id, user_id, role)| (org_id, user_id, role.to_owned()))
        .collect();
    let stored: BTreeSet<(Uuid, Uuid, String)> = rows.into_iter().collect();

    if stored != expected {
        return Err(format!(
            "conflict: meeting {} participants do not match fixture",
            meeting.id
        ));
    }

    Ok(MeetingAction::Skip)
}
