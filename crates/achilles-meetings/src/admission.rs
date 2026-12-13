//! Single writer for `meeting_participants` inserts and `admission_state` transitions.

use sqlx::PgConnection;
use uuid::Uuid;

use crate::sessions::sync_running_session;
use crate::types::{AdmissionState, ParticipantRole};

/// One row to insert into `meeting_participants`.
pub(crate) struct NewParticipant {
    pub id: Uuid,
    pub org_id: Uuid,
    pub user_id: Uuid,
    pub role: ParticipantRole,
    pub state: AdmissionState,
}

/// Every allowed write to `meeting_participants` inserts or `admission_state` transitions.
pub(crate) enum AdmissionWrite<'a> {
    /// New rows.
    Add(&'a [NewParticipant]),
    /// A call answer: the row is inserted, or an existing one becomes admitted.
    AddOrAdmit(&'a NewParticipant),
    /// One row by its id. `disconnect` also clears `livekit_sid` and `connected_at`.
    Row {
        participant_id: Uuid,
        state: AdmissionState,
        disconnect: bool,
    },
    /// People by `(org_id, user_id)`.
    People {
        people: &'a [(Uuid, Uuid)],
        state: AdmissionState,
    },
    /// Lobby turned on: admitted people who are not the host and not connected go to pending.
    LobbyOn,
    /// Lobby turned off: pending and waiting people who are not the host become admitted.
    LobbyOff,
    /// A scheduled meeting went back to idle: everyone but the host becomes pending or admitted.
    ResetBetweenSessions { is_lobby_enabled: bool },
}

/// Returns the number of rows changed.
///
/// Precondition: the caller holds the `meetings` row `FOR UPDATE` (or created it in this
/// transaction).
pub(crate) async fn write_admission(
    conn: &mut PgConnection,
    meeting_id: Uuid,
    write: AdmissionWrite<'_>,
) -> Result<u64, sqlx::Error> {
    let changed = match write {
        AdmissionWrite::Add(rows) => {
            if rows.is_empty() {
                0
            } else {
                let ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
                let org_ids: Vec<Uuid> = rows.iter().map(|r| r.org_id).collect();
                let user_ids: Vec<Uuid> = rows.iter().map(|r| r.user_id).collect();
                let roles: Vec<&str> = rows.iter().map(|r| r.role.as_str()).collect();
                let states: Vec<&str> = rows.iter().map(|r| r.state.as_str()).collect();
                sqlx::query(
                    "INSERT INTO meeting_participants \
                         (id, meeting_id, participant_org_id, user_id, role, admission_state) \
                     SELECT id, $2, org_id, user_id, role, admission_state \
                     FROM UNNEST($1::uuid[], $3::uuid[], $4::uuid[], $5::text[], $6::text[]) \
                         AS t(id, org_id, user_id, role, admission_state)",
                )
                .bind(&ids)
                .bind(meeting_id)
                .bind(&org_ids)
                .bind(&user_ids)
                .bind(&roles)
                .bind(&states)
                .execute(&mut *conn)
                .await?
                .rows_affected()
            }
        }
        AdmissionWrite::AddOrAdmit(p) => sqlx::query(
            "INSERT INTO meeting_participants \
                 (id, meeting_id, participant_org_id, user_id, role, admission_state) \
             VALUES ($1, $2, $3, $4, $5, $6) \
             ON CONFLICT (meeting_id, participant_org_id, user_id) \
             DO UPDATE SET admission_state = $6, updated_at = now()",
        )
        .bind(p.id)
        .bind(meeting_id)
        .bind(p.org_id)
        .bind(p.user_id)
        .bind(p.role.as_str())
        .bind(p.state.as_str())
        .execute(&mut *conn)
        .await?
        .rows_affected(),
        AdmissionWrite::Row {
            participant_id,
            state,
            disconnect,
        } => {
            if disconnect {
                sqlx::query(
                    "UPDATE meeting_participants \
                     SET admission_state = $2, livekit_sid = NULL, connected_at = NULL, \
                         updated_at = now() \
                     WHERE id = $1 AND meeting_id = $3",
                )
                .bind(participant_id)
                .bind(state.as_str())
                .bind(meeting_id)
                .execute(&mut *conn)
                .await?
                .rows_affected()
            } else {
                sqlx::query(
                    "UPDATE meeting_participants \
                     SET admission_state = $2, updated_at = now() \
                     WHERE id = $1 AND meeting_id = $3",
                )
                .bind(participant_id)
                .bind(state.as_str())
                .bind(meeting_id)
                .execute(&mut *conn)
                .await?
                .rows_affected()
            }
        }
        AdmissionWrite::People { people, state } => {
            if people.is_empty() {
                0
            } else {
                let org_ids: Vec<Uuid> = people.iter().map(|(o, _)| *o).collect();
                let user_ids: Vec<Uuid> = people.iter().map(|(_, u)| *u).collect();
                sqlx::query(
                    "UPDATE meeting_participants \
                     SET admission_state = $2, updated_at = now() \
                     WHERE meeting_id = $1 \
                       AND (participant_org_id, user_id) IN (SELECT * FROM UNNEST($3::uuid[], $4::uuid[]))",
                )
                .bind(meeting_id)
                .bind(state.as_str())
                .bind(&org_ids)
                .bind(&user_ids)
                .execute(&mut *conn)
                .await?
                .rows_affected()
            }
        }
        AdmissionWrite::LobbyOn => sqlx::query(
            "UPDATE meeting_participants \
             SET admission_state = 'pending', updated_at = now() \
             WHERE meeting_id = $1 \
               AND role <> 'host' \
               AND admission_state = 'admitted' \
               AND connected_at IS NULL",
        )
        .bind(meeting_id)
        .execute(&mut *conn)
        .await?
        .rows_affected(),
        AdmissionWrite::LobbyOff => sqlx::query(
            "UPDATE meeting_participants \
             SET admission_state = 'admitted', updated_at = now() \
             WHERE meeting_id = $1 \
               AND role <> 'host' \
               AND admission_state IN ('pending', 'waiting')",
        )
        .bind(meeting_id)
        .execute(&mut *conn)
        .await?
        .rows_affected(),
        AdmissionWrite::ResetBetweenSessions { is_lobby_enabled } => sqlx::query(
            "UPDATE meeting_participants \
             SET admission_state = CASE WHEN $2 THEN 'pending' ELSE 'admitted' END, \
                 updated_at = now() \
             WHERE meeting_id = $1 AND role <> 'host'",
        )
        .bind(meeting_id)
        .bind(is_lobby_enabled)
        .execute(&mut *conn)
        .await?
        .rows_affected(),
    };

    sync_running_session(conn, meeting_id).await?;
    Ok(changed)
}
