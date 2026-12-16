//! Helpers for PostgreSQL tests in other crates, behind the `test-support` feature.

use std::collections::BTreeSet;

use achilles_core::asset_kind::AssetKind;
use sqlx::PgPool;
use uuid::Uuid;
use yrs::{Any, GetString, Map, Out, Transact};

use crate::error::CrdtError;
use crate::extract::{CompactionExtractor, ExtractError, ExtractedContent};

/// The extractor double of the acceptance tests. Its text is the `Y.Text` named `body`. Its blob ids
/// are the `blob:<uuid>` string values of the `Y.Map` named `blobs`; other values are ignored.
#[derive(Debug, Clone, Copy)]
pub struct MapBlobsExtractor {
    kind: AssetKind,
}

impl MapBlobsExtractor {
    /// An extractor that handles assets of `kind`.
    pub fn new(kind: AssetKind) -> Self {
        Self { kind }
    }
}

impl CompactionExtractor for MapBlobsExtractor {
    fn kind(&self) -> AssetKind {
        self.kind
    }

    fn extract(&self, doc: &yrs::Doc) -> Result<ExtractedContent, ExtractError> {
        let text = doc.get_or_insert_text("body");
        let blobs = doc.get_or_insert_map("blobs");
        let txn = doc.transact();
        let body = text.get_string(&txn);
        let mut blob_ids = BTreeSet::new();
        for (_key, value) in blobs.iter(&txn) {
            if let Out::Any(Any::String(reference)) = value
                && let Some(raw) = reference.strip_prefix("blob:")
            {
                let id = Uuid::parse_str(raw)
                    .map_err(|_| ExtractError("blob reference is not a UUID".to_owned()))?;
                blob_ids.insert(id);
            }
        }
        Ok(ExtractedContent {
            text: body,
            blob_ids,
        })
    }
}

/// The restore-to-self of the tests (plan section 6): under the head's row lock, bumps the
/// generation and resets `last_seq`, `compacted_seq` and `pending_since`. Returns the new
/// generation, or `None` when the head is missing or holds updates past its compacted seq. A
/// caller that gets `None` checkpoints the asset and calls again.
pub async fn bump_generation_for_test(
    pool: &PgPool,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<Option<i64>, CrdtError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let head: Option<(i64, i64)> = sqlx::query_as(
        "SELECT last_seq, compacted_seq FROM crdt_heads \
         WHERE org_id = $1 AND asset_id = $2 FOR UPDATE",
    )
    .bind(org_id)
    .bind(asset_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((last_seq, compacted_seq)) = head else {
        return Ok(None);
    };
    if last_seq != compacted_seq {
        return Ok(None);
    }
    let generation: i64 = sqlx::query_scalar(
        "UPDATE crdt_heads SET generation = generation + 1, last_seq = 0, compacted_seq = 0, \
         pending_since = NULL, updated_at = now() \
         WHERE org_id = $1 AND asset_id = $2 RETURNING generation",
    )
    .bind(org_id)
    .bind(asset_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(generation))
}
