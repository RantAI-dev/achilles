//! What people answer when they are told that a meeting is being recorded.
//!
//! An answer belongs to one connection of one person: the participant id and the session id the
//! media server gave that connection. The browser counts its answers per connection, and the
//! highest revision is the newest one. Rows in `meeting_recording_consents` are only appended.
//!
//! Lock order: the caller's membership `FOR SHARE`, the meeting `FOR NO KEY UPDATE`, the recording
//! `FOR KEY SHARE`, its capture job `FOR UPDATE`, then the insert. Whatever takes a person out of
//! the meeting needs one of the first two for itself, and a delete and every status change lock
//! the recording `FOR UPDATE`. So the admission and the status read here hold until the commit.

use achilles_core::error::{FieldError, RetryClass};
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::service::RecordingService;
use super::types::{RecorderBackend, RecordingStatus};
use crate::caller::Caller;
use crate::error::MeetingError;
use crate::queries::find_active_org_members;
use crate::service::require_participant;
use crate::types::{AdmissionState, MeetingKind, ParticipantRole};

const MAX_CONNECTION_ID_CHARS: usize = 128;
const MAX_REVISIONS_PER_CONNECTION: i64 = 20;
/// The column holds more, so a withdrawal always finds a revision above the newest Stay.
const MAX_STAY_REVISION: i32 = 1_000_000;
const MAX_CONNECTIONS_PER_PERSON: i64 = 50;
/// The host's own answer at the start is the first one of that connection.
const HOST_START_REVISION: i32 = 1;

/// A person's answer to being recorded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConsentDecision {
    Stay,
    Withdraw,
}

impl ConsentDecision {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stay => "stay",
            Self::Withdraw => "withdraw",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "stay" => Some(Self::Stay),
            "withdraw" => Some(Self::Withdraw),
            _ => None,
        }
    }
}

/// Where an answer came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ConsentSource {
    /// The person answered the notice.
    Prompt,
    /// The host started the recording from this connection.
    HostStart,
}

impl ConsentSource {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Prompt => "prompt",
            Self::HostStart => "host_start",
        }
    }
}

/// One answer as the browser sends it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConsentInput {
    pub connection_id: String,
    pub decision: ConsentDecision,
    pub revision: i32,
}

/// The answer that holds for one connection: the newest stored one, or a withdrawal that had
/// nothing to end and is not stored.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecordingConsent {
    pub connection_id: String,
    pub decision: ConsentDecision,
    pub revision: i32,
    pub decided_at: String,
}

/// The time in which a Stay of one connection holds, in microseconds since the Unix epoch on the
/// PostgreSQL clock.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StayInterval {
    /// The participant id, which is the person's identity in the media room.
    pub identity: String,
    pub connection_id: String,
    pub from_us: i64,
    /// `None` while the Stay still holds.
    pub to_us: Option<i64>,
}

/// A withdrawal of one connection of one person, with the time of its own row. The interval it ended
/// can have an earlier end, or be missing because it would have ended before it began.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Withdrawal {
    pub identity: String,
    pub connection_id: String,
    pub at_us: i64,
    /// A Stay of this connection with a lower revision holds only from a later time: the clock was
    /// set back in between.
    pub is_before_stay: bool,
}

/// Every Stay interval of a recording, with the counter of withdrawals they were read at.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StayIntervals {
    pub server_now_us: i64,
    pub consent_seq: i64,
    pub intervals: Vec<StayInterval>,
    pub withdrawals: Vec<Withdrawal>,
}

/// The key of the rows of one connection.
struct ConnectionKey<'a> {
    org_id: Uuid,
    recording_id: Uuid,
    participant_id: Uuid,
    connection_id: &'a str,
}

fn connection_id_error(raw: &str) -> Option<FieldError> {
    let is_valid = (1..=MAX_CONNECTION_ID_CHARS).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    (!is_valid).then(|| FieldError {
        field: "/connectionId".to_owned(),
        code: "invalid_format".to_owned(),
        message: "Use 1 to 128 letters, digits, underscores or hyphens.".to_owned(),
    })
}

/// Refuses a connection id that is not 1 to 128 characters of `[A-Za-z0-9_-]`.
pub(super) fn check_connection_id(raw: &str) -> Result<(), MeetingError> {
    connection_id_error(raw).map_or(Ok(()), |err| Err(MeetingError::Invalid(vec![err])))
}

fn check_input(input: &ConsentInput) -> Result<(), MeetingError> {
    let mut errors: Vec<FieldError> = connection_id_error(&input.connection_id)
        .into_iter()
        .collect();
    if input.revision < 1 {
        errors.push(FieldError {
            field: "/revision".to_owned(),
            code: "out_of_range".to_owned(),
            message: "Must be 1 or more.".to_owned(),
        });
    }
    if input.decision == ConsentDecision::Stay && input.revision > MAX_STAY_REVISION {
        errors.push(FieldError {
            field: "/revision".to_owned(),
            code: "out_of_range".to_owned(),
            message: format!("Must be {MAX_STAY_REVISION} or less for a stay."),
        });
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(MeetingError::Invalid(errors))
    }
}

fn internal(cause: String) -> MeetingError {
    MeetingError::Internal {
        cause,
        retry: RetryClass::Refused,
    }
}

const CONSENT_COLS: &str = "connection_id, decision, revision, \
    to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS decided_at";

fn parse_consent_row(row: &PgRow) -> Result<RecordingConsent, MeetingError> {
    let decision: String = row.try_get("decision")?;
    Ok(RecordingConsent {
        connection_id: row.try_get("connection_id")?,
        decision: ConsentDecision::parse(&decision)
            .ok_or_else(|| internal(format!("unknown consent decision: {decision}")))?,
        revision: row.try_get("revision")?,
        decided_at: row.try_get("decided_at")?,
    })
}

impl RecordingService {
    /// Stores the caller's answer for one of their connections and returns the newest answer of
    /// that connection. A revision that is not newer than the stored one changes nothing, and
    /// `check_limits` says which withdrawals need no row.
    pub async fn store_consent(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        recording_id: Uuid,
        input: &ConsentInput,
    ) -> Result<RecordingConsent, MeetingError> {
        check_input(input)?;
        require_participant(self.perm.as_ref(), caller, meeting_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let (org_id, participant_id) = lock_admission(&mut tx, caller, meeting_id).await?;
        let (status, backend) =
            lock_recording_key(&mut tx, org_id, meeting_id, recording_id).await?;
        if backend == RecorderBackend::Egress && input.decision == ConsentDecision::Withdraw {
            return Err(MeetingError::RecordingWithdrawalNotSupported);
        }
        let is_capture_open = match backend {
            RecorderBackend::Rust => lock_capture_job(&mut tx, recording_id).await?,
            RecorderBackend::Egress => {
                lock_answers_of(&mut tx, recording_id, participant_id).await?;
                false
            }
        };

        let key = ConnectionKey {
            org_id,
            recording_id,
            participant_id,
            connection_id: &input.connection_id,
        };
        let newest = newest_consent(&mut tx, &key).await?;
        if let Some(newest) = newest.as_ref().filter(|n| n.revision >= input.revision) {
            return Ok(newest.clone());
        }

        let is_accepted = match input.decision {
            ConsentDecision::Stay => {
                matches!(
                    status,
                    RecordingStatus::Starting | RecordingStatus::Recording
                )
            }
            // What the recorder already holds is still in its hands until the capture job ends.
            ConsentDecision::Withdraw => status.is_active() && is_capture_open,
        };
        if !is_accepted {
            return Err(MeetingError::RecordingNotActive);
        }
        let newest = newest.as_ref();
        if let Some(unstored) = check_limits(&mut tx, &key, input, newest).await? {
            return Ok(unstored);
        }

        let stored = append_consent(
            &mut tx,
            &key,
            input.decision,
            input.revision,
            ConsentSource::Prompt,
        )
        .await?;
        tx.commit().await?;
        Ok(stored)
    }
}

/// The meeting's org and the caller's participant id, with their admission locked until the
/// commit. Only an admitted participant of a meeting in the caller's org has one. Everybody else
/// gets `NotFound`, and a call answers its conflict. Precondition: caller holds no locks yet.
async fn lock_admission(
    conn: &mut PgConnection,
    caller: &Caller,
    meeting_id: Uuid,
) -> Result<(Uuid, Uuid), MeetingError> {
    // Holds back a deactivation of the caller, which locks the membership before the meeting.
    let active = find_active_org_members(conn, caller.org_id, &[caller.user_id], true).await?;
    if active.is_empty() {
        return Err(MeetingError::NotFound);
    }
    // Holds back a kick, a roster sync, the lobby and the end of the session, and also the other
    // answers: with a lock they share, answers that overlap would keep all of those waiting for as
    // long as they come.
    let kind: String = sqlx::query_scalar(
        "SELECT kind FROM meetings \
         WHERE id = $1 AND (org_id = $2 OR (org_id IS NULL AND kind = 'call')) \
         FOR NO KEY UPDATE",
    )
    .bind(meeting_id)
    .bind(caller.org_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(MeetingError::NotFound)?;
    // Not locked: whoever changes the admission or removes the row holds the meeting `FOR UPDATE`.
    let row = sqlx::query(
        "SELECT id, role, admission_state FROM meeting_participants \
         WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3",
    )
    .bind(meeting_id)
    .bind(caller.org_id)
    .bind(caller.user_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(MeetingError::NotFound)?;

    if kind == MeetingKind::Call.as_str() {
        return Err(MeetingError::call_meeting_conflict());
    }
    // The host is never held in the lobby, whatever their row says.
    let role: String = row.try_get("role")?;
    let admission: String = row.try_get("admission_state")?;
    if role != ParticipantRole::Host.as_str() && admission != AdmissionState::Admitted.as_str() {
        return Err(MeetingError::NotFound);
    }
    Ok((caller.org_id, row.try_get("id")?))
}

async fn lock_recording_key(
    conn: &mut PgConnection,
    org_id: Uuid,
    meeting_id: Uuid,
    recording_id: Uuid,
) -> Result<(RecordingStatus, RecorderBackend), MeetingError> {
    let row = sqlx::query(
        "SELECT status, recorder_backend \
         FROM meeting_recordings \
         WHERE id = $1 AND org_id = $2 AND meeting_id = $3 \
         FOR KEY SHARE",
    )
    .bind(recording_id)
    .bind(org_id)
    .bind(meeting_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(MeetingError::NotFound)?;
    let status: String = row.try_get("status")?;
    let backend: String = row.try_get("recorder_backend")?;
    Ok((
        RecordingStatus::parse(&status)
            .ok_or_else(|| internal(format!("unknown recording status: {status}")))?,
        RecorderBackend::parse(&backend)
            .ok_or_else(|| internal(format!("unknown recorder backend: {backend}")))?,
    ))
}

/// Locks the capture job and says whether its capture has not ended. Precondition: caller holds
/// the `meeting_recordings` row.
async fn lock_capture_job(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<bool, MeetingError> {
    let status: Option<String> = sqlx::query_scalar(
        "SELECT status FROM meeting_recording_jobs \
         WHERE recording_id = $1 AND kind = 'capture' \
         FOR UPDATE",
    )
    .bind(recording_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(status.is_some_and(|s| s == "queued" || s == "running"))
}

/// Makes the answers of one person to one recording wait for each other. Without a job row there
/// is nothing else to lock, and two answers at once could both count the same rows below a limit.
async fn lock_answers_of(
    conn: &mut PgConnection,
    recording_id: Uuid,
    participant_id: Uuid,
) -> Result<(), MeetingError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!(
            "meeting_recording_consents:{recording_id}:{participant_id}"
        ))
        .execute(&mut *conn)
        .await?;
    Ok(())
}

async fn newest_consent(
    conn: &mut PgConnection,
    key: &ConnectionKey<'_>,
) -> Result<Option<RecordingConsent>, MeetingError> {
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT {CONSENT_COLS} \
         FROM meeting_recording_consents \
         WHERE org_id = $1 AND recording_id = $2 AND participant_id = $3 \
           AND connection_id = $4 \
         ORDER BY revision DESC \
         LIMIT 1"
    )))
    .bind(key.org_id)
    .bind(key.recording_id)
    .bind(key.participant_id)
    .bind(key.connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(parse_consent_row).transpose()
}

/// Refuses a Stay above a limit, never a withdrawal. One that ends a Stay is stored above the
/// limit too. One without a Stay to end needs no row, so it is answered without storing it:
/// with `newest` on a full connection that has withdrawn already, and as sent on a connection
/// that never answered. Precondition: caller holds the lock that makes the answers of this
/// connection wait for each other, and read `newest` under it.
async fn check_limits(
    conn: &mut PgConnection,
    key: &ConnectionKey<'_>,
    input: &ConsentInput,
    newest: Option<&RecordingConsent>,
) -> Result<Option<RecordingConsent>, MeetingError> {
    let (revisions, other_connections): (i64, i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE connection_id = $4), \
                count(DISTINCT connection_id) FILTER (WHERE connection_id <> $4) \
         FROM meeting_recording_consents \
         WHERE org_id = $1 AND recording_id = $2 AND participant_id = $3",
    )
    .bind(key.org_id)
    .bind(key.recording_id)
    .bind(key.participant_id)
    .bind(key.connection_id)
    .fetch_one(&mut *conn)
    .await?;
    if revisions >= MAX_REVISIONS_PER_CONNECTION {
        return match (input.decision, newest) {
            (ConsentDecision::Withdraw, Some(n)) if n.decision == ConsentDecision::Stay => Ok(None),
            (ConsentDecision::Withdraw, Some(n)) => Ok(Some(n.clone())),
            _ => Err(MeetingError::Conflict(
                "This connection has answered too often for this recording.",
            )),
        };
    }
    if other_connections >= MAX_CONNECTIONS_PER_PERSON {
        return match (input.decision, newest) {
            (ConsentDecision::Withdraw, Some(_)) => Ok(None),
            (ConsentDecision::Withdraw, None) => unstored_answer(conn, input).await.map(Some),
            (ConsentDecision::Stay, _) => Err(MeetingError::Conflict(
                "You have answered from too many connections for this recording.",
            )),
        };
    }
    Ok(None)
}

/// The answer to `input` when no row is written for it, with the time a row would get now.
async fn unstored_answer(
    conn: &mut PgConnection,
    input: &ConsentInput,
) -> Result<RecordingConsent, MeetingError> {
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT {CONSENT_COLS} \
         FROM (SELECT $1::text AS connection_id, $2::text AS decision, $3::integer AS revision, \
                      clock_timestamp() AS decided_at) AS answer"
    )))
    .bind(&input.connection_id)
    .bind(input.decision.as_str())
    .bind(input.revision)
    .fetch_one(&mut *conn)
    .await?;
    parse_consent_row(&row)
}

/// Appends one answer and moves the counters of the capture job, if the recording has one.
/// Precondition: caller holds the `meeting_recordings` row and the capture job row. The clock is
/// read by the insert, so after both locks.
async fn append_consent(
    conn: &mut PgConnection,
    key: &ConnectionKey<'_>,
    decision: ConsentDecision,
    revision: i32,
    source: ConsentSource,
) -> Result<RecordingConsent, MeetingError> {
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "INSERT INTO meeting_recording_consents ( \
             id, org_id, recording_id, participant_id, connection_id, revision, decision, source, \
             decided_at \
         ) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp()) \
         RETURNING {CONSENT_COLS}"
    )))
    .bind(Uuid::now_v7())
    .bind(key.org_id)
    .bind(key.recording_id)
    .bind(key.participant_id)
    .bind(key.connection_id)
    .bind(revision)
    .bind(decision.as_str())
    .bind(source.as_str())
    .fetch_one(&mut *conn)
    .await?;

    sqlx::query(
        "UPDATE meeting_recording_jobs \
         SET consent_view_seq = consent_view_seq + 1, \
             consent_seq = consent_seq + CASE WHEN $2 THEN 1 ELSE 0 END, \
             updated_at = now() \
         WHERE recording_id = $1 AND kind = 'capture'",
    )
    .bind(key.recording_id)
    .bind(decision == ConsentDecision::Withdraw)
    .execute(&mut *conn)
    .await?;
    parse_consent_row(&row)
}

/// Stores the Stay of the host who starts a recording. Somebody who is no longer the host is
/// refused as by the check before the transaction. Precondition: the caller holds the `meetings`
/// row `FOR UPDATE`, so the role holds until the commit, and inserted the recording in this
/// transaction, so nobody else can see it yet.
pub(super) async fn insert_host_stay(
    conn: &mut PgConnection,
    caller: &Caller,
    org_id: Uuid,
    meeting_id: Uuid,
    recording_id: Uuid,
    connection_id: &str,
) -> Result<(), MeetingError> {
    let participant_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM meeting_participants \
         WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3 AND role = 'host'",
    )
    .bind(meeting_id)
    .bind(caller.org_id)
    .bind(caller.user_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(MeetingError::PermissionDenied)?;
    let key = ConnectionKey {
        org_id,
        recording_id,
        participant_id,
        connection_id,
    };
    append_consent(
        conn,
        &key,
        ConsentDecision::Stay,
        HOST_START_REVISION,
        ConsentSource::HostStart,
    )
    .await?;
    Ok(())
}

/// The intervals in which a Stay holds, for each connection of each person. A Stay ends at the
/// earliest answer with a higher revision, so one that was stored after a later withdrawal holds
/// at no time and is left out. It begins after every withdrawal with a lower revision, also when
/// the clock was set back in between, so two intervals touch only when nobody withdrew between
/// them. Every withdrawal is listed too, whatever is left of the Stay before it. One statement reads
/// everything, so the counter, the clock and the rows belong together.
pub(crate) async fn consent_view(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<StayIntervals, MeetingError> {
    let rows = sqlx::query(
        "WITH head AS MATERIALIZED ( \
             SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint AS server_now_us, \
                    COALESCE(( \
                        SELECT consent_seq FROM meeting_recording_jobs \
                        WHERE recording_id = $1 AND kind = 'capture' \
                    ), 0) AS consent_seq \
         ), answers AS ( \
             SELECT participant_id, connection_id, revision, decision, \
                    (extract(epoch FROM decided_at) * 1000000)::bigint AS decided_us \
             FROM meeting_recording_consents \
             WHERE recording_id = $1 \
               AND org_id = (SELECT org_id FROM meeting_recordings WHERE id = $1) \
         ), bounds AS ( \
             SELECT participant_id::text AS identity, connection_id, revision, decision, \
                    decided_us, \
                    GREATEST(decided_us, 1 + max(decided_us) FILTER (WHERE decision = 'withdraw') \
                        OVER (of_connection ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) \
                    ) AS from_us, \
                    min(decided_us) OVER ( \
                        of_connection ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING \
                    ) AS to_us \
             FROM answers \
             WINDOW of_connection AS ( \
                 PARTITION BY participant_id, connection_id ORDER BY revision \
             ) \
         ), marked AS ( \
             SELECT *, COALESCE(decided_us < max(from_us) FILTER (WHERE decision = 'stay') OVER ( \
                 PARTITION BY identity, connection_id ORDER BY revision \
                 ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING \
             ), false) AS is_before_stay \
             FROM bounds \
         ), kept AS ( \
             SELECT * FROM marked \
             WHERE decision = 'withdraw' OR to_us IS NULL OR to_us > from_us \
         ) \
         SELECT h.server_now_us, h.consent_seq, k.identity, k.connection_id, k.decision, \
                k.from_us, k.to_us, k.decided_us, k.is_before_stay \
         FROM head h \
         LEFT JOIN kept k ON true \
         ORDER BY k.identity, k.connection_id, k.revision",
    )
    .bind(recording_id)
    .fetch_all(&mut *conn)
    .await?;

    let head = rows
        .first()
        .ok_or_else(|| internal("consent view returned no row".to_owned()))?;
    let mut view = StayIntervals {
        server_now_us: head.try_get("server_now_us")?,
        consent_seq: head.try_get("consent_seq")?,
        intervals: Vec::with_capacity(rows.len()),
        withdrawals: Vec::new(),
    };
    for row in &rows {
        // A recording without an answer gives one row that holds only the clock and the counter.
        let Some(identity) = row.try_get::<Option<String>, _>("identity")? else {
            continue;
        };
        let connection_id = row.try_get("connection_id")?;
        if row.try_get::<&str, _>("decision")? == ConsentDecision::Withdraw.as_str() {
            view.withdrawals.push(Withdrawal {
                identity,
                connection_id,
                at_us: row.try_get("decided_us")?,
                is_before_stay: row.try_get("is_before_stay")?,
            });
        } else {
            view.intervals.push(StayInterval {
                identity,
                connection_id,
                from_us: row.try_get("from_us")?,
                to_us: row.try_get("to_us")?,
            });
        }
    }
    Ok(view)
}
