//! What the verifier's loop asks the service besides the work itself.

use super::*;

impl BlobService {
    /// Figures of this server's verifier since it started.
    #[must_use]
    pub fn verifier_stats(&self) -> &VerifierStats {
        &self.verifier.stats
    }

    /// Returns when a complete has handed an upload to the verifier.
    pub(crate) async fn verifier_wake(&self) {
        self.verifier.wake.notified().await;
    }

    /// Reads how many uploads wait to be verified and how long the oldest has waited.
    pub async fn measure_verifier_queue(&self) -> Result<(), BlobError> {
        let (length, oldest): (i64, i64) = sqlx::query_as(
            "SELECT count(*), \
               COALESCE(extract(epoch FROM now() - min(completed_at)), 0)::bigint \
             FROM blob_multipart_uploads WHERE state IN ('completing', 'verifying')",
        )
        .fetch_one(&self.pool)
        .await?;
        self.verifier.stats.set_queue(length, oldest);
        Ok(())
    }
}
