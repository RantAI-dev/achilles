//! What a pass would delete, found without a lock (plan item T9), one page of documents at a time.

use std::collections::HashMap;

use achilles_core::workspace_hooks::LegalHoldGuard;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::ThinningCursor;
use crate::error::CrdtError;
use crate::versions::retention::{Retention, SupersededVersion, expired_versions};

const PAGE_DOCUMENTS: i64 = 50;

/// The oldest candidates read per document. A cut list only keeps more: the rule takes its last one
/// for the newest of its day or week, and a later pass goes on from there. The setting is at most
/// 3,650 days, so fewer than 5,000 days and weeks keep a version, and a full list always has one to
/// delete. Without that bound the oldest 5,000 could all stay and no pass would get past them.
const CANDIDATES_PER_DOCUMENT: i64 = 5_000;

/// The next documents after `($1, $2)`, each with its oldest candidates older than the time its
/// organization keeps every version (`$5` hours where it has no setting). Both bounds are plain row
/// comparisons from the nil uuids, so they stay index conditions under a generic plan.
const PAGE_SQL: &str = "SELECT h.org_id, h.asset_id, \
     r.keep_all_hours, r.keep_daily_days, r.keep_weekly_days, \
     (extract(epoch FROM now()) * 1000000)::bigint, c.ids, c.times \
     FROM (SELECT org_id, asset_id, current_snapshot_id FROM crdt_heads \
           WHERE (org_id, asset_id) > ($1, $2) ORDER BY org_id, asset_id LIMIT $3) h \
     LEFT JOIN crdt_version_retention r ON r.org_id = h.org_id \
     CROSS JOIN LATERAL ( \
         SELECT array_agg(v.id) AS ids, \
                array_agg((extract(epoch FROM v.superseded_at) * 1000000)::bigint) AS times \
         FROM (SELECT s.id, s.superseded_at FROM crdt_snapshots s \
               WHERE s.org_id = h.org_id AND s.asset_id = h.asset_id \
                 AND s.kind = 'checkpoint' AND s.superseded_at IS NOT NULL \
                 AND s.superseded_at <= now() - make_interval(hours => coalesce(r.keep_all_hours, $5)) \
                 AND s.id IS DISTINCT FROM h.current_snapshot_id \
               ORDER BY s.superseded_at, s.id LIMIT $4) v \
     ) c \
     ORDER BY h.org_id, h.asset_id";

type Row = (
    Uuid,
    Uuid,
    Option<i32>,
    Option<i32>,
    Option<i32>,
    i64,
    Option<Vec<Uuid>>,
    Option<Vec<i64>>,
);

/// One document of a page.
pub(super) struct Document {
    pub(super) cursor: ThinningCursor,
    /// The setting its versions were judged by.
    pub(super) rule: Retention,
    pub(super) work: Work,
}

/// What a pass has to do with a document.
pub(super) enum Work {
    Nothing,
    /// The versions the rule deletes, oldest first.
    Delete(Vec<SupersededVersion>),
    Held,
    /// The legal hold could not be asked, so nothing may go.
    Unchecked,
}

/// The documents after `after`, in the order of the pass. Empty after the last one.
pub(super) async fn page(
    pool: &PgPool,
    after: ThinningCursor,
) -> Result<Vec<Document>, sqlx::Error> {
    let rows: Vec<Row> = sqlx::query_as(PAGE_SQL)
        .bind(after.org_id)
        .bind(after.asset_id)
        .bind(PAGE_DOCUMENTS)
        .bind(CANDIDATES_PER_DOCUMENT)
        .bind(Retention::default().keep_all_hours)
        .fetch_all(pool)
        .await?;
    Ok(rows.into_iter().map(document).collect())
}

fn document(row: Row) -> Document {
    let (org_id, asset_id, all, daily, weekly, now, ids, times) = row;
    let rule = retention(all.zip(daily).zip(weekly).map(|((a, d), w)| (a, d, w)));
    let candidates: Vec<SupersededVersion> = ids
        .unwrap_or_default()
        .into_iter()
        .zip(times.unwrap_or_default())
        .map(|(id, superseded_at_micros)| SupersededVersion {
            id,
            superseded_at_micros,
        })
        .collect();
    let gone = expired_versions(&candidates, now, &rule);
    let work = if gone.is_empty() {
        Work::Nothing
    } else {
        let times: HashMap<Uuid, i64> = candidates
            .iter()
            .map(|version| (version.id, version.superseded_at_micros))
            .collect();
        let expired = gone.into_iter().filter_map(|id| {
            let superseded_at_micros = *times.get(&id)?;
            Some(SupersededVersion {
                id,
                superseded_at_micros,
            })
        });
        Work::Delete(expired.collect())
    };
    Document {
        cursor: ThinningCursor { org_id, asset_id },
        rule,
        work,
    }
}

/// The setting of an organization from its row, or the default without one.
pub(super) fn retention(row: Option<(i32, i32, i32)>) -> Retention {
    row.map_or_else(
        Retention::default,
        |(keep_all_hours, keep_daily_days, keep_weekly_days)| Retention {
            keep_all_hours,
            keep_daily_days,
            keep_weekly_days,
        },
    )
}

/// Asks the legal hold once per organization of `documents` about those with something to delete, so
/// that a held document costs none of the pass's transactions. It only leaves documents out: the
/// deleting transaction asks again under the lock.
pub(super) async fn leave_out_held(
    pool: &PgPool,
    legal_hold: &dyn LegalHoldGuard<PgConnection>,
    documents: &mut [Document],
) {
    for of_org in documents.chunk_by_mut(|a, b| a.cursor.org_id == b.cursor.org_id) {
        let Some(org_id) = of_org.first().map(|document| document.cursor.org_id) else {
            continue;
        };
        let asked: Vec<Uuid> = of_org
            .iter()
            .filter(|document| matches!(document.work, Work::Delete(_)))
            .map(|document| document.cursor.asset_id)
            .collect();
        if asked.is_empty() {
            continue;
        }
        let answer = held(pool, legal_hold, org_id, &asked).await;
        if let Err(err) = &answer {
            tracing::warn!(%org_id, error = %err, "version thinning could not ask for legal holds");
        }
        for document in of_org {
            if !asked.contains(&document.cursor.asset_id) {
                continue;
            }
            match &answer {
                Ok(held) if held.contains(&document.cursor.asset_id) => document.work = Work::Held,
                Ok(_) => {}
                Err(_) => document.work = Work::Unchecked,
            }
        }
    }
}

/// The held documents among `assets`, asked in a transaction that is always rolled back.
async fn held(
    pool: &PgPool,
    legal_hold: &dyn LegalHoldGuard<PgConnection>,
    org_id: Uuid,
    assets: &[Uuid],
) -> Result<Vec<Uuid>, CrdtError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let held = legal_hold.held(&mut tx, org_id, "asset", assets).await?;
    tx.rollback().await?;
    Ok(held)
}
