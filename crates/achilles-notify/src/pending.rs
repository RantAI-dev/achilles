//! What holds the notification consumer back, and the open transactions its cursor passed
//! (W2-26, docs/notifications.md "Long transactions").
//!
//! The cursor no longer waits for `pg_snapshot_xmin`, the oldest open transaction in the cluster.
//! It reads every committed row below the writer gate, and stores each open xid it passes in
//! `outbox_consumer_pending_xids`. When that transaction ends, the consumer reads its rows by `tx_id`.

use sqlx::PgConnection;
use uuid::Uuid;

/// The lowest xid of an open transaction that has written an outbox row in this database, as text,
/// or `None` when no such transaction is open. Rows of later xids wait for it, so a transaction's
/// rows are not read after rows of a later transaction that committed while it was writing.
///
/// A writer holds the shared advisory lock `(1313821766, 0)` from the `outbox_events` insert trigger
/// (migrations/20261214090000_notify_pending_xids.sql) until it ends. Its xid comes from its own
/// granted `transactionid` lock, matched to the snapshot's in-progress list on the low 32 bits
/// (`pg_locks` shows 32-bit xids). A writer may also hold subtransaction xids or wait on another
/// transaction's xid; only the granted ones in the in-progress list count, and of those the lowest,
/// which is its top-level xid. A writer with no xid in the list got it after the snapshot, so it is
/// bounded by `pg_snapshot_xmax`. Prepared transactions have no pid and still count; this backend
/// never does.
pub(crate) async fn writer_gate(conn: &mut PgConnection) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar(
        "WITH snap AS MATERIALIZED ( \
             SELECT s, pg_snapshot_xmax(s) AS xmax FROM pg_current_snapshot() AS s), \
         writers AS ( \
             SELECT DISTINCT a.virtualtransaction FROM pg_locks a \
             WHERE a.locktype = 'advisory' \
               AND a.database = (SELECT oid FROM pg_database WHERE datname = current_database()) \
               AND a.classid = 1313821766::oid AND a.objid = 0::oid AND a.objsubid = 2 \
               AND a.granted AND a.pid IS DISTINCT FROM pg_backend_pid()), \
         bounds AS ( \
             SELECT COALESCE(min(m.x), snap.xmax) AS bound \
             FROM writers w \
             CROSS JOIN snap \
             LEFT JOIN pg_locks t \
               ON t.virtualtransaction = w.virtualtransaction \
              AND t.locktype = 'transactionid' AND t.mode = 'ExclusiveLock' AND t.granted \
             LEFT JOIN LATERAL ( \
                 SELECT x FROM pg_snapshot_xip(snap.s) AS x \
                 WHERE (x::text::numeric % 4294967296) = t.transactionid::text::numeric) AS m \
               ON true \
             GROUP BY w.virtualtransaction, snap.xmax) \
         SELECT min(bound)::text FROM bounds",
    )
    .fetch_one(&mut *conn)
    .await
}

/// A passed transaction that has ended (committed or rolled back), oldest first.
pub(crate) struct FinishedXid {
    pub tx_id: String,
    pub last_id: Option<Uuid>,
}

pub(crate) async fn finished_xids(
    conn: &mut PgConnection,
    consumer_id: Uuid,
) -> Result<Vec<FinishedXid>, sqlx::Error> {
    let rows: Vec<(String, Option<Uuid>)> = sqlx::query_as(
        "SELECT tx_id::text, last_id FROM outbox_consumer_pending_xids \
         WHERE consumer_id = $1 AND pg_visible_in_snapshot(tx_id, pg_current_snapshot()) \
         ORDER BY tx_id",
    )
    .bind(consumer_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(tx_id, last_id)| FinishedXid { tx_id, last_id })
        .collect())
}

/// Forgets a passed transaction once all its rows are read.
pub(crate) async fn forget(
    conn: &mut PgConnection,
    consumer_id: Uuid,
    tx_id: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "DELETE FROM outbox_consumer_pending_xids \
         WHERE consumer_id = $1 AND tx_id = $2::text::xid8",
    )
    .bind(consumer_id)
    .bind(tx_id)
    .execute(&mut *conn)
    .await
    .map(|_| ())
}

/// Records how far a passed transaction with more rows than one batch has been read.
pub(crate) async fn record_progress(
    conn: &mut PgConnection,
    consumer_id: Uuid,
    tx_id: &str,
    last_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE outbox_consumer_pending_xids SET last_id = $3, updated_at = now() \
         WHERE consumer_id = $1 AND tx_id = $2::text::xid8",
    )
    .bind(consumer_id)
    .bind(tx_id)
    .bind(last_id)
    .execute(&mut *conn)
    .await
    .map(|_| ())
}

/// Whether a passed transaction has ended and still waits to be read: a batch that filled up
/// before reaching it, or one that ended after this poll's drain.
pub(crate) async fn any_finished(
    conn: &mut PgConnection,
    consumer_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM outbox_consumer_pending_xids \
             WHERE consumer_id = $1 AND pg_visible_in_snapshot(tx_id, pg_current_snapshot()))",
    )
    .bind(consumer_id)
    .fetch_one(&mut *conn)
    .await
}
