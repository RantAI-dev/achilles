//! The copy-verify-commit work of [`BlobService::complete`], after its permission checks.
//! Split from `service.rs` by responsibility; it reaches the parent's types via `super::*`.

use super::*;

impl BlobService {
    #[allow(
        clippy::too_many_arguments,
        reason = "the completion work takes the checked row's attempt state"
    )]
    pub(super) async fn complete_work(
        &self,
        caller: &Caller,
        actor: Actor,
        id: Uuid,
        staging: &str,
        final_key: &str,
        expected: &ExpectedObject,
        copy_done: &AtomicBool,
    ) -> Result<Blob, BlobError> {
        let verification = match tokio::time::timeout(
            self.config.timeout,
            self.verify_and_copy(staging, final_key, expected, copy_done),
        )
        .await
        {
            Ok(outcome) => outcome,
            Err(_elapsed) => {
                // Delete only after a finished copy. A copy cut off midway may still land in
                // storage after a delete, so deleting here would not be reliable.
                if copy_done.load(Ordering::SeqCst) {
                    self.best_effort_delete(final_key).await;
                }
                return Err(BlobError::Timeout);
            }
        };

        let detected_type = match verification {
            VerifyOutcome::Ready { detected_type } => detected_type,
            VerifyOutcome::StagingMissing => {
                let latest = self.load_row(caller.org_id, id).await?;
                if latest.status == BlobStatus::Ready {
                    return latest.into_blob();
                }
                return Err(BlobError::Conflict);
            }
            VerifyOutcome::Failed {
                err,
                delete_final_key,
            } => {
                if delete_final_key {
                    self.best_effort_delete(final_key).await;
                }
                return Err(err);
            }
        };

        if let Err(err) = self
            .scan_hook
            .scan(caller.org_id, id, final_key, detected_type)
            .await
        {
            self.best_effort_delete(final_key).await;
            return Err(err);
        }

        let mut tx = match achilles_db::begin_request(&self.pool).await {
            Ok(tx) => tx,
            Err(err) => {
                self.best_effort_delete(final_key).await;
                return Err(err.into());
            }
        };
        if let Err(err) = self.quota_guard.extend(&mut tx, caller.org_id, id).await {
            drop(tx);
            self.best_effort_delete(final_key).await;
            return Err(err);
        }
        let updated = sqlx::query(
            "UPDATE blobs \
             SET status = 'ready', storage_key = $3, detected_type = $4, \
               uploaded_at = now(), updated_at = now() \
             WHERE id = $1 AND org_id = $2 AND status = 'pending' \
             RETURNING id, filename, content_type, size, sha256, status, upload_kind, \
             storage_key, detected_type, \
               trunc(extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms, \
               trunc(extract(epoch FROM uploaded_at) * 1000)::bigint AS uploaded_at_ms, \
               trunc(extract(epoch FROM expires_at) * 1000)::bigint AS expires_at_ms, \
               false AS is_expired",
        )
        .bind(id)
        .bind(caller.org_id)
        .bind(final_key)
        .bind(detected_type)
        .fetch_optional(&mut *tx)
        .await;

        let updated = match updated {
            Ok(row) => row,
            Err(err) => {
                drop(tx);
                self.best_effort_delete(final_key).await;
                return Err(BlobError::from(err));
            }
        };

        if let Some(updated_row) = updated {
            let stored = match row_to_stored(&updated_row) {
                Ok(stored) => stored,
                Err(err) => {
                    drop(tx);
                    self.best_effort_delete(final_key).await;
                    return Err(err);
                }
            };
            if let Err(err) = achilles_audit::record(
                &mut tx,
                &AuditEvent {
                    org_id: Some(caller.org_id),
                    actor,
                    request_id: caller.request_id.clone(),
                    action: "blob.uploaded".to_owned(),
                    object_type: Some("blob".to_owned()),
                    object_id: Some(id),
                    outcome: Outcome::Succeeded,
                    metadata: json!({
                        "storageKey": final_key,
                        "sizeBytes": stored.size_bytes,
                    }),
                },
            )
            .await
            {
                drop(tx);
                self.best_effort_delete(final_key).await;
                return Err(BlobError::from(err));
            }
            let commit_result = match &self.commit_seam {
                Some(seam) => seam(tx).await,
                None => tx.commit().await,
            };
            if let Err(err) = commit_result {
                // The commit may have landed before the connection broke. Only delete
                // this attempt's object when a locking re-read says the row does not
                // name it; the failed commit consumed its transaction, so nothing of
                // ours still holds that connection or lock while the re-read waits.
                match commit_error_action(self.final_key_naming(caller.org_id, id, final_key).await)
                {
                    CommitErrorAction::Succeed => {}
                    CommitErrorAction::DeleteAndFail => {
                        self.best_effort_delete(final_key).await;
                        return Err(BlobError::from(err));
                    }
                    CommitErrorAction::KeepAndFail => {
                        tracing::warn!(
                            blob_id = %id,
                            "blob commit outcome unknown; keeping final object until planned cleanup"
                        );
                        return Err(BlobError::from(err));
                    }
                }
            }
            self.best_effort_delete(staging).await;
            stored.into_blob()
        } else {
            // Another concurrent complete won; discard this attempt's copy and return winner's row.
            drop(tx);
            self.best_effort_delete(final_key).await;
            let winner = self.load_row(caller.org_id, id).await?;
            winner.into_blob()
        }
    }

    /// Whether the blob row names `final_key`, read under a share lock in a fresh
    /// transaction: the locking read waits until a still-running original transaction
    /// settles instead of seeing its uncommitted row. `Named` only for this attempt's
    /// key; a lock timeout or any error is `Unknown`.
    async fn final_key_naming(&self, org_id: Uuid, id: Uuid, final_key: &str) -> FinalKeyNaming {
        let mut tx = match achilles_db::begin_request(&self.pool).await {
            Ok(tx) => tx,
            Err(_) => return FinalKeyNaming::Unknown,
        };
        let named = sqlx::query_scalar::<_, Option<String>>(
            "SELECT storage_key FROM blobs WHERE id = $1 AND org_id = $2 FOR SHARE",
        )
        .bind(id)
        .bind(org_id)
        .fetch_optional(&mut *tx)
        .await;
        // Dropping tx rolls this read transaction back, releasing the share lock.
        match named {
            Ok(Some(Some(key))) if key == final_key => FinalKeyNaming::Named,
            Ok(_) => FinalKeyNaming::Unnamed,
            Err(_) => FinalKeyNaming::Unknown,
        }
    }

    /// Removes this attempt's final object unless the row names it (or cannot be read,
    /// in which case the object stays until the planned cleanup of objects without a row, W4-56).
    pub(super) async fn delete_final_unless_named(&self, org_id: Uuid, id: Uuid, final_key: &str) {
        if matches!(
            self.final_key_naming(org_id, id, final_key).await,
            FinalKeyNaming::Unnamed
        ) {
            self.best_effort_delete(final_key).await;
        }
    }
}

/// Whether a blob row names a completion attempt's final key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FinalKeyNaming {
    Named,
    Unnamed,
    Unknown,
}

/// What a failed `commit()` should do next, decided from [`FinalKeyNaming`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CommitErrorAction {
    /// The commit landed: continue as success.
    Succeed,
    /// The row does not name this key: delete the attempt's object and fail.
    DeleteAndFail,
    /// The row could not be read: keep the object for the planned cleanup (W4-56) and fail.
    KeepAndFail,
}

fn commit_error_action(naming: FinalKeyNaming) -> CommitErrorAction {
    match naming {
        FinalKeyNaming::Named => CommitErrorAction::Succeed,
        FinalKeyNaming::Unnamed => CommitErrorAction::DeleteAndFail,
        FinalKeyNaming::Unknown => CommitErrorAction::KeepAndFail,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn commit_error_action_deletes_only_when_the_row_does_not_name_the_key() {
        assert_eq!(
            commit_error_action(FinalKeyNaming::Named),
            CommitErrorAction::Succeed
        );
        assert_eq!(
            commit_error_action(FinalKeyNaming::Unnamed),
            CommitErrorAction::DeleteAndFail
        );
        assert_eq!(
            commit_error_action(FinalKeyNaming::Unknown),
            CommitErrorAction::KeepAndFail
        );
    }
}
