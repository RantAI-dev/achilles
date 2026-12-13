//! Who may read each numbered session of a meeting (`meeting_participant_sessions`).

use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::caller::Caller;
use crate::error::MeetingError;
use crate::service::MeetingService;
use crate::types::{MeetingKind, ParticipantRole};

/// Which sessions of a meeting a participant may read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReadableSessions {
    /// The active host may read every session.
    All,
    /// Non-host (or rejected/deactivated) participants read only these ascending session numbers.
    Only(Vec<i32>),
}

/// Shared SQL predicate on `mp` (`meeting_participants`), `om` (`org_members`), `u` (`users`)
/// checking whether the participant may read the session identified by `session_expr`.
pub(crate) fn can_read_session_predicate(session_expr: &str) -> String {
    format!(
        "mp.admission_state <> 'rejected' \
         AND om.deactivated_at IS NULL \
         AND u.status = 'active' \
         AND ( \
             mp.role = 'host' \
             OR EXISTS ( \
                 SELECT 1 FROM meeting_participant_sessions mps \
                 WHERE mps.meeting_id = mp.meeting_id \
                   AND mps.participant_org_id = mp.participant_org_id \
                   AND mps.user_id = mp.user_id \
                   AND mps.session_number = {session_expr} \
             ) \
         )"
    )
}

impl MeetingService {
    /// The sessions of `meeting_id` the caller may read. No participant row in the caller's org:
    /// `NotFound`.
    pub async fn readable_sessions(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
    ) -> Result<ReadableSessions, MeetingError> {
        let mut conn = self.pool.acquire().await?;
        let head = sqlx::query(
            "SELECT m.kind, mp.role \
             FROM meetings m \
             JOIN meeting_participants mp \
               ON mp.meeting_id = m.id \
              AND mp.participant_org_id = $2 \
              AND mp.user_id = $3 \
             WHERE m.id = $1 \
               AND (m.org_id = $2 OR (m.org_id IS NULL AND m.kind = 'call'))",
        )
        .bind(meeting_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *conn)
        .await?;

        let Some(head) = head else {
            return Err(MeetingError::NotFound);
        };
        let kind_str: String = head.try_get("kind")?;
        if kind_str == MeetingKind::Call.as_str() {
            return Err(MeetingError::call_meeting_conflict());
        }

        let role_str: String = head.try_get("role")?;
        if role_str == ParticipantRole::Host.as_str() {
            let can_read_all: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                "SELECT EXISTS ( \
                     SELECT 1 \
                     FROM meetings m \
                     JOIN meeting_participants mp \
                       ON mp.meeting_id = m.id \
                      AND mp.participant_org_id = $2 \
                      AND mp.user_id = $3 \
                     JOIN org_members om \
                       ON om.org_id = mp.participant_org_id \
                      AND om.user_id = mp.user_id \
                     JOIN users u ON u.id = om.user_id \
                     WHERE m.id = $1 \
                       AND m.org_id = $2 \
                       AND m.kind <> 'call' \
                       AND {} \
                 )",
                can_read_session_predicate("0")
            )))
            .bind(meeting_id)
            .bind(caller.org_id)
            .bind(caller.user_id)
            .fetch_one(&mut *conn)
            .await?;
            return Ok(if can_read_all {
                ReadableSessions::All
            } else {
                ReadableSessions::Only(Vec::new())
            });
        }

        let sessions: Vec<i32> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT mps_cand.session_number \
             FROM meetings m \
             JOIN meeting_participants mp \
               ON mp.meeting_id = m.id \
              AND mp.participant_org_id = $2 \
              AND mp.user_id = $3 \
             JOIN org_members om \
               ON om.org_id = mp.participant_org_id \
              AND om.user_id = mp.user_id \
             JOIN users u ON u.id = om.user_id \
             JOIN meeting_participant_sessions mps_cand \
               ON mps_cand.meeting_id = mp.meeting_id \
              AND mps_cand.participant_org_id = mp.participant_org_id \
              AND mps_cand.user_id = mp.user_id \
             WHERE m.id = $1 \
               AND m.org_id = $2 \
               AND m.kind <> 'call' \
               AND {} \
             ORDER BY mps_cand.session_number ASC",
            can_read_session_predicate("mps_cand.session_number")
        )))
        .bind(meeting_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_all(&mut *conn)
        .await?;

        Ok(ReadableSessions::Only(sessions))
    }
}

/// Everyone who may read `session_number` now, as `(org_id, user_id)`, ordered.
pub(crate) async fn session_readers(
    conn: &mut PgConnection,
    meeting_id: Uuid,
    session_number: i32,
) -> Result<Vec<(Uuid, Uuid)>, sqlx::Error> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT mp.participant_org_id, mp.user_id \
         FROM meetings m \
         JOIN meeting_participants mp ON mp.meeting_id = m.id \
         JOIN org_members om \
           ON om.org_id = mp.participant_org_id \
          AND om.user_id = mp.user_id \
         JOIN users u ON u.id = om.user_id \
         WHERE m.id = $1 \
           AND mp.participant_org_id = m.org_id \
           AND m.kind <> 'call' \
           AND {} \
         ORDER BY mp.participant_org_id ASC, mp.user_id ASC",
        can_read_session_predicate("$2")
    )))
    .bind(meeting_id)
    .bind(session_number)
    .fetch_all(&mut *conn)
    .await
}

/// Test-only wrapper so `session_readers` stays compiled and directly verifiable.
#[doc(hidden)]
pub async fn session_readers_for_test(
    conn: &mut PgConnection,
    meeting_id: Uuid,
    session_number: i32,
) -> Result<Vec<(Uuid, Uuid)>, sqlx::Error> {
    session_readers(conn, meeting_id, session_number).await
}
