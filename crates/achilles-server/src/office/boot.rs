//! What boot does for imports: register the formats, keep the ones whose child answers, build the
//! service and start its loop.

use std::collections::HashMap;
use std::sync::Arc;

use achilles_blobs::{BlobQuotaGuard, BlobService, ObjectStore};
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::CrdtStore;
use achilles_office::{
    ChildLimits, OfficeError, OfficeFormat, OfficeImporter, OfficeImporters, OfficeSemaphore,
    OfficeWorker,
};
use achilles_workspace::{WorkspaceHooks, WorkspaceService};
use sqlx::PgPool;
use tokio::sync::{Notify, watch};
use tokio::task::JoinHandle;

use super::{ImportChild, OfficeImports, OfficeImportsParts, run_import_loop};

/// The child of this server and the formats it can import.
pub(crate) struct Readers {
    child: Arc<OfficeWorker>,
    importers: OfficeImporters,
}

/// A file the child reads into a new sheet. What the child answers already is the first update.
struct SheetFile;

impl OfficeImporter for SheetFile {
    fn asset_kind(&self) -> AssetKind {
        AssetKind::Sheet
    }

    fn task(&self) -> &'static str {
        achilles_sheet_files::IMPORT_SHEET
    }

    fn limits(&self) -> ChildLimits {
        achilles_sheet_files::IMPORT_SHEET_LIMITS
    }
}

/// Every format this server has an importer for.
#[must_use]
pub fn registered() -> OfficeImporters {
    // A format is added here, one `with` line each.
    OfficeImporters::new()
        .with(OfficeFormat::Csv, Arc::new(SheetFile))
        .with(OfficeFormat::Xlsx, Arc::new(SheetFile))
}

/// The child and the formats it can import, possibly none: the routes still answer then, and
/// refuse the format. `None` when the server cannot name its own program.
pub(crate) async fn readers() -> Option<Readers> {
    let child = match OfficeWorker::from_current_process() {
        Ok(child) => Arc::new(child),
        Err(error) => {
            tracing::error!(%error, "office import is off: no child program");
            return None;
        }
    };
    let importers = self_tested(&registered(), child.as_ref()).await;
    Some(Readers { child, importers })
}

/// Runs each importer's task on an empty file. A child that refuses it works; one that cannot
/// run, or dies, leaves its format out.
async fn self_tested(registered: &OfficeImporters, child: &dyn ImportChild) -> OfficeImporters {
    let semaphore = OfficeSemaphore::new(1);
    let mut usable = OfficeImporters::new();
    for format in [
        OfficeFormat::Docx,
        OfficeFormat::Xlsx,
        OfficeFormat::Pptx,
        OfficeFormat::Csv,
    ] {
        let Some(importer) = registered.get(format) else {
            continue;
        };
        let Some(permit) = semaphore.try_acquire() else {
            continue;
        };
        let answer = child
            .run(
                Arc::new(permit),
                importer.task(),
                format,
                Arc::default(),
                importer.limits(),
            )
            .await;
        match answer {
            Err(error @ (OfficeError::Internal(_) | OfficeError::Overloaded { .. })) => {
                tracing::error!(
                    format = format.as_str(),
                    %error,
                    "office import is off: the child failed its self test"
                );
            }
            _ => usable = usable.with(format, Arc::clone(importer)),
        }
    }
    usable
}

/// What the service needs from the rest of the server.
pub(crate) struct Services {
    pub pool: PgPool,
    pub quota_guard: Arc<dyn BlobQuotaGuard>,
    pub blobs: Arc<BlobService>,
    pub store: Arc<dyn ObjectStore>,
    /// The job slots of this server, which the exports take from too.
    pub semaphore: Arc<OfficeSemaphore>,
    pub workspace: WorkspaceService,
    pub crdt: Arc<CrdtStore>,
    pub document_limits: HashMap<AssetKind, usize>,
    pub outbox_wake: Arc<Notify>,
}

/// Whether any registered format still makes an open kind, so the capability is announced.
fn offers(importers: &OfficeImporters, hooks: &WorkspaceHooks) -> bool {
    OfficeFormat::ALL.iter().any(|format| {
        importers
            .get(*format)
            .is_some_and(|importer| !hooks.is_closed(importer.asset_kind()))
    })
}

impl Readers {
    /// Whether any format can be imported, so the capability is announced.
    pub(crate) fn offers_a_format(&self, hooks: &WorkspaceHooks) -> bool {
        offers(&self.importers, hooks)
    }

    /// The program the exports run their writers in.
    pub(crate) fn child(&self) -> Arc<OfficeWorker> {
        Arc::clone(&self.child)
    }

    pub(crate) fn service(self, services: Services) -> Arc<OfficeImports> {
        let parts = OfficeImportsParts {
            pool: services.pool,
            quota_guard: services.quota_guard,
            blobs: services.blobs,
            semaphore: services.semaphore,
            importers: self.importers,
            child: self.child,
            store: services.store,
            workspace: services.workspace,
            crdt: services.crdt,
            document_limits: services.document_limits,
        };
        Arc::new(OfficeImports::new(parts).with_outbox_wake(services.outbox_wake))
    }
}

/// The running loop, whenever there is a service: it recovers lost jobs also when this server can
/// import nothing, and leaves queued ones for a server that can.
pub struct Loop(Option<JoinHandle<()>>);

impl Loop {
    #[must_use]
    pub fn spawn(imports: Option<Arc<OfficeImports>>, shutdown: &watch::Sender<bool>) -> Self {
        Self(imports.map(|imports| tokio::spawn(run_import_loop(imports, shutdown.subscribe()))))
    }

    /// Waits for the loop to end after the shutdown signal.
    pub async fn stopped(self) {
        if let Some(handle) = self.0
            && let Err(error) = handle.await
        {
            tracing::error!(%error, "the office import loop ended abnormally");
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use achilles_db::BoxFuture;
    use achilles_office::OfficePermit;

    use super::*;

    struct Reader(&'static str);

    impl OfficeImporter for Reader {
        fn asset_kind(&self) -> AssetKind {
            AssetKind::Sheet
        }

        fn task(&self) -> &'static str {
            self.0
        }

        fn limits(&self) -> ChildLimits {
            ChildLimits {
                wall: std::time::Duration::from_secs(1),
                heap_bytes: 1,
                output_bytes: 1,
            }
        }
    }

    /// A program that knows the task `good` and no other.
    struct OneTask;

    impl ImportChild for OneTask {
        fn run<'a>(
            &'a self,
            _hold: Arc<OfficePermit>,
            task: &'static str,
            _format: OfficeFormat,
            _input: Arc<Vec<u8>>,
            _limits: ChildLimits,
        ) -> BoxFuture<'a, Result<Vec<u8>, OfficeError>> {
            Box::pin(async move {
                if task == "good" {
                    // It read the empty file and refused it, so it works.
                    Err(OfficeError::Invalid)
                } else {
                    Err(OfficeError::Internal("unknown task".to_owned()))
                }
            })
        }
    }

    #[test]
    fn a_format_making_only_a_closed_kind_is_not_offered() {
        let importers = OfficeImporters::new().with(OfficeFormat::Xlsx, Arc::new(Reader("good")));
        let closed = WorkspaceHooks::builder()
            .with_closed_kinds([AssetKind::Sheet])
            .build()
            .unwrap();
        assert!(!offers(&importers, &closed));
        assert!(offers(&importers, &WorkspaceHooks::default()));
        assert!(!offers(&OfficeImporters::new(), &WorkspaceHooks::default()));
    }

    #[tokio::test]
    async fn a_format_whose_child_fails_the_self_test_is_left_out() {
        let registered = OfficeImporters::new()
            .with(OfficeFormat::Xlsx, Arc::new(Reader("good")))
            .with(OfficeFormat::Docx, Arc::new(Reader("missing")));
        let usable = self_tested(&registered, &OneTask).await;
        assert!(usable.get(OfficeFormat::Xlsx).is_some());
        assert!(usable.get(OfficeFormat::Docx).is_none());
    }
}
