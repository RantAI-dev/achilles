//! The dispatcher claim must read only pending rows in id order through
//! `idx_outbox_events_pending_id`, with no sort, even while the table statistics are stale:
//! published rows are never pruned, so a plan that scans or sorts them grows with history.

use achilles_db::outbox::CLAIM_SQL;
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

use crate::pg::TestDb;

// 200,000 published rows, not 20,000: with 20,000 the stale planner estimates 17 matching rows
// (below the claim limit) and chooses a bitmap scan plus a sort, whose cost it cannot tell from
// the ordered index scan. At this history it estimates 164 matching rows and walks the index.
const PUBLISHED_ROWS: i64 = 200_000;
const PENDING_ROWS: i64 = 500;
/// One pending row in every 401 rows: 500 pending among the 200,500 rows.
const ONE_IN: i64 = (PUBLISHED_ROWS + PENDING_ROWS) / PENDING_ROWS;

/// Fills the table with pending rows scattered through a mass of published rows, with autovacuum
/// off so the statistics stay stale, exactly as a long-lived table bulk-written between analyzes.
async fn fill(pool: &PgPool) {
    sqlx::query("ALTER TABLE outbox_events SET (autovacuum_enabled = off)")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(AssertSqlSafe(format!(
        "INSERT INTO outbox_events (id, event_type, aggregate_type, aggregate_id, payload, status, published_at) \
         SELECT lpad(to_hex(g), 32, '0')::uuid, 'test.changed', 'test', \
                '0193e7a0-0000-7000-8000-0000000000aa', '{{}}', \
                CASE WHEN g % {ONE_IN} = 0 THEN 'pending' ELSE 'published' END, \
                CASE WHEN g % {ONE_IN} = 0 THEN NULL ELSE now() END \
         FROM generate_series(0, {}) g",
        PUBLISHED_ROWS + PENDING_ROWS - 1
    )))
    .execute(pool)
    .await
    .unwrap();
}

fn collect_nodes<'a>(node: &'a Value, nodes: &mut Vec<(&'a str, Option<&'a str>)>) {
    nodes.push((
        node["Node Type"].as_str().unwrap_or_default(),
        node["Index Name"].as_str(),
    ));
    if let Some(children) = node["Plans"].as_array() {
        for child in children {
            collect_nodes(child, nodes);
        }
    }
}

/// EXPLAINs the real claim statement and asserts it walks `idx_outbox_events_pending_id` in id
/// order: an index scan on that index, and no sort, no sequential scan and no primary-key scan.
/// Node types and index names only, never costs.
async fn assert_claim_plan(pool: &PgPool) {
    let excluded: Vec<Uuid> = Vec::new();
    let plan: Value =
        sqlx::query_scalar(AssertSqlSafe(format!("EXPLAIN (FORMAT JSON) {CLAIM_SQL}")))
            .bind(100i64)
            .bind(excluded)
            .fetch_one(pool)
            .await
            .unwrap();
    let mut nodes = Vec::new();
    collect_nodes(&plan[0]["Plan"], &mut nodes);
    let summary: Vec<String> = nodes
        .iter()
        .map(|(kind, index)| match index {
            Some(index) => format!("{kind}({index})"),
            None => (*kind).to_owned(),
        })
        .collect();
    assert!(
        nodes
            .iter()
            .any(|(kind, index)| *kind == "Index Scan"
                && *index == Some("idx_outbox_events_pending_id")),
        "claim does not use idx_outbox_events_pending_id: {}",
        summary.join(", ")
    );
    for (kind, index) in &nodes {
        assert_ne!(*kind, "Sort", "claim sorts: {}", summary.join(", "));
        assert_ne!(*kind, "Seq Scan", "claim seq-scans: {}", summary.join(", "));
        assert_ne!(
            *index,
            Some("outbox_events_pkey"),
            "claim scans the primary key: {}",
            summary.join(", ")
        );
    }
}

#[tokio::test]
async fn claim_uses_the_pending_id_index_with_stale_statistics() {
    let db = TestDb::new().await;
    fill(&db.pool).await;

    let reltuples: f64 = sqlx::query_scalar(
        "SELECT reltuples::float8 FROM pg_class WHERE oid = 'outbox_events'::regclass",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    let never_analyzed: bool = sqlx::query_scalar(
        "SELECT last_analyze IS NULL AND last_autoanalyze IS NULL \
         FROM pg_stat_user_tables WHERE relname = 'outbox_events'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(
        reltuples == -1.0 || reltuples == 0.0,
        "statistics are not stale: reltuples={reltuples}"
    );
    assert!(never_analyzed, "the table was analyzed or autoanalyzed");

    assert_claim_plan(&db.pool).await;
    db.finish().await;
}

#[tokio::test]
async fn claim_uses_the_pending_id_index_with_fresh_statistics() {
    let db = TestDb::new().await;
    fill(&db.pool).await;
    sqlx::query("ANALYZE outbox_events")
        .execute(&db.pool)
        .await
        .unwrap();

    assert_claim_plan(&db.pool).await;
    db.finish().await;
}
