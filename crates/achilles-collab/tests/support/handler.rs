//! The test handler: the Docs rules the room tests need, written here so the room tests do not
//! depend on the Docs codec. The root is `default` (an XML fragment). Each top-level block must be
//! a `paragraph` with text children only; an element named `bad` is refused like any other
//! non-paragraph; a paragraph's `ref` attribute is a blob id the room must check. Its limits, its
//! blob check and a one-shot panic are set by the test.

use std::any::Any;
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, PoisonError};

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{
    BlobCheckError, BoxFuture, Changes, CompactionExtractor, CrdtAssetHandler, ExtractError,
    ExtractedContent, HandlerLimits, HandlerViolation, RootKind, WireUpdate,
};
use uuid::Uuid;
use yrs::updates::encoder::Encode;
use yrs::{Any as YAny, Doc, Out, ReadTxn, Transact, Xml, XmlFragment, XmlOut};

/// The one root every test update writes to.
pub const ROOT: &str = "default";

pub struct TestHandler {
    limits: HandlerLimits,
    blob_result: Mutex<Result<(), BlobCheckError>>,
    blob_checks: AtomicUsize,
    panic_next: AtomicBool,
    panic_next_blob_check: AtomicBool,
    refuse_next_check: AtomicBool,
    check_svs: Mutex<Vec<Vec<u8>>>,
    blob_gate: tokio::sync::watch::Sender<bool>,
    blob_entered: tokio::sync::watch::Sender<usize>,
}

impl TestHandler {
    /// The Docs limits: 1,048,576 bytes an update, 8,388,608 bytes a document.
    pub fn new() -> Self {
        Self::with_limits(1_048_576, 8_388_608)
    }

    /// The given limits, in bytes.
    pub fn with_limits(max_update_bytes: usize, max_document_bytes: usize) -> Self {
        Self {
            limits: HandlerLimits {
                max_update_bytes,
                max_document_bytes,
            },
            blob_result: Mutex::new(Ok(())),
            blob_checks: AtomicUsize::new(0),
            panic_next: AtomicBool::new(false),
            panic_next_blob_check: AtomicBool::new(false),
            refuse_next_check: AtomicBool::new(false),
            check_svs: Mutex::new(Vec::new()),
            blob_gate: tokio::sync::watch::channel(true).0,
            blob_entered: tokio::sync::watch::channel(0).0,
        }
    }

    /// Sets what every blob check answers from now on.
    pub fn set_blob_result(&self, result: Result<(), BlobCheckError>) {
        *self
            .blob_result
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = result;
    }

    /// How many blob checks the room ran.
    pub fn blob_checks(&self) -> usize {
        self.blob_checks.load(Ordering::SeqCst)
    }

    /// The running blob-check count as a level-triggered signal: a receiver reads the latest
    /// count, including checks that entered before it subscribed.
    pub fn blob_check_entered(&self) -> tokio::sync::watch::Receiver<usize> {
        self.blob_entered.subscribe()
    }

    /// The next `validate_changes` panics. Only that one call panics.
    pub fn panic_next_validation(&self) {
        self.panic_next.store(true, Ordering::SeqCst);
    }

    /// The next blob check panics instead of answering. Only that one call panics.
    pub fn panic_next_blob_check(&self) {
        self.panic_next_blob_check.store(true, Ordering::SeqCst);
    }

    /// The next `check_update` refuses. Only that one call refuses.
    pub fn refuse_next_check_update(&self) {
        self.refuse_next_check.store(true, Ordering::SeqCst);
    }

    /// The encoded document state vectors `check_update` saw, in call order.
    pub fn check_update_svs(&self) -> Vec<Vec<u8>> {
        self.check_svs
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Holds every blob check open until `release_blob_checks`.
    pub fn hold_blob_checks(&self) {
        self.blob_gate.send_replace(false);
    }

    /// Lets held blob checks and every later check through.
    pub fn release_blob_checks(&self) {
        self.blob_gate.send_replace(true);
    }
}

impl Default for TestHandler {
    fn default() -> Self {
        Self::new()
    }
}

impl CompactionExtractor for TestHandler {
    fn kind(&self) -> AssetKind {
        AssetKind::Doc
    }

    fn extract(&self, _doc: &Doc) -> Result<ExtractedContent, ExtractError> {
        Ok(ExtractedContent::default())
    }
}

impl CrdtAssetHandler for TestHandler {
    fn limits(&self) -> HandlerLimits {
        self.limits
    }

    fn roots(&self) -> &'static [(&'static str, RootKind)] {
        &[(ROOT, RootKind::XmlFragment)]
    }

    fn room_state(&self, _doc: &Doc) -> Box<dyn Any + Send> {
        Box::new(())
    }

    fn check_update(
        &self,
        doc: &Doc,
        _update: &WireUpdate,
        _state: &mut (dyn Any + Send),
    ) -> Result<(), HandlerViolation> {
        let sv = doc.transact().state_vector().encode_v1();
        self.check_svs
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(sv);
        if self.refuse_next_check.swap(false, Ordering::SeqCst) {
            return Err(HandlerViolation::Structural);
        }
        Ok(())
    }

    fn validate_changes(
        &self,
        doc: &Doc,
        changes: &Changes,
        _state: &mut (dyn Any + Send),
    ) -> Result<BTreeSet<Uuid>, HandlerViolation> {
        if self.panic_next.swap(false, Ordering::SeqCst) {
            panic!("the test handler panics on purpose");
        }
        if !changes.new_roots.is_empty()
            || changes
                .changed_roots
                .iter()
                .any(|root| root.as_str() != ROOT)
        {
            return Err(HandlerViolation::Structural);
        }
        let txn = doc.transact();
        let Some(fragment) = txn.get_xml_fragment(ROOT) else {
            return Ok(BTreeSet::new());
        };
        let mut blobs = BTreeSet::new();
        for child in fragment.children(&txn) {
            let XmlOut::Element(block) = child else {
                return Err(HandlerViolation::Structural);
            };
            if block.tag().as_ref() != "paragraph" {
                return Err(HandlerViolation::Structural);
            }
            if let Some(Out::Any(YAny::String(reference))) = block.get_attribute(&txn, "ref") {
                let id = Uuid::parse_str(&reference).map_err(|_| HandlerViolation::Structural)?;
                blobs.insert(id);
            }
            for inner in block.children(&txn) {
                if !matches!(inner, XmlOut::Text(_)) {
                    return Err(HandlerViolation::Structural);
                }
            }
        }
        Ok(blobs)
    }

    fn check_blobs<'a>(
        &'a self,
        _org_id: Uuid,
        _ids: &'a BTreeSet<Uuid>,
    ) -> BoxFuture<'a, Result<(), BlobCheckError>> {
        Box::pin(async move {
            let checks = self.blob_checks.fetch_add(1, Ordering::SeqCst) + 1;
            let _ = self.blob_entered.send_replace(checks);
            if self.panic_next_blob_check.swap(false, Ordering::SeqCst) {
                panic!("the test handler's blob check panics on purpose");
            }
            let mut gate = self.blob_gate.subscribe();
            let _ = gate.wait_for(|open| *open).await;
            *self
                .blob_result
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
        })
    }
}
