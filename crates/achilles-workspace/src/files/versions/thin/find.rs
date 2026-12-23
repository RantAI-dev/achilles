//! What a pass would delete, found without a lock, one page of files at a time.

use achilles_core::workspace_hooks::LegalHoldGuard;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::FileVersionThinningCursor;
use super::rule::expired_versions;
use crate::error::WorkspaceError;

const PAGE_FILES: i32 = 50;

/// The next files after `($1, $2)` that have an old version, each with the versions the rule
/// deletes, oldest first. Every step of `page` jumps to the next file through the partial index on
/// `(org_id, asset_id, version_number)`, so a page costs one index probe a file and never reads
/// the rows of a file it does not return. The bounds are plain row comparisons from the nil uuids,
/// so they stay index conditions under a generic plan.
const PAGE_SQL: &str = concat!(
    "WITH RECURSIVE page AS ( \
         (SELECT v.org_id, v.asset_id, 1 AS n FROM workspace_file_versions v \
          WHERE NOT v.is_pinned AND v.superseded_at IS NOT NULL \
            AND (v.org_id, v.asset_id) > ($1, $2) \
          ORDER BY v.org_id, v.asset_id LIMIT 1) \
         UNION ALL \
         SELECT f.org_id, f.asset_id, p.n + 1 FROM page p CROSS JOIN LATERAL ( \
             SELECT v.org_id, v.asset_id FROM workspace_file_versions v \
             WHERE NOT v.is_pinned AND v.superseded_at IS NOT NULL \
               AND (v.org_id, v.asset_id) > (p.org_id, p.asset_id) \
             ORDER BY v.org_id, v.asset_id LIMIT 1) f \
         WHERE p.n < $3 \
     ) \
     SELECT p.org_id, p.asset_id, c.ids FROM page p \
     LEFT JOIN workspace_assets a ON a.org_id = p.org_id AND a.id = p.asset_id \
         AND a.kind = 'file' AND a.trashed_at IS NULL \
     CROSS JOIN LATERAL ( \
         SELECT array_agg(g.id ORDER BY g.version_number) AS ids FROM (",
    expired_versions!("a.org_id", "a.id", "a.current_file_version_id"),
    " ORDER BY r.version_number LIMIT $4) g \
     ) c \
     ORDER BY p.org_id, p.asset_id"
);

/// One file of a page.
pub(super) struct File {
    pub(super) cursor: FileVersionThinningCursor,
    pub(super) work: Work,
}

/// What a pass has to do with a file.
pub(super) enum Work {
    Nothing,
    /// The versions the rule deletes, oldest first.
    Delete(Vec<Uuid>),
    Held,
    /// The legal hold could not be asked, so nothing may go.
    Unchecked,
}

/// The files after `after`, in the order of the pass, each with at most `versions` to delete.
/// Empty after the last one.
///
/// In a request's transaction for its limit on lock waits: without one, a page that waits for a
/// locked table would keep the pass lock from every server. It needs no limit on its running time,
/// because it reads a bounded number of files and so always ends.
pub(super) async fn page(
    pool: &PgPool,
    after: FileVersionThinningCursor,
    versions: i64,
) -> Result<Vec<File>, sqlx::Error> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let rows: Vec<(Uuid, Uuid, Option<Vec<Uuid>>)> = sqlx::query_as(PAGE_SQL)
        .bind(after.org_id)
        .bind(after.asset_id)
        .bind(PAGE_FILES)
        .bind(versions)
        .fetch_all(&mut *tx)
        .await?;
    tx.rollback().await?;
    let files = rows.into_iter().map(|(org_id, asset_id, ids)| File {
        cursor: FileVersionThinningCursor { org_id, asset_id },
        work: ids.map_or(Work::Nothing, Work::Delete),
    });
    Ok(files.collect())
}

/// Asks the legal hold once per organization of `files` about those with something to delete, so
/// that a held file costs none of the pass's transactions. It only leaves files out: the deleting
/// transaction asks again under the lock.
pub(super) async fn leave_out_held(
    pool: &PgPool,
    legal_hold: &dyn LegalHoldGuard<PgConnection>,
    files: &mut [File],
) {
    for of_org in files.chunk_by_mut(|a, b| a.cursor.org_id == b.cursor.org_id) {
        let mut asked: Vec<&mut File> = of_org
            .iter_mut()
            .filter(|file| matches!(file.work, Work::Delete(_)))
            .collect();
        let Some(org_id) = asked.first().map(|file| file.cursor.org_id) else {
            continue;
        };
        let assets: Vec<Uuid> = asked.iter().map(|file| file.cursor.asset_id).collect();
        match held(pool, legal_hold, org_id, &assets).await {
            Ok(held) => {
                for file in &mut asked {
                    if held.contains(&file.cursor.asset_id) {
                        file.work = Work::Held;
                    }
                }
            }
            Err(err) => {
                tracing::warn!(
                    %org_id,
                    error = %err,
                    "file version thinning could not ask for legal holds"
                );
                for file in &mut asked {
                    file.work = Work::Unchecked;
                }
            }
        }
    }
}

/// The held files among `assets`, asked in a transaction that is always rolled back.
async fn held(
    pool: &PgPool,
    legal_hold: &dyn LegalHoldGuard<PgConnection>,
    org_id: Uuid,
    assets: &[Uuid],
) -> Result<Vec<Uuid>, WorkspaceError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let held = legal_hold.held(&mut tx, org_id, "asset", assets).await?;
    tx.rollback().await?;
    Ok(held)
}
