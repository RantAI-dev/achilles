//! Version history of a document (W4-3b): the kept snapshots an editor lists and names. A version is a
//! `checkpoint` or `named` snapshot. This crate knows no roles: the caller passes a [`VersionGuard`]
//! that judges access on the write transaction and writes the audit row in it.

mod list;
mod name;
mod read;
pub(crate) mod repin;
mod restore;
mod retention;
mod state;
mod thin;

use std::error::Error;

use sqlx::PgConnection;
use uuid::Uuid;

pub use retention::{Retention, SupersededVersion, expired_versions};
pub use thin::{
    ThinningCursor, ThinningLimits, ThinningOutcome, ThinningReport, VERSION_THINNING_FIRST_DELAY,
    VERSION_THINNING_INTERVAL, run_version_thinning_loop, run_version_thinning_once,
};

use crate::error::CrdtError;
use crate::handler::BoxFuture;
use crate::policy::SnapshotKind;
use crate::store::CrdtStore;

/// The document a version call works on, and who makes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionScope {
    pub org_id: Uuid,
    pub asset_id: Uuid,
    /// The user a name is recorded for.
    pub actor_id: Uuid,
}

/// Who gave a version its name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionAuthor {
    pub id: Uuid,
    pub display_name: String,
}

/// One kept snapshot, without its content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    pub id: Uuid,
    /// Never [`SnapshotKind::Working`].
    pub kind: SnapshotKind,
    pub name: Option<String>,
    /// `None` for a checkpoint, and for a name whose author is gone.
    pub named_by: Option<VersionAuthor>,
    /// RFC 3339 in UTC, millisecond precision.
    pub created_at: String,
    /// Whether this is the head's snapshot and no update is pending after it.
    pub is_current: bool,
}

/// Where a page of versions ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionCursor {
    /// RFC 3339 in UTC, microsecond precision, so rows of one millisecond keep their order.
    pub created_at: String,
    pub id: Uuid,
}

/// One page of versions, newest first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionPage {
    pub versions: Vec<Version>,
    /// `None` on the last page.
    pub next: Option<VersionCursor>,
    /// The head's generation, which a restore must name.
    pub generation: i64,
}

/// What a call changed, for the audit row.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum VersionChange {
    Named {
        version_id: Uuid,
        name: String,
    },
    Restored {
        version_id: Uuid,
        /// The kept version of the state that was replaced.
        previous_version_id: Option<Uuid>,
        /// The document's new generation.
        generation: i64,
    },
}

/// Why a guard stopped a call.
#[derive(Debug, thiserror::Error)]
pub enum VersionDenied {
    /// The caller may not know that the document exists.
    #[error("the document is not visible to the caller")]
    NotFound,
    /// The caller sees the document and may not change it.
    #[error("the caller may not edit the document")]
    Forbidden,
    /// The check or the audit row failed.
    #[error("the version guard failed")]
    Failed(#[source] Box<dyn Error + Send + Sync>),
}

/// A finished restore.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Restored {
    /// The version that is the live state now, read from its locked row.
    pub version: Version,
    /// The document's new generation.
    pub generation: i64,
    /// The kept version of the state that was replaced. `None` when there was no state.
    pub previous_version_id: Option<Uuid>,
}

/// How a restore ended. The caller owns the document's rooms: once a restore landed, the rooms below
/// its generation must close, and only those.
#[derive(Debug)]
pub enum RestoreOutcome {
    /// Nothing was committed and nothing changed.
    Refused(VersionError),
    /// A commit was tried and its result is known. An error means that it did not land.
    Settled(Result<Restored, VersionError>),
    /// The reply of the commit was lost, and so was the question whether it landed. Ask again with
    /// [`CrdtStore::settle_restore`].
    Unsettled(UnsettledRestore),
}

/// A restore whose commit may have landed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnsettledRestore {
    pub org_id: Uuid,
    pub asset_id: Uuid,
    /// The generation the document has if the commit landed.
    pub generation: i64,
    /// The restore's outbox row, which exists only if the commit landed.
    pub(crate) outbox_id: Uuid,
}

/// Judges and records a version call on its own transaction. An error rolls the call back.
pub trait VersionGuard: Send + Sync {
    /// For a write, runs on every attempt, after the asset row is locked `FOR SHARE` and before the
    /// head is locked. For a content read, runs once, first in the read-only snapshot, with no lock.
    fn check<'a>(&'a self, conn: &'a mut PgConnection) -> BoxFuture<'a, Result<(), VersionDenied>>;

    /// Runs once, last before the commit.
    fn record<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        change: &'a VersionChange,
    ) -> BoxFuture<'a, Result<(), VersionDenied>>;
}

/// Why a version call failed.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum VersionError {
    /// The asset does not exist, or it has no kept version with that id.
    #[error("version not found")]
    NotFound,
    /// The document's generation is not the one the caller expected.
    #[error("the document is at another generation")]
    StaleGeneration,
    /// The head moved before every attempt. The caller may try again.
    #[error("the document changed during every attempt")]
    Contended,
    #[error(transparent)]
    Denied(#[from] VersionDenied),
    #[error(transparent)]
    Storage(#[from] CrdtError),
}

impl CrdtStore {
    /// One page of up to `limit` versions after `after`, newest first. An asset with no head has none.
    pub async fn list_versions(
        &self,
        org_id: Uuid,
        asset_id: Uuid,
        after: Option<&VersionCursor>,
        limit: i64,
    ) -> Result<VersionPage, CrdtError> {
        list::page(self, org_id, asset_id, after, limit).await
    }

    /// The content of the kept version `version_id` as one Yjs v1 update, for a preview. `guard` judges
    /// access in the same read-only snapshot the content comes from; its `record` is not called.
    pub async fn read_version(
        &self,
        scope: &VersionScope,
        version_id: Uuid,
        guard: &dyn VersionGuard,
    ) -> Result<Vec<u8>, VersionError> {
        read::content(self, scope, version_id, guard).await
    }

    /// Gives the kept version `version_id` the name `name`, which the caller has validated.
    pub async fn name_version(
        &self,
        scope: &VersionScope,
        version_id: Uuid,
        name: &str,
        guard: &dyn VersionGuard,
    ) -> Result<Version, VersionError> {
        name::rename(self, scope, version_id, name, guard).await
    }

    /// Keeps the live state as a version named `name`, which the caller has validated.
    pub async fn name_live_state(
        &self,
        scope: &VersionScope,
        name: &str,
        guard: &dyn VersionGuard,
    ) -> Result<Version, VersionError> {
        name::live_state(self, scope, name, guard).await
    }

    /// Makes the kept version `version_id` the live state under a new generation and keeps the state it
    /// replaces. `expected_generation` is the generation the caller last saw.
    pub async fn restore_version(
        &self,
        scope: &VersionScope,
        version_id: Uuid,
        expected_generation: i64,
        guard: &dyn VersionGuard,
    ) -> RestoreOutcome {
        restore::run(self, scope, version_id, expected_generation, guard).await
    }

    /// Whether the commit of `restore` landed. Waits for its transaction to end, so the answer is final.
    /// When it landed, this wakes the outbox dispatcher.
    pub async fn settle_restore(&self, restore: &UnsettledRestore) -> Result<bool, CrdtError> {
        restore::landed(self, restore).await
    }
}
