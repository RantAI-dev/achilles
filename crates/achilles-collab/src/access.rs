//! The permission check of a document socket (W4-3 PR B, plan items 9, 17 and 18). The server
//! implements it over `achilles-workspace`; the room tests implement it with a fake.

use achilles_auth::SessionContext;
use achilles_core::asset_kind::AssetKind;
use uuid::Uuid;

use crate::transport::BoxFuture;

/// What a member may do in a document. Declaration order is the order of the rights: a viewer
/// reads, a commenter also comments, an editor also writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum DocRole {
    Viewer,
    Commenter,
    Editor,
}

/// The caller's access to one asset, as the check reads it now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentAccess {
    /// The organization that owns the asset.
    pub org_id: Uuid,
    /// The asset's kind. The room looks its handler up by this.
    pub kind: AssetKind,
    /// The caller's role.
    pub role: DocRole,
    /// The caller's display name, sent to the other members in awareness.
    pub display_name: String,
}

/// The check could not answer (a database error or its timeout). Not a refusal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum AccessError {
    #[error("access check unavailable")]
    Unavailable,
}

/// Answers, for one session, what it may do with one asset at this moment.
pub trait AccessCheck: Send + Sync {
    /// `Ok(None)` when the session has no view access, or the asset is trashed or does not exist.
    fn document<'a>(
        &'a self,
        session: &'a SessionContext,
        asset_id: Uuid,
    ) -> BoxFuture<'a, Result<Option<DocumentAccess>, AccessError>>;
}
