//! The daily sweep of unfinished uploads whose key no row holds: what it leaves, what it queues
//! for the drain to abort, and when a pass ends early.

use std::cell::RefCell;
use std::fmt;
use std::sync::Once;
use std::time::SystemTime;

use achilles_blobs::{
    BlobCleanupConfig, UnfinishedUpload, UnknownUploadsSweepReport, UploadMarker, UploadsPage,
    drain_orphan_keys, final_key, run_unknown_uploads_sweep_once,
};
use sqlx::PgPool;
use tracing::field::{Field, Visit};
use tracing::span;
use uuid::{NoContext, Timestamp};

use super::orphan_keys::{deps, queued_keys};
use super::unready::{Unready, unready_blob};
use super::*;

const DEFAULT: BlobCleanupConfig = BlobCleanupConfig::DEFAULT;

/// The fake store with a list of unfinished uploads, handed out one page per call.
#[derive(Default)]
struct UploadStore {
    inner: FakeStore,
    pages: Mutex<VecDeque<UploadsPage>>,
    /// The prefix and marker of every list call.
    asked: Mutex<Vec<(String, Option<UploadMarker>)>>,
    /// Each id a listing gave, with the id of the upload it names.
    listed: Mutex<HashMap<String, String>>,
    /// The key and upload of every abort.
    aborts: Mutex<Vec<(String, String)>>,
    endless: bool,
    /// A key whose upload is listed under its own id, as stores other than R2 list every one.
    same_id: Option<String>,
}

impl UploadStore {
    fn with_pages(pages: impl IntoIterator<Item = UploadsPage>) -> Arc<Self> {
        Arc::new(Self {
            pages: Mutex::new(pages.into_iter().collect()),
            ..Self::default()
        })
    }

    fn listing(uploads: Vec<UnfinishedUpload>) -> Arc<Self> {
        Self::with_pages([UploadsPage {
            uploads,
            next: None,
        }])
    }

    fn aborts(&self) -> Vec<(String, String)> {
        let mut aborts = self.aborts.lock().unwrap().clone();
        aborts.sort();
        aborts
    }
}

impl ObjectStore for UploadStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        self.inner.head(key)
    }

    fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner.copy(from, to)
    }

    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        self.inner.read_verified(key, max_bytes)
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner.delete(key)
    }

    fn abort_multipart<'a>(
        &'a self,
        key: &'a str,
        upload_id: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let Some(upload) = self.listed.lock().unwrap().get(upload_id).cloned() else {
                return Err(StoreError::NoSuchUpload);
            };
            self.aborts.lock().unwrap().push((key.to_owned(), upload));
            Ok(())
        })
    }

    fn list_multipart_uploads<'a>(
        &'a self,
        prefix: &'a str,
        after: Option<&'a UploadMarker>,
    ) -> BoxFuture<'a, Result<UploadsPage, StoreError>> {
        Box::pin(async move {
            let answer = {
                let mut asked = self.asked.lock().unwrap();
                asked.push((prefix.to_owned(), after.cloned()));
                asked.len()
            };
            let mut page = if self.endless {
                UploadsPage {
                    uploads: vec![upload("blobs/strange", "a", None)],
                    next: Some(marker(&answer.to_string())),
                }
            } else {
                self.pages
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or(UploadsPage {
                        uploads: Vec::new(),
                        next: None,
                    })
            };
            for listed in &mut page.uploads {
                let upload = listed.upload_id.clone();
                if self.same_id.as_ref() != Some(&listed.key) {
                    listed.upload_id = format!("{upload}~{answer}");
                }
                self.listed
                    .lock()
                    .unwrap()
                    .insert(listed.upload_id.clone(), upload);
            }
            Ok(page)
        })
    }
}

fn hours_ago(hours: u64) -> i64 {
    let at = SystemTime::now() - Duration::from_secs(hours * 3_600);
    let since_epoch = at.duration_since(SystemTime::UNIX_EPOCH).unwrap();
    i64::try_from(since_epoch.as_millis()).unwrap()
}

/// A `UUIDv7` made `hours` ago.
fn attempt_from(hours: u64) -> Uuid {
    let seconds = u64::try_from(hours_ago(hours) / 1_000).unwrap();
    Uuid::new_v7(Timestamp::from_unix(NoContext, seconds, 0))
}

fn key_with(attempt: Uuid) -> String {
    final_key(Uuid::now_v7(), Uuid::now_v7(), attempt)
}

fn upload(key: &str, upload_id: &str, initiated_ms: Option<i64>) -> UnfinishedUpload {
    UnfinishedUpload {
        key: key.to_owned(),
        upload_id: upload_id.to_owned(),
        initiated_ms,
    }
}

/// As SeaweedFS pages: by upload id alone.
fn marker(upload_id: &str) -> UploadMarker {
    UploadMarker {
        key: String::new(),
        upload_id: upload_id.to_owned(),
    }
}

async fn sweep(f: &Fixture, store: &Arc<UploadStore>) -> UnknownUploadsSweepReport {
    run_unknown_uploads_sweep_once(&deps(f, store.clone()), DEFAULT)
        .await
        .unwrap()
}

/// The queued keys with their upload ids.
async fn queued(pool: &PgPool) -> Vec<(String, Option<String>)> {
    sqlx::query_as("SELECT storage_key, upload_id FROM blob_orphan_keys ORDER BY storage_key")
        .fetch_all(pool)
        .await
        .unwrap()
}

/// A blob with an upload row in `state` for `key`, under the upload id `upload-1`.
async fn row_for(f: &Fixture, key: &str, state: &str) {
    let org = f.create_org("Upload Org").await;
    let user = f.create_user(org, "member").await;
    let blob = unready_blob(&f.db.pool, org, user, Unready::Pending).await;
    sqlx::query(
        "UPDATE blob_multipart_uploads SET storage_key = $2, state = $3, \
         next_verify_at = CASE WHEN $3 IN ('completing', 'verifying') THEN now() END \
         WHERE blob_id = $1",
    )
    .bind(blob)
    .bind(key)
    .bind(state)
    .execute(&f.db.pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn a_young_unknown_upload_is_left() {
    let f = Fixture::new().await;
    // S3's time wins over the older one in the attempt id.
    let store = UploadStore::listing(vec![
        upload(&key_with(attempt_from(48)), "a", Some(hours_ago(23))),
        upload(&key_with(attempt_from(23)), "b", None),
    ]);

    let report = sweep(&f, &store).await;

    assert_eq!(
        report,
        UnknownUploadsSweepReport {
            scanned: 2,
            young: 2,
            ..Default::default()
        }
    );
    assert!(queued_keys(&f.db.pool).await.is_empty());
    f.finish().await;
}

#[tokio::test]
async fn an_old_unknown_upload_is_queued_and_aborted() {
    let f = Fixture::new().await;
    let mut keys = [key_with(Uuid::now_v7()), key_with(Uuid::now_v7())];
    keys.sort();
    let store = UploadStore::with_pages([
        UploadsPage {
            uploads: vec![upload(&keys[0], "first", Some(hours_ago(25)))],
            next: Some(marker("first")),
        },
        UploadsPage {
            uploads: vec![upload(&keys[1], "second", Some(hours_ago(25)))],
            next: None,
        },
    ]);

    let report = sweep(&f, &store).await;

    assert_eq!(
        report,
        UnknownUploadsSweepReport {
            scanned: 2,
            queued: 2,
            ..Default::default()
        }
    );
    assert_eq!(
        *store.asked.lock().unwrap(),
        [
            ("blobs/".to_owned(), None),
            ("blobs/".to_owned(), Some(marker("first"))),
        ]
    );
    assert_eq!(
        queued(&f.db.pool).await,
        [
            (keys[0].clone(), Some("first~1".to_owned())),
            (keys[1].clone(), Some("second~2".to_owned())),
        ]
    );
    assert!(store.aborts().is_empty(), "the sweep itself aborts nothing");

    // No wait: the next drain takes them.
    let drained = drain_orphan_keys(&deps(&f, store.clone()), DEFAULT)
        .await
        .unwrap();
    assert_eq!(drained.deleted, 2);
    assert_eq!(
        store.aborts(),
        [
            (keys[0].clone(), "first".to_owned()),
            (keys[1].clone(), "second".to_owned()),
        ]
    );
    assert!(queued_keys(&f.db.pool).await.is_empty());
    f.finish().await;
}

#[tokio::test]
async fn an_upload_with_a_row_is_left() {
    let f = Fixture::new().await;
    let old = Some(hours_ago(25));
    let mut listed = Vec::new();
    for state in ["open", "completing", "verifying", "failed", "aborted"] {
        let key = key_with(Uuid::now_v7());
        row_for(&f, &key, state).await;
        // R2 lists an upload under another id than the `upload-1` its row holds.
        listed.push(upload(&key, &format!("listed-{state}"), old));
    }
    // The id of a row does not protect another key.
    let unheld = key_with(Uuid::now_v7());
    listed.push(upload(&unheld, "upload-1", old));
    let store = Arc::new(UploadStore {
        pages: Mutex::new(VecDeque::from([UploadsPage {
            uploads: listed,
            next: None,
        }])),
        same_id: Some(unheld.clone()),
        ..UploadStore::default()
    });

    let report = sweep(&f, &store).await;

    assert_eq!((report.known, report.queued), (5, 1));
    assert_eq!(queued_keys(&f.db.pool).await, [unheld]);
    f.finish().await;
}

#[tokio::test]
async fn a_key_of_a_ready_blob_is_left() {
    let f = Fixture::new().await;
    let org = f.create_org("Ready Org").await;
    let user = f.create_user(org, "member").await;
    let blob = unready_blob(&f.db.pool, org, user, Unready::SinglePending).await;
    let key = key_with(Uuid::now_v7());
    // No upload row: only `blobs` holds the key.
    sqlx::query(
        "UPDATE blobs SET status = 'ready', storage_key = $2, uploaded_at = now() WHERE id = $1",
    )
    .bind(blob)
    .bind(&key)
    .execute(&f.db.pool)
    .await
    .unwrap();
    let store = UploadStore::listing(vec![upload(&key, "a", Some(hours_ago(25)))]);

    let report = sweep(&f, &store).await;

    assert_eq!((report.known, report.queued), (1, 0));
    assert!(queued_keys(&f.db.pool).await.is_empty());
    f.finish().await;
}

#[tokio::test]
async fn a_key_of_a_pending_blob_is_left_until_the_blob_is_gone() {
    let f = Fixture::new().await;
    let org = f.create_org("Pending Org").await;
    let user = f.create_user(org, "member").await;
    let pending = unready_blob(&f.db.pool, org, user, Unready::SinglePending).await;
    // A multipart start commits its blob first: until S3 answers there is no upload row.
    sqlx::query("UPDATE blobs SET upload_kind = 'multipart' WHERE id = $1")
        .bind(pending)
        .execute(&f.db.pool)
        .await
        .unwrap();
    // Only `pending` holds a key this way: a ready blob holds its own key and no other.
    let ready = unready_blob(&f.db.pool, org, user, Unready::SinglePending).await;
    sqlx::query(
        "UPDATE blobs SET status = 'ready', storage_key = $2, uploaded_at = now() WHERE id = $1",
    )
    .bind(ready)
    .bind(final_key(org, ready, Uuid::now_v7()))
    .execute(&f.db.pool)
    .await
    .unwrap();
    let key = final_key(org, pending, Uuid::now_v7());
    let left_over = final_key(org, ready, Uuid::now_v7());
    let old = Some(hours_ago(25));

    let store = UploadStore::listing(vec![upload(&key, "a", old), upload(&left_over, "b", old)]);
    let report = sweep(&f, &store).await;

    assert_eq!((report.known, report.queued), (1, 1));
    assert_eq!(queued_keys(&f.db.pool).await, [left_over]);

    sqlx::query("DELETE FROM blobs WHERE id = $1")
        .bind(pending)
        .execute(&f.db.pool)
        .await
        .unwrap();
    let report = sweep(&f, &UploadStore::listing(vec![upload(&key, "a", old)])).await;

    assert_eq!((report.known, report.queued), (0, 1));
    assert!(queued_keys(&f.db.pool).await.contains(&key));
    f.finish().await;
}

#[tokio::test]
async fn a_key_without_a_readable_age_is_left() {
    let f = Fixture::new().await;
    // A v4 id, a v1 id, whose time is not the server's, and nil.
    let store = UploadStore::listing(
        [
            "11111111-1111-4111-8111-111111111111",
            "c232ab00-9414-11ec-b3c8-9f68deced846",
            "00000000-0000-0000-0000-000000000000",
        ]
        .into_iter()
        .map(|id| upload(&key_with(Uuid::parse_str(id).unwrap()), id, None))
        .collect(),
    );

    let report = sweep(&f, &store).await;

    assert_eq!(
        report,
        UnknownUploadsSweepReport {
            scanned: 3,
            undated: 3,
            ..Default::default()
        }
    );
    assert!(queued_keys(&f.db.pool).await.is_empty());
    f.finish().await;
}

#[tokio::test]
async fn an_age_from_the_attempt_id_is_used_when_s3_gives_none() {
    let f = Fixture::new().await;
    let old = key_with(attempt_from(25));
    // S3's time needs no time in the id.
    let dated_by_s3 = key_with(Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap());
    let store = UploadStore::listing(vec![
        upload(&old, "old", None),
        upload(&key_with(attempt_from(23)), "young", None),
        upload(&dated_by_s3, "dated", Some(hours_ago(25))),
    ]);

    let report = sweep(&f, &store).await;

    assert_eq!((report.queued, report.young, report.undated), (2, 1, 0));
    let mut expected = [old, dated_by_s3];
    expected.sort();
    assert_eq!(queued_keys(&f.db.pool).await, expected);
    f.finish().await;
}

#[tokio::test]
async fn a_strange_key_is_left_alone() {
    let f = Fixture::new().await;
    let (org, blob, attempt) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
    let keys = [
        format!("blobs/{org}/{blob}"),
        format!("blobs/{org}/{blob}/{attempt}/x"),
        format!("blobs/{org}/{blob}/{attempt}/"),
        format!("blobs//{org}/{blob}/{attempt}"),
        format!("blobs/{org}/{blob}/parts"),
        format!("blobs/{org}/{blob}/{}", attempt.simple()),
        format!("blobs/{}/{blob}/{attempt}", org.to_string().to_uppercase()),
        format!("uploads/{org}/{blob}"),
        // Not ours to sweep, in their real forms and in the shape of a blob key.
        format!("egress/{org}/{blob}.mp4"),
        format!("egress/{org}/{blob}/{attempt}"),
        "_smoke/multipart-20261224T000000Z-0a1b2c3d4e5f/complete.bin".to_owned(),
        format!("_smoke/{org}/{blob}/{attempt}"),
    ];
    let store = UploadStore::listing(
        keys.iter()
            .map(|key| upload(key, "upload-1", Some(hours_ago(25))))
            .collect(),
    );

    let report = sweep(&f, &store).await;

    assert_eq!(
        report,
        UnknownUploadsSweepReport {
            scanned: keys.len(),
            strange: keys.len(),
            ..Default::default()
        }
    );
    assert!(queued_keys(&f.db.pool).await.is_empty());
    f.finish().await;
}

#[tokio::test]
async fn a_repeated_marker_fails_the_pass() {
    let f = Fixture::new().await;
    let page = |upload_id| UploadsPage {
        uploads: vec![upload("blobs/strange", "a", None)],
        next: Some(marker(upload_id)),
    };
    // Not the same marker twice in a row, which the S3 client itself refuses.
    let store = UploadStore::with_pages([page("a"), page("b"), page("a")]);

    let result = run_unknown_uploads_sweep_once(&deps(&f, store.clone()), DEFAULT).await;

    assert!(matches!(result, Err(BlobError::Upstream(_))), "{result:?}");
    assert_eq!(store.asked.lock().unwrap().len(), 3);
    f.finish().await;
}

#[tokio::test]
async fn a_listing_that_never_ends_stops() {
    let f = Fixture::new().await;
    let store = Arc::new(UploadStore {
        endless: true,
        ..UploadStore::default()
    });
    record_events();

    let report = sweep(&f, &store).await;

    assert_eq!((report.scanned, report.strange), (1_000, 1_000));
    assert_eq!(store.asked.lock().unwrap().len(), 1_000);
    assert_eq!(
        EVENTS.take(),
        [
            "WARN message=blob unknown uploads sweep stopped at its page limit;pages=1000;",
            "INFO message=blob unknown uploads sweep pass finished;scanned=1000;queued=0;young=0;\
             known=0;strange=1000;undated=0;",
        ]
    );
    f.finish().await;
}

#[tokio::test]
async fn a_pass_queues_at_most_1000_uploads() {
    let f = Fixture::new().await;
    let page = |next| UploadsPage {
        uploads: (0..600)
            .map(|n| {
                upload(
                    &key_with(Uuid::now_v7()),
                    &n.to_string(),
                    Some(hours_ago(25)),
                )
            })
            .collect(),
        next,
    };
    // The second page holds more than the limit still has room for.
    let store =
        UploadStore::with_pages([page(Some(marker("a"))), page(Some(marker("b"))), page(None)]);
    record_events();

    let report = sweep(&f, &store).await;

    assert_eq!((report.scanned, report.queued), (1_200, 1_000));
    assert_eq!(store.asked.lock().unwrap().len(), 2);
    assert_eq!(queued_keys(&f.db.pool).await.len(), 1_000);
    assert_eq!(
        EVENTS.take(),
        [
            "WARN message=blob unknown uploads sweep stopped at its queue limit;queued=1000;",
            "INFO message=blob unknown uploads sweep pass finished;scanned=1200;queued=1000;young=0;\
             known=0;strange=0;undated=0;",
        ]
    );
    f.finish().await;
}

#[tokio::test]
async fn an_empty_page_that_is_not_the_last_fails_the_pass() {
    let f = Fixture::new().await;
    let store = UploadStore::with_pages([UploadsPage {
        uploads: Vec::new(),
        next: Some(marker("a")),
    }]);

    let result = run_unknown_uploads_sweep_once(&deps(&f, store.clone()), DEFAULT).await;

    assert!(matches!(result, Err(BlobError::Upstream(_))), "{result:?}");
    assert_eq!(store.asked.lock().unwrap().len(), 1);
    f.finish().await;
}

#[tokio::test]
async fn a_pass_is_skipped_while_another_server_holds_the_lock() {
    let f = Fixture::new().await;
    let mut other = f.db.pool.acquire().await.unwrap();
    sqlx::query(
        "SELECT pg_advisory_lock(hashtextextended('achilles_blob_unknown_uploads_sweep', 0))",
    )
    .execute(&mut *other)
    .await
    .unwrap();
    let store = UploadStore::listing(Vec::new());

    let report = sweep(&f, &store).await;

    assert!(report.skipped_locked);
    assert!(store.asked.lock().unwrap().is_empty());
    drop(other);
    f.finish().await;
}

#[tokio::test]
async fn the_unknown_uploads_are_queued_in_batches_of_500() {
    let f = Fixture::new().await;
    let store = UploadStore::listing(
        (0..501)
            .map(|n| {
                upload(
                    &key_with(Uuid::now_v7()),
                    &n.to_string(),
                    Some(hours_ago(25)),
                )
            })
            .collect(),
    );

    assert_eq!(sweep(&f, &store).await.queued, 501);

    // Rows of one transaction share their xmin.
    let batches: Vec<i64> =
        sqlx::query_scalar("SELECT count(*) FROM blob_orphan_keys GROUP BY xmin::text ORDER BY 1")
            .fetch_all(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(batches, [1, 500]);
    f.finish().await;
}

thread_local! {
    /// The events of the sweep's module on this test's thread, each as its level and fields.
    static EVENTS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

struct Events;

/// Starts an empty record. The subscriber is global: with one per thread, a log line first met
/// on a thread without one was at times switched off for every thread.
fn record_events() {
    static SET: Once = Once::new();
    SET.call_once(|| tracing::subscriber::set_global_default(Events).unwrap());
    EVENTS.take();
}

struct Fields(String);

impl Visit for Fields {
    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        self.0.push_str(&format!("{}={value:?};", field.name()));
    }
}

impl tracing::Subscriber for Events {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        metadata.target() == "achilles_blobs::unknown_uploads"
    }

    fn new_span(&self, _: &span::Attributes<'_>) -> span::Id {
        span::Id::from_u64(1)
    }

    fn record(&self, _: &span::Id, _: &span::Record<'_>) {}

    fn record_follows_from(&self, _: &span::Id, _: &span::Id) {}

    fn event(&self, event: &tracing::Event<'_>) {
        let mut fields = Fields(format!("{} ", event.metadata().level()));
        event.record(&mut fields);
        EVENTS.with_borrow_mut(|events| events.push(fields.0));
    }

    fn enter(&self, _: &span::Id) {}

    fn exit(&self, _: &span::Id) {}
}

#[tokio::test]
async fn a_pass_logs_one_line_with_its_counts() {
    let f = Fixture::new().await;
    let known = key_with(Uuid::now_v7());
    row_for(&f, &known, "open").await;
    let old = Some(hours_ago(25));
    let undated = Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap();
    let store = UploadStore::listing(vec![
        upload(&known, "upload-1", old),
        upload(&key_with(Uuid::now_v7()), "a", old),
        upload(&key_with(Uuid::now_v7()), "b", old),
        upload(&key_with(Uuid::now_v7()), "c", Some(hours_ago(1))),
        upload(&key_with(undated), "d", None),
        upload("blobs/strange", "e", old),
    ]);
    record_events();

    sweep(&f, &store).await;

    assert_eq!(
        EVENTS.take(),
        [
            "INFO message=blob unknown uploads sweep pass finished;scanned=6;queued=2;young=1;known=1;\
          strange=1;undated=1;"
        ]
    );
    f.finish().await;
}
