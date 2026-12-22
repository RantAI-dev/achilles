//! Docs comments, mentions, anchors, and candidate lists.

pub mod anchor;
pub mod events;
mod mentions;
pub mod rules;
pub mod service;
pub mod store;

use achilles_audit::AuditError;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_db::outbox::OutboxError;
use achilles_perm::PermError;
use achilles_workspace::WorkspaceError;
use thiserror::Error;
use uuid::Uuid;

pub use service::DocsCommentsService;

/// Encoded Yjs v1 relative position pair (`start` and `end`) for a comment thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Anchor {
    pub start: String,
    pub end: String,
}

/// Minimal user reference returned on comments and threads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersonRef {
    pub id: Uuid,
    pub display_name: String,
}

/// What the caller may do on a comment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CommentAccess {
    pub can_edit: bool,
    pub can_delete: bool,
}

/// What the caller may do on a thread.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ThreadAccess {
    pub can_resolve: bool,
    pub can_delete: bool,
}

/// One comment on a document thread (root or reply).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Comment {
    pub id: Uuid,
    pub thread_id: Uuid,
    pub author: Option<PersonRef>,
    pub body: String,
    pub mentions: Vec<PersonRef>,
    pub edited_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub access: CommentAccess,
}

/// One anchored comment thread on a document.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Thread {
    pub id: Uuid,
    pub asset_id: Uuid,
    pub anchor: Anchor,
    pub generation: i64,
    pub quoted_text: String,
    pub is_resolved: bool,
    pub resolved_at: Option<String>,
    pub resolved_by: Option<PersonRef>,
    pub root_comment: Comment,
    pub reply_count: i64,
    pub last_reply_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub access: ThreadAccess,
}

/// One mention candidate entry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
    pub id: Uuid,
    pub display_name: String,
    pub is_guest: bool,
}

/// Generic paginated list of items.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Page<T> {
    pub data: Vec<T>,
    pub next_cursor: Option<String>,
}

pub type ThreadPage = Page<Thread>;
pub type CommentPage = Page<Comment>;
pub type CandidatePage = Page<Candidate>;

/// Thread list status filter.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum ThreadFilter {
    #[default]
    Open,
    Resolved,
    All,
}

impl ThreadFilter {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Resolved => "resolved",
            Self::All => "all",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "open" => Some(Self::Open),
            "resolved" => Some(Self::Resolved),
            "all" => Some(Self::All),
            _ => None,
        }
    }
}

/// Scope for `@mention` candidates and recipient validation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum MentionScope {
    #[default]
    Comments,
    Document,
}

impl MentionScope {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Comments => "comments",
            Self::Document => "document",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "comments" => Some(Self::Comments),
            "document" => Some(Self::Document),
            _ => None,
        }
    }

    /// Role the caller needs to query candidates in this scope.
    #[must_use]
    pub const fn caller_role(self) -> achilles_workspace::assets::AssetRole {
        match self {
            Self::Comments => achilles_workspace::assets::AssetRole::Commenter,
            Self::Document => achilles_workspace::assets::AssetRole::Editor,
        }
    }

    /// Role a candidate must hold on the document to appear in this scope.
    #[must_use]
    pub const fn candidate_role(self) -> achilles_workspace::assets::AssetRole {
        match self {
            Self::Comments => achilles_workspace::assets::AssetRole::Commenter,
            Self::Document => achilles_workspace::assets::AssetRole::Viewer,
        }
    }
}

/// Input to create a new anchored comment thread.
#[derive(Clone, Debug)]
pub struct CreateThreadInput {
    pub anchor: Anchor,
    pub generation: i64,
    pub quoted_text: String,
    pub body: String,
    pub mention_user_ids: Option<Vec<Uuid>>,
}

/// Input to post a reply comment in an existing thread.
#[derive(Clone, Debug)]
pub struct CreateCommentInput {
    pub body: String,
    pub mention_user_ids: Option<Vec<Uuid>>,
}

/// Input to edit a comment's body and optionally replace its mentions.
#[derive(Clone, Debug)]
pub struct EditCommentInput {
    pub body: String,
    pub mention_user_ids: Option<Vec<Uuid>>,
}

/// Live room update kind sent after commit (frame `0x07`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ThreadChange {
    Created,
    Updated,
    Deleted,
}

impl ThreadChange {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Updated => "updated",
            Self::Deleted => "deleted",
        }
    }
}

/// Best-effort post-commit hook for notifying a live document room of a thread change.
pub trait ThreadChangeNotifier: Send + Sync {
    fn notify(&self, org_id: Uuid, asset_id: Uuid, thread_id: Uuid, change: ThreadChange);
}

/// Default notifier when live frame broadcast is not wired.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopThreadChangeNotifier;

impl ThreadChangeNotifier for NoopThreadChangeNotifier {
    fn notify(&self, _org_id: Uuid, _asset_id: Uuid, _thread_id: Uuid, _change: ThreadChange) {}
}

/// Errors produced by Docs comments operations.
#[derive(Debug, Error)]
pub enum CommentsError {
    #[error("not found")]
    NotFound,
    #[error("permission denied")]
    PermissionDenied,
    #[error("asset is trashed")]
    AssetTrashed,
    #[error("invalid input")]
    Invalid(Vec<FieldError>),
    #[error("conflict: {0}")]
    Conflict(&'static str),
    #[error(transparent)]
    Workspace(#[from] WorkspaceError),
    #[error(transparent)]
    Perm(#[from] PermError),
    #[error("audit failed: {0}")]
    Audit(#[from] AuditError),
    #[error("outbox failed: {0}")]
    Outbox(#[from] OutboxError),
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
}

impl CommentsError {
    #[must_use]
    pub fn field(field: &str, code: &str, message: &str) -> Self {
        Self::Invalid(vec![FieldError {
            field: field.to_owned(),
            code: code.to_owned(),
            message: message.to_owned(),
        }])
    }
}

impl From<CommentsError> for ApiError {
    fn from(err: CommentsError) -> Self {
        match err {
            CommentsError::NotFound => Self::new(ErrorCode::NotFound),
            CommentsError::PermissionDenied => Self::new(ErrorCode::PermissionDenied),
            CommentsError::AssetTrashed => Self::new(ErrorCode::AssetTrashed),
            CommentsError::Invalid(errors) => Self::invalid(errors),
            CommentsError::Conflict(message) => {
                Self::new(ErrorCode::Conflict).with_message(message)
            }
            CommentsError::Workspace(err) => Self::from(err),
            CommentsError::Perm(err) => Self::from(err),
            CommentsError::Audit(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
            CommentsError::Outbox(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
            CommentsError::Database(cause) => Self::new(ErrorCode::Internal).with_cause(cause),
        }
    }
}
