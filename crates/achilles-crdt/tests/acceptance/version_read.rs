//! Reading the content of one kept version (the preview before a restore). Written before the build;
//! do not edit to make a test pass.

use std::sync::Mutex;
use std::sync::atomic::Ordering;

use achilles_crdt::{
    BoxFuture, CompactKind, DocState, INITIAL_GENERATION, VersionChange, VersionDenied,
    VersionError, VersionGuard, VersionScope,
};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::compaction_support::{
    Writer, body_text, content_updated_rows, head, make_ready, payload_rows, pending_blob, pins_of,
    replay, snapshots, update_seqs,
};
use crate::support;
use crate::version_support::{Allow, Doc, Refuse, bookkeeping};

/// The text `body` of one whole state.
fn text_of(update: Vec<u8>) -> String {
    body_text(&replay(&DocState {
        generation: INITIAL_GENERATION,
        last_seq: 0,
        compacted_seq: 0,
        current_snapshot_id: None,
        snapshot: Some(update),
        updates: Vec::new(),
    }))
}

async fn read(doc: &Doc, id: Uuid) -> Result<Vec<u8>, VersionError> {
    doc.store
        .read_version(&doc.scope(), id, &Allow::default())
        .await
}

#[tokio::test]
async fn a_version_reads_as_the_document_was_when_it_was_kept() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    let blank = doc.name("Blank").await.id;
    doc.write(&[writer.text("one")]).await;
    let named = doc.name("Kept").await.id;
    doc.write(&[writer.text(" two")]).await;
    doc.store.checkpoint(doc.asset).await.unwrap();
    let checkpoint = head(doc.pool(), doc.asset)
        .await
        .unwrap()
        .current_snapshot_id
        .unwrap();
    doc.write(&[writer.text(" three")]).await;

    assert_eq!(text_of(read(&doc, blank).await.unwrap()), "");
    assert_eq!(text_of(read(&doc, named).await.unwrap()), "one");
    assert_eq!(text_of(read(&doc, checkpoint).await.unwrap()), "one two");
    assert_eq!(doc.text().await, "one two three");
    doc.db.finish().await;
}

#[tokio::test]
async fn a_working_missing_foreign_or_deleted_version_is_not_found() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    let deleted = doc.name("Blank").await.id;
    doc.write(&[writer.text("one")]).await;
    doc.store
        .compact(doc.asset, CompactKind::Working)
        .await
        .unwrap();
    let working = head(doc.pool(), doc.asset)
        .await
        .unwrap()
        .current_snapshot_id
        .unwrap();
    let elsewhere = VersionScope {
        asset_id: support::asset(doc.pool(), doc.org, doc.actor, "doc").await,
        ..doc.scope()
    };
    let foreign = doc
        .store
        .name_live_state(&elsewhere, "Elsewhere", &Allow::default())
        .await
        .unwrap()
        .id;
    drop_version(doc.pool(), deleted).await;

    for id in [working, foreign, deleted, Uuid::now_v7()] {
        let err = read(&doc, id).await.unwrap_err();
        assert!(matches!(err, VersionError::NotFound), "{err:?}");
    }
    // The right ids under another organization are as absent.
    let other_org = VersionScope {
        org_id: support::org(doc.pool()).await,
        ..elsewhere
    };
    let err = doc
        .store
        .read_version(&other_org, foreign, &Allow::default())
        .await
        .unwrap_err();
    assert!(matches!(err, VersionError::NotFound), "{err:?}");
    doc.db.finish().await;
}

#[tokio::test]
async fn a_refusal_reads_nothing() {
    let doc = Doc::new().await;
    let id = doc.name("Kept").await.id;
    // With the payload gone, a read before the refusal would fail with another error.
    sqlx::query("DELETE FROM crdt_snapshot_payloads WHERE asset_id = $1")
        .bind(doc.asset)
        .execute(doc.pool())
        .await
        .unwrap();
    let err = doc
        .store
        .read_version(&doc.scope(), id, &Refuse { at_record: false })
        .await
        .unwrap_err();
    assert!(
        matches!(err, VersionError::Denied(VersionDenied::Forbidden)),
        "{err:?}"
    );
    doc.db.finish().await;
}

async fn drop_version(pool: &PgPool, id: Uuid) {
    let mut tx = pool.begin().await.unwrap();
    for sql in [
        "DELETE FROM crdt_snapshot_payloads WHERE snapshot_id = $1",
        "UPDATE crdt_heads SET current_snapshot_id = NULL WHERE current_snapshot_id = $1",
        "DELETE FROM crdt_snapshots WHERE id = $1",
    ] {
        sqlx::query(sql).bind(id).execute(&mut *tx).await.unwrap();
    }
    tx.commit().await.unwrap();
}

/// Reads on the connection it judges on, then deletes the version from outside before it allows.
struct DeletesAfterJudging {
    pool: PgPool,
    version: Uuid,
    seen: Mutex<Vec<String>>,
}

impl VersionGuard for DeletesAfterJudging {
    fn check<'a>(&'a self, conn: &'a mut PgConnection) -> BoxFuture<'a, Result<(), VersionDenied>> {
        Box::pin(async move {
            for sql in ["SHOW transaction_isolation", "SHOW transaction_read_only"] {
                let value: String = sqlx::query_scalar(sql).fetch_one(&mut *conn).await.unwrap();
                self.seen.lock().unwrap().push(value);
            }
            let there: i64 =
                sqlx::query_scalar("SELECT count(*) FROM crdt_snapshots WHERE id = $1")
                    .bind(self.version)
                    .fetch_one(&mut *conn)
                    .await
                    .unwrap();
            assert_eq!(there, 1);
            drop_version(&self.pool, self.version).await;
            Ok(())
        })
    }

    fn record<'a>(
        &'a self,
        _: &'a mut PgConnection,
        _: &'a VersionChange,
    ) -> BoxFuture<'a, Result<(), VersionDenied>> {
        Box::pin(async { panic!("a read records nothing") })
    }
}

#[tokio::test]
async fn access_and_content_come_from_one_read_only_snapshot() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    let id = doc.name("Kept").await.id;
    let guard = DeletesAfterJudging {
        pool: doc.pool().clone(),
        version: id,
        seen: Mutex::default(),
    };
    let update = doc
        .store
        .read_version(&doc.scope(), id, &guard)
        .await
        .unwrap();
    assert_eq!(text_of(update), "one");
    assert_eq!(*guard.seen.lock().unwrap(), ["repeatable read", "on"]);
    let err = read(&doc, id).await.unwrap_err();
    assert!(matches!(err, VersionError::NotFound), "{err:?}");
    doc.db.finish().await;
}

#[tokio::test]
async fn a_read_asks_the_guard_once_and_writes_nothing() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    let blob = pending_blob(doc.pool(), doc.org, 10).await;
    make_ready(doc.pool(), doc.org, blob).await;
    doc.write(&[writer.text("one"), writer.blob_entry("cover", blob)])
        .await;
    let id = doc.name("Kept").await.id;
    doc.write(&[writer.text(" two"), writer.blob_remove("cover")])
        .await;
    let all = async || {
        (
            head(doc.pool(), doc.asset).await,
            snapshots(doc.pool(), doc.asset).await,
            bookkeeping(doc.pool(), id).await,
            pins_of(doc.pool(), id).await,
            payload_rows(doc.pool(), doc.asset).await,
            update_seqs(doc.pool(), doc.asset, INITIAL_GENERATION).await,
            content_updated_rows(doc.pool(), doc.org).await.len(),
        )
    };
    let before = all().await;
    let guard = Allow::default();
    doc.store
        .read_version(&doc.scope(), id, &guard)
        .await
        .unwrap();
    assert_eq!(all().await, before);
    assert_eq!(guard.checks.load(Ordering::SeqCst), 1);
    assert!(guard.changes.lock().unwrap().is_empty());
    doc.db.finish().await;
}

#[tokio::test]
async fn a_version_of_a_kind_with_no_extractor_here_reads_too() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    let id = doc.name("Kept").await.id;
    // Reading needs no code of the kind, so Sheets and Slides share this call.
    sqlx::query("UPDATE workspace_assets SET kind = 'sheet' WHERE id = $1")
        .bind(doc.asset)
        .execute(doc.pool())
        .await
        .unwrap();
    assert_eq!(text_of(read(&doc, id).await.unwrap()), "one");
    doc.db.finish().await;
}
