//! Walks a listing of the purge store page by page, with a time limit on each call and an end to
//! a store that never finishes.

use std::collections::HashSet;
use std::time::Duration;

use super::store::{Listed, OpenUpload, RecordingPurgeStore};

/// Most pages one listing may have. A page of S3 holds up to 1,000 entries.
const MAX_PAGES: usize = 1_000;

/// A listing that did not reach its last page: the store failed, took too long, repeated a
/// marker, or had more pages than the limit. The cause is already logged.
#[derive(Clone, Copy, Debug)]
pub(super) struct ListFailed;

/// The objects under one prefix.
pub(super) struct ObjectPager<'a> {
    store: &'a dyn RecordingPurgeStore,
    prefix: &'a str,
    timeout: Duration,
    next: Option<String>,
    seen: HashSet<String>,
    pages: usize,
    done: bool,
}

impl<'a> ObjectPager<'a> {
    pub(super) fn new(
        store: &'a dyn RecordingPurgeStore,
        prefix: &'a str,
        timeout: Duration,
    ) -> Self {
        Self {
            store,
            prefix,
            timeout,
            next: None,
            seen: HashSet::new(),
            pages: 0,
            done: false,
        }
    }

    /// Whether the last page was read, so that `next_page` calls the store no more.
    pub(super) const fn is_done(&self) -> bool {
        self.done
    }

    /// The objects of the next page, or `None` after the last one.
    pub(super) async fn next_page(&mut self) -> Result<Option<Vec<Listed<String>>>, ListFailed> {
        if self.done {
            return Ok(None);
        }
        if self.pages >= MAX_PAGES {
            tracing::warn!(
                prefix = self.prefix,
                "recording purge listing has too many pages"
            );
            return Err(ListFailed);
        }
        let call = self.store.list_prefix(self.prefix, self.next.as_deref());
        let page = match tokio::time::timeout(self.timeout, call).await {
            Ok(Ok(page)) => page,
            Ok(Err(err)) => {
                tracing::warn!(prefix = self.prefix, error = %err, "recording purge listing failed");
                return Err(ListFailed);
            }
            Err(_elapsed) => {
                tracing::warn!(prefix = self.prefix, "recording purge listing timed out");
                return Err(ListFailed);
            }
        };
        self.pages += 1;
        match page.next {
            None => self.done = true,
            // A store that cycles its markers must end the listing instead of paging forever.
            Some(next) if !self.seen.insert(next.clone()) => {
                tracing::warn!(
                    prefix = self.prefix,
                    "recording purge listing repeated a marker"
                );
                return Err(ListFailed);
            }
            Some(next) => self.next = Some(next),
        }
        Ok(Some(page.objects))
    }
}

/// The open uploads under one prefix.
pub(super) struct UploadPager<'a> {
    store: &'a dyn RecordingPurgeStore,
    prefix: &'a str,
    timeout: Duration,
    next: Option<OpenUpload>,
    seen: HashSet<OpenUpload>,
    pages: usize,
    done: bool,
}

impl<'a> UploadPager<'a> {
    pub(super) fn new(
        store: &'a dyn RecordingPurgeStore,
        prefix: &'a str,
        timeout: Duration,
    ) -> Self {
        Self {
            store,
            prefix,
            timeout,
            next: None,
            seen: HashSet::new(),
            pages: 0,
            done: false,
        }
    }

    /// Whether the last page was read, so that `next_page` calls the store no more.
    pub(super) const fn is_done(&self) -> bool {
        self.done
    }

    /// The uploads of the next page, or `None` after the last one.
    pub(super) async fn next_page(
        &mut self,
    ) -> Result<Option<Vec<Listed<OpenUpload>>>, ListFailed> {
        if self.done {
            return Ok(None);
        }
        if self.pages >= MAX_PAGES {
            tracing::warn!(
                prefix = self.prefix,
                "recording purge upload listing has too many pages"
            );
            return Err(ListFailed);
        }
        let call = self
            .store
            .list_multipart_uploads(self.prefix, self.next.as_ref());
        let page = match tokio::time::timeout(self.timeout, call).await {
            Ok(Ok(page)) => page,
            Ok(Err(err)) => {
                tracing::warn!(
                    prefix = self.prefix,
                    error = %err,
                    "recording purge upload listing failed"
                );
                return Err(ListFailed);
            }
            Err(_elapsed) => {
                tracing::warn!(
                    prefix = self.prefix,
                    "recording purge upload listing timed out"
                );
                return Err(ListFailed);
            }
        };
        self.pages += 1;
        match page.next {
            None => self.done = true,
            Some(next) if !self.seen.insert(next.clone()) => {
                tracing::warn!(
                    prefix = self.prefix,
                    "recording purge upload listing repeated a marker"
                );
                return Err(ListFailed);
            }
            Some(next) => self.next = Some(next),
        }
        Ok(Some(page.uploads))
    }
}
