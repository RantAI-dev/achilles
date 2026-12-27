//! Background comparing task (`reconcile`): polls active recordings, reconciles them
//! against LiveKit Egress without holding row locks during RPCs, and sweeps stray jobs. A `rust`
//! recording has no Egress job: `reconcile_rust` looks after it.

use std::collections::{HashMap, HashSet};
use std::ops::ControlFlow;
use std::sync::Arc;
use std::time::Duration;

use sqlx::{PgPool, Row};
use tokio::sync::watch;
use uuid::Uuid;

use super::decide::{Observation, RecorderLeftAction, StatusAction, decide};
use super::finish::{apply_job, parse_recording_key, valid_egress_id};
use super::reconcile_rust::{ReconcileMemory, overdue_composing, reconcile_rust_row};
use super::service::{RecordingWakes, classify_start_result};
use super::start_retry::{StartRetry, finish_start_retry};
use super::transitions::{
    ReasonRule, bind_egress_id, claim_start_retry, clear_recorder_left, lock_recording,
    set_recorder_left, to_failed, to_stopping,
};
use super::types::{RecordingEndReason, RecordingStatus};
use crate::egress::EgressPlane;
use crate::error::MeetingError;

pub(super) const RECONCILE_ADVISORY_LOCK_KEY: &str = "meeting_recordings_reconcile";
pub(super) const DEFAULT_POLL_INTERVAL: Duration = Duration::from_secs(10);
const DEFAULT_STRAY_SWEEP_INTERVAL: Duration = Duration::from_secs(60);

/// Dependencies required by the recording comparing task.
#[derive(Clone)]
pub struct RecordingReconcileDeps {
    pub pool: PgPool,
    pub egress: Arc<dyn EgressPlane>,
    pub enabled: bool,
    pub wakes: RecordingWakes,
}

/// Summary of one [`reconcile_once`] pass.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ReconcileReport {
    /// True if another server held the advisory lock so this pass skipped.
    pub skipped: bool,
    /// Number of rows inspected in this pass: the active ones, and `composing` ones past their
    /// deadline.
    pub active_checked: usize,
    /// Number of those rows whose row state or metadata changed.
    pub active_updated: usize,
    /// Number of per-row or LiveKit errors logged while continuing the pass.
    pub active_errors: usize,
    /// Whether the stray sweep ran to completion in this pass.
    pub stray_sweep_ran: bool,
    /// Number of stray Egress jobs stopped in this pass.
    pub strays_stopped: usize,
}

/// Injectable intervals for tests so they do not wait 10-60 seconds.
#[derive(Clone, Copy, Debug)]
#[doc(hidden)]
pub struct ReconcileTimings {
    pub poll_interval: Duration,
    pub stray_sweep_interval: Duration,
}

impl ReconcileTimings {
    pub const DEFAULT: Self = Self {
        poll_interval: DEFAULT_POLL_INTERVAL,
        stray_sweep_interval: DEFAULT_STRAY_SWEEP_INTERVAL,
    };
}

enum PassOutcome {
    Done(ReconcileReport),
    Shutdown,
}

struct ActiveCandidate {
    id: Uuid,
    room_name: String,
    observed_at_ms: i64,
}

#[derive(Default)]
struct AppliedDecision {
    updated: bool,
    wake_hash: bool,
    wake_outbox: bool,
    stop_egress_id: Option<String>,
    /// A start retry this pass claimed; it is issued after the transaction commits.
    start_retry: Option<StartRetry>,
}

/// Runs the recording comparing loop until `shutdown` becomes `true`.
///
/// Runs immediately at startup, then wakes on `deps.wakes.reconcile` or every 10 s. The stray
/// sweep runs on the first pass and every 60 s after while `deps.enabled` is `true`.
pub async fn run_recording_reconcile(
    deps: RecordingReconcileDeps,
    shutdown: watch::Receiver<bool>,
) {
    run_recording_reconcile_with_timings(deps, ReconcileTimings::DEFAULT, shutdown).await;
}

/// Same as [`run_recording_reconcile`] with injectable intervals for tests.
#[doc(hidden)]
pub async fn run_recording_reconcile_with_timings(
    deps: RecordingReconcileDeps,
    timings: ReconcileTimings,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut last_sweep_at: Option<tokio::time::Instant> = None;
    let mut memory = ReconcileMemory::default();

    loop {
        if *shutdown.borrow() {
            return;
        }

        let sweep_due = deps.enabled
            && last_sweep_at.is_none_or(|t| t.elapsed() >= timings.stray_sweep_interval);

        match reconcile_inner(&deps, sweep_due, &mut memory, Some(&mut shutdown)).await {
            Ok(PassOutcome::Shutdown) => return,
            Ok(PassOutcome::Done(report)) => {
                if report.stray_sweep_ran {
                    last_sweep_at = Some(tokio::time::Instant::now());
                }
            }
            Err(err) => {
                tracing::warn!(error = %err, "recording reconcile pass failed");
            }
        }

        if *shutdown.borrow() {
            return;
        }

        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => {
                return;
            }
            () = deps.wakes.reconcile.notified() => {}
            () = tokio::time::sleep(timings.poll_interval) => {}
        }
    }
}

/// Runs one comparing pass (including the stray sweep when `deps.enabled` is `true`). It stands
/// alone: what only two passes in a row may decide stays undecided.
pub async fn reconcile_once(
    deps: &RecordingReconcileDeps,
) -> Result<ReconcileReport, MeetingError> {
    reconcile_once_with_memory(deps, &mut ReconcileMemory::default()).await
}

/// Same as [`reconcile_once`], as one of several passes that share `memory`.
#[doc(hidden)]
pub async fn reconcile_once_with_memory(
    deps: &RecordingReconcileDeps,
    memory: &mut ReconcileMemory,
) -> Result<ReconcileReport, MeetingError> {
    match reconcile_inner(deps, deps.enabled, memory, None).await? {
        PassOutcome::Done(report) => Ok(report),
        PassOutcome::Shutdown => Ok(ReconcileReport::default()),
    }
}

async fn reconcile_inner(
    deps: &RecordingReconcileDeps,
    sweep_due: bool,
    memory: &mut ReconcileMemory,
    shutdown: Option<&mut watch::Receiver<bool>>,
) -> Result<PassOutcome, MeetingError> {
    // Taken out first: a pass that skips because another server runs one, or fails before its
    // first row, leaves the memory empty. Sightings written before a later error stay: each is
    // true by itself, and dropping them would stop confirmations while another part keeps failing.
    let seen_before = std::mem::take(memory);
    let mut guard_tx = achilles_db::begin_request(&deps.pool).await?;
    let got_lock: bool =
        sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(RECONCILE_ADVISORY_LOCK_KEY)
            .fetch_one(&mut *guard_tx)
            .await?;
    if !got_lock {
        guard_tx.commit().await?;
        return Ok(PassOutcome::Done(ReconcileReport {
            skipped: true,
            ..Default::default()
        }));
    }

    let outcome = run_locked_pass(deps, sweep_due, &seen_before, memory, shutdown).await;
    // Also after a shutdown or an error: a dropped transaction rolls back later, in the background,
    // and until then the next pass, here or on another server, would find the lock held.
    guard_tx.commit().await?;
    outcome
}

/// Precondition: the caller holds the pass's advisory lock.
async fn run_locked_pass(
    deps: &RecordingReconcileDeps,
    sweep_due: bool,
    seen_before: &ReconcileMemory,
    memory: &mut ReconcileMemory,
    mut shutdown: Option<&mut watch::Receiver<bool>>,
) -> Result<PassOutcome, MeetingError> {
    let active_rows = sqlx::query(
        "SELECT id, livekit_room_name, recorder_backend = 'rust' AS is_rust, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS observed_at_ms \
         FROM meeting_recordings \
         WHERE status IN ('starting', 'recording', 'stopping') \
         ORDER BY started_at ASC, id ASC",
    )
    .fetch_all(&deps.pool)
    .await?;

    let mut candidates = Vec::with_capacity(active_rows.len());
    let mut rust_rows = overdue_composing(&deps.pool).await?;
    for row in active_rows {
        if row.try_get("is_rust")? {
            rust_rows.push(row.try_get("id")?);
            continue;
        }
        candidates.push(ActiveCandidate {
            id: row.try_get("id")?,
            room_name: row.try_get("livekit_room_name")?,
            observed_at_ms: row.try_get("observed_at_ms")?,
        });
    }

    let mut report = ReconcileReport::default();

    for cand in candidates {
        if is_shutdown(shutdown.as_deref()) {
            return Ok(PassOutcome::Shutdown);
        }
        report.active_checked += 1;

        let room_jobs = match run_livekit(
            shutdown.as_deref_mut(),
            deps.egress.list_room(&cand.room_name),
        )
        .await
        {
            ControlFlow::Break(()) => return Ok(PassOutcome::Shutdown),
            ControlFlow::Continue(Ok(jobs)) => Some(jobs),
            ControlFlow::Continue(Err(err)) => {
                tracing::warn!(
                    recording_id = %cand.id,
                    room = %cand.room_name,
                    error = %err,
                    "recording reconcile list_room failed"
                );
                report.active_errors += 1;
                None
            }
        };

        let has_recorder = match run_livekit(
            shutdown.as_deref_mut(),
            deps.egress.has_recorder(&cand.room_name),
        )
        .await
        {
            ControlFlow::Break(()) => return Ok(PassOutcome::Shutdown),
            ControlFlow::Continue(Ok(present)) => Some(present),
            ControlFlow::Continue(Err(err)) => {
                tracing::warn!(
                    recording_id = %cand.id,
                    room = %cand.room_name,
                    error = %err,
                    "recording reconcile has_recorder failed"
                );
                report.active_errors += 1;
                None
            }
        };

        let obs = Observation {
            observed_at_ms: cand.observed_at_ms,
            room_jobs,
            has_recorder,
        };

        match apply_active_decision(deps, cand.id, &obs).await {
            Ok(applied) => {
                if applied.wake_hash {
                    deps.wakes.hash.notify_one();
                }
                if applied.wake_outbox {
                    deps.wakes.wake_outbox();
                }
                if applied.updated {
                    report.active_updated += 1;
                }
                if let Some(stop_id) = applied.stop_egress_id {
                    match run_livekit(shutdown.as_deref_mut(), deps.egress.stop(&stop_id)).await {
                        ControlFlow::Break(()) => return Ok(PassOutcome::Shutdown),
                        ControlFlow::Continue(Ok(())) => {}
                        ControlFlow::Continue(Err(err)) => {
                            tracing::warn!(
                                recording_id = %cand.id,
                                egress_id = %stop_id,
                                error = %err,
                                "recording reconcile egress.stop failed"
                            );
                            report.active_errors += 1;
                        }
                    }
                }
                if let Some(retry) = applied.start_retry {
                    match issue_start_retry(deps, retry, shutdown.as_deref().cloned()).await {
                        Ok(stop_failed) => {
                            if stop_failed {
                                report.active_errors += 1;
                            }
                        }
                        Err(err) => {
                            tracing::warn!(
                                recording_id = %cand.id,
                                error = %err,
                                "recording reconcile start retry failed"
                            );
                            report.active_errors += 1;
                        }
                    }
                }
            }
            Err(err) => {
                tracing::warn!(
                    recording_id = %cand.id,
                    error = %err,
                    "recording reconcile decision failed"
                );
                report.active_errors += 1;
            }
        }
    }

    for recording_id in rust_rows {
        if is_shutdown(shutdown.as_deref()) {
            return Ok(PassOutcome::Shutdown);
        }
        report.active_checked += 1;
        let (pool, wakes) = (&deps.pool, &deps.wakes);
        reconcile_rust_row(pool, wakes, recording_id, seen_before, memory, &mut report).await;
    }

    if sweep_due {
        match run_stray_sweep(deps, shutdown).await {
            ControlFlow::Break(()) => return Ok(PassOutcome::Shutdown),
            ControlFlow::Continue(Ok(stopped)) => {
                report.stray_sweep_ran = true;
                report.strays_stopped = stopped;
            }
            ControlFlow::Continue(Err(err)) => {
                tracing::warn!(error = %err, "recording reconcile stray sweep failed");
                report.active_errors += 1;
            }
        }
    }

    Ok(PassOutcome::Done(report))
}

async fn apply_active_decision(
    deps: &RecordingReconcileDeps,
    recording_id: Uuid,
    obs: &Observation,
) -> Result<AppliedDecision, MeetingError> {
    let mut tx = achilles_db::begin_request(&deps.pool).await?;
    let Some(locked) = lock_recording(&mut tx, recording_id).await? else {
        tx.commit().await?;
        return Ok(AppliedDecision::default());
    };

    let action = decide(&locked.row, locked.meeting_is_live_in_room, obs);
    if !action.has_db_work() {
        tx.commit().await?;
        return Ok(AppliedDecision {
            stop_egress_id: action.stop_egress_id,
            ..Default::default()
        });
    }

    let mut applied = AppliedDecision {
        stop_egress_id: action.stop_egress_id,
        ..Default::default()
    };

    if let Some(ref eid) = action.bind_egress_id {
        if bind_egress_id(&mut tx, locked.row.id, eid).await? {
            applied.updated = true;
        } else {
            // Another row already owns `eid`. Only Rule 6a (`Stopping` -> `ToFailed`) is
            // independent of the job and must still proceed.
            if matches!(action.status, StatusAction::ToFailed { .. })
                && locked.row.status == RecordingStatus::Stopping
            {
                if let StatusAction::ToFailed { reason, rule } = action.status
                    && to_failed(&mut tx, locked.row.id, reason, rule).await?
                {
                    applied.updated = true;
                    applied.wake_outbox = true;
                }
                applied.stop_egress_id = None;
                tx.commit().await?;
                return Ok(applied);
            }
            tx.commit().await?;
            return Ok(AppliedDecision::default());
        }
    }

    match action.recorder_left {
        RecorderLeftAction::Clear => {
            if clear_recorder_left(&mut tx, locked.row.id).await? {
                applied.updated = true;
            }
        }
        RecorderLeftAction::Set => {
            if set_recorder_left(&mut tx, locked.row.id).await? {
                applied.updated = true;
            }
        }
        RecorderLeftAction::Keep => {}
    }

    match action.status {
        StatusAction::None => {}
        StatusAction::ApplyJob(ref job) => {
            let eff = apply_job(&mut tx, &locked, job, false).await?;
            if eff.status_changed || eff.egress_id_bound {
                applied.updated = true;
            }
            applied.wake_hash |= eff.wake_hash;
            applied.wake_outbox |= eff.wake_outbox;
        }
        StatusAction::ToStopping { reason } => {
            if to_stopping(&mut tx, locked.row.id, reason).await? {
                applied.updated = true;
                applied.wake_outbox = true;
            }
        }
        StatusAction::ToFailed { reason, rule } => {
            if to_failed(&mut tx, locked.row.id, reason, rule).await? {
                applied.updated = true;
                applied.wake_outbox = true;
            }
        }
        StatusAction::StartFailed => {
            // The row names the failed job, or the id this pass has just bound for it.
            let failed = locked
                .row
                .egress_id
                .clone()
                .or_else(|| action.bind_egress_id.clone());
            if let Some(failed) = failed.as_deref() {
                if locked.row.start_retry_started_at_ms.is_none() {
                    if claim_start_retry(&mut tx, locked.row.id, failed).await? {
                        applied.updated = true;
                        applied.start_retry = Some(StartRetry {
                            recording_id: locked.row.id,
                            room_name: locked.row.livekit_room_name.clone(),
                            storage_key: locked.row.storage_key.clone(),
                            failed_egress_id: failed.to_owned(),
                        });
                    }
                } else if to_failed(
                    &mut tx,
                    locked.row.id,
                    RecordingEndReason::StartFailed,
                    ReasonRule::KeepFirst,
                )
                .await?
                {
                    applied.updated = true;
                    applied.wake_outbox = true;
                }
            }
        }
    }

    tx.commit().await?;
    Ok(applied)
}

/// Issues a claimed start retry, records its answer, and stops the new job when the row no longer
/// wants it. The task does all three, so a dropped pass cannot leave an unwanted job running. The
/// pass waits for the task. A shutdown does not interrupt the start, but it ends the stop of an
/// unwanted job; the stray sweep stops that job once its recording is no longer active. Returns
/// `true` when the stop of an unwanted job failed.
async fn issue_start_retry(
    deps: &RecordingReconcileDeps,
    retry: StartRetry,
    shutdown: Option<watch::Receiver<bool>>,
) -> Result<bool, MeetingError> {
    let egress = Arc::clone(&deps.egress);
    let pool = deps.pool.clone();
    let wakes = deps.wakes.clone();
    let task = tokio::spawn(async move {
        let mut shutdown = shutdown;
        let started = egress.start(&retry.room_name, &retry.storage_key).await;
        let unwanted =
            finish_start_retry(&pool, &wakes, &retry, classify_start_result(started)).await?;
        let Some(stop_id) = unwanted else {
            return Ok(false);
        };
        match run_livekit(shutdown.as_mut(), egress.stop(&stop_id)).await {
            ControlFlow::Continue(Ok(())) => Ok(false),
            ControlFlow::Continue(Err(err)) => {
                tracing::warn!(
                    recording_id = %retry.recording_id,
                    egress_id = %stop_id,
                    error = %err,
                    "recording reconcile stop of an unwanted retry failed"
                );
                Ok(true)
            }
            // A shutdown ends the stop here. The stray sweep stops the job later.
            ControlFlow::Break(()) => Ok(false),
        }
    });
    task.await.map_err(|err| MeetingError::Internal {
        cause: format!("start retry task failed: {err}"),
        retry: achilles_core::error::RetryClass::Refused,
    })?
}

async fn run_stray_sweep(
    deps: &RecordingReconcileDeps,
    mut shutdown: Option<&mut watch::Receiver<bool>>,
) -> ControlFlow<(), Result<usize, MeetingError>> {
    let active_jobs = match run_livekit(shutdown.as_deref_mut(), deps.egress.list_active()).await {
        ControlFlow::Break(()) => return ControlFlow::Break(()),
        ControlFlow::Continue(Ok(jobs)) => jobs,
        ControlFlow::Continue(Err(err)) => return ControlFlow::Continue(Err(err.into())),
    };

    let mut candidates = Vec::new();
    let mut seen_egress_ids = HashSet::new();
    for job in active_jobs {
        let Some(key) = job.requested_key.as_deref() else {
            continue;
        };
        let Some((_, rec_id)) = parse_recording_key(key) else {
            continue;
        };
        if valid_egress_id(&job.egress_id).is_none() {
            continue;
        }
        if seen_egress_ids.insert(job.egress_id.clone()) {
            candidates.push((job.egress_id, rec_id));
        }
    }

    if candidates.is_empty() {
        return ControlFlow::Continue(Ok(0));
    }

    // Look up rows AFTER `list_active` answered so a recording inserted in between is seen as
    // active and never stopped as a stray.
    let ids: Vec<Uuid> = candidates.iter().map(|(_, rec_id)| *rec_id).collect();
    let rows: Vec<(Uuid, String)> =
        match sqlx::query_as("SELECT id, status FROM meeting_recordings WHERE id = ANY($1)")
            .bind(&ids)
            .fetch_all(&deps.pool)
            .await
        {
            Ok(rows) => rows,
            Err(err) => return ControlFlow::Continue(Err(err.into())),
        };

    let mut status_by_id: HashMap<Uuid, Option<RecordingStatus>> =
        HashMap::with_capacity(rows.len());
    for (id, status_raw) in rows {
        status_by_id.insert(id, RecordingStatus::parse(&status_raw));
    }

    let mut stopped = 0usize;
    for (egress_id, rec_id) in candidates {
        if is_shutdown(shutdown.as_deref()) {
            return ControlFlow::Break(());
        }
        let is_stray = match status_by_id.get(&rec_id) {
            None => true,
            // A composing recording has no Egress job: a job that names it is left alone.
            Some(Some(status)) => !status.is_active() && *status != RecordingStatus::Composing,
            Some(None) => false,
        };
        if !is_stray {
            continue;
        }
        match run_livekit(shutdown.as_deref_mut(), deps.egress.stop(&egress_id)).await {
            ControlFlow::Break(()) => return ControlFlow::Break(()),
            ControlFlow::Continue(Ok(())) => {
                stopped += 1;
            }
            ControlFlow::Continue(Err(err)) => {
                tracing::warn!(
                    recording_id = %rec_id,
                    egress_id = %egress_id,
                    error = %err,
                    "stray egress stop failed"
                );
            }
        }
    }

    ControlFlow::Continue(Ok(stopped))
}

async fn run_livekit<F, T>(
    shutdown: Option<&mut watch::Receiver<bool>>,
    fut: F,
) -> ControlFlow<(), T>
where
    F: std::future::Future<Output = T>,
{
    let Some(shutdown) = shutdown else {
        return ControlFlow::Continue(fut.await);
    };
    if *shutdown.borrow() {
        return ControlFlow::Break(());
    }
    tokio::select! {
        biased;
        () = wait_for_shutdown(shutdown) => ControlFlow::Break(()),
        res = fut => ControlFlow::Continue(res),
    }
}

fn is_shutdown(shutdown: Option<&watch::Receiver<bool>>) -> bool {
    shutdown.is_some_and(|rx| *rx.borrow())
}

pub(super) async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    if *shutdown.borrow() {
        return;
    }
    while shutdown.changed().await.is_ok() {
        if *shutdown.borrow() {
            return;
        }
    }
}
