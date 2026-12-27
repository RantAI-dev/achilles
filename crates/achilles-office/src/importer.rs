//! What one format brings to the import routes, and the registry `format -> importer`.
//!
//! The routes, the job, the worker loop and the settlement are the same for every format. A format
//! adds an [`OfficeImporter`] and one `with` line where the server builds [`OfficeImporters`]; it
//! adds no route. A format without one answers `400 invalid_request` on `/format`.
//!
//! An import runs in this order.
//!
//! 1. The child: `achilles-server office-worker <task> <format>` reads the file on standard input
//!    and answers an [`ImportPayload`]. Everything that parses the file belongs here, because the
//!    child is a process the server can lose.
//! 2. [`OfficeImporter::prepare`], in the server, outside any transaction.
//! 3. The server creates the asset of [`OfficeImporter::asset_kind`] with the prepared update as its
//!    first snapshot, and settles the job, in one transaction.
//!
//! The server checks the person, the Space, the quota and the size of the file before the child
//! starts, so an importer checks none of them.

use std::collections::BTreeMap;
use std::sync::Arc;

use achilles_core::asset_kind::AssetKind;
use achilles_db::BoxFuture;
use uuid::Uuid;

use crate::error::OfficeError;
use crate::format::OfficeFormat;
use crate::payload::{Dropped, ImportPayload};
use crate::worker::ChildLimits;

/// What [`OfficeImporter::prepare`] is told about the job.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ImportContext {
    pub org_id: Uuid,
    /// The person who started the import, the author of the asset.
    pub person_id: Uuid,
    pub job_id: Uuid,
    pub format: OfficeFormat,
}

/// The content of the new asset.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreparedDocument {
    /// The first Yjs v1 update: the whole document.
    pub update: Vec<u8>,
    /// What the file has and the document does not.
    pub dropped: Vec<Dropped>,
    /// The pictures the document shows. The server reads each through
    /// [`OfficeImporter::picture`], stores it and keeps it with the asset, a Doc or a Slide.
    pub pictures: Vec<ImportPicture>,
}

/// A picture of the file that the new document shows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImportPicture {
    /// The id the document names it by, as `/v1/blobs/<id>`: a fresh `Uuid::now_v7`, once
    /// in the list, and never made from the file or its content.
    pub blob_id: Uuid,
    /// What [`OfficeImporter::picture`] is asked for.
    pub part: String,
    /// The pixel sides the importer found. The server reads them again from the bytes.
    pub width: u32,
    pub height: u32,
}

/// One format's part of an import. See the module text for the order of the steps.
pub trait OfficeImporter: Send + Sync {
    /// The kind of asset the import creates.
    fn asset_kind(&self) -> AssetKind;

    /// The task name of `achilles-server office-worker`. The child gets the format as its only
    /// argument, so one task can read several formats.
    fn task(&self) -> &'static str;

    /// What the child may use. `output_bytes` bounds the whole answer, the payload with its header.
    fn limits(&self) -> ChildLimits;

    /// Turns the child's payload into the first update. `source` is the file as uploaded, for a
    /// format that stores parts of it. By default the payload already is the update.
    fn prepare<'a>(
        &'a self,
        context: ImportContext,
        answer: ImportPayload,
        source: &'a [u8],
    ) -> BoxFuture<'a, Result<PreparedDocument, OfficeError>> {
        let _ = (context, source);
        Box::pin(async move {
            Ok(PreparedDocument {
                update: answer.payload,
                dropped: answer.dropped,
                pictures: Vec::new(),
            })
        })
    }

    /// The bytes of the picture `part` of `source`, for a picture that [`Self::prepare`] named.
    /// Processor work: the server calls it on a blocking thread, one picture at a time. An
    /// importer returns at most `max_bytes`, and stops reading a longer picture there.
    ///
    /// # Errors
    ///
    /// [`OfficeError::PayloadTooLarge`] for a longer picture, and [`OfficeError::Internal`]
    /// from an importer that names no pictures.
    fn picture(&self, source: &[u8], part: &str, max_bytes: usize) -> Result<Vec<u8>, OfficeError> {
        let _ = (source, part, max_bytes);
        Err(OfficeError::Internal(
            "this importer reads no pictures".to_owned(),
        ))
    }
}

/// The formats this server can import. Built once at start.
#[derive(Clone, Default)]
pub struct OfficeImporters {
    by_format: BTreeMap<&'static str, Arc<dyn OfficeImporter>>,
}

impl OfficeImporters {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers `importer` for `format`. A second one for the same format replaces the first.
    #[must_use]
    pub fn with(mut self, format: OfficeFormat, importer: Arc<dyn OfficeImporter>) -> Self {
        self.by_format.insert(format.as_str(), importer);
        self
    }

    /// The importer of `format`, when this server has one.
    #[must_use]
    pub fn get(&self, format: OfficeFormat) -> Option<&Arc<dyn OfficeImporter>> {
        self.by_format.get(format.as_str())
    }

    /// The names of the formats with an importer, which are the jobs this server may claim.
    #[must_use]
    pub fn formats(&self) -> Vec<&'static str> {
        self.by_format.keys().copied().collect()
    }

    /// Whether no format can be imported, so the capability is not announced.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.by_format.is_empty()
    }
}
