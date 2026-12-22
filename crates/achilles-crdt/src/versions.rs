//! Version history of a document (W4-3b): the kept snapshots an editor lists and names. A version is a
//! `checkpoint` or `named` snapshot. This crate knows no roles: the caller passes a [`VersionGuard`]
//! that judges access on the write transaction and writes the audit row in it.

use std::error::Error;

use sqlx::PgConnection;
use uuid::Uuid;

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
    Named { version_id: Uuid, name: String },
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

/// Judges and records a version call on its own transaction. An error rolls the call back.
pub trait VersionGuard: Send + Sync {
    /// Runs on every attempt, after the asset row is locked `FOR SHARE` and before the head is locked.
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
        let _ = (org_id, asset_id, after, limit);
        Err(CrdtError::AssetNotFound)
    }

    /// Gives the kept version `version_id` the name `name`, which the caller has validated.
    pub async fn name_version(
        &self,
        scope: &VersionScope,
        version_id: Uuid,
        name: &str,
        guard: &dyn VersionGuard,
    ) -> Result<Version, VersionError> {
        let _ = (scope, version_id, name, guard);
        Err(VersionError::Contended)
    }

    /// Keeps the live state as a version named `name`, which the caller has validated.
    pub async fn name_live_state(
        &self,
        scope: &VersionScope,
        name: &str,
        guard: &dyn VersionGuard,
    ) -> Result<Version, VersionError> {
        let _ = (scope, name, guard);
        Err(VersionError::Contended)
    }
}
