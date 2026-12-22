//! Reading versions (plan items 5 to 8): the list page and the one row a naming call answers with.
//! Metadata only, so no snapshot bytes are read.

use sqlx::PgConnection;
use uuid::Uuid;

use super::{Version, VersionAuthor, VersionCursor, VersionPage};
use crate::INITIAL_GENERATION;
use crate::compact::prepare::READ_ONLY_SQL;
use crate::error::CrdtError;
use crate::store::CrdtStore;
use crate::worker::snapshot_kind;

/// `created_at` comes twice: milliseconds for the answer, microseconds for the cursor. `is_current`
/// joins the head, so a row and the head it is judged by come from one statement.
macro_rules! version_select {
    ($filter:literal) => {
        concat!(
            "SELECT s.id, s.kind, s.name, s.named_by, u.display_name, \
             to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
                 AS created_at, \
             to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
                 AS sort_key, \
             COALESCE(h.current_snapshot_id = s.id AND h.last_seq = h.compacted_seq, false) \
                 AS is_current \
             FROM crdt_snapshots s \
             LEFT JOIN users u ON u.id = s.named_by \
             LEFT JOIN crdt_heads h ON h.org_id = s.org_id AND h.asset_id = s.asset_id \
             WHERE s.org_id = $1 AND s.asset_id = $2 ",
            $filter
        )
    };
}

/// The bounds stand in for "no cursor", so the index range stays one comparison.
const PAGE_SQL: &str = version_select!(
    "AND s.kind <> 'working' \
     AND (s.created_at, s.id) < (COALESCE($3::timestamptz, 'infinity'), \
         COALESCE($4::uuid, 'ffffffff-ffff-ffff-ffff-ffffffffffff')) \
     ORDER BY s.created_at DESC, s.id DESC LIMIT $5::bigint"
);

const ONE_SQL: &str = version_select!("AND s.id = $3");

const GENERATION_SQL: &str =
    "SELECT generation FROM crdt_heads WHERE org_id = $1 AND asset_id = $2";

#[derive(sqlx::FromRow)]
struct Row {
    id: Uuid,
    kind: String,
    name: Option<String>,
    named_by: Option<Uuid>,
    display_name: Option<String>,
    created_at: String,
    sort_key: String,
    is_current: bool,
}

impl Row {
    fn into_version(self) -> Result<Version, CrdtError> {
        let kind = snapshot_kind(&self.kind).ok_or(CrdtError::SnapshotCorrupt)?;
        let named_by = self
            .named_by
            .zip(self.display_name)
            .map(|(id, display_name)| VersionAuthor { id, display_name });
        Ok(Version {
            id: self.id,
            kind,
            name: self.name,
            named_by,
            created_at: self.created_at,
            is_current: self.is_current,
        })
    }
}

pub(super) async fn page(
    store: &CrdtStore,
    org_id: Uuid,
    asset_id: Uuid,
    after: Option<&VersionCursor>,
    limit: i64,
) -> Result<VersionPage, CrdtError> {
    let limit = usize::try_from(limit).unwrap_or(0);
    let mut tx = achilles_db::begin_request(&store.pool).await?;
    sqlx::query(READ_ONLY_SQL).execute(&mut *tx).await?;
    let generation: Option<i64> = sqlx::query_scalar(GENERATION_SQL)
        .bind(org_id)
        .bind(asset_id)
        .fetch_optional(&mut *tx)
        .await?;
    // One row more than asked for tells whether another page follows.
    let mut rows: Vec<Row> = sqlx::query_as(PAGE_SQL)
        .bind(org_id)
        .bind(asset_id)
        .bind(after.map(|cursor| cursor.created_at.as_str()))
        .bind(after.map(|cursor| cursor.id))
        .bind(i64::try_from(limit.saturating_add(1)).unwrap_or(i64::MAX))
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;

    let more = rows.len() > limit;
    rows.truncate(limit);
    let next = rows.last().filter(|_| more).map(|row| VersionCursor {
        created_at: row.sort_key.clone(),
        id: row.id,
    });
    Ok(VersionPage {
        versions: rows
            .into_iter()
            .map(Row::into_version)
            .collect::<Result<_, _>>()?,
        next,
        generation: generation.unwrap_or(INITIAL_GENERATION),
    })
}

/// The version `id`, which the caller has just written or locked.
pub(super) async fn one(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    id: Uuid,
) -> Result<Version, CrdtError> {
    let row: Row = sqlx::query_as(ONE_SQL)
        .bind(org_id)
        .bind(asset_id)
        .bind(id)
        .fetch_one(conn)
        .await?;
    row.into_version()
}
