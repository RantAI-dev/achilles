//! The consumer's cursor scans must stay flat as published history grows: the batch fetch, the
//! held-rows probe and the lag check each seek past the cursor in `(tx_id, id)` order, so their
//! buffer counts at 100,000 history rows may be at most twice those at 1,000, plus 10. Published
//! rows are never pruned (search and the failure table read them), so the scans must not grow.

use achilles_notify::{CHECK_LAG_SQL, ROWS_HELD_SQL, fetch_outbox_batch_sql};
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

use crate::pg::TestDb;

const SMALL: i64 = 1_000;
const LARGE: i64 = 100_000;
const UNREAD: i64 = 100;

#[derive(Clone, Copy)]
enum Kind {
    FetchBatch,
    RowsHeld,
    CheckLag,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::FetchBatch => "fetch_outbox_batch",
            Kind::RowsHeld => "rows_held",
            Kind::CheckLag => "check_lag",
        }
    }

    fn sql(self) -> String {
        match self {
            Kind::FetchBatch => fetch_outbox_batch_sql(),
            Kind::RowsHeld => ROWS_HELD_SQL.to_owned(),
            Kind::CheckLag => CHECK_LAG_SQL.to_owned(),
        }
    }
}

#[derive(Clone, Copy)]
struct Measured {
    buffers: i64,
    exec_ms: f64,
}

fn measured(plan: &Value) -> Measured {
    // The root node's buffer counts include every child node's.
    let root = &plan[0]["Plan"];
    Measured {
        buffers: root["Shared Hit Blocks"].as_i64().unwrap_or(0)
            + root["Shared Read Blocks"].as_i64().unwrap_or(0),
        exec_ms: plan[0]["Execution Time"].as_f64().unwrap_or(0.0),
    }
}

async fn measure(
    pool: &PgPool,
    kind: Kind,
    cursor_tx: &str,
    cursor_id: Uuid,
    consumer_id: Uuid,
) -> Measured {
    let explain = AssertSqlSafe(format!(
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {}",
        kind.sql()
    ));
    let plan: Value = match kind {
        // No gate: the fake history transaction ids are not real snapshot xids, so the batch is
        // measured past the cursor only, as it runs below its gate.
        Kind::FetchBatch => sqlx::query_scalar(explain)
            .bind(cursor_tx)
            .bind(cursor_id)
            .bind(None::<&str>)
            .bind(500i64)
            .bind(consumer_id)
            .fetch_one(pool)
            .await
            .unwrap(),
        Kind::RowsHeld => sqlx::query_scalar(explain)
            .bind(cursor_tx)
            .bind(cursor_id)
            .fetch_one(pool)
            .await
            .unwrap(),
        Kind::CheckLag => sqlx::query_scalar(explain)
            .bind(cursor_tx)
            .bind(cursor_id)
            .bind(consumer_id)
            .fetch_one(pool)
            .await
            .unwrap(),
    };
    let result = measured(&plan);
    eprintln!(
        "consumer_scan query={} buffers={} exec_ms={:.3}",
        kind.name(),
        result.buffers,
        result.exec_ms
    );
    result
}

/// Inserts rows `lo..=hi` as published history: 100 consecutive rows share one `tx_id`, starting
/// at 3 and rising, never derived from the current xid (which a fresh server may not have passed
/// yet), with `created_at` rising in id order as a real writer's rows do.
async fn insert_range(pool: &PgPool, lo: i64, hi: i64) {
    sqlx::query(AssertSqlSafe(format!(
        "INSERT INTO outbox_events (id, tx_id, event_type, aggregate_type, aggregate_id, payload, status, published_at, created_at) \
         SELECT lpad(to_hex(g), 32, '0')::uuid, ((3 + g / 100)::text)::xid8, 'test.changed', 'test', \
                '0193e7a0-0000-7000-8000-0000000000aa', '{{}}', 'published', \
                '2026-01-01T00:00:00Z'::timestamptz + g * interval '1 second', \
                '2026-01-01T00:00:00Z'::timestamptz + g * interval '1 second' \
         FROM generate_series({lo}, {hi}) g"
    )))
    .execute(pool)
    .await
    .unwrap();
}

/// Measures every query past a cursor at the end of `n` published rows, first with nothing unread
/// past it and then with [`UNREAD`] unread rows.
async fn scenario(n: i64) -> Vec<(&'static str, i64, Measured)> {
    let db = TestDb::new().await;
    sqlx::query("ALTER TABLE outbox_events SET (autovacuum_enabled = off)")
        .execute(&db.pool)
        .await
        .unwrap();
    let consumer_id: Uuid =
        sqlx::query_scalar("SELECT id FROM outbox_consumers WHERE name = 'notify'")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    insert_range(&db.pool, 0, n - 1).await;
    let cursor_tx = (3 + (n - 1) / 100).to_string();
    let cursor_id = Uuid::from_u128((n - 1) as u128);
    sqlx::query(
        "UPDATE outbox_consumers SET last_tx_id = $1::text::xid8, last_id = $2 WHERE name = 'notify'",
    )
    .bind(&cursor_tx)
    .bind(cursor_id)
    .execute(&db.pool)
    .await
    .unwrap();

    let mut results = Vec::new();
    for unread in [0, UNREAD] {
        if unread > 0 {
            insert_range(&db.pool, n, n + unread - 1).await;
        }
        for kind in [Kind::FetchBatch, Kind::RowsHeld, Kind::CheckLag] {
            eprintln!("consumer_scan n={n} unread={unread} query={}", kind.name());
            let m = measure(&db.pool, kind, &cursor_tx, cursor_id, consumer_id).await;
            results.push((kind.name(), unread, m));
        }
    }
    db.finish().await;
    results
}

#[tokio::test]
async fn consumer_scans_stay_flat_as_published_history_grows() {
    let small = scenario(SMALL).await;
    let large = scenario(LARGE).await;
    assert_eq!(small.len(), large.len());
    for ((name, unread, at_small), (large_name, large_unread, at_large)) in
        small.iter().zip(large.iter())
    {
        assert_eq!((name, unread), (large_name, large_unread));
        assert!(
            at_large.buffers <= 2 * at_small.buffers + 10,
            "{name} with {unread} unread: buffers at {LARGE} ({}) exceed \
             twice the buffers at {SMALL} ({}) plus 10",
            at_large.buffers,
            at_small.buffers
        );
    }
}

/// `CHECK_LAG_SQL` returns exactly the old `min(created_at)` lag, even where `created_at`
/// order differs from `tx_id` order: `created_at` is transaction-start time, so the row with
/// the smallest `created_at` past the cursor can sit in a later transaction than the first
/// unread row in `(tx_id, id)` order. Both queries run in one transaction, so `now()` is the
/// same for each.
#[tokio::test]
async fn the_bounded_lag_branch_returns_the_same_oldest_unread_row_as_min() {
    let db = TestDb::new().await;
    let mut tx = db.pool.begin().await.unwrap();
    // The row in tx 8 is before the cursor (tx 9). Of the unread rows, tx 10 began later
    // (created_at 15 ms after tx 11's) but wrote first, so it holds the lower tx_id.
    sqlx::query(AssertSqlSafe(
        "INSERT INTO outbox_events (id, tx_id, event_type, aggregate_type, aggregate_id, payload, status, published_at, created_at) VALUES \
         ('00000000-0000-0000-0000-000000000001', '8'::xid8, 'test.changed', 'test', \
          '0193e7a0-0000-7000-8000-0000000000aa', '{}', 'published', \
          '2025-12-31T00:00:00Z', '2025-12-31T00:00:00Z'), \
         ('00000000-0000-0000-0000-000000000002', '10'::xid8, 'test.changed', 'test', \
          '0193e7a0-0000-7000-8000-0000000000aa', '{}', 'published', \
          '2026-01-01T00:00:00.015Z', '2026-01-01T00:00:00.015Z'), \
         ('00000000-0000-0000-0000-000000000003', '11'::xid8, 'test.changed', 'test', \
          '0193e7a0-0000-7000-8000-0000000000aa', '{}', 'published', \
          '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    ))
    .execute(&mut *tx)
    .await
    .unwrap();
    let consumer_id: Uuid =
        sqlx::query_scalar("SELECT id FROM outbox_consumers WHERE name = 'notify'")
            .fetch_one(&mut *tx)
            .await
            .unwrap();

    let expected: Option<i64> = sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM (now() - min(q.created_at))) * 1000)::bigint \
         FROM ( \
             SELECT min(oe.created_at) AS created_at FROM outbox_events oe \
             WHERE (oe.tx_id, oe.id) > ($1::text::xid8, $2::uuid) \
             UNION ALL \
             SELECT min(oe.created_at) FROM outbox_consumer_pending_xids p \
             JOIN outbox_events oe \
               ON oe.tx_id = p.tx_id AND (p.last_id IS NULL OR oe.id > p.last_id) \
             WHERE p.consumer_id = $3) AS q",
    )
    .bind("9")
    .bind(Uuid::nil())
    .bind(consumer_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    let actual: Option<i64> = sqlx::query_scalar(CHECK_LAG_SQL)
        .bind("9")
        .bind(Uuid::nil())
        .bind(consumer_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(actual, expected);
    tx.rollback().await.unwrap();
    db.finish().await;
}
