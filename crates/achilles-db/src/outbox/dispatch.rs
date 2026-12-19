//! The outbox dispatcher: claims up to 100 committed pending rows in one transaction, delivers
//! each by its `delivery_mode` in id order, retries a failed delivery with backoff, and commits the
//! batch once.
//!
//! A row that breaks its batch (a panic, or an error that leaves the transaction unusable) is
//! remembered in memory with the set-asides below: later batches are cut before it and process
//! it alone until it publishes or fails, so a healthy batch-mate is sent at most once per
//! breaker that breaks a batch behind it, plus once when it publishes, instead of once per
//! breaker attempt. Rows that
//! merely failed with an ordinary error never break the transaction (their savepoint contains
//! the failure) and are not remembered, so a backlog of due retries drains at batch speed. The
//! memory is per process: a restart, or a second server process, learns the bad row again at
//! the price of one rollback each.
//!
//! A row whose outcome cannot be recorded even outside the batch is set aside in memory and
//! skipped by `claim` until its hold expires, so the rows behind it still go out. The hold backs
//! off from 60s to 600s; when it passes, the owed attempt is stored first and only then is the
//! row sent again. The first set-aside of a row counts whatever caused it. After that only a
//! refusal by the database (SQLSTATE classes 22, 23, 27 and P0) moves the row toward closing,
//! and a row that reaches its tenth set-aside is closed in this process instead of being sent
//! again. Any other error holds the row without counting it toward closing, and never closes
//! it. It stays `pending` in the database, so a restart tries it again.
//!
//! Every UPDATE the dispatcher makes is guarded by `status = 'pending'`, so an outcome recorded
//! after a rolled-back batch cannot overwrite a row another dispatcher has since published,
//! failed or retried. Zero rows written means the row was already settled elsewhere, never an
//! error worth setting aside.
//!
//! One commit per row cost a WAL flush per event, and on a busy disk the dispatcher fell many seconds
//! behind (W3-15: 40 to 95 rows/s on staging under disk load, most of the time in COMMIT).

use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_core::time::system_time_from_epoch_ms;
use sqlx::{Acquire, PgExecutor, PgPool, Postgres, Row, Transaction};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use super::catch_panic::CatchUnwind;
use super::router::{ClaimedOutboxRow, Delivery, OutboxRouter};
use super::set_aside::SetAside;
use super::{DeliveryMode, Fanout, OutboxError, RealtimeEvent};
use crate::refuses_row;
use crate::retry::retry_backoff_secs;

const DISPATCH_BATCH_LIMIT: usize = 100;
const DISPATCH_POLL_INTERVAL: Duration = Duration::from_secs(1);
pub(crate) const MAX_OUTBOX_ATTEMPTS: i32 = 10;
const SET_ASIDE_BASE: Duration = Duration::from_secs(60);
pub(crate) const SET_ASIDE_MAX: Duration = Duration::from_secs(600);

/// What one batch did: how many rows it claimed, how many of them it made progress on, and
/// whether the next batch may run at once.
///
/// `progressed` counts the outcome writes that landed (`Marked`: published, retry scheduled,
/// failed) plus the owed attempts stored at the start of the batch. A batch can claim a row and
/// make no progress at all, when the row is sent but nothing about it can be recorded; drain
/// loops must stop on `progressed`, not on `claimed`, or they spin on such a row forever.
///
/// `has_more` says the batch recorded something and may have left due rows behind: claimed
/// rows whose outcome was not written (past a cut, or rolled back with an abandoned batch)
/// count as left over, and a full batch may have rows behind its limit. A batch that recorded
/// nothing never has `has_more`, or a row no UPDATE can mark would spin. With limit 1 every
/// progressed batch fills its limit, so `has_more` follows each one and one empty claim ends
/// the run.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BatchOutcome {
    pub claimed: usize,
    pub progressed: usize,
    pub has_more: bool,
}

impl BatchOutcome {
    /// Whether the batch recorded anything: an outcome write landed or an owed attempt stored.
    pub fn progressed(&self) -> bool {
        self.progressed > 0
    }
}

/// Runs the background outbox dispatcher until `shutdown` becomes `true`.
///
/// Wakes on `wake` or every 1 second, and processes batches of up to 100 rows, one transaction
/// each, running the next batch at once while the last one left due rows unprocessed and made
/// progress ([`BatchOutcome::has_more`]): a full batch, and one cut before a remembered batch
/// breaker or abandoned on a failing row, is followed immediately, so isolated rows are not
/// paced at the poll interval. Each batch that claimed a row, whatever its mode, also wakes
/// `claimed`, which the notification consumer waits on: a row the dispatcher can claim is
/// committed, so the consumer can read it too.
pub async fn run_dispatcher(
    pool: PgPool,
    router: Arc<OutboxRouter>,
    wake: Arc<Notify>,
    claimed: Arc<Notify>,
    fanout: Arc<dyn Fanout>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut set_aside =
        SetAside::with_backoff(SET_ASIDE_BASE, SET_ASIDE_MAX, Arc::new(Instant::now));
    loop {
        if *shutdown.borrow() {
            break;
        }

        let run_next_at_once = match process_outbox_batch_with(
            &pool,
            &router,
            fanout.as_ref(),
            DISPATCH_BATCH_LIMIT,
            &mut set_aside,
        )
        .await
        {
            Ok(outcome) => {
                if outcome.claimed > 0 {
                    claimed.notify_one();
                }
                outcome.has_more
            }
            Err(err) => {
                tracing::warn!(error = %err, "outbox dispatcher batch error");
                false
            }
        };

        if run_next_at_once {
            continue;
        }

        tokio::select! {
            () = wake.notified() => {}
            () = tokio::time::sleep(DISPATCH_POLL_INTERVAL) => {}
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
        }
    }
}

/// Claims and processes a single due pending row in its own transaction.
///
/// Returns the batch outcome: `claimed` says a row was taken (delivered, scheduled for retry,
/// failed closed, or set aside with nothing recorded because its outcome could not be written),
/// and `progressed()` says something was actually recorded for it. They differ for a row no
/// UPDATE can mark, which is claimed and sent but records nothing.
pub async fn process_one_outbox_row(
    pool: &PgPool,
    router: &OutboxRouter,
    fanout: &dyn Fanout,
) -> Result<BatchOutcome, OutboxError> {
    process_outbox_batch(pool, router, fanout, 1).await
}

/// Claims up to `limit` due pending rows in id order in one transaction, processes each in that
/// order, and commits once. Returns a [`BatchOutcome`]: how many rows it claimed, how many of
/// them recorded something, and whether the next batch may run at once.
///
/// A delivered row is marked `published`. A handler error schedules the row's retry in the same
/// transaction, so the rest of the batch still commits. A panic, or an error that leaves the
/// transaction unusable, drops the whole transaction: every row of the batch stays `pending` and
/// is delivered again (at least once). The failing row's retry, and the retries and fail-closed
/// marks the rollback undid, are then recorded on their own, so a row that always fails still
/// reaches the attempt limit instead of stopping every batch behind it. Rows after it were never
/// sent.
///
/// The batch is cut before its first remembered batch breaker (see the module docs): rows
/// ahead of it commit together, and the breaker is processed alone from the next batch until
/// it publishes or fails. [`BatchOutcome::claimed`] still counts every row the claim took,
/// including the ones past the cut.
///
/// A row whose outcome cannot be recorded even outside the batch is set aside for this call only:
/// it stays `pending` with nothing recorded, and the next call claims it first again like any
/// other row. Only a caller that keeps one `SetAside` across calls (`run_dispatcher`) stores
/// set-asides as attempts and remembers batch breakers: here the set-aside is dropped when the
/// call returns, so nothing is owed, held or remembered for the next call, and a breaker is
/// re-learned at one rollback per call.
pub async fn process_outbox_batch(
    pool: &PgPool,
    router: &OutboxRouter,
    fanout: &dyn Fanout,
    limit: usize,
) -> Result<BatchOutcome, OutboxError> {
    process_outbox_batch_with(
        pool,
        router,
        fanout,
        limit,
        &mut SetAside::new(Duration::ZERO),
    )
    .await
}

/// Like [`process_outbox_batch`], but rows held in `set_aside` are excluded from the claim until
/// their hold expires, and a row whose outcome cannot be recorded outside the batch is set aside
/// in it. At the start of the batch, before `claim`, the attempts owed for rows whose hold has
/// passed are stored on the pool (a row is sent again only after its owed attempt lands), and
/// closed rows get their one closing write per max hold. Entries pruned by `active_ids` are
/// dropped here too.
pub async fn process_outbox_batch_with(
    pool: &PgPool,
    router: &OutboxRouter,
    fanout: &dyn Fanout,
    limit: usize,
    set_aside: &mut SetAside,
) -> Result<BatchOutcome, OutboxError> {
    let now = set_aside.now();
    let owed_progressed = write_owed_attempts(pool, set_aside, now).await;
    write_closing_failures(pool, set_aside, now).await;
    let excluded = set_aside.active_ids(now);
    // No lock_timeout or statement_timeout: the claim skips locked rows and the handler only reads,
    // while a timeout would use up one of an event's attempts and could end in a lost event.
    let mut tx = pool.begin().await?;
    let rows = claim(&mut tx, limit, &excluded).await?;
    if rows.is_empty() {
        return Ok(batch_outcome(limit, 0, 0, owed_progressed));
    }
    let claimed = rows.len();
    // Cut before the first remembered batch breaker, which is then processed alone: drawing
    // it into a batch with other rows would let its next rollback undo their publishes again.
    // Rows past the cut were claimed and locked but are never sent in this batch; the commit
    // below leaves them pending for the next one.
    let process_len = match rows
        .iter()
        .position(|row| set_aside.is_breaker(row.id, now))
    {
        None => rows.len(),
        Some(0) => 1,
        Some(first_breaker) => first_breaker,
    };

    let mut published_ids: Vec<Uuid> = Vec::new();
    let mut recorded: Vec<Outcome<'_>> = Vec::new();
    for row in rows.iter().take(process_len) {
        let failure = match CatchUnwind::wrap(deliver(&mut tx, row, router, fanout)).await {
            Ok(Ok(true)) => {
                published_ids.push(row.id);
                continue;
            }
            Ok(Ok(false)) => {
                set_aside.remove(row.id);
                set_aside.forget_breaker(row.id);
                continue;
            }
            Ok(Err(DeliverError::Row(err))) => err,
            Ok(Err(DeliverError::Aborted(err))) => {
                tracing::warn!(
                    outbox_id = %row.id,
                    event_type = %row.event_type,
                    error = %err,
                    "outbox delivery broke the batch transaction; scheduling retry"
                );
                let marked =
                    abandon_batch(pool, tx, recorded, Outcome::Retry(row, err), set_aside).await?;
                // Left over: every claimed row whose outcome was not written, including the
                // published and recorded rows the rollback just undid.
                return Ok(batch_outcome(
                    limit,
                    claimed,
                    claimed - marked,
                    owed_progressed + marked,
                ));
            }
            Err(panic_msg) => {
                tracing::error!(
                    outbox_id = %row.id,
                    event_type = %row.event_type,
                    panic_msg = %panic_msg,
                    "outbox delivery panicked; scheduling retry"
                );
                let outcome = Outcome::Retry(row, OutboxError::HandlerPanicked(panic_msg));
                let marked = abandon_batch(pool, tx, recorded, outcome, set_aside).await?;
                return Ok(batch_outcome(
                    limit,
                    claimed,
                    claimed - marked,
                    owed_progressed + marked,
                ));
            }
        };

        let outcome = if let OutboxError::UnknownAggregate(aggregate_type) = &failure {
            // Fail closed: nobody receives a row no handler can route, and a retry cannot help
            // because handlers are registered once at boot. Marked in the claiming transaction,
            // so no other dispatcher sees the row pending in between.
            tracing::error!(
                outbox_id = %row.id,
                event_type = %row.event_type,
                aggregate_type = %aggregate_type,
                "outbox event has no handler for its aggregate type; failed closed"
            );
            Outcome::FailedClosed(row)
        } else {
            Outcome::Retry(row, failure)
        };
        match outcome.record(&mut *tx).await {
            Ok(Written::Marked) => recorded.push(outcome),
            Ok(Written::AlreadySettled) => {
                // This batch holds the row's lock, so no other dispatcher settled it; still,
                // never abort the batch over an outcome that is already recorded.
                tracing::warn!(
                    outbox_id = %row.id,
                    event_type = %row.event_type,
                    "outbox row already settled while its batch held it; skipping its outcome"
                );
                set_aside.remove(row.id);
                set_aside.forget_breaker(row.id);
            }
            Err(err) => {
                tracing::warn!(
                    outbox_id = %row.id,
                    error = %err,
                    "recording an outbox retry broke the batch transaction"
                );
                let marked = abandon_batch(pool, tx, recorded, outcome, set_aside).await?;
                return Ok(batch_outcome(
                    limit,
                    claimed,
                    claimed - marked,
                    owed_progressed + marked,
                ));
            }
        }
    }

    tx.commit().await?;
    for id in &published_ids {
        set_aside.remove(*id);
        set_aside.forget_breaker(*id);
    }
    for outcome in &recorded {
        set_aside.remove(outcome.row().id);
        if outcome.settles_row() {
            set_aside.forget_breaker(outcome.row().id);
        }
    }
    Ok(batch_outcome(
        limit,
        claimed,
        claimed - process_len,
        owed_progressed + published_ids.len() + recorded.len(),
    ))
}

/// Assembles a batch's [`BatchOutcome`] from how many claimed outcomes were not written:
/// `has_more` covers a full batch (rows may sit behind the limit) and a batch that left claimed
/// rows unwritten (past the cut, or rolled back with an abandoned batch), but only when the
/// batch recorded something. A batch that records nothing must not be followed at once, or a
/// row no UPDATE can mark would be claimed, sent and unrecorded forever.
fn batch_outcome(
    limit: usize,
    claimed: usize,
    left_unprocessed: usize,
    progressed: usize,
) -> BatchOutcome {
    BatchOutcome {
        claimed,
        progressed,
        has_more: progressed > 0 && (claimed == limit || left_unprocessed > 0),
    }
}

/// Stores the attempts owed for held rows whose hold has passed, on the pool and outside any
/// transaction, in one guarded statement each. Returns how many owed writes landed.
///
/// A row still pending after its owed write is claimable again in this batch; a row the write
/// fails permanently is logged once and dropped from the set-aside; a row another dispatcher
/// settled matches no row and is dropped too. A write the database refuses (see
/// [`refuses_row`]) re-holds the row with the next doubled hold and the same number still owed,
/// so the row is not sent again until its attempt is stored. Any other failure, such as a
/// connection failure, re-holds the row for its current repeat's hold with repeats and owed
/// unchanged: the database never refused this row, so an outage must not move it toward
/// closing. That failure also stops the loop for this batch: the rows it did not try stay due,
/// and [`SetAside::active_ids`] keeps them out of the claim until their attempt lands.
///
/// A failed write is logged at warn on every refusal, because each refusal moves the row to
/// its next repeat; any other failure warns once per entry, until the next progress (an owed
/// write landing, or a refusal) re-arms the warning, and is only debug-logged after that.
async fn write_owed_attempts(pool: &PgPool, set_aside: &mut SetAside, now: Instant) -> usize {
    let mut progressed = 0;
    for (id, owed) in set_aside.due_owed(now) {
        let written: Result<Option<(i32, String)>, sqlx::Error> = sqlx::query_as(
            "UPDATE outbox_events \
             SET attempts = attempts + $2, \
                 status = CASE WHEN attempts + $2 >= $3 THEN 'failed' ELSE 'pending' END, \
                 updated_at = now() \
             WHERE id = $1 AND status = 'pending' \
             RETURNING attempts, status",
        )
        .bind(id)
        .bind(owed)
        .bind(MAX_OUTBOX_ATTEMPTS)
        .fetch_optional(pool)
        .await;
        match written {
            Ok(Some((attempts, status))) if status == "failed" => {
                tracing::error!(
                    outbox_id = %id,
                    attempts,
                    "outbox event permanently failed"
                );
                set_aside.remove(id);
                set_aside.forget_breaker(id);
                progressed += 1;
            }
            Ok(Some(_)) => {
                set_aside.record_owed(id);
                progressed += 1;
            }
            Ok(None) => {
                set_aside.remove(id);
                set_aside.forget_breaker(id);
            }
            Err(err) => {
                if refuses_row(&err) || set_aside.first_owed_failure(id) {
                    tracing::warn!(
                        outbox_id = %id,
                        error = %err,
                        "storing an owed outbox attempt failed; holding the row again"
                    );
                } else {
                    tracing::debug!(
                        outbox_id = %id,
                        error = %err,
                        "storing an owed outbox attempt failed again"
                    );
                }
                if refuses_row(&err) {
                    set_aside.rehold(id);
                } else {
                    set_aside.rehold_unchanged(id);
                    // Stop here: the database did not answer for this row, and every further try
                    // would wait out the acquire timeout again. The rows not tried stay due.
                    break;
                }
            }
        }
    }
    progressed
}

/// Tries the closing write for each closed row due one, once per max hold: the first try is
/// right when the row closed. The write also stores the attempts the row still owes, so a
/// closed row ends `failed` with those attempts counted instead of dropped. One or zero rows
/// written both drop the entry: the row is failed or settled elsewhere. A failed write is
/// logged at warn once per closed entry whatever the error — a closed row is already final in
/// this process, so unlike the owed write there is no per-refusal re-arming — and at debug
/// after that; the write is tried again after the max hold. A failure that is not a refusal
/// ends this batch's closing writes, so an outage does not wait out the acquire timeout once
/// per closed row. A closed row is excluded from every claim by [`SetAside::active_ids`] until
/// this succeeds, so this process never sends it again.
async fn write_closing_failures(pool: &PgPool, set_aside: &mut SetAside, now: Instant) {
    for (id, owed) in set_aside.due_closing(now) {
        let written = sqlx::query(
            "UPDATE outbox_events \
             SET attempts = attempts + $2, status = 'failed', updated_at = now() \
             WHERE id = $1 AND status = 'pending'",
        )
        .bind(id)
        .bind(owed)
        .execute(pool)
        .await;
        match written {
            Ok(_) => {
                set_aside.remove(id);
                set_aside.forget_breaker(id);
            }
            Err(err) => {
                if set_aside.defer_closing(id) {
                    tracing::warn!(
                        outbox_id = %id,
                        error = %err,
                        "closing a set-aside outbox row failed; will try again after the max hold"
                    );
                } else {
                    tracing::debug!(
                        outbox_id = %id,
                        error = %err,
                        "closing a set-aside outbox row failed again"
                    );
                }
                if !refuses_row(&err) {
                    break;
                }
            }
        }
    }
}

/// Whether an outcome write landed: `Marked` wrote the row, `AlreadySettled` matched no row
/// because another dispatcher had already settled it. Every outcome UPDATE is guarded by
/// `status = 'pending'`, so zero rows means exactly that.
enum Written {
    Marked,
    AlreadySettled,
}

/// A row the batch did not publish, and what the batch wrote for it.
enum Outcome<'a> {
    Retry(&'a ClaimedOutboxRow, OutboxError),
    FailedClosed(&'a ClaimedOutboxRow),
}

impl Outcome<'_> {
    fn row(&self) -> &ClaimedOutboxRow {
        match self {
            Self::Retry(row, _) | Self::FailedClosed(row) => row,
        }
    }

    /// Whether recording this outcome settles its row: failed closed, or a retry that reaches
    /// the attempt limit. The claimed attempts predict the limit; the lock this batch held
    /// makes the claim fresh. Forgetting the breaker on settlement is not observable in later
    /// claims (a settled row is never claimed again); it only keeps this process's set small,
    /// while the TTL in `SetAside` bounds ids settled by another process.
    fn settles_row(&self) -> bool {
        match self {
            Self::FailedClosed(_) => true,
            Self::Retry(row, _) => row.attempts + 1 >= MAX_OUTBOX_ATTEMPTS,
        }
    }

    /// Writes this outcome for its row. Zero rows written is [`Written::AlreadySettled`], not an
    /// error: another dispatcher settled the row first.
    async fn record(&self, executor: impl PgExecutor<'_>) -> Result<Written, OutboxError> {
        match self {
            Self::Retry(row, err) => record_outbox_retry(executor, row, err).await,
            Self::FailedClosed(row) => {
                // `clock_timestamp()`, not `now()`: inside a batch transaction `now()` is when
                // the batch began, however long the rows before this one took.
                let written = sqlx::query(
                    "UPDATE outbox_events \
                     SET attempts = attempts + 1, status = 'failed', updated_at = clock_timestamp() \
                     WHERE id = $1 AND status = 'pending'",
                )
                .bind(row.id)
                .execute(executor)
                .await?;
                Ok(if written.rows_affected() == 0 {
                    Written::AlreadySettled
                } else {
                    Written::Marked
                })
            }
        }
    }
}

/// [`refuses_row`] for an outcome write, whose error reaches the dispatcher as an `OutboxError`.
fn refuses_outcome(err: &OutboxError) -> bool {
    matches!(err, OutboxError::Db(db) if refuses_row(db))
}

/// Rolls the batch back and records, outside it, what the rollback undid plus `last`.
///
/// The writes are guarded by `status = 'pending'`: a row another dispatcher settled after this
/// batch rolled back matches no row. That is logged at info and not set aside, because the row
/// is settled, not stuck. A write that fails even here sets its row aside in `set_aside` and is
/// logged once at error: PostgreSQL cannot store anything about a row no UPDATE of which
/// succeeds, and returning the error would leave the row first in every later claim, stalling
/// the rows behind it. A refusal by the database counts as a set-aside (see
/// [`SetAside::set_aside_outcome_failed`]). On a row already held, any other failure is one
/// more owed attempt at its current repeat, held again for that repeat's hold, so an outage
/// cannot close a row the database never refused. Every failed write here leads to a hold, so
/// this returns `Ok` and the caller carries on with the next batch; the held row stays
/// `pending`, so a restart or its hold expiring tries it again.
/// Returns how many of the writes landed (`Marked`): rows this batch delivered, rolled back
/// and unable to record are not progress, the re-recorded ones are.
async fn abandon_batch(
    pool: &PgPool,
    tx: Transaction<'_, Postgres>,
    mut recorded: Vec<Outcome<'_>>,
    last: Outcome<'_>,
    set_aside: &mut SetAside,
) -> Result<usize, OutboxError> {
    drop(tx);
    // The row that broke this batch is remembered before its retry is recorded, so later
    // batches process it alone; the loop below forgets it again if that record settles it.
    set_aside.remember_breaker(last.row().id);
    recorded.push(last);
    let mut marked = 0;
    // Every write is tried: one failure must not leave the rows after it without their attempt.
    for outcome in &recorded {
        match outcome.record(pool).await {
            Ok(Written::Marked) => {
                marked += 1;
                set_aside.remove(outcome.row().id);
                if outcome.settles_row() {
                    set_aside.forget_breaker(outcome.row().id);
                }
            }
            Ok(Written::AlreadySettled) => {
                tracing::info!(
                    outbox_id = %outcome.row().id,
                    "outbox row already settled by another dispatcher; skipping its recorded outcome"
                );
                set_aside.remove(outcome.row().id);
                set_aside.forget_breaker(outcome.row().id);
            }
            Err(err) => {
                let id = outcome.row().id;
                tracing::error!(
                    outbox_id = %id,
                    error = %err,
                    "outbox row set aside: its outcome could not be recorded"
                );
                set_aside.set_aside_outcome_failed(id, refuses_outcome(&err));
            }
        }
    }
    Ok(marked)
}

/// How a row's delivery failed: `Row` leaves the batch's transaction usable, `Aborted` does not.
enum DeliverError {
    Row(OutboxError),
    Aborted(OutboxError),
}

fn aborted(err: impl Into<OutboxError>) -> DeliverError {
    DeliverError::Aborted(err.into())
}

/// The claim statement run by `claim`, exposed so the plan test EXPLAINs exactly what runs.
#[doc(hidden)]
pub const CLAIM_SQL: &str = "SELECT id, org_id, event_type, aggregate_type, aggregate_id, delivery_mode, \
        target_org_id, target_user_id, payload, attempts, thread_seq, quoted_thread_seq, \
        trunc(extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms \
 FROM outbox_events \
 WHERE status = 'pending' AND available_at <= now() \
   AND NOT (id = ANY($2::uuid[])) \
 ORDER BY id ASC \
 LIMIT $1 \
 FOR UPDATE SKIP LOCKED";

async fn claim(
    tx: &mut Transaction<'_, Postgres>,
    limit: usize,
    excluded: &[Uuid],
) -> Result<Vec<ClaimedOutboxRow>, OutboxError> {
    let rows = sqlx::query(CLAIM_SQL)
        .bind(i64::try_from(limit).unwrap_or(i64::MAX))
        .bind(excluded)
        .fetch_all(&mut **tx)
        .await?;

    rows.iter().map(claimed_row).collect()
}

fn claimed_row(row: &sqlx::postgres::PgRow) -> Result<ClaimedOutboxRow, OutboxError> {
    let mode: String = row.try_get("delivery_mode")?;
    let target_org_id: Option<Uuid> = row.try_get("target_org_id")?;
    let target_user_id: Option<Uuid> = row.try_get("target_user_id")?;
    Ok(ClaimedOutboxRow {
        id: row.try_get("id")?,
        org_id: row.try_get("org_id")?,
        event_type: row.try_get("event_type")?,
        aggregate_type: row.try_get("aggregate_type")?,
        aggregate_id: row.try_get("aggregate_id")?,
        // The column's CHECK allows only the three modes.
        delivery_mode: DeliveryMode::parse(&mode)
            .ok_or(OutboxError::InvalidEvent("unknown delivery_mode"))?,
        target: target_org_id.zip(target_user_id),
        payload: row.try_get("payload")?,
        attempts: row.try_get("attempts")?,
        created_at_ms: row.try_get("created_at_ms")?,
        thread_seq: row.try_get("thread_seq")?,
        quoted_thread_seq: row.try_get("quoted_thread_seq")?,
    })
}

/// Resolves the row's deliveries, calls `Fanout` for each while the row is still `pending`, then
/// marks the row `published`. The caller commits afterwards: a failure or a crash between Fanout
/// and the commit leaves the row `pending`, so the event is re-sent (at least once), never lost.
///
/// Only the handler runs in a savepoint, so its error leaves the batch's transaction usable. A
/// read-only savepoint takes no subtransaction id; one that wrote for each of 100 rows would pass
/// the 64 PostgreSQL caches per backend and slow every other session's snapshots until the commit.
/// Returns whether the publish write marked the row.
async fn deliver(
    tx: &mut Transaction<'_, Postgres>,
    row: &ClaimedOutboxRow,
    router: &OutboxRouter,
    fanout: &dyn Fanout,
) -> Result<bool, DeliverError> {
    let deliveries = match row.delivery_mode {
        DeliveryMode::Aggregate => {
            let handler = router.handler(&row.aggregate_type).ok_or_else(|| {
                DeliverError::Row(OutboxError::UnknownAggregate(row.aggregate_type.clone()))
            })?;
            if handler.in_savepoint() {
                let mut savepoint = (&mut **tx).begin().await.map_err(aborted)?;
                match handler.deliveries(&mut savepoint, row).await {
                    Ok(deliveries) => {
                        savepoint.commit().await.map_err(aborted)?;
                        deliveries
                    }
                    Err(err) => {
                        if let Err(rollback_err) = savepoint.rollback().await {
                            // The retry records the rollback error; keep the handler's reason too.
                            tracing::warn!(
                                outbox_id = %row.id,
                                error = %err,
                                "outbox handler failed and its savepoint could not roll back"
                            );
                            return Err(aborted(rollback_err));
                        }
                        return Err(DeliverError::Row(err));
                    }
                }
            } else {
                // Read-only handler: skip the per-row savepoint (two round trips). A SQL error
                // here aborts the batch transaction; the caller abandons and retries the batch.
                match handler.deliveries(&mut **tx, row).await {
                    Ok(deliveries) => deliveries,
                    Err(err) => return Err(DeliverError::Row(err)),
                }
            }
        }
        DeliveryMode::Targeted => {
            let (org_id, user_id) =
                row.target
                    .ok_or(DeliverError::Row(OutboxError::InvalidEvent(
                        "a targeted event needs a target",
                    )))?;
            vec![Delivery {
                org_id,
                user_id,
                data: row.payload.clone(),
            }]
        }
        DeliveryMode::ConsumerOnly => Vec::new(),
    };

    let occurred_at = system_time_from_epoch_ms(row.created_at_ms);
    for delivery in deliveries {
        fanout.publish_to_user(
            delivery.org_id,
            delivery.user_id,
            RealtimeEvent {
                id: row.id,
                event_type: row.event_type.clone(),
                occurred_at,
                tenant_id: delivery.org_id,
                data: delivery.data,
            },
        );
    }

    // Outside any savepoint: a failure here aborts the batch's transaction. `updated_at` is
    // `clock_timestamp()`, the time of this write; `published_at` stays `now()` (the batch
    // start), which outbox_batch pins as the batch-counting stamp.
    let published = sqlx::query(
        "UPDATE outbox_events \
         SET status = 'published', published_at = now(), updated_at = clock_timestamp() \
         WHERE id = $1 AND status = 'pending'",
    )
    .bind(row.id)
    .execute(&mut **tx)
    .await
    .map_err(aborted)?;
    if published.rows_affected() == 0 {
        // The claim holds this row's lock, so no other dispatcher settled it; warn, do not abort.
        tracing::warn!(
            outbox_id = %row.id,
            "outbox row already settled before it could be marked published"
        );
        return Ok(false);
    }
    Ok(true)
}

/// Records a failed delivery in one guarded statement: attempts are incremented in SQL from the
/// row's current value and permanent failure decided on that fresh value (on the right side of
/// `SET`, `attempts` is the row's current value), so a stale claim neither overwrites a settled
/// row (zero rows: [`Written::AlreadySettled`]) nor moves `available_at` earlier than a later
/// retry set it. The backoff comes from the claimed attempts, so a stale, shorter backoff can
/// only lose to `GREATEST`. It counts from `clock_timestamp()` at this write, the failure, not
/// from `now()`: inside a batch transaction `now()` is when the batch began, so a handler slower
/// than its backoff would leave the retry already due when the batch ends. One CTE timestamp
/// stamps both `available_at` and `updated_at`, so their difference is exactly the backoff.
async fn record_outbox_retry(
    executor: impl PgExecutor<'_>,
    row: &ClaimedOutboxRow,
    err: &OutboxError,
) -> Result<Written, OutboxError> {
    let backoff_secs = retry_backoff_secs(row.attempts);
    let written: Option<(i32, String, i64)> = sqlx::query_as(
        "WITH t AS (SELECT clock_timestamp() AS ts) \
         UPDATE outbox_events \
         SET attempts = attempts + 1, \
             status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE 'pending' END, \
             available_at = CASE WHEN attempts + 1 >= $3 THEN available_at \
                                 ELSE GREATEST(available_at, t.ts + make_interval(secs => $2)) END, \
             updated_at = t.ts \
         FROM t \
         WHERE id = $1 AND status = 'pending' \
         RETURNING attempts, status, \
                   ceil(extract(epoch FROM available_at - updated_at))::bigint",
    )
    .bind(row.id)
    .bind(backoff_secs)
    .bind(MAX_OUTBOX_ATTEMPTS)
    .fetch_optional(executor)
    .await?;

    match written {
        None => Ok(Written::AlreadySettled),
        Some((attempts, status, _)) if status == "failed" => {
            tracing::error!(
                outbox_id = %row.id,
                event_type = %row.event_type,
                attempts,
                error = %err,
                "outbox event permanently failed"
            );
            Ok(Written::Marked)
        }
        // The stored delay, not `backoff_secs`: GREATEST keeps a later retry another dispatcher set.
        Some((attempts, _, retry_in_secs)) => {
            tracing::warn!(
                outbox_id = %row.id,
                event_type = %row.event_type,
                attempts,
                retry_in_secs,
                error = %err,
                "outbox event dispatch failed; scheduling retry"
            );
            Ok(Written::Marked)
        }
    }
}
