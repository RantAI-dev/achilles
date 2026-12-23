//! The versions of a Drive file. Every writer holds the file's asset row, so version rows need
//! no lock of their own.

mod add;
mod thin;
mod view;

pub use add::AddedVersion;
pub use thin::{
    FILE_VERSION_THINNING_FIRST_DELAY, FILE_VERSION_THINNING_INTERVAL, FileVersionThinningCursor,
    FileVersionThinningLimits, FileVersionThinningOutcome, FileVersionThinningReport,
    run_file_version_thinning_loop, run_file_version_thinning_once,
};
pub use view::{FileVersion, VersionAuthor};
