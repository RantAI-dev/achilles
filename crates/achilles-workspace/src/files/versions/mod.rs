//! The versions of a Drive file. Every writer holds the file's asset row, so version rows need
//! no lock of their own.

mod add;
mod view;

pub use add::AddedVersion;
pub use view::{FileVersion, VersionAuthor};
