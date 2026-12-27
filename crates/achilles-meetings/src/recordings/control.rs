//! The calls a recorder worker makes: claim a capture or a compose job, keep its lease, record
//! what it stored and report the end. A Rust library over PostgreSQL, and the only way a worker
//! changes a recording.
//!
//! Every call names the fence number of its claim and is refused once the job has another one.
//! Nothing here depends on the memory of one process: a worker in another process, with its own
//! pool, gets the same answers. The status of a recording is written by the transitions only:
//! a call here locks, checks the fence and calls them.
//!
//! Lock order, as everywhere in the crate: organization, meeting, recording, job, then the rest.
//! A call that may change the recording's status takes `lock_recording` first. A call that only
//! adds a row to the recording takes the recording row in a weaker mode first. A call that only
//! touches its job takes the job alone.
//!
//! Every call opens its transaction with `achilles_db::begin_request`, as the other recording
//! workers do: a wait for a lock ends after 5 s and the call answers `Unavailable`, so a worker
//! never hangs behind a lock and can make the same call again.

mod capture;
mod compose;
mod types;

use std::fmt;
use std::sync::Arc;

use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use uuid::Uuid;

pub use types::{
    CaptureEnd, CaptureGrant, ComposeFailure, ComposeGrant, ComposeResult, ConsentInterval,
    ConsentView, ConsentWithdrawal, ControlError, Lease, LimitKind, LogObjectMeta, Missing,
    StoredLogObject,
};

use crate::error::MeetingError;
use crate::recordings::consent::{StayInterval, Withdrawal, consent_view};
use crate::recordings::log_crypto::{LogKey, LogKeyring};
// The one function that says where a raw log lives: workers write there, the purge deletes there.
use crate::recordings::purge::log_prefix;
use crate::recordings::service::RecordingWakes;
use crate::recordings::store::RecordingOutputStore;

const CAPTURE: &str = "capture";
const COMPOSE: &str = "compose";
const RUNNING: &str = "running";

/// The control functions of the recorder workers. A grant holds the key of one recording's log:
/// never log a grant's key, and never the keyring.
pub struct RecorderControl {
    pool: PgPool,
    keyring: LogKeyring,
    output_store: Option<Arc<dyn RecordingOutputStore>>,
    wakes: Option<RecordingWakes>,
}

impl fmt::Debug for RecorderControl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecorderControl")
            .field("has_output_store", &self.output_store.is_some())
            .finish_non_exhaustive()
    }
}

impl RecorderControl {
    #[must_use]
    pub fn new(pool: PgPool, keyring: LogKeyring) -> Self {
        Self {
            pool,
            keyring,
            output_store: None,
            wakes: None,
        }
    }

    /// Gives the store in which compose runs put their files. `finish_compose` asks it for the
    /// size of the file a run reports, and refuses every file while no store was given.
    #[must_use]
    pub fn with_output_store(mut self, store: Arc<dyn RecordingOutputStore>) -> Self {
        self.output_store = Some(store);
        self
    }

    /// Gives the wakes of the workers that run in this process. `finish_compose` then wakes the
    /// hash worker, so the file need not wait for that worker's next look. A control in another
    /// process has no such worker to wake and is right without it.
    #[must_use]
    pub fn with_wakes(mut self, wakes: RecordingWakes) -> Self {
        self.wakes = Some(wakes);
        self
    }

    /// What the key row of a recording gives this process.
    async fn read_log_key(
        &self,
        conn: &mut PgConnection,
        recording_id: Uuid,
    ) -> Result<KeyState, ControlError> {
        let row: Option<(Vec<u8>, String)> = sqlx::query_as(
            "SELECT key_salt, master_key_id FROM meeting_recording_log_keys \
             WHERE recording_id = $1",
        )
        .bind(recording_id)
        .fetch_optional(&mut *conn)
        .await?;
        let Some((salt, master_key_id)) = row else {
            return Ok(KeyState::RowMissing);
        };
        let Ok(salt) = <[u8; 32]>::try_from(salt) else {
            return Ok(KeyState::OtherMasterKey);
        };
        Ok(
            match self.keyring.log_key(recording_id, &salt, &master_key_id) {
                Ok(key) => KeyState::Usable(key),
                Err(_) => {
                    // The two ids say which master key is asked for. Neither the salt nor a key
                    // goes into a log line.
                    tracing::warn!(
                        recording_id = %recording_id,
                        expected_master_key_id = %master_key_id,
                        held_master_key_id = %self.keyring.master_key_id(),
                        "a recording log was sealed under a master key this process does not hold"
                    );
                    KeyState::OtherMasterKey
                }
            },
        )
    }
}

impl From<sqlx::Error> for ControlError {
    fn from(err: sqlx::Error) -> Self {
        // The SQLSTATE says what kind of failure it was. The text of a database error holds no
        // bound value.
        let code = err
            .as_database_error()
            .and_then(|db_err| db_err.code().map(|code| code.into_owned()));
        match code {
            Some(code) => Self::Unavailable(format!("database error {code}: {err}")),
            None => Self::Unavailable(err.to_string()),
        }
    }
}

impl From<MeetingError> for ControlError {
    fn from(err: MeetingError) -> Self {
        Self::Unavailable(err.to_string())
    }
}

/// What the key row of a recording gives this process.
enum KeyState {
    Usable(LogKey),
    /// The key was deleted: nobody can open the log any more.
    RowMissing,
    /// The key was made with a master key this process does not hold.
    OtherMasterKey,
}

/// A job row that the call holds `FOR UPDATE`.
struct HeldJob {
    status: String,
    consent_seq: i64,
    consent_view_seq: i64,
    has_joined: bool,
    /// Claims so far, this one included.
    attempts: i32,
    /// Compose runs so far that went all the way and gave no usable file.
    full_tries: i32,
    is_past_deadline: bool,
    now_us: i64,
}

impl HeldJob {
    /// The job is this worker's only while it runs under the worker's fence.
    fn running(self) -> Result<Self, ControlError> {
        if self.status == RUNNING {
            Ok(self)
        } else {
            Err(ControlError::Lost)
        }
    }
}

/// What [`lock_job`] reads of a job row, in the order of its columns.
type HeldJobRow = (String, i64, i64, bool, i32, i32, bool, i64);

/// Locks the job a worker claimed under `fence`. No row means the job has another fence by now,
/// or its recording is gone: the worker lost it. The caller still has to look at the status,
/// with [`HeldJob::running`] or, for a repeated end, on its own.
async fn lock_job(
    conn: &mut PgConnection,
    recording_id: Uuid,
    kind: &str,
    fence: i64,
) -> Result<HeldJob, ControlError> {
    let row: Option<HeldJobRow> = sqlx::query_as(
        "SELECT status, consent_seq, consent_view_seq, joined_at IS NOT NULL, attempts, \
                full_tries, COALESCE(deadline_at <= clock_timestamp(), false), \
                (extract(epoch FROM clock_timestamp()) * 1000000)::bigint \
         FROM meeting_recording_jobs \
         WHERE recording_id = $1 AND kind = $2 AND fence = $3 \
         FOR UPDATE",
    )
    .bind(recording_id)
    .bind(kind)
    .bind(fence)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Err(ControlError::Lost);
    };
    Ok(HeldJob {
        status: row.0,
        consent_seq: row.1,
        consent_view_seq: row.2,
        has_joined: row.3,
        attempts: row.4,
        full_tries: row.5,
        is_past_deadline: row.6,
        now_us: row.7,
    })
}

/// Sets the lease of a held job to `seconds` from now.
async fn extend_lease(
    conn: &mut PgConnection,
    recording_id: Uuid,
    kind: &str,
    seconds: i64,
) -> Result<(), ControlError> {
    sqlx::query(
        "UPDATE meeting_recording_jobs \
         SET lease_until = clock_timestamp() + ($3 * interval '1 second'), updated_at = now() \
         WHERE recording_id = $1 AND kind = $2",
    )
    .bind(recording_id)
    .bind(kind)
    .bind(seconds)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Commits when the call succeeded. Otherwise it rolls back before it answers, so that no lock
/// of a refused call is still held when the worker calls again.
async fn settle<T>(
    tx: Transaction<'_, Postgres>,
    answer: Result<T, ControlError>,
) -> Result<T, ControlError> {
    match answer {
        Ok(value) => {
            tx.commit().await?;
            Ok(value)
        }
        Err(err) => {
            // The answer is the first failure. A rollback that fails too ends with the connection.
            let _ = tx.rollback().await;
            Err(err)
        }
    }
}

/// A worker names itself with 1 to 128 characters.
fn check_owner(owner: &str) -> Result<(), ControlError> {
    if (1..=128).contains(&owner.chars().count()) {
        Ok(())
    } else {
        Err(ControlError::Unavailable(
            "a worker name has 1 to 128 characters".to_owned(),
        ))
    }
}

/// The log objects that count, in reading order. What an object left out is kept on the
/// recording and not with the object, so a listed object carries no mark.
async fn read_log_objects(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<Vec<StoredLogObject>, ControlError> {
    let rows: Vec<(i64, i32, i64, i64, i64, Vec<u8>)> = sqlx::query_as(
        "SELECT fence, seq, first_us, last_us, bytes, sha256 \
         FROM meeting_recording_log_objects \
         WHERE recording_id = $1 \
         ORDER BY fence, seq",
    )
    .bind(recording_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.into_iter()
        .map(|(fence, seq, first_us, last_us, bytes, sha256)| {
            let meta = LogObjectMeta {
                seq: u32::try_from(seq).map_err(|_| invalid_row())?,
                first_us,
                last_us,
                bytes: u64::try_from(bytes).map_err(|_| invalid_row())?,
                sha256: <[u8; 32]>::try_from(sha256).map_err(|_| invalid_row())?,
                missing: Missing::default(),
            };
            Ok(StoredLogObject { fence, meta })
        })
        .collect()
}

fn invalid_row() -> ControlError {
    ControlError::Unavailable("a log object row is not valid".to_owned())
}

/// The two consent numbers of a recording. They are counted on its capture job, also once the
/// capture has ended.
async fn consent_numbers(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<(i64, i64), ControlError> {
    let numbers: Option<(i64, i64)> = sqlx::query_as(
        "SELECT consent_seq, consent_view_seq FROM meeting_recording_jobs \
         WHERE recording_id = $1 AND kind = 'capture'",
    )
    .bind(recording_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(numbers.unwrap_or((0, 0)))
}

/// Who may be recorded: the Stay intervals of this one recording. An answer to another recording
/// of the same meeting is not in it.
async fn read_consent_view(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<ConsentView, ControlError> {
    let view = consent_view(conn, recording_id).await?;
    let interval = |stay: StayInterval| ConsentInterval {
        identity: stay.identity,
        connection_id: stay.connection_id,
        from_us: stay.from_us,
        to_us: stay.to_us,
    };
    let withdrawal = |taken_back: Withdrawal| ConsentWithdrawal {
        identity: taken_back.identity,
        connection_id: taken_back.connection_id,
        at_us: taken_back.at_us,
        is_before_stay: taken_back.is_before_stay,
    };
    Ok(ConsentView {
        server_now_us: view.server_now_us,
        consent_seq: view.consent_seq,
        intervals: view.intervals.into_iter().map(interval).collect(),
        withdrawals: view.withdrawals.into_iter().map(withdrawal).collect(),
    })
}
