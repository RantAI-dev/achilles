//! The store work of one purge row: what is listed under the recording's two prefixes, and what
//! of it is deleted or aborted.

use std::time::Duration;

use sqlx::PgPool;
use uuid::Uuid;

use super::pager::{ObjectPager, UploadPager};
use super::store::RecordingPurgeStore;
use crate::error::MeetingError;
use crate::recordings::ownership::{KeyClaim, key_claim};
use crate::recordings::types::is_recording_output_key;

/// What one row's pass found in object storage.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct RowWork {
    pub(super) deleted: usize,
    pub(super) aborted: usize,
    pub(super) failed_calls: usize,
    /// What only a later pass may remove: a key that a `failed` recording owns until it is 24
    /// hours old, or everything of a recording that is not over.
    pub(super) waiting: usize,
}

impl RowWork {
    /// Nothing to delete, nothing to abort, nothing still to come, and every store call answered.
    pub(super) const fn is_empty(self) -> bool {
        self.deleted == 0 && self.aborted == 0 && self.failed_calls == 0 && self.waiting == 0
    }
}

/// Where a listed key lies.
#[derive(Clone, Copy, Debug)]
pub(super) enum Scope {
    /// The raw log of the recording. Everything there goes.
    Log,
    /// The files of the recording's compose runs.
    Output { org_id: Uuid, recording_id: Uuid },
}

/// What happens to a listed key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Verdict {
    /// Nobody owns the key.
    Remove,
    /// The name is not one of a compose run.
    NotOurs,
    /// A recording or a blob owns the key for good.
    InUse,
    /// A `failed` recording owns the key until it is 24 hours old.
    Wait,
}

/// Whether the recording is still captured, put together or checked. Its worker may hold any
/// upload open, so nothing of it is removed. `ready` and `failed` are final for a `rust`
/// recording, and an id that is gone never comes back, so a `false` stays true.
pub(super) async fn is_going_on(pool: &PgPool, recording_id: Uuid) -> Result<bool, MeetingError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let going_on = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM meeting_recordings \
             WHERE id = $1 AND status NOT IN ('ready', 'failed') \
         )",
    )
    .bind(recording_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(going_on)
}

/// The store work of one row, for a recording that is over or gone. Each prefix is built from the
/// row's own ids, and nothing is deleted or aborted that the listing of that prefix did not
/// return under it.
pub(super) struct Sweep<'a> {
    pub(super) store: &'a dyn RecordingPurgeStore,
    pub(super) pool: &'a PgPool,
    pub(super) timeout: Duration,
    pub(super) work: RowWork,
}

impl Sweep<'_> {
    /// Whether a listed key lies under the prefix that was listed. A key from somewhere else is
    /// never deleted or aborted, and the pass does not count as empty.
    fn is_under(&mut self, prefix: &str, key: &str) -> bool {
        if key.starts_with(prefix) {
            return true;
        }
        tracing::warn!(
            prefix,
            "recording purge listing returned a key outside its prefix"
        );
        self.work.failed_calls += 1;
        false
    }

    async fn verdict(&mut self, scope: Scope, key: &str) -> Result<Verdict, MeetingError> {
        let Scope::Output {
            org_id,
            recording_id,
        } = scope
        else {
            return Ok(Verdict::Remove);
        };
        // Only the file of a compose run has this name. Every other name with this prefix is the
        // other recorder's.
        if !is_recording_output_key(key, org_id, recording_id) {
            return Ok(Verdict::NotOurs);
        }
        // Decided in a transaction of its own, without touching object storage. A free key stays
        // free: the recording of a purge row has ended or is gone, so no compose run can hand its
        // key to a row any more (see `key_claim`).
        let mut tx = achilles_db::begin_request(self.pool).await?;
        let claim = key_claim(&mut tx, key).await?;
        tx.commit().await?;
        Ok(match claim {
            KeyClaim::Free => Verdict::Remove,
            KeyClaim::InUse => Verdict::InUse,
            KeyClaim::YoungFailed => Verdict::Wait,
        })
    }

    /// Whether the store has an object of exactly this name, or `None` when it did not say.
    async fn has_object(&self, key: &str) -> Option<bool> {
        let mut pager = ObjectPager::new(self.store, key, self.timeout);
        while let Some(objects) = pager.next_page().await.ok()? {
            if objects.iter().any(|(listed, _modified)| listed == key) {
                return Some(true);
            }
        }
        Some(false)
    }

    pub(super) async fn objects(&mut self, prefix: &str, scope: Scope) -> Result<(), MeetingError> {
        let mut pager = ObjectPager::new(self.store, prefix, self.timeout);
        loop {
            let objects = match pager.next_page().await {
                Ok(Some(objects)) => objects,
                Ok(None) => return Ok(()),
                Err(_failed) => {
                    self.work.failed_calls += 1;
                    return Ok(());
                }
            };
            for (key, _modified) in objects {
                if !self.is_under(prefix, &key) {
                    continue;
                }
                match self.verdict(scope, &key).await? {
                    Verdict::NotOurs | Verdict::InUse => continue,
                    Verdict::Wait => {
                        self.work.waiting += 1;
                        continue;
                    }
                    Verdict::Remove => {}
                }
                match tokio::time::timeout(self.timeout, self.store.delete(&key)).await {
                    Ok(Ok(())) => self.work.deleted += 1,
                    Ok(Err(err)) => {
                        tracing::warn!(prefix, error = %err, "recording purge delete failed");
                        self.work.failed_calls += 1;
                    }
                    Err(_elapsed) => {
                        tracing::warn!(prefix, "recording purge delete timed out");
                        self.work.failed_calls += 1;
                    }
                }
            }
        }
    }

    pub(super) async fn uploads(&mut self, prefix: &str, scope: Scope) -> Result<(), MeetingError> {
        let mut pager = UploadPager::new(self.store, prefix, self.timeout);
        loop {
            let uploads = match pager.next_page().await {
                Ok(Some(uploads)) => uploads,
                Ok(None) => return Ok(()),
                Err(_failed) => {
                    self.work.failed_calls += 1;
                    return Ok(());
                }
            };
            for (upload, _started) in uploads {
                if !self.is_under(prefix, &upload.key) {
                    continue;
                }
                let verdict = self.verdict(scope, &upload.key).await?;
                match verdict {
                    Verdict::NotOurs => continue,
                    Verdict::Remove => {}
                    // The key has an owner, so its file stays. A store can still list the upload
                    // that made the file, and SeaweedFS then deletes the data of the file with
                    // the upload. So the upload goes only when there is no file.
                    Verdict::InUse | Verdict::Wait => match self.has_object(&upload.key).await {
                        Some(false) => {}
                        Some(true) => {
                            self.work.waiting += usize::from(verdict == Verdict::Wait);
                            continue;
                        }
                        None => {
                            self.work.failed_calls += 1;
                            continue;
                        }
                    },
                }
                let abort = self.store.abort_multipart(&upload.key, &upload.upload_id);
                match tokio::time::timeout(self.timeout, abort).await {
                    Ok(Ok(())) => self.work.aborted += 1,
                    Ok(Err(err)) => {
                        tracing::warn!(prefix, error = %err, "recording purge abort failed");
                        self.work.failed_calls += 1;
                    }
                    Err(_elapsed) => {
                        tracing::warn!(prefix, "recording purge abort timed out");
                        self.work.failed_calls += 1;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pass_with_a_failed_call_or_a_waiting_key_is_not_empty() {
        assert!(RowWork::default().is_empty());
        for work in [
            RowWork {
                deleted: 1,
                ..RowWork::default()
            },
            RowWork {
                aborted: 1,
                ..RowWork::default()
            },
            RowWork {
                failed_calls: 1,
                ..RowWork::default()
            },
            RowWork {
                waiting: 1,
                ..RowWork::default()
            },
        ] {
            assert!(!work.is_empty(), "{work:?}");
        }
    }
}
