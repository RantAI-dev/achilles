//! Object storage port of the recording purge: listing and deleting objects, and the same for
//! uploads that were started and never finished.

use crate::media::BoxFuture;
use crate::recordings::store::RecordingStoreError;

/// One page of object keys under a prefix. `next` continues the listing and is `None` on the last
/// page.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PurgeObjectPage {
    pub keys: Vec<String>,
    pub next: Option<String>,
}

/// An upload that was started and neither finished nor aborted.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct OpenUpload {
    pub key: String,
    pub upload_id: String,
}

/// One page of open uploads under a prefix. `next` is the upload to continue after and is `None`
/// on the last page.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OpenUploadsPage {
    pub uploads: Vec<OpenUpload>,
    pub next: Option<OpenUpload>,
}

/// What the purge needs from object storage. No call holds a time limit of its own: the purge
/// bounds each one.
pub trait RecordingPurgeStore: Send + Sync {
    /// The objects whose keys begin with `prefix`, one page at a time.
    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
        continuation: Option<&'a str>,
    ) -> BoxFuture<'a, Result<PurgeObjectPage, RecordingStoreError>>;

    /// Deletes the object. One that is already gone counts as done.
    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), RecordingStoreError>>;

    /// The open uploads whose keys begin with `prefix`, one page at a time.
    fn list_multipart_uploads<'a>(
        &'a self,
        prefix: &'a str,
        after: Option<&'a OpenUpload>,
    ) -> BoxFuture<'a, Result<OpenUploadsPage, RecordingStoreError>>;

    /// Drops an open upload and its parts. One that is already gone counts as done.
    fn abort_multipart<'a>(
        &'a self,
        key: &'a str,
        upload_id: &'a str,
    ) -> BoxFuture<'a, Result<(), RecordingStoreError>>;
}
