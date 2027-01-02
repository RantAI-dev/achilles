//! Office imports (docs/ARCHITECTURE.md §4.6): the routes under `/v1/office/imports`, the worker
//! loop that runs the queued jobs, and the one handler that turns a file into an asset. And the
//! export of a stored sheet.
//!
//! The job rows, their leases and their settlement live in `achilles-office`. A format plugs in
//! as an `OfficeImporter` in the registry [`OfficeImports`] is built with.
//!
//! [`pictures::export_pictures`] is how the pictures of an asset reach an export, and
//! [`exports::store_export`] how a finished export reaches a person.

pub(crate) mod boot;
mod child;
pub mod exports;
mod handler;
mod import_pictures;
pub mod pictures;
mod routes;
mod sheet_export;
mod worker;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use achilles_blobs::{BlobQuotaGuard, BlobService, CommitSeam, ObjectStore};
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::CrdtStore;
use achilles_office::jobs::ClaimedImport;
use achilles_office::{
    OfficeError, OfficeFormat, OfficeImportJobView, OfficeImportService, OfficeImporters,
    OfficeSemaphore,
};
use achilles_workspace::WorkspaceService;
use sqlx::PgPool;
use tokio::sync::Notify;
use uuid::Uuid;

pub use boot::Loop as ImportLoop;
pub use boot::registered as registered_importers;
pub use child::ImportChild;
pub(crate) use routes::router;
pub(crate) use sheet_export::router as sheet_export_router;
pub use worker::run_import_loop;

/// OpenAPI paths and schemas of the Office routes.
pub(crate) fn openapi() -> utoipa::openapi::OpenApi {
    let mut doc = routes::openapi();
    doc.merge(sheet_export::openapi());
    doc
}

/// The capability announced when at least one format can be imported.
pub(crate) const CAPABILITY: &str = "office.import";

/// The capability announced when a Doc can be downloaded as a Word file.
pub(crate) const DOCS_EXPORT_CAPABILITY: &str = "docs.export";

/// The capability announced when a sheet can be downloaded as a file.
pub(crate) const SHEETS_EXPORT_CAPABILITY: &str = "sheets.export";

/// A claim lasts longer than the reading of the source, the child and the packing of the document
/// together. The phase that stores pictures extends it, so only a lost job expires.
const LEASE: Duration = Duration::from_secs(180);

/// What the import routes and the worker loop share.
pub struct OfficeImportsParts {
    pub pool: PgPool,
    pub quota_guard: Arc<dyn BlobQuotaGuard>,
    /// Where the pictures of an imported file are stored.
    pub blobs: Arc<BlobService>,
    pub semaphore: Arc<OfficeSemaphore>,
    pub importers: OfficeImporters,
    pub child: Arc<dyn ImportChild>,
    pub store: Arc<dyn ObjectStore>,
    pub workspace: WorkspaceService,
    pub crdt: Arc<CrdtStore>,
    /// The largest document of each kind an import may make, as its room accepts it.
    pub document_limits: HashMap<AssetKind, usize>,
}

/// The import service and everything its handler needs.
pub struct OfficeImports {
    service: OfficeImportService,
    importers: OfficeImporters,
    child: Arc<dyn ImportChild>,
    store: Arc<dyn ObjectStore>,
    pool: PgPool,
    quota_guard: Arc<dyn BlobQuotaGuard>,
    blobs: Arc<BlobService>,
    workspace: WorkspaceService,
    crdt: Arc<CrdtStore>,
    document_limits: HashMap<AssetKind, usize>,
    /// How long one run may spend storing pictures.
    picture_phase: Duration,
    /// Wakes the loop when a job was queued.
    wake: Notify,
    outbox_wake: Option<Arc<Notify>>,
}

impl OfficeImports {
    #[must_use]
    pub fn new(parts: OfficeImportsParts) -> Self {
        let quota_guard = Arc::clone(&parts.quota_guard);
        let service = OfficeImportService::new(
            parts.pool.clone(),
            parts.semaphore,
            parts.quota_guard,
            LEASE,
        )
        .retrying();
        Self {
            service,
            importers: parts.importers,
            child: parts.child,
            store: parts.store,
            pool: parts.pool,
            quota_guard,
            blobs: parts.blobs,
            workspace: parts.workspace,
            crdt: parts.crdt,
            document_limits: parts.document_limits,
            picture_phase: import_pictures::PICTURE_PHASE,
            wake: Notify::new(),
            outbox_wake: None,
        }
    }

    /// Lets a test lose the answer of a settlement's commit. Production never sets it.
    #[doc(hidden)]
    #[must_use]
    pub fn with_commit_seam_for_test(mut self, seam: CommitSeam) -> Self {
        self.service = self.service.with_commit_seam_for_test(seam);
        self
    }

    /// Lets a test end a claim, or the time for the pictures, without waiting for the real ones.
    #[doc(hidden)]
    #[must_use]
    pub fn with_picture_timing_for_test(
        mut self,
        lease: Duration,
        picture_phase: Duration,
    ) -> Self {
        self.service = self.service.with_lease_for_test(lease);
        self.picture_phase = picture_phase;
        self
    }

    /// Wakes the outbox dispatcher after an import made its asset.
    #[must_use]
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    /// Takes the next job that may run, with the slot it runs in. Every known format is
    /// claimed, offered or not, so a job queued before its kind closed ends failed here
    /// instead of waiting for a server that imports it again.
    async fn claim(&self) -> Option<ClaimedImport> {
        let formats: Vec<&str> = OfficeFormat::ALL
            .iter()
            .map(|format| format.as_str())
            .collect();
        match self.service.claim_next(&formats).await {
            Ok(claimed) => claimed,
            Err(error) => {
                tracing::error!(%error, "claiming an office import job failed");
                None
            }
        }
    }

    /// Runs one claimed job to its settlement.
    async fn run(
        self: Arc<Self>,
        claimed: ClaimedImport,
    ) -> Result<OfficeImportJobView, OfficeError> {
        let job_id: Uuid = claimed.job.id;
        let run = handler::ImportRun::new(Arc::clone(&self), Arc::clone(&claimed.hold));
        let outcome = self.service.run_claimed(claimed, &run).await;
        run.settled(&outcome);
        match &outcome {
            Ok(view) if view.result_asset_id.is_some() => {
                if let Some(wake) = &self.outbox_wake {
                    wake.notify_one();
                }
            }
            Ok(_) => {}
            Err(error) => {
                tracing::error!(%job_id, %error, "settling an office import job failed");
            }
        }
        outcome
    }

    /// Claims one job and runs it to its end. `None` when nothing may run now.
    pub async fn run_next(self: Arc<Self>) -> Option<Result<OfficeImportJobView, OfficeError>> {
        let claimed = self.claim().await?;
        Some(self.run(claimed).await)
    }

    /// Puts jobs whose server was lost back in the queue, or ends them when they were tried
    /// before.
    pub async fn recover(&self) {
        if let Err(error) = self.service.recover_expired().await {
            tracing::error!(%error, "recovering office import jobs failed");
        }
    }
}
