//! The stand-ins a test drives: an in-memory object store, a child and an importer.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_blobs::{BoxFuture, ObjectStore, StoreError, VerifiedObject};
use achilles_core::asset_kind::AssetKind;
use achilles_office::{
    ChildLimits, Dropped, ImportContext, ImportPayload, ImportPicture, OfficeError, OfficeFormat,
    OfficeImporter, OfficePermit, PreparedDocument,
};
use achilles_server::office::ImportChild;
use bytes::Bytes;
use tokio::sync::Semaphore;
use uuid::Uuid;

/// Object keys and their bytes.
#[derive(Clone, Default)]
pub struct MemStore {
    pub objects: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    /// How many of the next reads fail.
    pub failing_reads: Arc<AtomicUsize>,
    pub puts: Arc<Puts>,
    pub failing_deletes: Arc<AtomicBool>,
}

/// What the writes of the store do, counted from 1.
pub struct Puts {
    pub started: AtomicUsize,
    failing: Mutex<HashSet<usize>>,
    held: Mutex<Option<usize>>,
    /// Gets a permit when the held write starts.
    pub entered: Semaphore,
    released: Semaphore,
}

impl Default for Puts {
    fn default() -> Self {
        Self {
            started: AtomicUsize::new(0),
            failing: Mutex::default(),
            held: Mutex::new(None),
            entered: Semaphore::new(0),
            released: Semaphore::new(0),
        }
    }
}

impl Puts {
    pub fn fail(&self, nth: usize) {
        self.failing.lock().unwrap().insert(nth);
    }

    /// The `nth` write waits for [`Self::release`].
    pub fn hold(&self, nth: usize) {
        *self.held.lock().unwrap() = Some(nth);
    }

    pub fn release(&self) {
        self.released.add_permits(1);
    }

    pub async fn started_holding(&self) {
        bounded(&self.entered, "no write was held").await;
    }
}

impl ObjectStore for MemStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async move {
            let objects = self.objects.lock().unwrap();
            Ok(objects.get(key).map(|bytes| bytes.len() as u64))
        })
    }
    fn copy<'a>(&'a self, _from: &'a str, _to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }
    fn read_verified<'a>(
        &'a self,
        _key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }
    fn read_head<'a>(
        &'a self,
        key: &'a str,
        max: usize,
    ) -> BoxFuture<'a, Result<Vec<u8>, StoreError>> {
        Box::pin(async move {
            let failing = |left: usize| left.checked_sub(1);
            let order = Ordering::SeqCst;
            if self
                .failing_reads
                .fetch_update(order, order, failing)
                .is_ok()
            {
                return Err(StoreError::Missing);
            }
            let objects = self.objects.lock().unwrap();
            let bytes = objects.get(key).ok_or(StoreError::Missing)?;
            Ok(bytes.iter().copied().take(max).collect())
        })
    }
    fn put<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        _content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let nth = self.puts.started.fetch_add(1, Ordering::SeqCst) + 1;
            let held = *self.puts.held.lock().unwrap() == Some(nth);
            if held {
                self.puts.entered.add_permits(1);
                bounded(&self.puts.released, "a held write was never released").await;
            }
            if self.puts.failing.lock().unwrap().contains(&nth) {
                return Err(StoreError::Upstream("the store is down".to_owned()));
            }
            self.objects
                .lock()
                .unwrap()
                .insert(key.to_owned(), bytes.to_vec());
            Ok(())
        })
    }
    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            if self.failing_deletes.load(Ordering::SeqCst) {
                return Err(StoreError::Upstream("the store is down".to_owned()));
            }
            self.objects.lock().unwrap().remove(key);
            Ok(())
        })
    }
}

/// The child process, driven by the test: it may be held until released, and may be told how to
/// fail. It answers with a small workbook otherwise.
pub struct FakeChild {
    holding: Mutex<bool>,
    released: Semaphore,
    failures: Mutex<VecDeque<OfficeError>>,
    /// Gets a permit each time a run starts.
    pub entered: Semaphore,
    pub runs: AtomicUsize,
    /// Runs whose caller dropped them before they answered.
    pub abandoned: AtomicUsize,
    /// Where the bytes the last run was given lie.
    pub input_at: AtomicUsize,
    /// Where the bytes the importer read lie.
    pub source_at: AtomicUsize,
}

impl Default for FakeChild {
    fn default() -> Self {
        Self {
            holding: Mutex::new(false),
            released: Semaphore::new(0),
            failures: Mutex::default(),
            entered: Semaphore::new(0),
            runs: AtomicUsize::new(0),
            abandoned: AtomicUsize::new(0),
            input_at: AtomicUsize::new(0),
            source_at: AtomicUsize::new(0),
        }
    }
}

impl FakeChild {
    /// Every later run waits for [`Self::release`].
    pub fn hold(&self) {
        *self.holding.lock().unwrap() = true;
    }

    /// Lets `runs` held runs answer, and no longer holds new ones.
    pub fn release(&self, runs: usize) {
        *self.holding.lock().unwrap() = false;
        self.released.add_permits(runs);
    }

    pub fn fail(&self, error: OfficeError) {
        self.failures.lock().unwrap().push_back(error);
    }

    pub async fn started(&self) {
        bounded(&self.entered, "no run started").await;
    }
}

/// A broken rule must fail its test, not leave it waiting for a run that never comes.
async fn bounded(semaphore: &Semaphore, stuck: &str) {
    tokio::time::timeout(Duration::from_secs(30), semaphore.acquire())
        .await
        .expect(stuck)
        .unwrap()
        .forget();
}

struct Abandoned<'a>(Option<&'a AtomicUsize>);

impl Drop for Abandoned<'_> {
    fn drop(&mut self) {
        if let Some(count) = self.0 {
            count.fetch_add(1, Ordering::SeqCst);
        }
    }
}

impl ImportChild for FakeChild {
    fn run<'a>(
        &'a self,
        _hold: Arc<OfficePermit>,
        _task: &'static str,
        _format: OfficeFormat,
        input: Arc<Vec<u8>>,
        _limits: ChildLimits,
    ) -> achilles_db::BoxFuture<'a, Result<Vec<u8>, OfficeError>> {
        Box::pin(async move {
            self.runs.fetch_add(1, Ordering::SeqCst);
            self.input_at.store(input.as_ptr().addr(), Ordering::SeqCst);
            let mut abandoned = Abandoned(Some(&self.abandoned));
            let held = *self.holding.lock().unwrap();
            self.entered.add_permits(1);
            if held {
                bounded(&self.released, "a held run was never released").await;
            }
            abandoned.0 = None;
            if let Some(error) = self.failures.lock().unwrap().pop_front() {
                return Err(error);
            }
            ImportPayload {
                dropped: vec![Dropped::new("charts", 3)],
                payload: achilles_sheets::SEED.to_vec(),
            }
            .encode()
        })
    }
}

/// Takes the child's payload as the document and notes what source it was given.
pub struct StubImporter(pub Arc<FakeChild>);

impl OfficeImporter for StubImporter {
    fn asset_kind(&self) -> AssetKind {
        AssetKind::Sheet
    }

    fn task(&self) -> &'static str {
        "stub"
    }

    fn prepare<'a>(
        &'a self,
        _context: ImportContext,
        answer: ImportPayload,
        source: &'a [u8],
    ) -> achilles_db::BoxFuture<'a, Result<PreparedDocument, OfficeError>> {
        self.0
            .source_at
            .store(source.as_ptr().addr(), Ordering::SeqCst);
        Box::pin(async move {
            Ok(PreparedDocument {
                update: answer.payload,
                dropped: answer.dropped,
                pictures: Vec::new(),
            })
        })
    }

    fn limits(&self) -> ChildLimits {
        ChildLimits {
            wall: Duration::from_secs(60),
            heap_bytes: 1 << 28,
            output_bytes: 1 << 24,
        }
    }
}

/// The bytes of one picture, and its id when the test forces one.
type Part = (Option<Uuid>, Arc<Vec<u8>>);

/// What the pictures format names on its next run.
#[derive(Default)]
pub struct Deck {
    parts: Mutex<Vec<Part>>,
    /// The ids each prepare named.
    pub named: Mutex<Vec<Vec<Uuid>>>,
    /// The most bytes each picture was asked with.
    pub asked: Mutex<Vec<usize>>,
}

impl Deck {
    /// Pictures under fresh ids.
    pub fn show(&self, pictures: impl IntoIterator<Item = Vec<u8>>) {
        let parts = pictures.into_iter().map(|bytes| (None, Arc::new(bytes)));
        *self.parts.lock().unwrap() = parts.collect();
    }

    /// Pictures of which some name an id of the test's choosing.
    pub fn show_named(&self, parts: Vec<(Option<Uuid>, Vec<u8>)>) {
        let parts = parts.into_iter().map(|(id, bytes)| (id, Arc::new(bytes)));
        *self.parts.lock().unwrap() = parts.collect();
    }

    pub fn last_named(&self) -> Vec<Uuid> {
        self.named.lock().unwrap().last().cloned().unwrap()
    }
}

/// A slide format that shows the pictures of its [`Deck`].
pub struct DeckImporter(pub Arc<Deck>);

impl OfficeImporter for DeckImporter {
    fn asset_kind(&self) -> AssetKind {
        AssetKind::Slide
    }

    fn task(&self) -> &'static str {
        "deck"
    }

    fn limits(&self) -> ChildLimits {
        ChildLimits {
            wall: Duration::from_secs(60),
            heap_bytes: 1 << 28,
            output_bytes: 1 << 24,
        }
    }

    fn prepare<'a>(
        &'a self,
        _context: ImportContext,
        answer: ImportPayload,
        _source: &'a [u8],
    ) -> achilles_db::BoxFuture<'a, Result<PreparedDocument, OfficeError>> {
        Box::pin(async move {
            let pictures: Vec<ImportPicture> = self
                .0
                .parts
                .lock()
                .unwrap()
                .iter()
                .enumerate()
                .map(|(at, (id, _))| ImportPicture {
                    blob_id: id.unwrap_or_else(Uuid::now_v7),
                    part: at.to_string(),
                    width: 1,
                    height: 1,
                })
                .collect();
            let ids = pictures.iter().map(|picture| picture.blob_id).collect();
            self.0.named.lock().unwrap().push(ids);
            Ok(PreparedDocument {
                update: answer.payload,
                dropped: answer.dropped,
                pictures,
            })
        })
    }

    /// It does not honour `max_bytes`, so the server's own check is what a test sees.
    fn picture(
        &self,
        _source: &[u8],
        part: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, OfficeError> {
        self.0.asked.lock().unwrap().push(max_bytes);
        let at: usize = part
            .parse()
            .map_err(|_| OfficeError::Internal("an unknown part".to_owned()))?;
        let parts = self.0.parts.lock().unwrap();
        Ok(parts[at].1.as_ref().clone())
    }
}
