//! Background hash worker: claims due `processing` recordings one at a time, streams and
//! verifies their file outside any database connection, inserts the blob and transitions to
//! `ready`, retries transient errors with backoff, and empties `meeting_recording_orphan_keys`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_core::time::civil_from_days;
use sqlx::AssertSqlSafe;
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use super::hash_give_up::give_up_file;
use super::ownership::{KeyClaim, OWNS_STORAGE_KEY, key_claim};
use super::store::{
    MAX_RECORDING_BYTES, NewRecordingBlob, RecordingBlobStore, RecordingFileType,
    RecordingStoreError, VerifiedRecording,
};
use super::transitions::{
    LockedRecording, claim_processing_attempt, give_back_processing_attempt, lock_recording,
    owns_claimed_attempt, schedule_processing_retry, to_ready_claimed,
};
use super::types::{RecorderBackend, RecordingStatus};
use crate::error::MeetingError;

const HASH_ADVISORY_LOCK_KEY: &str = "meeting_recordings_hash";
const ORPHAN_BATCH_LIMIT: i64 = 20;
const MAX_PROCESSING_ATTEMPTS: i32 = 5;

const DEFAULT_POLL_INTERVAL: Duration = Duration::from_secs(30);
const DEFAULT_LEASE_DURATION: Duration = Duration::from_secs(15 * 60);
const DEFAULT_READ_TIMEOUT: Duration = Duration::from_secs(12 * 60);
const DEFAULT_DELETE_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_DRAIN_BUDGET: Duration = Duration::from_secs(30);
const DEFAULT_RETRY_DELAYS: [Duration; 4] = [
    Duration::from_secs(30),
    Duration::from_secs(120),
    Duration::from_secs(480),
    Duration::from_secs(1800),
];

/// Dependencies required by the recording hash worker.
#[derive(Clone)]
pub struct RecordingHashDeps {
    pub pool: sqlx::PgPool,
    pub store: Arc<dyn RecordingBlobStore>,
    pub wake: Arc<Notify>,
    pub outbox_wake: Option<Arc<Notify>>,
}

/// Outcome of a single [`hash_once`] pass.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HashOutcome {
    /// No due recording was eligible (none due, or another worker holds a live lease).
    Idle,
    /// A recording was verified, stored as a blob, and moved to `ready`.
    Ready,
    /// A recording was moved to `failed` (`Missing`, `Invalid`, or exhausted attempts).
    Failed,
    /// The file of a `rust` recording was given up for one of the reasons of `Failed` before the
    /// compose deadline: the recording is `composing` again.
    ComposeAgain,
    /// A transient error occurred; the recording remains `processing` and was scheduled for retry.
    Retried,
    /// The recording (or its meeting or organization) was deleted; orphan keys were drained.
    Deleted,
    /// Another worker took the lease or moved the recording before this pass finished.
    LeaseLost,
    /// Shutdown was requested during the read; the claimed attempt was given back.
    Shutdown,
}

/// Injectable intervals for tests so they do not wait 12-30 minutes.
#[derive(Clone, Copy, Debug)]
#[doc(hidden)]
pub struct HashWorkerTimings {
    pub poll_interval: Duration,
    pub lease_duration: Duration,
    pub read_timeout: Duration,
    pub delete_timeout: Duration,
    pub drain_budget: Duration,
    pub retry_delays: [Duration; 4],
}

impl HashWorkerTimings {
    pub const DEFAULT: Self = Self {
        poll_interval: DEFAULT_POLL_INTERVAL,
        lease_duration: DEFAULT_LEASE_DURATION,
        read_timeout: DEFAULT_READ_TIMEOUT,
        delete_timeout: DEFAULT_DELETE_TIMEOUT,
        drain_budget: DEFAULT_DRAIN_BUDGET,
        retry_delays: DEFAULT_RETRY_DELAYS,
    };

    const fn retry_delay_for_attempt(self, claimed_attempt: i32) -> Duration {
        let [d1, d2, d3, d4] = self.retry_delays;
        match claimed_attempt {
            1 => d1,
            2 => d2,
            3 => d3,
            _ => d4,
        }
    }
}

struct ClaimedRecording {
    recording_id: Uuid,
    storage_key: String,
    claimed_attempt: i32,
    claimed_lease_until_us: i64,
}

enum ClaimedRow {
    Owned(Box<LockedRecording>),
    Gone,
    LeaseLost,
}

enum ClaimStep {
    Claimed(ClaimedRecording),
    Done(HashOutcome),
}

enum ReadStep {
    Completed(Result<VerifiedRecording, RecordingStoreError>),
    TimedOut,
    Shutdown,
}

enum FinishResult {
    Ready,
    Gone,
    LeaseLost,
    Invalid(String),
    Retryable(String),
}

/// Runs the background recording hash worker until `shutdown` becomes `true`.
///
/// Empties up to 20 keys from `meeting_recording_orphan_keys` at the start of every loop turn,
/// then claims and hashes at most one due `processing` recording at a time across all servers.
/// Loops immediately after a successful hash, permanent failure, deleted recording, or full orphan
/// batch; waits on `deps.wake` or every 30 s when idle, lease-contended, or when the store or
/// database fails.
pub async fn run_recording_hash_worker(deps: RecordingHashDeps, shutdown: watch::Receiver<bool>) {
    run_recording_hash_worker_with_timings(deps, HashWorkerTimings::DEFAULT, shutdown).await;
}

/// Same as [`run_recording_hash_worker`] with injectable intervals for tests.
#[doc(hidden)]
pub async fn run_recording_hash_worker_with_timings(
    deps: RecordingHashDeps,
    timings: HashWorkerTimings,
    mut shutdown: watch::Receiver<bool>,
) {
    loop {
        if *shutdown.borrow() {
            return;
        }

        let (orphan_removed, orphan_failed) =
            match drain_orphan_recording_keys_with(&deps, timings, Some(&mut shutdown)).await {
                Ok(removed) => (removed, false),
                Err(err) => {
                    tracing::warn!(error = %err, "orphan recording key cleanup failed");
                    (0, true)
                }
            };

        if *shutdown.borrow() {
            return;
        }

        let run_next_at_once = if orphan_failed {
            false
        } else {
            match hash_once_inner(&deps, timings, Some(&mut shutdown)).await {
                Ok(HashOutcome::Shutdown) => return,
                Ok(
                    HashOutcome::Ready
                    | HashOutcome::Failed
                    | HashOutcome::ComposeAgain
                    | HashOutcome::Deleted,
                ) => true,
                Ok(HashOutcome::Idle) => {
                    orphan_removed >= usize::try_from(ORPHAN_BATCH_LIMIT).unwrap_or(20)
                }
                Ok(HashOutcome::Retried | HashOutcome::LeaseLost) => false,
                Err(err) => {
                    tracing::warn!(error = %err, "recording hash worker pass failed");
                    false
                }
            }
        };

        if run_next_at_once {
            continue;
        }

        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => {
                return;
            }
            () = deps.wake.notified() => {}
            () = tokio::time::sleep(timings.poll_interval) => {}
        }
    }
}

/// Runs one claim-verify-finish pass on the oldest due `processing` recording.
pub async fn hash_once(deps: &RecordingHashDeps) -> Result<HashOutcome, MeetingError> {
    hash_once_inner(deps, HashWorkerTimings::DEFAULT, None).await
}

/// Same as [`hash_once`] with injectable intervals for tests.
#[doc(hidden)]
pub async fn hash_once_with_timings(
    deps: &RecordingHashDeps,
    timings: HashWorkerTimings,
) -> Result<HashOutcome, MeetingError> {
    hash_once_inner(deps, timings, None).await
}

/// Runs one turn of emptying `meeting_recording_orphan_keys` (up to 20 keys, least recently updated
/// first) and returns how many keys were removed from the table.
pub async fn drain_orphan_recording_keys(deps: &RecordingHashDeps) -> Result<usize, MeetingError> {
    drain_orphan_recording_keys_with(deps, HashWorkerTimings::DEFAULT, None).await
}

/// Same as [`drain_orphan_recording_keys`] with an injectable delete timeout and a shutdown
/// watch that ends the drain between keys and mid-delete. A delete that times out moves its
/// key to the back and ends the turn; an ordinary delete error moves on to the next key. No
/// further key is started once the turn has used up `drain_budget`.
///
/// A key that a `failed` recording still owns, because it ended less than 24 hours ago, keeps its
/// entry and its file. The batch skips such a key, so it waits for a later turn without taking a
/// slot from the keys behind it.
#[doc(hidden)]
pub async fn drain_orphan_recording_keys_with(
    deps: &RecordingHashDeps,
    timings: HashWorkerTimings,
    mut shutdown: Option<&mut watch::Receiver<bool>>,
) -> Result<usize, MeetingError> {
    // No per-key lock here, unlike `egress_gc`: that lock is held across an S3 delete with a 5 s
    // limit, but this drain's delete limit is 30 s, and holding a transaction across it would
    // stall a one-connection pool (`orphan_table_skips_used_keys_moves_failed_to_back_and_takes_two_turns_for_25`).
    // failed_row_over_23_hours_stays_failed_on_every_transition and
    // egress_blob_registers_only_for_a_processing_row guard the invariants instead. Remaining
    // risk: a clock jump, a transaction that hangs for more than an hour, or manual SQL.
    let sql = format!(
        "SELECT storage_key \
         FROM meeting_recording_orphan_keys \
         WHERE NOT EXISTS ( \
             SELECT 1 FROM meeting_recordings \
             WHERE storage_key = meeting_recording_orphan_keys.storage_key \
               AND status = 'failed' AND {OWNS_STORAGE_KEY} \
         ) \
         ORDER BY updated_at ASC, storage_key ASC \
         LIMIT $1"
    );
    let keys: Vec<String> = sqlx::query_scalar(AssertSqlSafe(sql))
        .bind(ORPHAN_BATCH_LIMIT)
        .fetch_all(&deps.pool)
        .await?;

    let started = Instant::now();
    let mut removed = 0usize;
    for (index, key) in keys.into_iter().enumerate() {
        // A store with its own time limit answers a hanging delete with an ordinary error, so the
        // delete timeout alone would let 20 slow keys hold up the next recording for minutes.
        if index > 0 && started.elapsed() >= timings.drain_budget {
            return Ok(removed);
        }
        if shutdown.as_ref().is_some_and(|s| *s.borrow()) {
            return Ok(removed);
        }

        // Decide in one transaction, without touching object storage. An owned key drops its entry
        // here, and a `Free` key keeps its entry until the delete below. A `Free` decision stays
        // true until that delete (see `key_claim`), so the object delete runs after the commit.
        let (claim, present) = {
            let mut tx = achilles_db::begin_request(&deps.pool).await?;
            let claim = key_claim(&mut tx, &key).await?;
            let present: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM meeting_recording_orphan_keys WHERE storage_key = $1)",
            )
            .bind(&key)
            .fetch_one(&mut *tx)
            .await?;
            if present && claim == KeyClaim::InUse {
                sqlx::query("DELETE FROM meeting_recording_orphan_keys WHERE storage_key = $1")
                    .bind(&key)
                    .execute(&mut *tx)
                    .await?;
            }
            tx.commit().await?;
            (claim, present)
        };

        if !present {
            continue;
        }
        match claim {
            KeyClaim::InUse => {
                removed += 1;
                continue;
            }
            KeyClaim::YoungFailed => continue,
            KeyClaim::Free => {}
        }

        // Delete from object storage outside any database connection or transaction.
        match delete_orphan_object(
            &deps.store,
            &key,
            timings.delete_timeout,
            shutdown.as_deref_mut(),
        )
        .await
        {
            DeleteStep::Done(Ok(())) => {
                let mut tx = achilles_db::begin_request(&deps.pool).await?;
                let res =
                    sqlx::query("DELETE FROM meeting_recording_orphan_keys WHERE storage_key = $1")
                        .bind(&key)
                        .execute(&mut *tx)
                        .await?;
                tx.commit().await?;
                if res.rows_affected() > 0 {
                    removed += 1;
                }
            }
            DeleteStep::Done(Err(err)) => {
                tracing::warn!(
                    storage_key = %key,
                    error = %err,
                    "orphan recording object delete failed"
                );
                bump_orphan_key_to_back(deps, &key).await?;
            }
            DeleteStep::TimedOut => {
                tracing::warn!(storage_key = %key, "orphan recording object delete timed out");
                bump_orphan_key_to_back(deps, &key).await?;
                // A store that hangs on one key must not hold up the rest of this turn;
                // the bumped key goes last on the next turn.
                return Ok(removed);
            }
            // Shutdown mid-delete: the object may or may not be gone, so leave the key for the
            // next turn and stop the drain.
            DeleteStep::Shutdown => return Ok(removed),
        }
    }

    Ok(removed)
}

enum DeleteStep {
    Done(Result<(), RecordingStoreError>),
    TimedOut,
    Shutdown,
}

async fn delete_orphan_object(
    store: &Arc<dyn RecordingBlobStore>,
    key: &str,
    delete_timeout: Duration,
    shutdown: Option<&mut watch::Receiver<bool>>,
) -> DeleteStep {
    let delete = tokio::time::timeout(delete_timeout, store.delete_object(key));
    match shutdown {
        None => match delete.await {
            Ok(res) => DeleteStep::Done(res),
            Err(_elapsed) => DeleteStep::TimedOut,
        },
        Some(shutdown) => {
            tokio::select! {
                biased;
                () = wait_for_shutdown(shutdown) => DeleteStep::Shutdown,
                res = delete => match res {
                    Ok(res) => DeleteStep::Done(res),
                    Err(_elapsed) => DeleteStep::TimedOut,
                },
            }
        }
    }
}

async fn bump_orphan_key_to_back(deps: &RecordingHashDeps, key: &str) -> Result<(), MeetingError> {
    // Move the failing key behind older entries so one bad key does not starve others.
    let mut tx = achilles_db::begin_request(&deps.pool).await?;
    sqlx::query(
        "UPDATE meeting_recording_orphan_keys \
         SET updated_at = GREATEST( \
             now(), \
             COALESCE( \
                 (SELECT max(updated_at) + interval '1 microsecond' FROM meeting_recording_orphan_keys), \
                 now() \
             ) \
         ) \
         WHERE storage_key = $1",
    )
    .bind(key)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn hash_once_inner(
    deps: &RecordingHashDeps,
    timings: HashWorkerTimings,
    mut shutdown: Option<&mut watch::Receiver<bool>>,
) -> Result<HashOutcome, MeetingError> {
    let claimed = match claim_recording_for_hash(deps, timings, shutdown.as_deref_mut()).await? {
        ClaimStep::Claimed(claimed) => claimed,
        ClaimStep::Done(outcome) => return Ok(outcome),
    };

    let read_step = read_recording_with_limits(
        deps,
        &claimed.storage_key,
        timings.read_timeout,
        shutdown.as_deref_mut(),
    )
    .await;

    match read_step {
        ReadStep::Shutdown => {
            if let Err(err) = give_back_claimed_recording(deps, &claimed).await {
                tracing::warn!(
                    recording_id = %claimed.recording_id,
                    attempt = claimed.claimed_attempt,
                    error = %err,
                    "failed to return recording hash attempt on shutdown"
                );
            }
            Ok(HashOutcome::Shutdown)
        }
        ReadStep::Completed(Ok(verified)) if !is_valid_verified_size(verified.size_bytes) => {
            tracing::warn!(
                recording_id = %claimed.recording_id,
                attempt = claimed.claimed_attempt,
                size_bytes = verified.size_bytes,
                "recording object invalid size during verification"
            );
            fail_claimed_recording(deps, &claimed, timings, shutdown.as_deref_mut()).await
        }
        ReadStep::Completed(Ok(verified)) => {
            match try_finish_recording(deps, &claimed, &verified).await {
                FinishResult::Ready => {
                    wake_outbox(deps);
                    Ok(HashOutcome::Ready)
                }
                FinishResult::Gone => {
                    insert_orphan_key(deps, &claimed.storage_key).await?;
                    drain_orphan_recording_keys_with(deps, timings, shutdown.as_deref_mut())
                        .await?;
                    Ok(HashOutcome::Deleted)
                }
                FinishResult::LeaseLost => Ok(HashOutcome::LeaseLost),
                FinishResult::Invalid(reason) => {
                    tracing::warn!(
                        recording_id = %claimed.recording_id,
                        attempt = claimed.claimed_attempt,
                        error = %reason,
                        "recording blob insert rejected as invalid or missing"
                    );
                    fail_claimed_recording(deps, &claimed, timings, shutdown.as_deref_mut()).await
                }
                FinishResult::Retryable(err) => {
                    tracing::warn!(
                        recording_id = %claimed.recording_id,
                        attempt = claimed.claimed_attempt,
                        error = %err,
                        "recording hash finish failed; retrying or failing"
                    );
                    retry_or_fail_claimed_recording(
                        deps,
                        &claimed,
                        timings,
                        shutdown.as_deref_mut(),
                    )
                    .await
                }
            }
        }
        ReadStep::Completed(Err(RecordingStoreError::Missing)) => {
            tracing::warn!(
                recording_id = %claimed.recording_id,
                attempt = claimed.claimed_attempt,
                "recording object missing during verification"
            );
            fail_claimed_recording(deps, &claimed, timings, shutdown.as_deref_mut()).await
        }
        ReadStep::Completed(Err(RecordingStoreError::Invalid(reason))) => {
            tracing::warn!(
                recording_id = %claimed.recording_id,
                attempt = claimed.claimed_attempt,
                error = %reason,
                "recording object invalid during verification"
            );
            fail_claimed_recording(deps, &claimed, timings, shutdown.as_deref_mut()).await
        }
        ReadStep::Completed(Err(RecordingStoreError::Unavailable(reason))) => {
            tracing::warn!(
                recording_id = %claimed.recording_id,
                attempt = claimed.claimed_attempt,
                error = %reason,
                "recording store unavailable during verification"
            );
            retry_or_fail_claimed_recording(deps, &claimed, timings, shutdown.as_deref_mut()).await
        }
        ReadStep::TimedOut => {
            tracing::warn!(
                recording_id = %claimed.recording_id,
                attempt = claimed.claimed_attempt,
                "recording verification timed out"
            );
            retry_or_fail_claimed_recording(deps, &claimed, timings, shutdown).await
        }
    }
}

async fn claim_recording_for_hash(
    deps: &RecordingHashDeps,
    timings: HashWorkerTimings,
    shutdown: Option<&mut watch::Receiver<bool>>,
) -> Result<ClaimStep, MeetingError> {
    let mut tx = achilles_db::begin_request(&deps.pool).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(HASH_ADVISORY_LOCK_KEY)
        .execute(&mut *tx)
        .await?;

    let has_live_lease: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 \
             FROM meeting_recordings \
             WHERE status = 'processing' \
               AND processing_lease_until > now() \
         )",
    )
    .fetch_one(&mut *tx)
    .await?;

    if has_live_lease {
        tx.commit().await?;
        return Ok(ClaimStep::Done(HashOutcome::Idle));
    }

    let candidate_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT id \
         FROM meeting_recordings \
         WHERE status = 'processing' \
           AND processing_next_at <= now() \
           AND (processing_lease_until IS NULL OR processing_lease_until <= now()) \
         ORDER BY processing_next_at ASC, id ASC \
         LIMIT 1",
    )
    .fetch_optional(&mut *tx)
    .await?;

    let Some(candidate_id) = candidate_id else {
        tx.commit().await?;
        return Ok(ClaimStep::Done(HashOutcome::Idle));
    };

    let Some(locked) = lock_recording(&mut tx, candidate_id).await? else {
        tx.rollback().await?;
        drain_orphan_recording_keys_with(deps, timings, shutdown).await?;
        return Ok(ClaimStep::Done(HashOutcome::Deleted));
    };

    if locked.row.status != RecordingStatus::Processing {
        tx.commit().await?;
        return Ok(ClaimStep::Done(HashOutcome::Idle));
    }

    if locked.row.processing_attempts >= MAX_PROCESSING_ATTEMPTS {
        let given_up = give_up_file(&mut tx, &locked.row, None).await?;
        tx.commit().await?;
        let Some(outcome) = given_up else {
            return Ok(ClaimStep::Done(HashOutcome::Idle));
        };
        wake_outbox(deps);
        tracing::warn!(
            recording_id = %locked.row.id,
            attempts = locked.row.processing_attempts,
            outcome = ?outcome,
            "recording fifth processing attempt crashed; gave up on the file"
        );
        return Ok(ClaimStep::Done(outcome));
    }

    let Some(claimed) = claim_processing_attempt(
        &mut tx,
        locked.row.id,
        locked.row.processing_attempts,
        timings.lease_duration,
    )
    .await?
    else {
        tx.commit().await?;
        return Ok(ClaimStep::Done(HashOutcome::Idle));
    };

    tx.commit().await?;
    Ok(ClaimStep::Claimed(ClaimedRecording {
        recording_id: locked.row.id,
        storage_key: locked.row.storage_key,
        claimed_attempt: claimed.attempt,
        claimed_lease_until_us: claimed.lease_until_us,
    }))
}

/// Stores a claimed storage key as an orphan before draining: the delete trigger records only
/// rows deleted while `processing`, so a row another run failed and that was then deleted would
/// otherwise leave its file behind. `ON CONFLICT` keeps a trigger-recorded key intact. A key may
/// go in only when its recording row is gone, because the drain deletes the file after its
/// "in use" check has committed.
async fn insert_orphan_key(
    deps: &RecordingHashDeps,
    storage_key: &str,
) -> Result<(), MeetingError> {
    let mut tx = achilles_db::begin_request(&deps.pool).await?;
    sqlx::query(
        "INSERT INTO meeting_recording_orphan_keys (storage_key) VALUES ($1) \
         ON CONFLICT (storage_key) DO NOTHING",
    )
    .bind(storage_key)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn read_recording_with_limits(
    deps: &RecordingHashDeps,
    storage_key: &str,
    read_timeout: Duration,
    shutdown: Option<&mut watch::Receiver<bool>>,
) -> ReadStep {
    let Some(shutdown) = shutdown else {
        return match tokio::time::timeout(
            read_timeout,
            deps.store.verify(storage_key, MAX_RECORDING_BYTES),
        )
        .await
        {
            Ok(res) => ReadStep::Completed(res),
            Err(_elapsed) => ReadStep::TimedOut,
        };
    };

    if *shutdown.borrow() {
        return ReadStep::Shutdown;
    }

    tokio::select! {
        biased;
        () = wait_for_shutdown(shutdown) => ReadStep::Shutdown,
        res = tokio::time::timeout(read_timeout, deps.store.verify(storage_key, MAX_RECORDING_BYTES)) => {
            match res {
                Ok(store_res) => ReadStep::Completed(store_res),
                Err(_elapsed) => ReadStep::TimedOut,
            }
        }
    }
}

async fn lock_claimed_recording(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    claimed: &ClaimedRecording,
) -> Result<ClaimedRow, MeetingError> {
    let Some(locked) = lock_recording(tx, claimed.recording_id).await? else {
        return Ok(ClaimedRow::Gone);
    };
    if !owns_claimed_attempt(
        tx,
        &locked.row,
        claimed.claimed_attempt,
        claimed.claimed_lease_until_us,
    )
    .await?
    {
        return Ok(ClaimedRow::LeaseLost);
    }
    Ok(ClaimedRow::Owned(Box::new(locked)))
}

fn is_valid_verified_size(size_bytes: i64) -> bool {
    u64::try_from(size_bytes).is_ok_and(|sz| sz > 0 && sz <= MAX_RECORDING_BYTES)
}

async fn try_finish_recording(
    deps: &RecordingHashDeps,
    claimed: &ClaimedRecording,
    verified: &VerifiedRecording,
) -> FinishResult {
    let mut tx = match achilles_db::begin_request(&deps.pool).await {
        Ok(tx) => tx,
        Err(err) => return FinishResult::Retryable(err.to_string()),
    };

    let locked = match lock_claimed_recording(&mut tx, claimed).await {
        Ok(ClaimedRow::Owned(locked)) => locked,
        Ok(ClaimedRow::Gone) => {
            let _ = tx.rollback().await;
            return FinishResult::Gone;
        }
        Ok(ClaimedRow::LeaseLost) => {
            if let Err(err) = tx.commit().await {
                return FinishResult::Retryable(err.to_string());
            }
            return FinishResult::LeaseLost;
        }
        Err(err) => {
            let _ = tx.rollback().await;
            return FinishResult::Retryable(err.to_string());
        }
    };

    // Go Egress was asked for an MP4, so anything else under its key is not its file.
    if locked.row.recorder_backend == RecorderBackend::Egress
        && verified.file_type != RecordingFileType::Mp4
    {
        let _ = tx.rollback().await;
        return FinishResult::Invalid("an egress recording is not an MP4".to_owned());
    }
    let filename = recording_blob_filename(locked.row.started_at_ms, verified.file_type);
    let blob_id = match deps
        .store
        .insert_blob(
            &mut tx,
            NewRecordingBlob {
                org_id: locked.row.org_id,
                storage_key: &locked.row.storage_key,
                filename: &filename,
                verified,
            },
        )
        .await
    {
        Ok(id) => id,
        Err(RecordingStoreError::Missing) => {
            let _ = tx.rollback().await;
            return FinishResult::Invalid("recording object missing during blob insert".to_owned());
        }
        Err(RecordingStoreError::Invalid(reason)) => {
            let _ = tx.rollback().await;
            return FinishResult::Invalid(reason);
        }
        Err(RecordingStoreError::Unavailable(reason)) => {
            let _ = tx.rollback().await;
            return FinishResult::Retryable(reason);
        }
    };

    match to_ready_claimed(
        &mut tx,
        claimed.recording_id,
        blob_id,
        verified.size_bytes,
        claimed.claimed_attempt,
        claimed.claimed_lease_until_us,
    )
    .await
    {
        Ok(true) => {}
        Ok(false) => {
            let _ = tx.rollback().await;
            return FinishResult::LeaseLost;
        }
        Err(err) => {
            let _ = tx.rollback().await;
            return FinishResult::Retryable(err.to_string());
        }
    }

    if let Err(err) = tx.commit().await {
        return FinishResult::Retryable(err.to_string());
    }

    FinishResult::Ready
}

async fn fail_claimed_recording(
    deps: &RecordingHashDeps,
    claimed: &ClaimedRecording,
    timings: HashWorkerTimings,
    shutdown: Option<&mut watch::Receiver<bool>>,
) -> Result<HashOutcome, MeetingError> {
    let mut tx = achilles_db::begin_request(&deps.pool).await?;
    let locked = match lock_claimed_recording(&mut tx, claimed).await? {
        ClaimedRow::Owned(locked) => locked,
        ClaimedRow::Gone => {
            tx.rollback().await?;
            insert_orphan_key(deps, &claimed.storage_key).await?;
            drain_orphan_recording_keys_with(deps, timings, shutdown).await?;
            return Ok(HashOutcome::Deleted);
        }
        ClaimedRow::LeaseLost => {
            tx.commit().await?;
            return Ok(HashOutcome::LeaseLost);
        }
    };

    give_up_claimed_file(deps, tx, &locked, claimed).await
}

async fn give_up_claimed_file(
    deps: &RecordingHashDeps,
    mut tx: sqlx::Transaction<'_, sqlx::Postgres>,
    locked: &LockedRecording,
    claimed: &ClaimedRecording,
) -> Result<HashOutcome, MeetingError> {
    let claim = (claimed.claimed_attempt, claimed.claimed_lease_until_us);
    let given_up = give_up_file(&mut tx, &locked.row, Some(claim)).await?;
    tx.commit().await?;
    let Some(outcome) = given_up else {
        return Ok(HashOutcome::LeaseLost);
    };
    wake_outbox(deps);
    Ok(outcome)
}

async fn retry_or_fail_claimed_recording(
    deps: &RecordingHashDeps,
    claimed: &ClaimedRecording,
    timings: HashWorkerTimings,
    shutdown: Option<&mut watch::Receiver<bool>>,
) -> Result<HashOutcome, MeetingError> {
    let mut tx = achilles_db::begin_request(&deps.pool).await?;
    let locked = match lock_claimed_recording(&mut tx, claimed).await? {
        ClaimedRow::Owned(locked) => locked,
        ClaimedRow::Gone => {
            tx.rollback().await?;
            insert_orphan_key(deps, &claimed.storage_key).await?;
            drain_orphan_recording_keys_with(deps, timings, shutdown).await?;
            return Ok(HashOutcome::Deleted);
        }
        ClaimedRow::LeaseLost => {
            tx.commit().await?;
            return Ok(HashOutcome::LeaseLost);
        }
    };

    if claimed.claimed_attempt >= MAX_PROCESSING_ATTEMPTS {
        return give_up_claimed_file(deps, tx, &locked, claimed).await;
    }

    let delay = timings.retry_delay_for_attempt(claimed.claimed_attempt);
    let scheduled = schedule_processing_retry(
        &mut tx,
        claimed.recording_id,
        claimed.claimed_attempt,
        claimed.claimed_lease_until_us,
        delay,
    )
    .await?;
    tx.commit().await?;
    if !scheduled {
        return Ok(HashOutcome::LeaseLost);
    }
    Ok(HashOutcome::Retried)
}

async fn give_back_claimed_recording(
    deps: &RecordingHashDeps,
    claimed: &ClaimedRecording,
) -> Result<(), MeetingError> {
    let mut tx = achilles_db::begin_request(&deps.pool).await?;
    match lock_claimed_recording(&mut tx, claimed).await? {
        ClaimedRow::Owned(_) => {}
        ClaimedRow::Gone => {
            tx.rollback().await?;
            // Shutdown drains nothing: the next worker turn empties the orphan table.
            insert_orphan_key(deps, &claimed.storage_key).await?;
            return Ok(());
        }
        ClaimedRow::LeaseLost => {
            tx.commit().await?;
            return Ok(());
        }
    }

    let _ = give_back_processing_attempt(
        &mut tx,
        claimed.recording_id,
        claimed.claimed_attempt,
        claimed.claimed_lease_until_us,
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    if *shutdown.borrow() {
        return;
    }
    while shutdown.changed().await.is_ok() {
        if *shutdown.borrow() {
            return;
        }
    }
}

fn wake_outbox(deps: &RecordingHashDeps) {
    if let Some(wake) = &deps.outbox_wake {
        wake.notify_one();
    }
}

pub(crate) fn recording_blob_filename(started_at_ms: i64, file_type: RecordingFileType) -> String {
    let total_secs = u64::try_from(started_at_ms).unwrap_or(0) / 1000;
    let days = i64::try_from(total_secs / 86_400).unwrap_or(i64::MAX);
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let (year, month, day) = civil_from_days(days);
    let extension = file_type.extension();
    format!("recording-{year:04}-{month:02}-{day:02}-{hour:02}{minute:02}.{extension}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blob_filename_formats_utc_minute() {
        // 2026-11-11T08:30:45.123Z -> 2026-11-11-0830
        let days = achilles_core::time::days_from_civil(2026, 11, 11);
        let ms = (days * 86_400 + 8 * 3_600 + 30 * 60 + 45) * 1000 + 123;
        for file_type in RecordingFileType::ALL {
            let extension = file_type.extension();
            assert_eq!(
                recording_blob_filename(ms, file_type),
                format!("recording-2026-11-11-0830.{extension}")
            );
        }
    }

    #[test]
    fn retry_delays_match_schedule() {
        let t = HashWorkerTimings::DEFAULT;
        assert_eq!(t.retry_delay_for_attempt(1), Duration::from_secs(30));
        assert_eq!(t.retry_delay_for_attempt(2), Duration::from_secs(120));
        assert_eq!(t.retry_delay_for_attempt(3), Duration::from_secs(480));
        assert_eq!(t.retry_delay_for_attempt(4), Duration::from_secs(1800));
    }
}
