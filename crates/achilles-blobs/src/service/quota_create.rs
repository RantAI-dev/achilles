//! Quota-aware blob creation: [`BlobService::create`] plus a quota reservation in the same
//! transaction. A child of `service`, so it reaches the service's private helpers.

use super::*;

impl BlobService {
    /// Like [`BlobService::create`], but reserves the blob's size against the organization quota
    /// with the configured upload TTL after inserting the pending row, before the tuples and audit
    /// row, all in one transaction. A reserve error rolls everything back and is returned, so no
    /// row, tuple or audit row survives a full quota. The new blob id is uncommitted at reserve
    /// time, so this cannot deadlock with the canonical quota lock order.
    pub async fn create_with_quota(
        &self,
        caller: &Caller,
        input: NewBlob,
    ) -> Result<CreatedBlob, BlobError> {
        self.create_inner(caller, input, true).await
    }
}
