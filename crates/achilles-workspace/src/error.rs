//! The workspace error type and its mapping onto the API's error envelope.

use achilles_audit::AuditError;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_core::workspace_hooks::StorageHookError;
use achilles_perm::PermError;
use thiserror::Error;

use crate::hooks::AssetCreateRefusal;

/// What a workspace operation failed with. Every status and code lives in the `From` impl
/// below; handlers never build their own.
#[derive(Debug, Error)]
pub enum WorkspaceError {
    /// Absent, or the caller cannot view it: the same answer either way.
    #[error("not found")]
    NotFound,
    /// The caller is known and not allowed.
    #[error("permission denied")]
    PermissionDenied,
    /// One entry per bad field.
    #[error("invalid input")]
    Invalid(Vec<FieldError>),
    /// A duplicate, a wrong state, or a refused change. The text is a client message.
    #[error("conflict: {0}")]
    Conflict(&'static str),
    /// The asset is in Trash (`trashed_at` set); a client offers Restore instead of a retry.
    #[error("asset is trashed")]
    AssetTrashed,
    /// A legal hold covers the asset; it cannot be purged from Trash.
    #[error("asset under legal hold")]
    AssetLegalHold,
    /// A stored blob is larger than the blob limit of today.
    #[error("blob over the size limit")]
    BlobTooLarge,
    /// The Space is still a team's default Space.
    #[error("space is a team default")]
    SpaceTeamDefault,
    /// The Space still contains assets, Trash included.
    #[error("space is not empty")]
    SpaceNotEmpty,
    /// A legal hold covers the Space; it cannot be deleted.
    #[error("space under legal hold")]
    SpaceLegalHold,
    /// The email or group a share names matches no active person or group of the org. One answer
    /// for every reason, so the API does not show who is in the org.
    #[error("share recipient not found")]
    ShareRecipientNotFound,
    /// The grant names the caller. Nobody grants themselves; leaving one's own grant is allowed.
    #[error("share self grant")]
    ShareSelfGrant,
    /// The link's `expires_at` is at or before now. A client asks the sender for a new link.
    #[error("share link expired")]
    ShareLinkExpired,
    /// The link was revoked, or its creator no longer may share the asset at the link's role.
    #[error("share link revoked")]
    ShareLinkRevoked,
    /// A registered `AssetCreateGuard` refused the create. `StorageLimitReached` is
    /// `409 workspace_storage_limit_reached`.
    #[error("asset creation refused")]
    CreateRefused(AssetCreateRefusal),
    /// The kind is closed here, so no create, copy, restore or import brings one into being.
    /// Callers map it to their own answer (a create names `/kind`, a copy or restore is a
    /// conflict, an import fails its job); the mapping here is the shared fallback.
    #[error("kind closed")]
    KindClosed,
    #[error(transparent)]
    Perm(#[from] PermError),
    /// A contacts lookup this crate asked for (`find_membership`); its cause is for the log.
    #[error(transparent)]
    Contacts(#[from] achilles_contacts::ContactsError),
    #[error("audit failed: {0}")]
    Audit(#[from] AuditError),
    /// A storage hook failed; the cause is for the server log only.
    #[error("storage hook failed: {0}")]
    Hook(#[from] StorageHookError),
    /// The cause is for the server log only.
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
}

impl WorkspaceError {
    /// An `invalid_request` with one field error.
    #[must_use]
    pub fn field(field: &str, code: &str, message: &str) -> Self {
        Self::Invalid(vec![FieldError {
            field: field.to_owned(),
            code: code.to_owned(),
            message: message.to_owned(),
        }])
    }
}

impl From<WorkspaceError> for ApiError {
    fn from(err: WorkspaceError) -> Self {
        match err {
            WorkspaceError::NotFound => Self::new(ErrorCode::NotFound),
            WorkspaceError::PermissionDenied => Self::new(ErrorCode::PermissionDenied),
            WorkspaceError::Invalid(errors) => Self::invalid(errors),
            WorkspaceError::Conflict(message) => {
                Self::new(ErrorCode::Conflict).with_message(message)
            }
            WorkspaceError::AssetTrashed => Self::new(ErrorCode::AssetTrashed),
            WorkspaceError::BlobTooLarge => Self::new(ErrorCode::PayloadTooLarge)
                .with_message("The file exceeds the maximum allowed size in bytes."),
            WorkspaceError::AssetLegalHold => Self::new(ErrorCode::AssetLegalHold),
            WorkspaceError::SpaceTeamDefault => Self::new(ErrorCode::SpaceTeamDefault),
            WorkspaceError::SpaceNotEmpty => Self::new(ErrorCode::SpaceNotEmpty),
            WorkspaceError::SpaceLegalHold => Self::new(ErrorCode::SpaceLegalHold),
            WorkspaceError::ShareRecipientNotFound => Self::new(ErrorCode::ShareRecipientNotFound),
            WorkspaceError::ShareSelfGrant => Self::new(ErrorCode::ShareSelfGrant),
            WorkspaceError::ShareLinkExpired => Self::new(ErrorCode::ShareLinkExpired),
            WorkspaceError::ShareLinkRevoked => Self::new(ErrorCode::ShareLinkRevoked),
            WorkspaceError::CreateRefused(AssetCreateRefusal::StorageLimitReached) => {
                Self::new(ErrorCode::WorkspaceStorageLimitReached)
            }
            WorkspaceError::KindClosed => Self::new(ErrorCode::Conflict)
                .with_message("This type of file can no longer be created, copied or restored."),
            WorkspaceError::Perm(err) => Self::from(err),
            WorkspaceError::Contacts(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
            // 5xx responses always show the registry message; the cause is for the server log.
            WorkspaceError::Audit(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
            WorkspaceError::Hook(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
            WorkspaceError::Database(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
        }
    }
}
