//! An in-memory object store for the purge tests, which records every call, and helpers for the
//! purge row of one recording.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use achilles_meetings::recordings_for_test::recording_output_key;
use achilles_meetings::{
    BoxFuture, HashOutcome, OpenUpload, OpenUploadsPage, PurgeObjectPage, PurgeReport,
    RecordingPurgeDeps, RecordingPurgeStore, RecordingStoreError, hash_once, purge_once,
};
use sqlx::PgPool;
use tokio::sync::Notify;
use uuid::Uuid;

use crate::recordings_composing_support::composed_recording;
use crate::recordings_hash_support::{FakeRecordingBlobStore, make_deps};
use crate::recordings_support::RecordingFixture;

/// One call the purge made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StoreCall {
    List { prefix: String },
    Delete { key: String },
    ListUploads { prefix: String },
    Abort { key: String, upload_id: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CallKind {
    List,
    Delete,
    ListUploads,
    Abort,
}

/// Holds one call of the store until the test lets it go on.
pub struct Gate {
    entered: Arc<Notify>,
    release: Arc<Notify>,
}

impl Gate {
    pub async fn wait_entered(&self) {
        self.entered.notified().await;
    }

    pub fn release(&self) {
        self.release.notify_one();
    }
}

#[derive(Default)]
struct State {
    /// Each object and each open upload with the time a listing gives for it.
    objects: BTreeMap<String, Option<i64>>,
    uploads: BTreeMap<OpenUpload, Option<i64>>,
    calls: Vec<StoreCall>,
    failures: HashMap<CallKind, usize>,
    /// Listings of exactly this prefix that fail.
    list_failures: HashMap<String, usize>,
    /// Keys a listing of the named prefix returns although they lie outside it.
    stray_objects: Vec<(String, String)>,
    stray_uploads: Vec<(String, OpenUpload)>,
    gate: Option<(CallKind, Arc<Notify>, Arc<Notify>)>,
    list_delay: Duration,
}

/// The time a store gives for something that was written `age` ago.
pub fn ago(age: Duration) -> Option<i64> {
    let since_1970 = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    Some(i64::try_from((since_1970 - age).as_millis()).unwrap())
}

/// A time that is old enough for a recording the database does not know.
pub fn long_ago() -> Option<i64> {
    ago(Duration::from_secs(97 * 60 * 60))
}

/// Lists in pages of two, so every test with three objects also walks the pages.
const PAGE_SIZE: usize = 2;

#[derive(Default)]
pub struct FakePurgeStore {
    state: Mutex<State>,
}

impl FakePurgeStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Stores an object that was written just now.
    pub fn put(&self, key: &str) {
        self.put_at(key, ago(Duration::ZERO));
    }

    /// Stores an object for which the listings give `modified_ms`.
    pub fn put_at(&self, key: &str, modified_ms: Option<i64>) {
        let mut st = self.state.lock().unwrap();
        st.objects.insert(key.to_owned(), modified_ms);
    }

    /// Opens an upload just now.
    pub fn open_upload(&self, key: &str, upload_id: &str) {
        self.open_upload_at(key, upload_id, ago(Duration::ZERO));
    }

    /// Opens an upload for which the listings give `started_ms`.
    pub fn open_upload_at(&self, key: &str, upload_id: &str, started_ms: Option<i64>) {
        let upload = OpenUpload {
            key: key.to_owned(),
            upload_id: upload_id.to_owned(),
        };
        let mut st = self.state.lock().unwrap();
        st.uploads.insert(upload, started_ms);
    }

    /// Makes every listing call take at least `delay`.
    pub fn delay_lists(&self, delay: Duration) {
        self.state.lock().unwrap().list_delay = delay;
    }

    /// Makes every listing of `listed_prefix` also return `key`, an object that is stored
    /// somewhere else.
    pub fn list_stray_object(&self, listed_prefix: &str, key: &str) {
        let mut st = self.state.lock().unwrap();
        st.objects.insert(key.to_owned(), ago(Duration::ZERO));
        st.stray_objects
            .push((listed_prefix.to_owned(), key.to_owned()));
    }

    /// Makes every upload listing of `listed_prefix` also return an upload of `key`, which lies
    /// somewhere else.
    pub fn list_stray_upload(&self, listed_prefix: &str, key: &str, upload_id: &str) {
        let upload = OpenUpload {
            key: key.to_owned(),
            upload_id: upload_id.to_owned(),
        };
        let mut st = self.state.lock().unwrap();
        st.uploads.insert(upload.clone(), ago(Duration::ZERO));
        st.stray_uploads.push((listed_prefix.to_owned(), upload));
    }

    /// The next `times` calls of this kind fail.
    pub fn fail_next(&self, kind: CallKind, times: usize) {
        self.state.lock().unwrap().failures.insert(kind, times);
    }

    /// The next `times` object listings of exactly `prefix` fail.
    pub fn fail_lists_of(&self, prefix: &str, times: usize) {
        let mut st = self.state.lock().unwrap();
        st.list_failures.insert(prefix.to_owned(), times);
    }

    pub fn remove_object(&self, key: &str) {
        self.state.lock().unwrap().objects.remove(key);
    }

    /// The next call of this kind waits at the gate.
    pub fn gate_next(&self, kind: CallKind) -> Gate {
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        self.state.lock().unwrap().gate = Some((kind, entered.clone(), release.clone()));
        Gate { entered, release }
    }

    pub fn has_object(&self, key: &str) -> bool {
        self.state.lock().unwrap().objects.contains_key(key)
    }

    pub fn has_upload(&self, key: &str) -> bool {
        let st = self.state.lock().unwrap();
        st.uploads.keys().any(|upload| upload.key == key)
    }

    /// Every object and every open upload whose key begins with `prefix`.
    pub fn left_under(&self, prefix: &str) -> Vec<String> {
        let st = self.state.lock().unwrap();
        st.objects
            .keys()
            .filter(|key| key.starts_with(prefix))
            .cloned()
            .chain(
                st.uploads
                    .keys()
                    .filter(|upload| upload.key.starts_with(prefix))
                    .map(|upload| format!("upload of {}", upload.key)),
            )
            .collect()
    }

    pub fn calls(&self) -> Vec<StoreCall> {
        self.state.lock().unwrap().calls.clone()
    }

    /// Whether any delete or abort named `key`.
    pub fn was_removed(&self, key: &str) -> bool {
        self.calls().iter().any(|call| match call {
            StoreCall::Delete { key: named } | StoreCall::Abort { key: named, .. } => named == key,
            StoreCall::List { .. } | StoreCall::ListUploads { .. } => false,
        })
    }

    /// Records the call, waits at its gate and takes its scripted failure.
    async fn enter(&self, kind: CallKind, call: StoreCall) -> Result<(), RecordingStoreError> {
        let (gate, delay) = {
            let mut st = self.state.lock().unwrap();
            st.calls.push(call);
            let is_gated = matches!(&st.gate, Some((gated, ..)) if *gated == kind);
            let delay = match kind {
                CallKind::List | CallKind::ListUploads => st.list_delay,
                CallKind::Delete | CallKind::Abort => Duration::ZERO,
            };
            (if is_gated { st.gate.take() } else { None }, delay)
        };
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        if let Some((_, entered, release)) = gate {
            entered.notify_one();
            release.notified().await;
        }
        let mut st = self.state.lock().unwrap();
        match st.failures.get_mut(&kind) {
            Some(left) if *left > 0 => {
                *left -= 1;
                Err(RecordingStoreError::Unavailable("scripted".to_owned()))
            }
            _ => Ok(()),
        }
    }
}

impl RecordingPurgeStore for FakePurgeStore {
    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
        continuation: Option<&'a str>,
    ) -> BoxFuture<'a, Result<PurgeObjectPage, RecordingStoreError>> {
        Box::pin(async move {
            let call = StoreCall::List {
                prefix: prefix.to_owned(),
            };
            self.enter(CallKind::List, call).await?;
            let mut st = self.state.lock().unwrap();
            if let Some(left) = st.list_failures.get_mut(prefix).filter(|left| **left > 0) {
                *left -= 1;
                return Err(RecordingStoreError::Unavailable("scripted".to_owned()));
            }
            let mut rest = st
                .objects
                .iter()
                .filter(|(key, _)| key.starts_with(prefix))
                .filter(|(key, _)| continuation.is_none_or(|after| key.as_str() > after))
                .map(|(key, modified_ms)| (key.clone(), *modified_ms));
            let mut objects: Vec<_> = rest.by_ref().take(PAGE_SIZE).collect();
            let next = match (rest.next(), objects.last()) {
                (Some(_more), Some((last, _))) => Some(last.clone()),
                _ => None,
            };
            if continuation.is_none() {
                objects.extend(
                    st.stray_objects
                        .iter()
                        .filter(|(listed, _)| listed == prefix)
                        .map(|(_, key)| (key.clone(), None)),
                );
            }
            Ok(PurgeObjectPage { objects, next })
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), RecordingStoreError>> {
        Box::pin(async move {
            let call = StoreCall::Delete {
                key: key.to_owned(),
            };
            self.enter(CallKind::Delete, call).await?;
            self.state.lock().unwrap().objects.remove(key);
            Ok(())
        })
    }

    fn list_multipart_uploads<'a>(
        &'a self,
        prefix: &'a str,
        after: Option<&'a OpenUpload>,
    ) -> BoxFuture<'a, Result<OpenUploadsPage, RecordingStoreError>> {
        Box::pin(async move {
            let call = StoreCall::ListUploads {
                prefix: prefix.to_owned(),
            };
            self.enter(CallKind::ListUploads, call).await?;
            let st = self.state.lock().unwrap();
            let mut rest = st
                .uploads
                .iter()
                .filter(|(upload, _)| upload.key.starts_with(prefix))
                .filter(|(upload, _)| after.is_none_or(|after| *upload > after))
                .map(|(upload, started_ms)| (upload.clone(), *started_ms));
            let mut uploads: Vec<_> = rest.by_ref().take(PAGE_SIZE).collect();
            let next = match (rest.next(), uploads.last()) {
                (Some(_more), Some((last, _))) => Some(last.clone()),
                _ => None,
            };
            if after.is_none() {
                uploads.extend(
                    st.stray_uploads
                        .iter()
                        .filter(|(listed, _)| listed == prefix)
                        .map(|(_, upload)| (upload.clone(), None)),
                );
            }
            Ok(OpenUploadsPage { uploads, next })
        })
    }

    fn abort_multipart<'a>(
        &'a self,
        key: &'a str,
        upload_id: &'a str,
    ) -> BoxFuture<'a, Result<(), RecordingStoreError>> {
        Box::pin(async move {
            let call = StoreCall::Abort {
                key: key.to_owned(),
                upload_id: upload_id.to_owned(),
            };
            self.enter(CallKind::Abort, call).await?;
            self.state.lock().unwrap().uploads.remove(&OpenUpload {
                key: key.to_owned(),
                upload_id: upload_id.to_owned(),
            });
            Ok(())
        })
    }
}

pub fn purge_deps(pool: &PgPool, store: &Arc<FakePurgeStore>) -> RecordingPurgeDeps {
    RecordingPurgeDeps {
        pool: pool.clone(),
        store: store.clone(),
    }
}

/// One pass that got the lock.
pub async fn pass(deps: &RecordingPurgeDeps) -> PurgeReport {
    let report = purge_once(deps).await.unwrap();
    assert!(!report.skipped_locked, "nobody else holds the lock");
    report
}

pub fn log_prefix(org_id: Uuid, recording_id: Uuid) -> String {
    format!(
        "recording-logs/{}/{}/",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

pub fn log_key(org_id: Uuid, recording_id: Uuid, fence: i64, seq: i32) -> String {
    format!(
        "{}{fence:010}-{seq:06}.mlog",
        log_prefix(org_id, recording_id)
    )
}

/// The prefix of every file name of a recording, the other recorder's included.
pub fn output_prefix(org_id: Uuid, recording_id: Uuid) -> String {
    format!(
        "egress/{}/{}.",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

/// The name the other recorder writes its file to.
pub fn plain_key(org_id: Uuid, recording_id: Uuid) -> String {
    format!("{}mp4", output_prefix(org_id, recording_id))
}

/// What a recording that was captured and put together twice leaves in the store: two log
/// objects, an open log upload, the files of the runs 1 and 2 and an open upload of run 3.
/// Returns the keys of the two files.
pub fn seed_leftovers(
    store: &FakePurgeStore,
    org_id: Uuid,
    recording_id: Uuid,
) -> (String, String) {
    store.put(&log_key(org_id, recording_id, 1, 0));
    store.put(&log_key(org_id, recording_id, 1, 1));
    store.put(&log_key(org_id, recording_id, 2, 0));
    store.open_upload(&log_key(org_id, recording_id, 2, 1), "log-upload");
    let first = recording_output_key(org_id, recording_id, 1);
    let second = recording_output_key(org_id, recording_id, 2);
    store.put(&first);
    store.put(&second);
    store.open_upload(&recording_output_key(org_id, recording_id, 3), "run-upload");
    (first, second)
}

/// Everything the store still holds of a recording under its two prefixes.
pub fn left_of(store: &FakePurgeStore, org_id: Uuid, recording_id: Uuid) -> Vec<String> {
    let mut left = store.left_under(&log_prefix(org_id, recording_id));
    left.extend(store.left_under(&output_prefix(org_id, recording_id)));
    left
}

/// A `rust` recording that is `ready`: run `fence` wrote its file, and a blob owns it. Returns
/// the recording and its blob.
pub async fn ready_recording(pool: &PgPool, fix: &RecordingFixture, fence: i64) -> (Uuid, Uuid) {
    let id = composed_recording(pool, fix, fence).await;
    let deps = make_deps(pool.clone(), FakeRecordingBlobStore::new());
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Ready);
    let blob_id: Uuid = sqlx::query_scalar("SELECT blob_id FROM meeting_recordings WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap();
    (id, blob_id)
}

/// Lets the row have its next turn now.
pub async fn make_due(pool: &PgPool, recording_id: Uuid) {
    sqlx::query("UPDATE meeting_recording_purges SET next_at = now() WHERE recording_id = $1")
        .bind(recording_id)
        .execute(pool)
        .await
        .unwrap();
}

/// Moves the clock of one row: it was written `hours` earlier than it says.
pub async fn written_hours_ago(pool: &PgPool, recording_id: Uuid, hours: i32) {
    sqlx::query(
        "UPDATE meeting_recording_purges \
         SET armed_at = armed_at - make_interval(hours => $2) WHERE recording_id = $1",
    )
    .bind(recording_id)
    .bind(hours)
    .execute(pool)
    .await
    .unwrap();
}

/// Seconds until the row's next turn.
pub async fn next_turn_in_secs(pool: &PgPool, recording_id: Uuid) -> f64 {
    sqlx::query_scalar(
        "SELECT extract(epoch FROM next_at - now())::float8 \
         FROM meeting_recording_purges WHERE recording_id = $1",
    )
    .bind(recording_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

pub async fn reclaim_jobs_of(pool: &PgPool, blob_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE kind = 'blob.reclaim' AND payload->>'blobId' = $1",
    )
    .bind(blob_id.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Keeps the log lines of this crate that are written on the test's thread, one string each:
/// the level, then every field as `name=value`.
#[derive(Clone, Default)]
pub struct LogLines(Arc<Mutex<Vec<String>>>);

/// Ends the keeping when it is dropped.
pub struct LogLinesGuard {
    _default: tracing::subscriber::DefaultGuard,
    _second: tracing::Dispatch,
}

impl LogLines {
    pub fn keep(&self) -> LogLinesGuard {
        // With only one subscriber, `tracing` asks the thread that first reaches a log line whether
        // anybody wants it, and that can be the thread of another test.
        LogLinesGuard {
            _second: tracing::Dispatch::new(self.clone()),
            _default: tracing::subscriber::set_default(self.clone()),
        }
    }

    pub fn with(&self, message: &str) -> Vec<String> {
        let lines = self.0.lock().unwrap();
        lines
            .iter()
            .filter(|line| line.contains(message))
            .cloned()
            .collect()
    }
}

impl tracing::Subscriber for LogLines {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        metadata.target().starts_with("achilles_meetings")
    }

    fn new_span(&self, _span: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }

    fn record(&self, _span: &tracing::span::Id, _values: &tracing::span::Record<'_>) {}

    fn record_follows_from(&self, _span: &tracing::span::Id, _follows: &tracing::span::Id) {}

    fn event(&self, event: &tracing::Event<'_>) {
        struct Fields(String);
        impl tracing::field::Visit for Fields {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                self.0.push_str(&format!("{}={value:?} ", field.name()));
            }
        }
        let mut fields = Fields(format!("{} ", event.metadata().level()));
        event.record(&mut fields);
        self.0.lock().unwrap().push(fields.0);
    }

    fn enter(&self, _span: &tracing::span::Id) {}

    fn exit(&self, _span: &tracing::span::Id) {}
}
