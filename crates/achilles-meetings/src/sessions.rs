//! Meeting session numbering and per-session read records (`meeting_participant_sessions`).

use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// Brings the running session in line with the meeting and its participant rows.
///
/// Precondition: the caller holds the `meetings` row `FOR UPDATE` (or created it in this
/// transaction).
pub(crate) async fn sync_running_session(
    conn: &mut PgConnection,
    meeting_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE meetings \
         SET session_number = session_number + 1, session_opened_at = started_at \
         WHERE id = $1 AND status = 'live' AND session_opened_at IS DISTINCT FROM started_at",
    )
    .bind(meeting_id)
    .execute(&mut *conn)
    .await?;

    let row = sqlx::query(
        "SELECT session_number FROM meetings WHERE id = $1 AND status = 'live' AND kind <> 'call'",
    )
    .bind(meeting_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(());
    };
    let session_number: i32 = row.try_get("session_number")?;

    sqlx::query(
        "INSERT INTO meeting_participant_sessions \
             (meeting_id, participant_org_id, user_id, session_number, joined_at) \
         SELECT mp.meeting_id, mp.participant_org_id, mp.user_id, $2, mp.connected_at \
         FROM meeting_participants mp \
         WHERE mp.meeting_id = $1 AND mp.admission_state = 'admitted' \
         ON CONFLICT (meeting_id, participant_org_id, user_id, session_number) DO NOTHING",
    )
    .bind(meeting_id)
    .bind(session_number)
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        "DELETE FROM meeting_participant_sessions mps \
         USING meeting_participants mp \
         WHERE mps.meeting_id = $1 \
           AND mps.session_number = $2 \
           AND mp.meeting_id = mps.meeting_id \
           AND mp.participant_org_id = mps.participant_org_id \
           AND mp.user_id = mps.user_id \
           AND ( \
               mp.admission_state = 'rejected' \
               OR ( \
                   mp.admission_state IN ('pending', 'waiting') \
                   AND mps.joined_at IS NULL \
                   AND mp.connected_at IS NULL \
               ) \
           )",
    )
    .bind(meeting_id)
    .bind(session_number)
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        "UPDATE meeting_participant_sessions mps \
         SET joined_at = mp.connected_at, updated_at = now() \
         FROM meeting_participants mp \
         WHERE mps.meeting_id = $1 \
           AND mps.session_number = $2 \
           AND mps.joined_at IS NULL \
           AND mp.meeting_id = mps.meeting_id \
           AND mp.participant_org_id = mps.participant_org_id \
           AND mp.user_id = mps.user_id \
           AND mp.connected_at IS NOT NULL",
    )
    .bind(meeting_id)
    .bind(session_number)
    .execute(&mut *conn)
    .await?;

    Ok(())
}
