//! The stand-ins a test drives: an in-memory object store, a child and an importer.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_blobs::{BoxFuture, ObjectStore, StoreError, VerifiedObject};
use achilles_core::asset_kind::AssetKind;
use achilles_office::{
    ChildLimits, Dropped, ImportContext, ImportPayload, OfficeError, OfficeFormat, OfficeImporter,
    OfficePermit, PreparedDocument,
};
use achilles_server::office::ImportChild;
use tokio::sync::Semaphore;

/// Object keys and their bytes.
#[derive(Clone, Default)]
pub struct MemStore {
    pub objects: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    /// How many of the next reads fail.
    pub failing_reads: Arc<AtomicUsize>,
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
    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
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
