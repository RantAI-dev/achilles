//! The dispatcher claim must read pending rows through `idx_outbox_events_pending_id`, never
//! published history, even while the table statistics are stale: published rows are never
//! pruned, so a plan that scans or sorts them grows with history.

use achilles_db::outbox::CLAIM_SQL;
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgPool, Row};
use uuid::Uuid;

use crate::pg::TestDb;

const PENDING_ROWS: i64 = 500;
const CLAIM_LIMIT: i64 = 100;

/// The pending rows are scattered one in every `ONE_IN` rows, as in a long-lived table.
fn one_in(published_rows: i64) -> i64 {
    (published_rows + PENDING_ROWS) / PENDING_ROWS
}

/// Fills the table with pending rows scattered through a mass of published rows, with autovacuum
/// off so the statistics stay stale, exactly as a long-lived table bulk-written between analyzes.
async fn fill(pool: &PgPool, published_rows: i64) {
    sqlx::query("ALTER TABLE outbox_events SET (autovacuum_enabled = off)")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(AssertSqlSafe(format!(
        "INSERT INTO outbox_events (id, event_type, aggregate_type, aggregate_id, payload, status, published_at) \
         SELECT lpad(to_hex(g), 32, '0')::uuid, 'test.changed', 'test', \
                '0193e7a0-0000-7000-8000-0000000000aa', '{{}}', \
                CASE WHEN g % {} = 0 THEN 'pending' ELSE 'published' END, \
                CASE WHEN g % {} = 0 THEN NULL ELSE now() END \
         FROM generate_series(0, {}) g",
        one_in(published_rows),
        one_in(published_rows),
        published_rows + PENDING_ROWS - 1
    )))
    .execute(pool)
    .await
    .unwrap();
}

/// The ids the claim must return: the smallest pending ids in ascending order, up to the limit.
/// Ids are the zero-padded hex of `g`, which is `g` as a `u128`.
fn expected_pending_ids(published_rows: i64) -> Vec<Uuid> {
    let step = one_in(published_rows);
    (0..published_rows + PENDING_ROWS)
        .filter(|g| g % step == 0)
        .take(CLAIM_LIMIT.try_into().unwrap())
        .map(|g| Uuid::from_u128(g as u128))
        .collect()
}

fn collect_nodes<'a>(
    node: &'a Value,
    nodes: &mut Vec<(&'a str, Option<&'a str>, Option<&'a str>)>,
) {
    nodes.push((
        node["Node Type"].as_str().unwrap_or_default(),
        node["Index Name"].as_str(),
        node["Relation Name"].as_str(),
    ));
    if let Some(children) = node["Plans"].as_array() {
        for child in children {
            collect_nodes(child, nodes);
        }
    }
}

async fn plan_nodes(pool: &PgPool) -> Vec<(String, Option<String>, Option<String>)> {
    let excluded: Vec<Uuid> = Vec::new();
    let plan: Value =
        sqlx::query_scalar(AssertSqlSafe(format!("EXPLAIN (FORMAT JSON) {CLAIM_SQL}")))
            .bind(CLAIM_LIMIT)
            .bind(excluded)
            .fetch_one(pool)
            .await
            .unwrap();
    let mut collected = Vec::new();
    collect_nodes(&plan[0]["Plan"], &mut collected);
    collected
        .into_iter()
        .map(|(kind, index, relation)| {
            (
                kind.to_owned(),
                index.map(ToOwned::to_owned),
                relation.map(ToOwned::to_owned),
            )
        })
        .collect()
}

fn summary(nodes: &[(String, Option<String>, Option<String>)]) -> String {
    nodes
        .iter()
        .map(|(kind, index, _)| match index {
            Some(index) => format!("{kind}({index})"),
            None => kind.clone(),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Asserts the ordered walk: an index scan on `idx_outbox_events_pending_id`, and no sort, no
/// sequential scan and no primary-key scan. Node types and index names only, never costs.
async fn assert_ordered_claim_plan(pool: &PgPool) {
    let nodes = plan_nodes(pool).await;
    assert!(
        nodes.iter().any(|(kind, index, _)| {
            kind == "Index Scan" && index.as_deref() == Some("idx_outbox_events_pending_id")
        }),
        "claim does not walk idx_outbox_events_pending_id: {}",
        summary(&nodes)
    );
    for (kind, index, _) in &nodes {
        assert_ne!(kind, "Sort", "claim sorts: {}", summary(&nodes));
        assert_ne!(kind, "Seq Scan", "claim seq-scans: {}", summary(&nodes));
        assert_ne!(
            index.as_deref(),
            Some("outbox_events_pkey"),
            "claim scans the primary key: {}",
            summary(&nodes)
        );
    }
}

async fn assert_stale_statistics(pool: &PgPool) {
    let reltuples: f64 = sqlx::query_scalar(
        "SELECT reltuples::float8 FROM pg_class WHERE oid = 'outbox_events'::regclass",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    let never_analyzed: bool = sqlx::query_scalar(
        "SELECT last_analyze IS NULL AND last_autoanalyze IS NULL \
         FROM pg_stat_user_tables WHERE relname = 'outbox_events'",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(
        reltuples == -1.0 || reltuples == 0.0,
        "statistics are not stale: reltuples={reltuples}"
    );
    assert!(never_analyzed, "the table was analyzed or autoanalyzed");
}

/// Runs the real claim inside a transaction that is rolled back and asserts it returns the
/// smallest pending ids in ascending order.
async fn assert_claim_returns_smallest_pending(pool: &PgPool, published_rows: i64) {
    let mut tx = pool.begin().await.unwrap();
    let rows = sqlx::query(CLAIM_SQL)
        .bind(CLAIM_LIMIT)
        .bind(Vec::<Uuid>::new())
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    let ids: Vec<Uuid> = rows.iter().map(|row| row.try_get("id").unwrap()).collect();
    tx.rollback().await.unwrap();
    assert_eq!(ids, expected_pending_ids(published_rows));
}

// 200,000 published rows: with stale statistics the planner estimates 164 due rows here, over
// the claim limit, and walks the pending index in id order instead of sorting.
#[tokio::test]
async fn claim_uses_the_pending_id_index_with_stale_statistics() {
    let db = TestDb::new().await;
    fill(&db.pool, 200_000).await;
    assert_stale_statistics(&db.pool).await;

    assert_ordered_claim_plan(&db.pool).await;
    assert_claim_returns_smallest_pending(&db.pool, 200_000).await;
    db.finish().await;
}

// Sort is allowed here only: at 20,000 rows stale statistics estimate about 17 due rows, so the
// planner bitmap-scans the pending index and sorts those few due rows rather than walking it.
#[tokio::test]
async fn claim_with_stale_statistics_at_20000_rows_uses_only_the_pending_id_index() {
    let db = TestDb::new().await;
    fill(&db.pool, 20_000).await;
    assert_stale_statistics(&db.pool).await;

    let nodes = plan_nodes(&db.pool).await;
    assert!(
        nodes.iter().any(|(kind, index, _)| {
            (kind == "Index Scan" || kind == "Bitmap Index Scan")
                && index.as_deref() == Some("idx_outbox_events_pending_id")
        }),
        "claim does not use idx_outbox_events_pending_id: {}",
        summary(&nodes)
    );
    for (kind, index, relation) in &nodes {
        assert_ne!(kind, "Seq Scan", "claim seq-scans: {}", summary(&nodes));
        assert_ne!(
            index.as_deref(),
            Some("outbox_events_pkey"),
            "claim scans the primary key: {}",
            summary(&nodes)
        );
        // Every index scan on outbox_events must be on the pending index; a bitmap heap scan
        // carries no index name and is covered by its bitmap index scan child.
        if relation.as_deref() == Some("outbox_events")
            && let Some(index) = index
        {
            assert_eq!(
                index,
                "idx_outbox_events_pending_id",
                "claim scans outbox_events through {index}: {}",
                summary(&nodes)
            );
        }
    }
    assert_claim_returns_smallest_pending(&db.pool, 20_000).await;
    db.finish().await;
}

#[tokio::test]
async fn claim_uses_the_pending_id_index_with_fresh_statistics() {
    let db = TestDb::new().await;
    fill(&db.pool, 20_000).await;
    sqlx::query("ANALYZE outbox_events")
        .execute(&db.pool)
        .await
        .unwrap();

    assert_ordered_claim_plan(&db.pool).await;
    assert_claim_returns_smallest_pending(&db.pool, 20_000).await;
    db.finish().await;
}
