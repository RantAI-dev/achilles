//! Three rules of the duplicate hook, with their rows written by SQL: only the current
//! generation's updates are copied, a lock timeout on the source head is retryable, and an
//! append to the source is not blocked by an open duplicate.

use std::time::Duration;

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{
    AssetDuplicate, AssetDuplicateHook, HookActor, StorageHookError,
};
use achilles_crdt::CrdtDuplicateHook;
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use tokio::time::timeout;
use uuid::Uuid;

use crate::support::{self, TestDb};

/// A document asset in a fresh organization, with its database.
async fn doc_asset() -> (TestDb, Uuid, Uuid) {
    let db = TestDb::new().await;
    let org = support::org(&db.pool).await;
    let owner = support::member(&db.pool, org).await;
    let asset = support::asset(&db.pool, org, owner, "doc").await;
    (db, org, asset)
}

/// Inserts the head row of `asset` with SQL.
async fn insert_head(
    pool: &PgPool,
    org: Uuid,
    asset: Uuid,
    generation: i64,
    last_seq: i64,
    compacted_seq: i64,
    pending_count: i64,
    pending_bytes: i64,
) {
    sqlx::query(
        "INSERT INTO crdt_heads (id, org_id, asset_id, generation, last_seq, compacted_seq, \\
         current_snapshot_id, pending_count, pending_bytes, pending_since, dirty_since, \\
         last_update_at, last_checkpoint_at, pins_incomplete, compaction_failures, \\
         next_compaction_at, last_compacted_at) \\
         VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8, now(), now(), now(), NULL, false, 0, NULL, NULL)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(asset)
    .bind(generation)
    .bind(last_seq)
    .bind(compacted_seq)
    .bind(pending_count as i32)
    .bind(pending_bytes)
    .execute(pool)
    .await
    .unwrap();
}

/// Inserts one update row with SQL.
async fn insert_update(
    pool: &PgPool,
    org: Uuid,
    asset: Uuid,
    generation: i64,
    seq: i64,
    payload: &[u8],
) {
    sqlx::query(
        "INSERT INTO crdt_updates (id, org_id, asset_id, generation, seq, payload) \\
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(asset)
    .bind(generation)
    .bind(seq)
    .bind(payload)
    .execute(pool)
    .await
    .unwrap();
}

/// The seqs of `asset` in `generation`, oldest first.
async fn update_seqs(pool: &PgPool, asset: Uuid, generation: i64) -> Vec<i64> {
    sqlx::query_scalar(
        "SELECT seq FROM crdt_updates WHERE asset_id = $1 AND generation = $2 ORDER BY seq",
    )
    .bind(asset)
    .bind(generation)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// The payloads of `asset` in `generation`, oldest first.
async fn payloads_in(pool: &PgPool, asset: Uuid, generation: i64) -> Vec<Vec<u8>> {
    sqlx::query_scalar(
        "SELECT payload FROM crdt_updates WHERE asset_id = $1 AND generation = $2 ORDER BY seq",
    )
    .bind(asset)
    .bind(generation)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Opens the caller's transaction up to the hook, as the service does: the organization lock, the
/// source row lock (which reads its kind and owner), and the new row. The caller runs the hook on it.
async fn open_duplicate(
    pool: &PgPool,
    org: Uuid,
    source: Uuid,
) -> (Transaction<'static, Postgres>, Uuid, AssetKind) {
    let mut tx = achilles_db::begin_request(pool).await.unwrap();
    sqlx::query("SELECT id FROM organizations WHERE id = $1 FOR KEY SHARE")
        .bind(org)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let (kind, owner): (String, Uuid) = sqlx::query_as(
        "SELECT kind, owner_id FROM workspace_assets WHERE org_id = $1 AND id = $2 FOR SHARE",
    )
    .bind(org)
    .bind(source)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    let kind = AssetKind::parse(&kind).unwrap();
    let copy = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, $3, 'Acceptance copy', $4)",
    )
    .bind(copy)
    .bind(org)
    .bind(kind.as_str())
    .bind(owner)
    .execute(&mut *tx)
    .await
    .unwrap();
    (tx, copy, kind)
}

/// The argument the service passes to the hook.
fn dup_of(org: Uuid, source: Uuid, copy: Uuid, kind: AssetKind) -> AssetDuplicate {
    AssetDuplicate {
        org_id: org,
        source_asset_id: source,
        new_asset_id: copy,
        kind,
        actor: HookActor::system(),
    }
}

/// Runs the hook for `source` the way the service does and returns the new asset's id.
async fn duplicate(
    pool: &PgPool,
    hook: &dyn AssetDuplicateHook<PgConnection>,
    org: Uuid,
    source: Uuid,
) -> Result<Uuid, StorageHookError> {
    let (mut tx, copy, kind) = open_duplicate(pool, org, source).await;
    match hook
        .duplicate(&mut *tx, &dup_of(org, source, copy, kind))
        .await
    {
        Ok(()) => {
            tx.commit().await.unwrap();
            Ok(copy)
        }
        Err(err) => {
            tx.rollback().await.unwrap();
            Err(err)
        }
    }
}

#[tokio::test]
async fn updates_of_an_older_generation_are_not_copied() {
    let (db, org, source) = doc_asset().await;
    // Generation 3 with two pending updates, seeded behind the API.
    let pending: [&[u8]; 2] = [b"first", b"later"];
    let pending_bytes: i64 = pending.iter().map(|p| p.len() as i64).sum();
    insert_head(&db.pool, org, source, 3, 2, 0, 2, pending_bytes).await;
    insert_update(&db.pool, org, source, 3, 1, pending[0]).await;
    insert_update(&db.pool, org, source, 3, 2, pending[1]).await;
    // One stale row, written behind the API: generation 1, seq 2 lies inside the copied range
    // (compacted_seq 0, last_seq 2] of generation 3.
    insert_update(&db.pool, org, source, 1, 2, b"stale-old").await;

    let copy = duplicate(&db.pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let (last_seq, pending_count): (i64, i32) =
        sqlx::query_as("SELECT last_seq, pending_count FROM crdt_heads WHERE asset_id = $1")
            .bind(copy)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(last_seq, 2);
    assert_eq!(pending_count, 2);
    assert_eq!(update_seqs(&db.pool, copy, 1).await, vec![1, 2]);
    assert_eq!(
        payloads_in(&db.pool, copy, 1).await,
        pending.to_vec(),
        "only the current generation's payloads were copied"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_lock_timeout_while_the_source_head_is_held_is_retryable() {
    let (db, org, source) = doc_asset().await;
    insert_head(&db.pool, org, source, 1, 1, 0, 1, 4).await;
    insert_update(&db.pool, org, source, 1, 1, b"one!").await;

    // A second transaction holds the source head row lock the duplicate reads under FOR KEY SHARE.
    let mut holder = db.pool.begin().await.unwrap();
    sqlx::query("SELECT generation FROM crdt_heads WHERE org_id = $1 AND asset_id = $2 FOR UPDATE")
        .bind(org)
        .bind(source)
        .fetch_one(&mut *holder)
        .await
        .unwrap();

    let (mut tx, copy, kind) = open_duplicate(&db.pool, org, source).await;
    sqlx::query("SET LOCAL lock_timeout = '200ms'")
        .execute(&mut *tx)
        .await
        .unwrap();
    let err = CrdtDuplicateHook::default()
        .duplicate(&mut *tx, &dup_of(org, source, copy, kind))
        .await
        .expect_err("the held head refuses the duplicate");
    assert!(err.is_retryable, "{err}");
    assert_eq!(err.hook, "crdt");
    tx.rollback().await.unwrap();
    holder.rollback().await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn an_append_to_the_source_is_not_blocked_by_an_open_duplicate() {
    let (db, org, source) = doc_asset().await;
    insert_head(&db.pool, org, source, 1, 1, 0, 1, 4).await;
    insert_update(&db.pool, org, source, 1, 1, b"one!").await;

    let (mut tx, copy, kind) = open_duplicate(&db.pool, org, source).await;
    CrdtDuplicateHook::default()
        .duplicate(&mut *tx, &dup_of(org, source, copy, kind))
        .await
        .unwrap();

    // The caller's transaction is still open here. The append is an SQL insert into
    // `crdt_updates` plus the head UPDATE, which locks the head row the way an UPDATE locks it,
    // so it does not wait for the duplicate's KEY SHARE on the head.
    let late: &[u8] = b"late-yes";
    let append = async {
        let mut tx = db.pool.begin().await.unwrap();
        let last_seq: i64 = sqlx::query_scalar(
            "UPDATE crdt_heads SET last_seq = last_seq + 1, pending_count = pending_count + 1, \\
             pending_bytes = pending_bytes + $3::bigint, pending_since = COALESCE(pending_since, now()), \\
             dirty_since = COALESCE(dirty_since, now()), last_update_at = now(), updated_at = now() \\
             WHERE org_id = $1 AND asset_id = $2 AND generation = 1 RETURNING last_seq",
        )
        .bind(org)
        .bind(source)
        .bind(late.len() as i64)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO crdt_updates (id, org_id, asset_id, generation, seq, payload) \\
             VALUES ($1, $2, $3, 1, $4, $5)",
        )
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(source)
        .bind(last_seq)
        .bind(late)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        last_seq
    };
    let first_seq = timeout(Duration::from_secs(2), append)
        .await
        .expect("the append finished within 2 s while the duplicate was open");
    assert_eq!(first_seq, 2);
    tx.commit().await.unwrap();

    assert_eq!(
        update_seqs(&db.pool, copy, 1).await,
        vec![1],
        "the late update is not in the copy"
    );
    assert_eq!(
        update_seqs(&db.pool, source, 1).await,
        vec![1, 2],
        "the late update is in the source"
    );
    db.finish().await;
}
