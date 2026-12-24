//! The per-process revocation tailer: polls `permission.revoked` outbox rows every second and
//! rechecks the live document sockets they cover, so a member who lost access is closed within
//! seconds instead of at the next 60 s revalidation. It only reads the outbox: it never claims,
//! updates or deletes a row, never touches `outbox_consumers`, and never waits on the shared
//! outbox wake, whose `notify_one` belongs to the dispatcher. The cursor, seen set, mapping and
//! coalescing live in `achilles-collab::revocation`; the SQL and the frontier live here.
//! Requests of this process ask for a recheck through [`AskedRechecks`], for what writes no row.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use achilles_collab::manager::{RecheckScope, RoomManager};
use achilles_collab::revocation::{
    RevocationProgress, RevokedRow, bound_owed, coalesce_scopes, recheck_scope_for,
};
use serde_json::Value;
use sqlx::PgPool;
use tokio::sync::watch;
use uuid::Uuid;

/// Rows per page. A full page is followed by the next page at once, inside the same poll.
const PAGE_ROWS: i64 = 500;
const POLL_INTERVAL: Duration = Duration::from_secs(1);
const BOOT_BACKOFF_FIRST: Duration = Duration::from_millis(200);
const BOOT_BACKOFF_MAX: Duration = Duration::from_secs(5);

/// One page in one statement, so the frontier and the rows share a snapshot: `snap` is that
/// snapshot's `pg_snapshot_xmin`, `batch` the next page of revocations above the cursor in
/// `(tx_id, id)` order on the existing `idx_outbox_events_tx_id_id` index. The left join keeps
/// the frontier readable when the page is empty. The redundant `tx_id >=` bound exposes the
/// index's leading column as a range condition under stale statistics, as the notify
/// consumer's lag probe found necessary.
const FETCH_PAGE_SQL: &str = "WITH snap AS MATERIALIZED ( \
         SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS frontier \
     ), batch AS MATERIALIZED ( \
         SELECT oe.tx_id::text AS tx_id, oe.id, oe.org_id, oe.payload \
         FROM outbox_events oe \
         WHERE oe.event_type = 'permission.revoked' \
           AND oe.tx_id >= $1::text::xid8 \
           AND (oe.tx_id, oe.id) > ($1::text::xid8, $2::uuid) \
         ORDER BY oe.tx_id ASC, oe.id ASC \
         LIMIT $3 \
     ) \
     SELECT s.frontier, b.tx_id, b.id, b.org_id, b.payload \
     FROM snap s LEFT JOIN batch b ON true \
     ORDER BY b.tx_id::xid8 ASC, b.id ASC";

/// Rechecks that requests of this process asked for, taken by the next poll. A raise removes no
/// permission, so no `permission.revoked` row asks for one. A request does not recheck by itself:
/// each recheck makes the joins under way start over, and the tailer runs at most one a second.
#[derive(Debug, Clone, Default)]
pub(crate) struct AskedRechecks(Arc<Mutex<Vec<RecheckScope>>>);

impl AskedRechecks {
    /// Ask after the change committed, or the check may read the old role. Never waits.
    pub(crate) fn ask(&self, scope: RecheckScope) {
        let mut asked = self.lock();
        if !asked.contains(&scope) {
            asked.push(scope);
            *asked = bound_owed(std::mem::take(&mut *asked));
        }
    }

    fn take(&self) -> Vec<RecheckScope> {
        std::mem::take(&mut *self.lock())
    }

    fn lock(&self) -> MutexGuard<'_, Vec<RecheckScope>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[derive(Debug, thiserror::Error)]
enum TailerError {
    #[error("revocation tailer query failed: {0}")]
    Db(#[from] sqlx::Error),
    #[error("revocation tailer read a bad xid8")]
    BadXid,
}

/// One row of `FETCH_PAGE_SQL`; the nulls are the one frontier-only row of an empty page.
#[derive(Debug, sqlx::FromRow)]
struct RawRow {
    frontier: String,
    tx_id: Option<String>,
    id: Option<Uuid>,
    org_id: Option<Uuid>,
    payload: Option<Value>,
}

/// One poll as the loop spawns it: the returned future owns everything it needs, so the
/// loop can abort it on shutdown without borrowing the pool or the manager. It returns
/// the updated progress and the scopes still owed.
type PollFuture = std::pin::Pin<
    Box<
        dyn std::future::Future<
                Output = Result<(RevocationProgress, Vec<RecheckScope>), TailerError>,
            > + Send,
    >,
>;
type PollFn = Box<dyn FnMut(RevocationProgress, Vec<RecheckScope>) -> PollFuture + Send>;

/// One boot watermark attempt as the loop races and retries it.
type WatermarkFuture =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<u64, TailerError>> + Send>>;
type WatermarkFn = Box<dyn FnMut() -> WatermarkFuture + Send>;

/// Runs the tailer until `shutdown` is `true`: the genuine page source and rechecks over
/// `pool` and `manager`, polled every second.
pub(crate) async fn run_revocation_tailer(
    pool: PgPool,
    manager: Arc<RoomManager>,
    asked: AskedRechecks,
    shutdown: watch::Receiver<bool>,
) {
    let poll_pool = pool.clone();
    let poll_manager = Arc::clone(&manager);
    let poll: PollFn = Box::new(move |progress, owed| {
        let pool = poll_pool.clone();
        let manager = Arc::clone(&poll_manager);
        Box::pin(poll_once(pool, manager, progress, owed))
    });
    let watermark: WatermarkFn = Box::new(move || Box::pin(read_frontier_once(pool.clone())));
    run_tailer_loop(poll, watermark, asked, POLL_INTERVAL, shutdown).await;
}

/// The loop itself, over a poll function and a watermark attempt function so tests can
/// script panics, errors and hung futures deterministically. The watermark snapshot is
/// read when the tailer starts, before it polls: rows committed before that snapshot
/// below the frontier are already past the boot cursor, and rows at or above the
/// frontier (a transaction still open then, or any later commit) are acted on. A failed
/// read retries with a backoff and never stops the server. Each poll then runs as its
/// own task, so a panic or an error in one poll keeps the cursor and the owed set and
/// tries again on the next tick, and `shutdown` aborts a poll stuck in a slow recheck
/// instead of waiting for it. Scopes a room did not finish stay owed until a poll
/// finishes them.
async fn run_tailer_loop(
    mut poll: PollFn,
    mut watermark: WatermarkFn,
    asked: AskedRechecks,
    poll_interval: Duration,
    mut shutdown: watch::Receiver<bool>,
) {
    let Some(frontier) = read_frontier_with_retry(&mut watermark, &mut shutdown).await else {
        return;
    };
    let mut progress = RevocationProgress::boot(frontier);
    // The watermark alone cannot cover a live socket: its access check may have passed,
    // its grant been deleted, and only then the snapshot read, leaving the row below
    // the boot cursor. Rechecking every room on the first polls covers that socket.
    let mut owed: Vec<RecheckScope> = vec![RecheckScope::All];
    loop {
        if *shutdown.borrow() {
            return;
        }
        // Owed from here on, so a poll that fails or panics keeps what was asked.
        for scope in asked.take() {
            if !owed.contains(&scope) {
                owed.push(scope);
            }
        }
        owed = bound_owed(owed);
        // The first poll runs at once; the interval wait sits between polls, below.
        let mut handle = tokio::spawn(poll(progress.clone(), owed.clone()));
        tokio::select! {
            joined = &mut handle => {
                match joined {
                    Ok(Ok((next_progress, next_owed))) => {
                        progress = next_progress;
                        owed = next_owed;
                    }
                    Ok(Err(err)) => {
                        tracing::warn!(error = %err, "revocation tailer poll failed; keeping cursor");
                    }
                    Err(err) => {
                        tracing::error!(error = %err, "revocation tailer poll panicked; keeping cursor");
                    }
                }
            }
            changed = shutdown.changed() => {
                // Abort rather than await: a recheck stuck on a slow room must not hold
                // the shutdown that has to stop this tailer before the rooms drain.
                handle.abort();
                let _ = handle.await;
                let _ = changed;
                return;
            }
        }
        tokio::select! {
            () = tokio::time::sleep(poll_interval) => {}
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return;
                }
            }
        }
    }
}

/// One frontier read, raced with shutdown so a hung query cannot hold the drain: the
/// attempt future is dropped when shutdown wins.
async fn read_frontier_with_retry(
    watermark: &mut WatermarkFn,
    shutdown: &mut watch::Receiver<bool>,
) -> Option<u64> {
    let mut backoff = BOOT_BACKOFF_FIRST;
    loop {
        if *shutdown.borrow() {
            return None;
        }
        let mut attempt = watermark();
        let read = tokio::select! {
            read = attempt.as_mut() => read,
            changed = shutdown.changed() => {
                let _ = changed;
                return None;
            }
        };
        match read {
            Ok(frontier) => return Some(frontier),
            Err(err) => {
                tracing::warn!(error = %err, "revocation tailer boot watermark failed; retrying");
            }
        }
        tokio::select! {
            () = tokio::time::sleep(backoff) => {}
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return None;
                }
            }
        }
        backoff = next_backoff(backoff);
    }
}

/// The genuine watermark attempt: the snapshot frontier as a number, read in one query.
async fn read_frontier_once(pool: PgPool) -> Result<u64, TailerError> {
    let text: String = sqlx::query_scalar("SELECT pg_snapshot_xmin(pg_current_snapshot())::text")
        .fetch_one(&pool)
        .await?;
    parse_xid(&text)
}

/// One poll: page after page at once while pages come back full, rechecking each page's
/// scopes before the next page is read. A page is read strictly before its rechecks run,
/// so a failed first read runs no recheck at all. The updated progress and owed set are
/// returned only when the whole poll succeeded, so an error or a panic midway discards
/// both and the next tick starts again from the kept cursor and debt; rechecks are
/// idempotent, so redoing a page is safe.
///
/// The owed scopes (starting from the boot-wide `All`) merge into every page's batch:
/// a recheck a room did not finish — an unavailable check, a lost round, a slow hang
/// that timed out — stays owed and is retried here until it answers. A hung check
/// delays the next poll by at most the rounds' timeouts, which the manager waits out.
async fn poll_once(
    pool: PgPool,
    manager: Arc<RoomManager>,
    mut progress: RevocationProgress,
    owed_in: Vec<RecheckScope>,
) -> Result<(RevocationProgress, Vec<RecheckScope>), TailerError> {
    let mut owed = owed_in;
    let mut page_cursor = progress.cursor();
    let mut first_page = true;
    loop {
        let (frontier, raw_rows) = fetch_page(&pool, page_cursor).await?;
        let full = i64::try_from(raw_rows.len()).is_ok_and(|len| len >= PAGE_ROWS);
        let mut rows = Vec::with_capacity(raw_rows.len());
        for raw in raw_rows {
            rows.push(map_row(raw)?);
        }
        let plan = progress.apply_page(&rows, frontier, page_cursor, first_page && !full);
        // Coalescing is per page, by decision: a row on a later page may have committed
        // after this page's recheck ran, so its scope must not be skipped as covered,
        // and reading every page first would delay these closes. The owed scopes merge
        // in here, so unfinished work retries in the same batch as the page's rows.
        let mut combined: Vec<(Option<Uuid>, RecheckScope)> =
            owed.iter().map(|scope| scope_org(*scope)).collect();
        combined.extend(plan.scoped.iter().copied());
        let scopes = coalesce_scopes(combined);
        let unfinished = if scopes.is_empty() {
            Vec::new()
        } else {
            manager.recheck_scopes(&scopes).await
        };
        owed = bound_owed(unfinished);
        if !full {
            return Ok((progress, owed));
        }
        let Some(last) = plan.last else {
            return Ok((progress, owed));
        };
        page_cursor = last;
        first_page = false;
    }
}

/// The organization beside an owed scope, for coalescing: org-wide scopes carry theirs,
/// asset scopes and the boot-wide scope carry none.
fn scope_org(scope: RecheckScope) -> (Option<Uuid>, RecheckScope) {
    let org = match scope {
        RecheckScope::Org { org_id } | RecheckScope::OrgUser { org_id, .. } => Some(org_id),
        RecheckScope::Asset { .. } | RecheckScope::AssetUser { .. } | RecheckScope::All => None,
    };
    (org, scope)
}

/// Reads one page and its frontier in one statement. The returned rows are in
/// `(tx_id, id)` order, as `apply_page` requires.
async fn fetch_page(pool: &PgPool, cursor: (u64, Uuid)) -> Result<(u64, Vec<RawRow>), TailerError> {
    let fetched: Vec<RawRow> = sqlx::query_as(FETCH_PAGE_SQL)
        .bind(cursor.0.to_string())
        .bind(cursor.1)
        .bind(PAGE_ROWS)
        .fetch_all(pool)
        .await?;
    let mut frontier = None;
    let mut page = Vec::new();
    for row in fetched {
        frontier = Some(parse_xid(&row.frontier)?);
        if row.tx_id.is_some() {
            page.push(row);
        }
    }
    // The left join always yields the frontier row, so an empty page still has one.
    let frontier = frontier.ok_or(TailerError::BadXid)?;
    Ok((frontier, page))
}

/// Maps one fetched row, logging (by event id only, never the payload) a row with no
/// organization anywhere. Its scope stays `None`, so the pure layer still moves it past the
/// cursor or remembers it, and it is not logged again next poll.
fn map_row(raw: RawRow) -> Result<RevokedRow, TailerError> {
    let tx_text = raw.tx_id.ok_or(TailerError::BadXid)?;
    let id = raw.id.ok_or(TailerError::BadXid)?;
    let tx_id = parse_xid(&tx_text)?;
    let payload = raw.payload.unwrap_or(Value::Null);
    let (org_id, scope) = match recheck_scope_for(raw.org_id, &payload) {
        Some((org, scope)) => (Some(org), Some(scope)),
        None => {
            tracing::warn!(event_id = %id, "permission.revoked row has no org; skipped");
            (raw.org_id, None)
        }
    };
    Ok(RevokedRow {
        tx_id,
        id,
        org_id,
        scope,
    })
}

fn parse_xid(text: &str) -> Result<u64, TailerError> {
    text.parse::<u64>().map_err(|_| TailerError::BadXid)
}

/// The boot retry backoff: doubled per failed read, capped.
fn next_backoff(current: Duration) -> Duration {
    current.saturating_mul(2).min(BOOT_BACKOFF_MAX)
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
mod tests {
    use super::*;

    #[test]
    fn the_boot_backoff_doubles_and_caps() {
        assert_eq!(next_backoff(BOOT_BACKOFF_FIRST), Duration::from_millis(400));
        assert_eq!(next_backoff(Duration::from_secs(4)), BOOT_BACKOFF_MAX);
        assert_eq!(next_backoff(BOOT_BACKOFF_MAX), BOOT_BACKOFF_MAX);
        assert_eq!(next_backoff(Duration::MAX), BOOT_BACKOFF_MAX);
    }

    #[tokio::test]
    async fn a_panicking_then_failing_poll_keeps_the_cursor_and_the_owed_boot_recheck() {
        use std::sync::Mutex;
        use std::sync::atomic::{AtomicUsize, Ordering};

        async fn wait_count(rx: &mut watch::Receiver<usize>, n: usize) {
            tokio::time::timeout(Duration::from_secs(10), rx.wait_for(|c| *c >= n))
                .await
                .expect("the scripted calls arrive within the bound")
                .unwrap();
        }

        type PollCall = (u64, Uuid, Vec<RecheckScope>);
        let calls: Arc<Mutex<Vec<PollCall>>> = Arc::new(Mutex::new(Vec::new()));
        let (count_tx, mut count_rx) = watch::channel(0_usize);
        let mut step = 0_usize;
        let recorded = Arc::clone(&calls);
        let poll: PollFn = Box::new(move |progress, owed| {
            let cursor = progress.cursor();
            let my_step = step;
            step += 1;
            {
                let mut calls = recorded.lock().unwrap();
                calls.push((cursor.0, cursor.1, owed.clone()));
                let _ = count_tx.send(calls.len());
            }
            Box::pin(async move {
                match my_step {
                    0 => panic!("scripted poll panic"),
                    1 => Err(TailerError::BadXid),
                    2 => Ok((RevocationProgress::boot(11), Vec::new())),
                    _ => Ok((progress, owed)),
                }
            })
        });
        let watermark_calls = Arc::new(AtomicUsize::new(0));
        let seen_watermark = Arc::clone(&watermark_calls);
        let watermark: WatermarkFn = Box::new(move || {
            seen_watermark.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(100) })
        });
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(run_tailer_loop(
            poll,
            watermark,
            AskedRechecks::default(),
            Duration::from_millis(5),
            shutdown_rx,
        ));

        wait_count(&mut count_rx, 4).await;
        let _ = shutdown_tx.send(true);
        tokio::time::timeout(Duration::from_secs(10), handle)
            .await
            .expect("the tailer ends after shutdown")
            .unwrap();

        let calls = calls.lock().unwrap();
        let boot_cursor = (99, Uuid::from_u128(u128::MAX));
        let boot_call = (boot_cursor.0, boot_cursor.1, vec![RecheckScope::All]);
        assert_eq!(
            calls[0], boot_call,
            "the panicking poll ran at the boot cursor, owed"
        );
        assert_eq!(
            calls[1], boot_call,
            "after the panic the cursor and the debt are kept"
        );
        assert_eq!(
            calls[2], boot_call,
            "after the error the same row is tried again"
        );
        assert_eq!(
            calls[3],
            (10, Uuid::from_u128(u128::MAX), Vec::new()),
            "only the successful poll advances the cursor and clears the debt"
        );
    }

    #[tokio::test]
    async fn shutdown_during_a_never_returning_recheck_ends_the_tailer_promptly() {
        use std::sync::Mutex;

        let (count_tx, mut count_rx) = watch::channel(0_usize);
        let started: Arc<Mutex<usize>> = Arc::new(Mutex::new(0));
        let seen_started = Arc::clone(&started);
        let poll: PollFn = Box::new(move |_progress, _owed| {
            {
                let mut started = seen_started.lock().unwrap();
                *started += 1;
                let _ = count_tx.send(*started);
            }
            Box::pin(async {
                std::future::pending::<Result<(RevocationProgress, Vec<RecheckScope>), TailerError>>()
                .await
            })
        });
        let watermark: WatermarkFn = Box::new(|| Box::pin(async { Ok(100) }));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(run_tailer_loop(
            poll,
            watermark,
            AskedRechecks::default(),
            Duration::from_millis(5),
            shutdown_rx,
        ));

        tokio::time::timeout(Duration::from_secs(10), count_rx.wait_for(|c| *c >= 1))
            .await
            .expect("the hung poll starts within the bound")
            .unwrap();
        let _ = shutdown_tx.send(true);
        tokio::time::timeout(Duration::from_secs(10), handle)
            .await
            .expect("the tailer aborts the hung poll and ends")
            .unwrap();
    }

    #[tokio::test]
    async fn a_failed_first_watermark_read_is_retried_and_the_tailer_then_works() {
        use std::sync::Mutex;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let watermark_calls = Arc::new(AtomicUsize::new(0));
        let seen_watermark = Arc::clone(&watermark_calls);
        let watermark: WatermarkFn = Box::new(move || {
            let attempt = seen_watermark.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                if attempt == 0 {
                    Err(TailerError::BadXid)
                } else {
                    Ok(100)
                }
            })
        });
        let (count_tx, mut count_rx) = watch::channel(0_usize);
        let polls: Arc<Mutex<usize>> = Arc::new(Mutex::new(0));
        let seen_polls = Arc::clone(&polls);
        let poll: PollFn = Box::new(move |progress, owed| {
            {
                let mut polls = seen_polls.lock().unwrap();
                *polls += 1;
                let _ = count_tx.send(*polls);
            }
            Box::pin(async move { Ok((progress, owed)) })
        });
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(run_tailer_loop(
            poll,
            watermark,
            AskedRechecks::default(),
            Duration::from_millis(5),
            shutdown_rx,
        ));

        tokio::time::timeout(Duration::from_secs(10), count_rx.wait_for(|c| *c >= 1))
            .await
            .expect("a poll runs after the retry within the bound")
            .unwrap();
        assert_eq!(
            watermark_calls.load(Ordering::SeqCst),
            2,
            "one failed read, then the retry that works"
        );
        let _ = shutdown_tx.send(true);
        tokio::time::timeout(Duration::from_secs(10), handle)
            .await
            .expect("the tailer ends after shutdown")
            .unwrap();
    }

    #[tokio::test]
    async fn shutdown_during_a_hung_watermark_read_ends_the_tailer_promptly() {
        use std::sync::Mutex;

        let (count_tx, mut count_rx) = watch::channel(0_usize);
        let started: Arc<Mutex<usize>> = Arc::new(Mutex::new(0));
        let seen_started = Arc::clone(&started);
        let watermark: WatermarkFn = Box::new(move || {
            {
                let mut started = seen_started.lock().unwrap();
                *started += 1;
                let _ = count_tx.send(*started);
            }
            Box::pin(async { std::future::pending::<Result<u64, TailerError>>().await })
        });
        let polls: Arc<Mutex<usize>> = Arc::new(Mutex::new(0));
        let seen_polls = Arc::clone(&polls);
        let poll: PollFn = Box::new(move |progress, owed| {
            *seen_polls.lock().unwrap() += 1;
            Box::pin(async move { Ok((progress, owed)) })
        });
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(run_tailer_loop(
            poll,
            watermark,
            AskedRechecks::default(),
            Duration::from_millis(5),
            shutdown_rx,
        ));

        tokio::time::timeout(Duration::from_secs(10), count_rx.wait_for(|c| *c >= 1))
            .await
            .expect("the hung read starts within the bound")
            .unwrap();
        let _ = shutdown_tx.send(true);
        tokio::time::timeout(Duration::from_secs(10), handle)
            .await
            .expect("the tailer abandons the hung read and ends")
            .unwrap();
        assert_eq!(
            *polls.lock().unwrap(),
            0,
            "no poll ran: shutdown came during the watermark read"
        );
    }

    fn asset(n: u128) -> RecheckScope {
        RecheckScope::Asset {
            asset_id: Uuid::from_u128(n),
        }
    }

    /// Runs the loop with `answer` as its poll, over `asked`, until `polls` polls began. Returns
    /// the owed set of each.
    async fn owed_per_poll(
        asked: AskedRechecks,
        polls: usize,
        mut answer: impl FnMut(usize, RevocationProgress, Vec<RecheckScope>) -> PollFuture
        + Send
        + 'static,
    ) -> Vec<Vec<RecheckScope>> {
        let (seen_tx, mut seen_rx) = watch::channel(Vec::<Vec<RecheckScope>>::new());
        let mut step = 0_usize;
        let poll: PollFn = Box::new(move |progress, owed| {
            seen_tx.send_modify(|seen| seen.push(owed.clone()));
            step += 1;
            answer(step - 1, progress, owed)
        });
        let watermark: WatermarkFn = Box::new(|| Box::pin(async { Ok(100) }));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(run_tailer_loop(
            poll,
            watermark,
            asked,
            Duration::from_millis(5),
            shutdown_rx,
        ));
        let seen = tokio::time::timeout(
            Duration::from_secs(10),
            seen_rx.wait_for(|s| s.len() >= polls),
        )
        .await
        .expect("the scripted polls arrive within the bound")
        .unwrap()
        .clone();
        let _ = shutdown_tx.send(true);
        tokio::time::timeout(Duration::from_secs(10), handle)
            .await
            .expect("the tailer ends after shutdown")
            .unwrap();
        seen
    }

    #[tokio::test]
    async fn an_asked_scope_is_in_the_next_poll_and_stays_owed_after_a_failed_one() {
        let asked = AskedRechecks::default();
        let during = asked.clone();
        let seen = owed_per_poll(asked, 4, move |step, progress, _owed| {
            if step == 0 {
                during.ask(asset(1));
            }
            Box::pin(async move {
                match step {
                    1 => Err(TailerError::BadXid),
                    _ => Ok((progress, Vec::new())),
                }
            })
        })
        .await;
        assert_eq!(seen[1], vec![asset(1)], "the next poll rechecks it");
        assert_eq!(seen[2], vec![asset(1)], "a failed poll keeps it owed");
        assert_eq!(seen[3], Vec::new(), "a finished poll pays it");
    }

    #[tokio::test]
    async fn a_scope_asked_many_times_is_rechecked_once() {
        let asked = AskedRechecks::default();
        let during = asked.clone();
        let seen = owed_per_poll(asked, 3, move |step, progress, owed| {
            if step == 0 {
                for _ in 0..50 {
                    during.ask(asset(1));
                }
            }
            // The second poll leaves it owed and it is asked again.
            if step == 1 {
                during.ask(asset(1));
            }
            Box::pin(async move { Ok((progress, if step == 0 { Vec::new() } else { owed })) })
        })
        .await;
        assert_eq!(seen[1], vec![asset(1)]);
        assert_eq!(seen[2], vec![asset(1)], "owed and asked again is one scope");
    }

    #[test]
    fn many_different_asked_scopes_stay_bounded() {
        let asked = AskedRechecks::default();
        for n in 0..2_500 {
            asked.ask(asset(n));
        }
        let taken = asked.take();
        assert!(taken.len() <= 1_000, "{} scopes", taken.len());
        assert!(taken.contains(&RecheckScope::All));
        assert!(asked.take().is_empty());
    }

    #[tokio::test]
    async fn asking_returns_while_a_poll_hangs() {
        let asked = AskedRechecks::default();
        let during = asked.clone();
        let (hung_tx, mut hung_rx) = watch::channel(false);
        let loop_side = asked.clone();
        let watermark: WatermarkFn = Box::new(|| Box::pin(async { Ok(100) }));
        let poll: PollFn = Box::new(move |_progress, _owed| {
            let _ = hung_tx.send(true);
            Box::pin(std::future::pending())
        });
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(run_tailer_loop(
            poll,
            watermark,
            loop_side,
            Duration::from_millis(5),
            shutdown_rx,
        ));
        tokio::time::timeout(Duration::from_secs(10), hung_rx.wait_for(|hung| *hung))
            .await
            .expect("the hung poll starts within the bound")
            .unwrap();
        let asking = tokio::task::spawn_blocking(move || during.ask(asset(1)));
        tokio::time::timeout(Duration::from_secs(10), asking)
            .await
            .expect("asking does not wait for the poll")
            .unwrap();
        assert_eq!(asked.take(), vec![asset(1)], "kept for the next poll");
        let _ = shutdown_tx.send(true);
        tokio::time::timeout(Duration::from_secs(10), handle)
            .await
            .expect("the tailer ends after shutdown")
            .unwrap();
    }

    #[test]
    fn xid_text_parses_and_rejects_garbage() {
        assert_eq!(parse_xid("12345").unwrap(), 12_345);
        assert!(parse_xid("not-a-xid").is_err());
        assert!(parse_xid("-1").is_err());
    }
}

#[cfg(all(test, feature = "pg-tests"))]
#[path = "revocation_pg_tests.rs"]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::explicit_auto_deref,
    reason = "tests"
)]
mod pg_tests;
