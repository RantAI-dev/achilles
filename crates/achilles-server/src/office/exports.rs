//! The one way a finished Office export of Sheets, Slides or Word reaches a person
//! (docs/ARCHITECTURE.md §4.6). A caller holds its [`ExportTurn`] around rendering the file and
//! around [`store_export`].

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use achilles_blobs::{BlobError, BlobService, ObjectStore};
use achilles_core::asset_kind::AssetKind;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_office::format::OfficeFormat;
use achilles_office::{OfficePermit, OfficeSemaphore, OfficeWorker};
use achilles_perm::PermissionService;
use achilles_workspace::{WorkspaceCaller, WorkspaceService};
use bytes::Bytes;
use serde::Serialize;
use sqlx::PgPool;
use uuid::Uuid;

const MIB: u64 = 1_048_576;
/// The longest filename the blob layer takes, in characters.
const MAX_FILENAME_CHARS: usize = 255;
/// What a client waits before it asks again when the object store did not answer.
const STORE_RETRY_AFTER_SECONDS: u64 = 5;
/// What a client waits before it asks again while its own export still runs.
const OWN_EXPORT_RETRY_SECONDS: u64 = 5;

/// What an export route needs beside the document state. Without object storage there is no
/// such value.
pub struct ExportServices {
    pub blobs: Arc<BlobService>,
    /// The store behind `blobs`, which pictures are read from.
    pub store: Arc<dyn ObjectStore>,
    /// The one set of Office job slots of this server, shared with the imports.
    pub semaphore: Arc<OfficeSemaphore>,
    /// Who has an export running, so that one person cannot hold every job slot.
    pub running: RunningExports,
    /// The program that writes the file. Without it there is no export.
    pub child: Option<Arc<OfficeWorker>>,
    pub pool: PgPool,
    pub perm: Arc<dyn PermissionService>,
}

/// The people with an export running on this server.
#[derive(Clone, Debug, Default)]
pub struct RunningExports(Arc<Mutex<HashSet<Uuid>>>);

impl RunningExports {
    fn people(&self) -> MutexGuard<'_, HashSet<Uuid>> {
        // The set holds ids only, so a panic elsewhere cannot leave it half written.
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// One person's mark in [`RunningExports`], taken back when it is dropped.
struct Mark {
    running: RunningExports,
    user_id: Uuid,
}

impl Drop for Mark {
    fn drop(&mut self) {
        self.running.people().remove(&self.user_id);
    }
}

/// One running export: its job slot and its person's mark. Dropping it gives both back.
pub struct ExportTurn {
    _permit: OfficePermit,
    _mark: Mark,
}

impl ExportServices {
    /// How every export starts, once the caller is allowed it: one export per person at a time,
    /// then a job slot. A second one by the same person is `429 rate_limited` and takes no slot.
    /// Hold the answer until [`store_export`] returns, and give the child a clone, which keeps it
    /// until the child has ended even when the request is dropped.
    ///
    /// # Errors
    ///
    /// `429 rate_limited` while this person's other export runs, and `503 unavailable` when no job
    /// slot frees up, both with `Retry-After`.
    pub async fn begin_export(&self, user_id: Uuid) -> Result<Arc<ExportTurn>, ApiError> {
        if !self.running.people().insert(user_id) {
            return Err(ApiError::new(ErrorCode::RateLimited)
                .with_message("Wait for your other export to finish.")
                .with_retry_after(OWN_EXPORT_RETRY_SECONDS));
        }
        let mark = Mark {
            running: self.running.clone(),
            user_id,
        };
        Ok(Arc::new(ExportTurn {
            _permit: self.semaphore.acquire().await?,
            _mark: mark,
        }))
    }
}

/// Something the source holds that the exported file does not.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct DroppedFeature {
    pub feature: String,
    pub count: u64,
}

/// A stored export and where to fetch it, for 300 seconds.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OfficeExportView {
    pub id: String,
    pub format: String,
    pub filename: String,
    pub url: String,
    pub url_expires_at: String,
    /// Left out when nothing was dropped.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub dropped: Vec<DroppedFeature>,
}

/// The export cap of `format`. Not the configured blob maximum, and not the import limits of
/// [`OfficeFormat::limits`].
const fn max_export_bytes(format: OfficeFormat) -> u64 {
    match format {
        OfficeFormat::Csv => 50 * MIB,
        OfficeFormat::Docx | OfficeFormat::Xlsx | OfficeFormat::Pptx => 100 * MIB,
    }
}

/// A title may hold `/` and `\`, and a CSV's name adds a sheet's name, while the blob layer
/// refuses those, control characters and more than 255 characters.
fn safe_filename(raw: &str, format: OfficeFormat) -> String {
    let extension = format!(".{}", format.as_str());
    let (stem, extension) = match raw.strip_suffix(&extension) {
        Some(stem) => (stem, extension.as_str()),
        None => (raw, ""),
    };
    let stem: String = stem
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c.is_control() {
                '-'
            } else {
                c
            }
        })
        .take(MAX_FILENAME_CHARS - extension.len())
        .collect();
    format!("{stem}{extension}").trim().to_owned()
}

/// An object store that did not answer is `503` here, not the `502` and `504` of the blob routes.
fn store_refusal(err: BlobError) -> ApiError {
    let unavailable =
        ApiError::new(ErrorCode::Unavailable).with_retry_after(STORE_RETRY_AFTER_SECONDS);
    match err {
        BlobError::Timeout => unavailable.with_cause("the object store timed out"),
        BlobError::Upstream(cause) => unavailable.with_cause(cause),
        other => other.into(),
    }
}

/// Stores a rendered export and answers where to fetch it. The caller is judged twice: before the
/// store, where the audit row is committed, and after it, so a person who lost access while the
/// file was rendered or stored gets no URL, and none leaves unrecorded. `name` makes the filename
/// from the asset's title.
#[allow(clippy::too_many_arguments, reason = "fixed contract")]
pub async fn store_export(
    blobs: &BlobService,
    workspace: &WorkspaceService,
    caller: &WorkspaceCaller,
    asset_id: Uuid,
    kind: AssetKind,
    format: OfficeFormat,
    name: impl FnOnce(&str) -> String,
    bytes: Bytes,
    dropped: Vec<DroppedFeature>,
) -> Result<OfficeExportView, ApiError> {
    let title = workspace
        .record_export(caller, asset_id, kind, format.as_str())
        .await?;
    let filename = safe_filename(&name(&title), format);
    let blob_caller = achilles_blobs::Caller {
        org_id: caller.org_id,
        user_id: caller.user_id,
        is_guest: caller.is_guest(),
        request_id: caller.request_id.clone(),
    };
    // Accepted: an export that fails from here on leaves its audit row without a file.
    let stored = blobs
        .put_export_up_to(&blob_caller, &filename, bytes, max_export_bytes(format))
        .await
        .map_err(store_refusal)?;
    // A refusal here leaves the stored object to the export sweep.
    workspace.judge_export(caller, asset_id, kind).await?;
    let target = blobs
        .download_export(&blob_caller, stored.export_id, &filename)
        .await
        .map_err(store_refusal)?;
    Ok(OfficeExportView {
        id: stored.export_id.to_string(),
        format: format.as_str().to_owned(),
        filename,
        url: target.url,
        url_expires_at: target.expires_at,
        dropped,
    })
}
