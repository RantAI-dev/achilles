//! The one handler of every format: read the source, run the child, let the importer prepare the
//! document, then, inside the settlement transaction, create the asset with it.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_core::asset_kind::AssetKind;
use achilles_core::request_id::RequestId;
use achilles_crdt::{CrdtError, SeedSnapshot};
use achilles_db::BoxFuture;
use achilles_office::{
    ImportContext, ImportPayload, OfficeError, OfficeFormat, OfficeImportHandler, OfficeImportJob,
    OfficePermit, PreparedImport,
};
use achilles_workspace::hooks::AssetCreateRefusal;
use achilles_workspace::{WorkspaceCaller, WorkspaceError};
use sqlx::PgConnection;
use uuid::Uuid;

use super::OfficeImports;

/// The longest the source may take to arrive from object storage.
const SOURCE_READ_TIMEOUT: Duration = Duration::from_secs(60);

/// What a caller is told to wait when object storage did not give the source.
const SOURCE_RETRY_SECS: u64 = 5;

/// One run of one job.
pub(super) struct ImportRun {
    imports: Arc<OfficeImports>,
    hold: Arc<OfficePermit>,
    /// The person as `lock_target` found them, for `commit`.
    person: Mutex<Option<WorkspaceCaller>>,
}

/// What `prepare` hands to `commit`.
struct Ready {
    kind: AssetKind,
    seed: SeedSnapshot,
}

impl ImportRun {
    pub(super) fn new(imports: Arc<OfficeImports>, hold: Arc<OfficePermit>) -> Self {
        Self {
            imports,
            hold,
            person: Mutex::new(None),
        }
    }

    async fn read_source(
        &self,
        job: &OfficeImportJob,
        format: OfficeFormat,
    ) -> Result<Vec<u8>, OfficeError> {
        let source = self
            .imports
            .service
            .source_blob(job.org_id, job.source_blob_id)
            .await?
            .ok_or(OfficeError::NotFound)?;
        let size = u64::try_from(source.size_bytes)
            .map_err(|_| OfficeError::Internal("a negative blob size".to_owned()))?;
        if size > format.limits().max_compressed_bytes {
            return Err(OfficeError::PayloadTooLarge);
        }
        let size = usize::try_from(size).map_err(|_| OfficeError::PayloadTooLarge)?;
        let key = source
            .storage_key
            .ok_or_else(|| OfficeError::Internal("the source blob has no object".to_owned()))?;
        let bytes = tokio::time::timeout(
            SOURCE_READ_TIMEOUT,
            self.imports.store.read_head(&key, size),
        )
        .await
        .map_err(|_| source_unread(job, "timed out"))?
        .map_err(|error| source_unread(job, &error.to_string()))?;
        if bytes.len() != size {
            return Err(OfficeError::Internal(
                "the import source is shorter than its blob".to_owned(),
            ));
        }
        Ok(bytes)
    }

    async fn prepared(&self, job: &OfficeImportJob) -> Result<PreparedImport, OfficeError> {
        let format = OfficeFormat::parse(&job.format)
            .ok_or_else(|| OfficeError::Internal("an unknown import format".to_owned()))?;
        // A job queued by a server that had the importer, run by one that does not.
        let importer = self
            .imports
            .importers
            .get(format)
            .ok_or(OfficeError::UnsupportedMediaType)?;
        let kind = importer.asset_kind();
        let max_bytes =
            *self.imports.document_limits.get(&kind).ok_or_else(|| {
                OfficeError::Internal("no document limit for the kind".to_owned())
            })?;
        let source = Arc::new(self.read_source(job, format).await?);
        let answer = self
            .imports
            .child
            .run(
                Arc::clone(&self.hold),
                importer.task(),
                format,
                Arc::clone(&source),
                importer.limits(),
            )
            .await?;
        let context = ImportContext {
            org_id: job.org_id,
            person_id: job.created_by,
            job_id: job.id,
            format,
        };
        let document = importer
            .prepare(context, ImportPayload::decode(answer)?, &source)
            .await?;
        let crdt = Arc::clone(&self.imports.crdt);
        let seed = tokio::task::spawn_blocking(move || crdt.pack_seed(&document.update, max_bytes))
            .await
            .map_err(|error| OfficeError::Internal(error.to_string()))?
            .map_err(crdt_error)?;
        Ok(PreparedImport::with_dropped(
            Ready { kind, seed },
            document.dropped,
        ))
    }
}

/// Storage that does not answer says nothing about the file, so the job is tried again.
fn source_unread(job: &OfficeImportJob, cause: &str) -> OfficeError {
    tracing::warn!(job_id = %job.id, cause, "reading the import source failed");
    OfficeError::Overloaded {
        retry_after_secs: SOURCE_RETRY_SECS,
    }
}

impl OfficeImportHandler for ImportRun {
    fn prepare<'a>(
        &'a self,
        job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<PreparedImport, OfficeError>> {
        Box::pin(self.prepared(job))
    }

    fn lock_target<'a>(
        &'a self,
        tx: &'a mut PgConnection,
        job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<(), OfficeError>> {
        Box::pin(async move {
            let person = WorkspaceCaller {
                user_id: job.created_by,
                org_id: job.org_id,
                // Replaced by the role the membership has now.
                role: OrgRole::Guest,
                request_id: Some(RequestId::from_header(Some(&job.request_id))),
            };
            let live = self
                .imports
                .workspace
                .lock_import_target(tx, &person, job.target_space_id)
                .await
                .map_err(workspace_error)?;
            *self.person.lock().unwrap_or_else(PoisonError::into_inner) = Some(live);
            Ok(())
        })
    }

    fn commit<'a>(
        &'a self,
        tx: &'a mut PgConnection,
        job: &'a OfficeImportJob,
        prepared: PreparedImport,
    ) -> BoxFuture<'a, Result<Uuid, OfficeError>> {
        Box::pin(async move {
            let person = self
                .person
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .take()
                .ok_or_else(|| OfficeError::Internal("the target was not locked".to_owned()))?;
            let ready = prepared
                .into_inner()
                .downcast::<Ready>()
                .map_err(|_| OfficeError::Internal("another handler prepared this".to_owned()))?;
            // Only a job queued before the column existed has none.
            let title = match job.title.as_str() {
                "" => "Untitled".to_owned(),
                title => title.to_owned(),
            };
            let asset = self
                .imports
                .workspace
                .create_imported_asset(tx, &person, ready.kind, title, job.target_space_id)
                .await
                .map_err(workspace_error)?;
            self.imports
                .crdt
                .insert_seed(tx, job.org_id, asset.id, ready.kind, &ready.seed, &[])
                .await
                .map_err(crdt_error)?;
            Ok(asset.id)
        })
    }
}

/// The job's error for what the workspace refused.
fn workspace_error(error: WorkspaceError) -> OfficeError {
    match error {
        WorkspaceError::NotFound => OfficeError::NotFound,
        WorkspaceError::PermissionDenied => OfficeError::PermissionDenied,
        WorkspaceError::CreateRefused(AssetCreateRefusal::StorageLimitReached) => {
            OfficeError::StorageLimitReached
        }
        other => OfficeError::Internal(other.to_string()),
    }
}

fn crdt_error(error: CrdtError) -> OfficeError {
    match error {
        CrdtError::SnapshotTooLarge => OfficeError::PayloadTooLarge,
        other => OfficeError::Internal(other.to_string()),
    }
}
