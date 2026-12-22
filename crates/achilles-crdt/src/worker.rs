//! The background compaction worker (plan section 5, items 26 to 28). Every poll pages through the
//! due heads by keyset, decides each with `policy::decide` and compacts the ones that are due, one
//! at a time. A failed compaction records its backoff in the head, so a stuck head neither retries
//! at once nor keeps a due head out of the queue.

use std::sync::Arc;
use std::time::{Duration, SystemTime};

use achilles_core::asset_kind::AssetKind;
use sqlx::PgPool;
use tokio::sync::watch;
use uuid::Uuid;

use crate::compact::CompactKind;
use crate::config::CompactionPolicy;
use crate::policy::{HeadStats, SnapshotKind, decide};
use crate::store::CrdtStore;
use crate::versions::repin;

/// The due heads, keyset-paged. A head is a candidate when it has pending updates, or it is dirty
/// (the checkpoint rule), or its pins are incomplete with nothing pending. A backoff that has not
/// elapsed hides it. `sort_us` is the queue order in microseconds, so the keyset compares exactly.
const PAGE_SQL: &str = "WITH queue AS ( \
     SELECT h.org_id, h.asset_id, \
         (EXTRACT(EPOCH FROM COALESCE(h.pending_since, h.dirty_since, h.updated_at)) \
             * 1000000)::bigint AS sort_us, \
         h.pending_count::bigint AS pending_count, h.pending_bytes, \
         EXTRACT(EPOCH FROM h.last_update_at)::float8 AS last_update_epoch, \
         EXTRACT(EPOCH FROM h.dirty_since)::float8 AS dirty_epoch, \
         h.compaction_failures::bigint AS failures, \
         s.size_bytes AS snapshot_bytes, s.kind AS snapshot_kind, \
         (h.pins_incomplete AND h.last_seq = h.compacted_seq) AS repin \
     FROM crdt_heads h \
     JOIN workspace_assets a ON a.org_id = h.org_id AND a.id = h.asset_id \
     LEFT JOIN crdt_snapshots s \
         ON s.org_id = h.org_id AND s.asset_id = h.asset_id AND s.id = h.current_snapshot_id \
     WHERE a.kind = ANY($1::text[]) \
       AND (h.pending_since IS NOT NULL \
            OR h.dirty_since <= now() - make_interval(secs => $2::float8) \
            OR (h.pins_incomplete AND h.last_seq = h.compacted_seq)) \
       AND (h.next_compaction_at IS NULL OR h.next_compaction_at <= now()) \
 ) \
 SELECT org_id, asset_id, sort_us, pending_count, pending_bytes, last_update_epoch, \
     dirty_epoch, failures, snapshot_bytes, snapshot_kind, repin \
 FROM queue WHERE (sort_us, asset_id) > ($3::bigint, $4::uuid) \
 ORDER BY sort_us, asset_id LIMIT $5::bigint";

const RECORD_BACKOFF_SQL: &str = "UPDATE crdt_heads SET compaction_failures = compaction_failures + 1, \
     next_compaction_at = now() + make_interval(secs => $3::float8) \
     WHERE org_id = $1 AND asset_id = $2";

/// One due head as the queue query returns it.
#[derive(Debug, sqlx::FromRow)]
struct Candidate {
    org_id: Uuid,
    asset_id: Uuid,
    sort_us: i64,
    pending_count: i64,
    pending_bytes: i64,
    last_update_epoch: Option<f64>,
    dirty_epoch: Option<f64>,
    failures: i64,
    snapshot_bytes: Option<i64>,
    snapshot_kind: Option<String>,
    repin: bool,
}

/// Polls the queue every `policy.poll_interval` and compacts what is due, until `shutdown` is `true`.
pub async fn run_compaction_worker(store: Arc<CrdtStore>, mut shutdown: watch::Receiver<bool>) {
    let policy = store.config.policy.clone();
    loop {
        if *shutdown.borrow() {
            return;
        }
        if poll(&store, &policy, &shutdown).await {
            return;
        }
        if repin::run(&store, &policy, &shutdown).await {
            return;
        }
        if wait_for_next_poll(&mut shutdown, policy.poll_interval).await {
            return;
        }
    }
}

/// Runs one poll: every due head, page by page. `true` when shutdown was signalled meanwhile.
async fn poll(
    store: &CrdtStore,
    policy: &CompactionPolicy,
    shutdown: &watch::Receiver<bool>,
) -> bool {
    let kinds: Vec<String> = AssetKind::ALL
        .iter()
        .filter(|kind| store.extractors.contains_key(kind))
        .map(|kind| kind.as_str().to_owned())
        .collect();
    let mut after = (i64::MIN, Uuid::nil());
    loop {
        let page: Vec<Candidate> = match sqlx::query_as(PAGE_SQL)
            .bind(kinds.clone())
            .bind(policy.checkpoint_after.as_secs_f64())
            .bind(after.0)
            .bind(after.1)
            .bind(policy.batch_size)
            .fetch_all(&store.pool)
            .await
        {
            Ok(page) => page,
            Err(err) => {
                tracing::error!(error = %err, "reading the compaction queue failed");
                return false;
            }
        };
        let full = i64::try_from(page.len()).is_ok_and(|len| len == policy.batch_size);
        for candidate in &page {
            if *shutdown.borrow() {
                return true;
            }
            compact_candidate(store, policy, candidate).await;
            after = (candidate.sort_us, candidate.asset_id);
        }
        if !full {
            return false;
        }
    }
}

/// Decides one head and compacts it when it is due. A failure is logged and backed off.
async fn compact_candidate(store: &CrdtStore, policy: &CompactionPolicy, candidate: &Candidate) {
    let stats = HeadStats {
        pending_count: candidate.pending_count,
        pending_bytes: candidate.pending_bytes,
        snapshot_bytes: candidate.snapshot_bytes,
        last_update_at: candidate.last_update_epoch.map(from_epoch),
        dirty_since: candidate.dirty_epoch.map(from_epoch),
        head_kind: candidate.snapshot_kind.as_deref().and_then(snapshot_kind),
    };
    // An incomplete pin set is due even when the size and checkpoint rules say wait (plan item 25a).
    let decided = decide(&stats, SystemTime::now(), policy);
    let kind = if decided.is_some() || !candidate.repin {
        decided
    } else {
        Some(CompactKind::Working)
    };
    let Some(kind) = kind else {
        return;
    };
    if let Err(err) = store.compact(candidate.asset_id, kind).await {
        let failures = candidate.failures.saturating_add(1);
        tracing::error!(
            asset_id = %candidate.asset_id,
            failures,
            error = %err,
            "compaction failed; the head backs off"
        );
        let backoff = backoff_after(failures, policy);
        if let Err(db_err) = record_backoff(&store.pool, candidate, backoff).await {
            tracing::error!(asset_id = %candidate.asset_id, error = %db_err, "recording the backoff failed");
        }
    }
}

/// Writes the backoff of a failed head: one more failure and the next attempt after `backoff`.
async fn record_backoff(
    pool: &PgPool,
    candidate: &Candidate,
    backoff: Duration,
) -> Result<(), sqlx::Error> {
    sqlx::query(RECORD_BACKOFF_SQL)
        .bind(candidate.org_id)
        .bind(candidate.asset_id)
        .bind(backoff.as_secs_f64())
        .execute(pool)
        .await
        .map(|_| ())
}

/// The backoff after `failures` failed compactions in a row (plan item 26): `backoff_initial` for the
/// first, doubled for each further failure, and never more than `backoff_max`.
pub(crate) fn backoff_after(failures: i64, policy: &CompactionPolicy) -> Duration {
    let doublings = u32::try_from(failures.saturating_sub(1).clamp(0, 31)).unwrap_or(31);
    policy
        .backoff_initial
        .saturating_mul(2_u32.saturating_pow(doublings))
        .min(policy.backoff_max)
}

/// Waits one poll interval. `true` when the worker stops: shutdown was signalled, or the sender is
/// gone, which would otherwise leave the worker polling for nothing.
async fn wait_for_next_poll(shutdown: &mut watch::Receiver<bool>, interval: Duration) -> bool {
    tokio::select! {
        changed = shutdown.changed() => changed.is_err() || *shutdown.borrow(),
        () = tokio::time::sleep(interval) => *shutdown.borrow(),
    }
}

/// A `timestamptz` read as seconds since the Unix epoch, back to a `SystemTime`.
fn from_epoch(seconds: f64) -> SystemTime {
    let offset = Duration::try_from_secs_f64(seconds.max(0.0)).unwrap_or(Duration::ZERO);
    SystemTime::UNIX_EPOCH
        .checked_add(offset)
        .unwrap_or(SystemTime::UNIX_EPOCH)
}

pub(crate) fn snapshot_kind(name: &str) -> Option<SnapshotKind> {
    match name {
        "working" => Some(SnapshotKind::Working),
        "checkpoint" => Some(SnapshotKind::Checkpoint),
        "named" => Some(SnapshotKind::Named),
        _ => None,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn the_backoff_starts_at_30_seconds_doubles_and_caps_at_900() {
        let policy = CompactionPolicy::default();
        let secs = |failures| backoff_after(failures, &policy).as_secs();
        assert_eq!(secs(1), 30);
        assert_eq!(secs(2), 60);
        assert_eq!(secs(3), 120);
        assert_eq!(secs(5), 480);
        assert_eq!(secs(6), 900, "960 is capped at 900");
        assert_eq!(secs(10_000), 900, "a long run of failures stays capped");
        assert_eq!(secs(i64::MAX), 900, "no overflow at any count");
    }

    #[test]
    fn snapshot_kinds_map_from_their_column_values() {
        assert_eq!(snapshot_kind("working"), Some(SnapshotKind::Working));
        assert_eq!(snapshot_kind("checkpoint"), Some(SnapshotKind::Checkpoint));
        assert_eq!(snapshot_kind("named"), Some(SnapshotKind::Named));
        assert_eq!(snapshot_kind("other"), None);
    }

    #[test]
    fn epoch_seconds_convert_and_negative_values_clamp_to_the_epoch() {
        assert_eq!(
            from_epoch(1_500.25),
            SystemTime::UNIX_EPOCH + Duration::from_millis(1_500_250)
        );
        assert_eq!(from_epoch(-5.0), SystemTime::UNIX_EPOCH);
    }
}
