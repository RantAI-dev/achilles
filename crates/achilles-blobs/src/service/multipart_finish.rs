//! The verifier's writes. Each locks in the order of `multipart_end` and checks that the claim is
//! still this worker's before it changes anything.

use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, insert_outbox_event};
use sqlx::{PgConnection, Postgres, Transaction};

use super::multipart_end::{Ending, lock_organization, take_back};
use super::multipart_upload::MultipartState;
use super::multipart_verify::Claim;
use super::*;
use crate::verifier::{FailReason, VerifyStep};

/// Reads of a file that may break or time out before the upload is given up.
const MAX_ATTEMPTS: i32 = 5;
/// The waits between tries while S3 is not reachable or a read breaks, in seconds.
const BACKOFF_SECONDS: [i64; 3] = [30, 120, 480];
const LONGEST_BACKOFF_SECONDS: i64 = 1800;
/// The key of a failed upload waits, because a complete may still be running at S3.
const FAILED_DRAIN_DELAY: Duration = Duration::from_secs(60 * 60);

/// What the log line of a finished upload needs from its row.
struct Finished {
    created_by: Option<Uuid>,
    waited_ms: i64,
}

impl BlobService {
    /// Moves a `completing` upload whose object exists to `verifying`, and renews the claim. False
    /// when the claim was lost.
    pub(super) async fn start_checking(
        &self,
        claim: &mut Claim,
        lease: Duration,
    ) -> Result<bool, BlobError> {
        let Some(mut tx) = self.held(claim).await? else {
            return Ok(false);
        };
        self.quota_guard
            .lock_org_storage(&mut tx, claim.org_id)
            .await?;
        self.quota_guard
            .extend(&mut tx, claim.org_id, claim.blob_id)
            .await?;
        sqlx::query(
            "UPDATE blobs SET status = 'verifying', updated_at = now() \
             WHERE org_id = $1 AND id = $2 AND status = 'pending'",
        )
        .bind(claim.org_id)
        .bind(claim.blob_id)
        .execute(&mut *tx)
        .await?;
        let lease_ms = i64::try_from(lease.as_millis())
            .map_err(|_| BlobError::Internal("verifier lease overflow".to_owned()))?;
        let renewed: String = sqlx::query_scalar(
            "UPDATE blob_multipart_uploads \
             SET state = 'verifying', next_verify_at = now(), \
               verify_lease_until = now() + $3 * interval '1 millisecond', updated_at = now() \
             WHERE org_id = $1 AND blob_id = $2 \
             RETURNING verify_lease_until::text",
        )
        .bind(claim.org_id)
        .bind(claim.blob_id)
        .bind(lease_ms)
        .fetch_one(&mut *tx)
        .await?;
        self.commit_through_seam(tx).await?;
        claim.state = MultipartState::Verifying;
        claim.lease = renewed;
        Ok(true)
    }

    /// The good end: the blob is `ready` and names its key in the same transaction that takes the
    /// upload out of `verifying`, so the drain never sees the key unnamed.
    pub(super) async fn finish_ready(
        &self,
        claim: &Claim,
        sha256: [u8; 32],
        detected_type: Option<&'static str>,
    ) -> Result<VerifyStep, BlobError> {
        let Some(mut tx) = self.held(claim).await? else {
            return Ok(VerifyStep::Lost);
        };
        let (org_id, blob_id) = (claim.org_id, claim.blob_id);
        self.quota_guard.lock_org_storage(&mut tx, org_id).await?;
        // Gives the uploader at least an hour to attach, however long the check took.
        self.quota_guard.extend(&mut tx, org_id, blob_id).await?;
        let updated = sqlx::query(
            "UPDATE blobs \
             SET status = 'ready', sha256 = $3, detected_type = $4, storage_key = $5, \
               uploaded_at = now(), updated_at = now() \
             WHERE org_id = $1 AND id = $2 AND status = 'verifying'",
        )
        .bind(org_id)
        .bind(blob_id)
        .bind(sha256.as_slice())
        .bind(detected_type)
        .bind(&claim.storage_key)
        .execute(&mut *tx)
        .await?;
        // Without this row nothing would name the key once the upload is `ready`.
        if updated.rows_affected() != 1 {
            return Err(BlobError::Internal(format!(
                "blob {blob_id} of a checked upload is not verifying"
            )));
        }
        let finished = finished_row(&mut tx, claim).await?;
        sqlx::query(
            "UPDATE blob_multipart_uploads \
             SET state = 'ready', next_verify_at = NULL, verify_lease_until = NULL, \
               updated_at = now() \
             WHERE org_id = $1 AND blob_id = $2",
        )
        .bind(org_id)
        .bind(blob_id)
        .execute(&mut *tx)
        .await?;
        let actor = uploader_actor(&mut tx, claim, finished.created_by).await?;
        achilles_audit::record(
            &mut tx,
            &AuditEvent {
                org_id: Some(org_id),
                actor,
                request_id: None,
                action: "blob.uploaded".to_owned(),
                object_type: Some("blob".to_owned()),
                object_id: Some(blob_id),
                outcome: Outcome::Succeeded,
                metadata: json!({
                    "storageKey": claim.storage_key,
                    "sizeBytes": claim.size,
                }),
            },
        )
        .await?;
        tell_uploader(&mut tx, claim, finished.created_by, "blob.verified").await?;
        self.commit_through_seam(tx).await?;
        self.announce(claim, VerifyStep::Ready, finished.waited_ms);
        Ok(VerifyStep::Ready)
    }

    /// The bad end, once: space back, key queued, the uploader told.
    pub(super) async fn fail_upload(
        &self,
        claim: &Claim,
        reason: FailReason,
    ) -> Result<VerifyStep, BlobError> {
        let Some(tx) = self.held(claim).await? else {
            return Ok(VerifyStep::Lost);
        };
        self.fail_held(tx, claim, reason).await
    }

    /// Lets go of the claim until the next back-off step. `attempt` counts a broken read, and
    /// the last one fails the upload. A wait that costs no attempt ends a day after the upload
    /// was completed.
    pub(super) async fn try_later(
        &self,
        claim: &Claim,
        attempt: bool,
    ) -> Result<VerifyStep, BlobError> {
        let Some(mut tx) = self.held(claim).await? else {
            return Ok(VerifyStep::Lost);
        };
        let (overdue, waited): (bool, i64) = sqlx::query_as(
            "SELECT COALESCE(completed_at <= now() - interval '24 hours', false), \
               COALESCE(round(extract(epoch FROM next_verify_at - updated_at)), 0)::bigint \
             FROM blob_multipart_uploads WHERE org_id = $1 AND blob_id = $2",
        )
        .bind(claim.org_id)
        .bind(claim.blob_id)
        .fetch_one(&mut *tx)
        .await?;
        let attempts = claim.attempts.saturating_add(i32::from(attempt));
        if attempt && attempts >= MAX_ATTEMPTS {
            return self.fail_held(tx, claim, FailReason::ReadFailed).await;
        }
        if overdue && !attempt {
            return self
                .fail_held(tx, claim, FailReason::StoreUnavailable)
                .await;
        }
        sqlx::query(
            "UPDATE blob_multipart_uploads \
             SET next_verify_at = now() + $3 * interval '1 second', verify_lease_until = NULL, \
               verify_attempts = $4, updated_at = now() \
             WHERE org_id = $1 AND blob_id = $2",
        )
        .bind(claim.org_id)
        .bind(claim.blob_id)
        .bind(next_wait(waited))
        .bind(attempts)
        .execute(&mut *tx)
        .await?;
        self.commit_through_seam(tx).await?;
        Ok(VerifyStep::Retry)
    }

    async fn fail_held(
        &self,
        mut tx: Transaction<'static, Postgres>,
        claim: &Claim,
        reason: FailReason,
    ) -> Result<VerifyStep, BlobError> {
        let finished = finished_row(&mut tx, claim).await?;
        let ending = Ending {
            org_id: claim.org_id,
            blob_id: claim.blob_id,
            state: MultipartState::Failed,
            storage_key: &claim.storage_key,
            upload_id: claim.upload_id(),
            delay: FAILED_DRAIN_DELAY,
        };
        take_back(&mut tx, self.quota_guard.as_ref(), ending).await?;
        achilles_audit::record(
            &mut tx,
            &AuditEvent {
                org_id: Some(claim.org_id),
                actor: Actor::system(),
                request_id: None,
                action: "blob.multipart_failed".to_owned(),
                object_type: Some("blob".to_owned()),
                object_id: Some(claim.blob_id),
                outcome: Outcome::Failed,
                metadata: json!({ "reason": reason.as_str() }),
            },
        )
        .await?;
        tell_uploader(&mut tx, claim, finished.created_by, "blob.failed").await?;
        self.commit_through_seam(tx).await?;
        self.announce(claim, VerifyStep::Failed(reason), finished.waited_ms);
        Ok(VerifyStep::Failed(reason))
    }

    /// A transaction holding the organization and the upload row, or `None` when the upload is no
    /// longer in the state and lease this claim saw.
    async fn held(
        &self,
        claim: &Claim,
    ) -> Result<Option<Transaction<'static, Postgres>>, BlobError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        if !lock_organization(&mut tx, claim.org_id).await? {
            return Ok(None);
        }
        let row: Option<(String, Option<String>)> = sqlx::query_as(
            "SELECT state, verify_lease_until::text FROM blob_multipart_uploads \
             WHERE org_id = $1 AND blob_id = $2 FOR UPDATE",
        )
        .bind(claim.org_id)
        .bind(claim.blob_id)
        .fetch_optional(&mut *tx)
        .await?;
        let ours = row.is_some_and(|(state, lease)| {
            state == claim.state.as_str() && lease.as_deref() == Some(claim.lease.as_str())
        });
        if !ours {
            tracing::warn!(blob_id = %claim.blob_id, "the verifier lost its claim on an upload");
            return Ok(None);
        }
        Ok(Some(tx))
    }

    /// After the commit of an end state: wake the dispatcher, count it and log one line.
    fn announce(&self, claim: &Claim, step: VerifyStep, waited_ms: i64) {
        if let Some(wake) = &self.outbox_wake {
            wake.notify_one();
        }
        self.verifier
            .stats
            .record(claim.org_id, claim.blob_id, claim.size, step, waited_ms);
    }
}

fn next_wait(last: i64) -> i64 {
    BACKOFF_SECONDS
        .into_iter()
        .find(|&step| step > last)
        .unwrap_or(LONGEST_BACKOFF_SECONDS)
}

async fn finished_row(conn: &mut PgConnection, claim: &Claim) -> Result<Finished, BlobError> {
    let (created_by, waited_ms): (Option<Uuid>, i64) = sqlx::query_as(
        "SELECT created_by, \
           COALESCE(round(extract(epoch FROM now() - completed_at) * 1000), 0)::bigint \
         FROM blob_multipart_uploads WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(claim.org_id)
    .bind(claim.blob_id)
    .fetch_one(conn)
    .await?;
    Ok(Finished {
        created_by,
        waited_ms,
    })
}

/// The uploader as the single complete records them: the owner tuple says whether they are a guest.
async fn uploader_actor(
    conn: &mut PgConnection,
    claim: &Claim,
    created_by: Option<Uuid>,
) -> Result<Actor, BlobError> {
    let Some(user_id) = created_by else {
        return Ok(Actor::system());
    };
    let guest: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'blob' AND object_id = $2 AND relation = 'owner' \
           AND subject_type = 'guest' AND subject_id = $3)",
    )
    .bind(claim.org_id)
    .bind(claim.blob_id)
    .bind(user_id)
    .fetch_one(conn)
    .await?;
    let kind = if guest {
        ActorType::Guest
    } else {
        ActorType::User
    };
    Actor::new(kind, user_id).map_err(BlobError::from)
}

/// Puts a live message to the uploader's sockets in the outbox. Nobody to tell once the uploader
/// is gone.
async fn tell_uploader(
    conn: &mut PgConnection,
    claim: &Claim,
    created_by: Option<Uuid>,
    event_type: &str,
) -> Result<(), BlobError> {
    let Some(user_id) = created_by else {
        return Ok(());
    };
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(claim.org_id),
            event_type: event_type.to_owned(),
            aggregate_type: "blob".to_owned(),
            aggregate_id: claim.blob_id,
            delivery_mode: DeliveryMode::Targeted,
            target: Some((claim.org_id, user_id)),
            payload: json!({ "blobId": claim.blob_id.hyphenated().to_string() }),
        },
    )
    .await
    .map_err(|err| BlobError::Internal(err.to_string()))
}

#[cfg(test)]
mod tests {
    use super::next_wait;

    #[test]
    fn the_wait_grows_to_half_an_hour_and_stays() {
        let mut waited = 0;
        let mut seen = Vec::new();
        for _ in 0..6 {
            waited = next_wait(waited);
            seen.push(waited);
        }
        assert_eq!(seen, [30, 120, 480, 1800, 1800, 1800]);
    }
}
