//! The seam between a job and its child process, so a test can stand in for the program.

use std::sync::Arc;

use achilles_db::BoxFuture;
use achilles_office::{ChildLimits, OfficeError, OfficeFormat, OfficePermit, OfficeWorker};

/// Runs the child step of one import.
pub trait ImportChild: Send + Sync {
    /// Runs `task` for `format` on the file and returns what the child answered. Dropping the
    /// future ends the child; `hold` goes back once it is gone. `input` is shared, because the
    /// importer reads the file again after the child and a copy would double its memory.
    fn run<'a>(
        &'a self,
        hold: Arc<OfficePermit>,
        task: &'static str,
        format: OfficeFormat,
        input: Arc<Vec<u8>>,
        limits: ChildLimits,
    ) -> BoxFuture<'a, Result<Vec<u8>, OfficeError>>;
}

impl ImportChild for OfficeWorker {
    fn run<'a>(
        &'a self,
        hold: Arc<OfficePermit>,
        task: &'static str,
        format: OfficeFormat,
        input: Arc<Vec<u8>>,
        limits: ChildLimits,
    ) -> BoxFuture<'a, Result<Vec<u8>, OfficeError>> {
        Box::pin(async move {
            OfficeWorker::run(self, hold, task, &[format.as_str()], input, limits).await
        })
    }
}
