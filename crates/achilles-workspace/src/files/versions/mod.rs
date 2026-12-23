//! The version history of Drive files.

mod thin;

pub use thin::{
    FILE_VERSION_THINNING_FIRST_DELAY, FILE_VERSION_THINNING_INTERVAL, FileVersionThinningCursor,
    FileVersionThinningLimits, FileVersionThinningOutcome, FileVersionThinningReport,
    run_file_version_thinning_loop, run_file_version_thinning_once,
};
