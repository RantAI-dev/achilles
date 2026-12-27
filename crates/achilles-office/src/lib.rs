//! Shared Office import/export infrastructure (docs/ARCHITECTURE.md §4.6): the bounded job
//! semaphore, the streaming ZIP/XML safety guard, and the async `202` import job runner reused
//! by Sheets, Slides and Docs import. [`docx`] writes a Docs document as a Word file.

pub mod archive;
// `ooxml::PackageReader` takes every entry at once, so a reader of single entries stays.
mod checked;
pub mod docx;
pub mod error;
pub mod format;
pub mod importer;
pub mod jobs;
pub mod ooxml;
pub mod payload;
pub mod semaphore;
pub mod worker;
pub mod xml;

pub use archive::{CountingReader, SafeEntry, SafeZipArchive, extract_safe_entries};
pub use checked::{CheckedPackage, StoredPackage};
pub use error::OfficeError;
pub use format::{MAX_ZIP_ENTRIES, OfficeFormat, ZipLimits};
pub use importer::{
    ImportContext, ImportPicture, OfficeImporter, OfficeImporters, PreparedDocument,
};
pub use jobs::{
    ClaimedImport, NewImport, OfficeImportHandler, OfficeImportJob, OfficeImportJobError,
    OfficeImportJobResponse, OfficeImportJobStatus, OfficeImportJobView, OfficeImportService,
    PreparedImport, SourceBlob,
};
pub use payload::{Dropped, ImportPayload};
pub use semaphore::{OfficePermit, OfficeSemaphore, QUEUE_WAIT_TIMEOUT};
pub use worker::{ChildLimits, OfficeWorker, RESULT_PATH, SUBCOMMAND, exit_code};
pub use xml::validate_xml;
