//! The versions of a Drive file. Every writer holds the file's asset row, so version rows need
//! no lock of their own.

mod access;
mod add;
mod append;
mod download;
mod list;
mod pin;
mod restore;
mod thin;
mod view;

pub use add::AddedVersion;
pub use list::{PIN_LIMIT, VersionPage};
pub use pin::PinnedVersion;
pub use restore::RestoredVersion;
pub use thin::{
    FILE_VERSION_THINNING_FIRST_DELAY, FILE_VERSION_THINNING_INTERVAL, FileVersionThinningCursor,
    FileVersionThinningLimits, FileVersionThinningOutcome, FileVersionThinningReport,
    run_file_version_thinning_loop, run_file_version_thinning_once,
};
pub use view::{FileVersion, VersionAuthor};
