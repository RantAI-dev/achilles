//! Shared Office import/export infrastructure (docs/ARCHITECTURE.md §4.6): the bounded job
//! semaphore, the streaming ZIP/XML safety guard, and the async `202` import job runner reused
//! by Sheets, Slides and Docs import. [`docx`] writes a Docs document as a Word file.

pub mod archive;
pub mod docx;
pub mod error;
pub mod format;
pub mod jobs;
pub mod ooxml;
pub mod semaphore;
pub mod xml;

pub use archive::{CountingReader, SafeEntry, SafeZipArchive, extract_safe_entries};
pub use error::OfficeError;
pub use format::{MAX_ZIP_ENTRIES, OfficeFormat, ZipLimits};
pub use jobs::{
    OfficeImportHandler, OfficeImportJob, OfficeImportJobError, OfficeImportJobResponse,
    OfficeImportJobStatus, OfficeImportJobView, OfficeImportService, PreparedImport,
};
pub use semaphore::{OfficePermit, OfficeSemaphore, QUEUE_WAIT_TIMEOUT};
pub use xml::validate_xml;
