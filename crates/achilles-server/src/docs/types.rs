//! Wire request and response types for Docs comments and mentions.

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_docs::comments::{
    Anchor, Candidate, Comment, CommentAccess, CreateThreadInput, PersonRef, Thread, ThreadAccess,
    ThreadAnchor,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Encoded Yjs v1 relative position pair (`start` and `end`).
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AnchorRequest {
    pub start: String,
    pub end: String,
}

/// Request body for creating a comment thread.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateThreadRequest {
    pub anchor: AnchorRequest,
    pub generation: i64,
    pub quoted_text: String,
    pub body: String,
    #[serde(default)]
    #[schema(value_type = Option<Vec<String>>)]
    pub mention_user_ids: Option<Vec<Uuid>>,
}

impl From<CreateThreadRequest> for CreateThreadInput {
    fn from(req: CreateThreadRequest) -> Self {
        Self {
            anchor: ThreadAnchor::Text {
                range: Anchor {
                    start: req.anchor.start,
                    end: req.anchor.end,
                },
                generation: req.generation,
                quoted_text: req.quoted_text,
            },
            body: req.body,
            mention_user_ids: req.mention_user_ids,
        }
    }
}

/// Request body for resolving or reopening a comment thread.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ResolveThreadRequest {
    pub is_resolved: bool,
}

/// Request body for posting a reply comment.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateCommentRequest {
    pub body: String,
    #[serde(default)]
    #[schema(value_type = Option<Vec<String>>)]
    pub mention_user_ids: Option<Vec<Uuid>>,
}

/// Request body for editing a comment.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchCommentRequest {
    pub body: String,
    #[serde(default)]
    #[schema(value_type = Option<Vec<String>>)]
    pub mention_user_ids: Option<Vec<Uuid>>,
}

/// Request body for notifying body mentions in a document.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NotifyMentionsRequest {
    #[schema(value_type = Vec<String>)]
    pub user_ids: Vec<Uuid>,
}

/// Encoded Yjs v1 relative position pair (`start` and `end`) in a response.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AnchorResponse {
    pub start: String,
    pub end: String,
}

impl From<Anchor> for AnchorResponse {
    fn from(anchor: Anchor) -> Self {
        Self {
            start: anchor.start,
            end: anchor.end,
        }
    }
}

/// Minimal user identity in comments and threads.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PersonRefResponse {
    pub id: String,
    pub display_name: String,
}

impl From<PersonRef> for PersonRefResponse {
    fn from(person: PersonRef) -> Self {
        Self {
            id: person.id.to_string(),
            display_name: person.display_name,
        }
    }
}

/// Caller capabilities on a single comment.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommentAccessResponse {
    pub can_edit: bool,
    pub can_delete: bool,
}

impl From<CommentAccess> for CommentAccessResponse {
    fn from(access: CommentAccess) -> Self {
        Self {
            can_edit: access.can_edit,
            can_delete: access.can_delete,
        }
    }
}

/// Caller capabilities on a comment thread.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThreadAccessResponse {
    pub can_resolve: bool,
    pub can_delete: bool,
}

impl From<ThreadAccess> for ThreadAccessResponse {
    fn from(access: ThreadAccess) -> Self {
        Self {
            can_resolve: access.can_resolve,
            can_delete: access.can_delete,
        }
    }
}

/// One comment on a document thread.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommentResponse {
    pub id: String,
    pub thread_id: String,
    pub author: Option<PersonRefResponse>,
    pub body: String,
    pub mentions: Vec<PersonRefResponse>,
    pub edited_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub access: CommentAccessResponse,
}

impl From<Comment> for CommentResponse {
    fn from(comment: Comment) -> Self {
        Self {
            id: comment.id.to_string(),
            thread_id: comment.thread_id.to_string(),
            author: comment.author.map(PersonRefResponse::from),
            body: comment.body,
            mentions: comment
                .mentions
                .into_iter()
                .map(PersonRefResponse::from)
                .collect(),
            edited_at: comment.edited_at,
            created_at: comment.created_at,
            updated_at: comment.updated_at,
            access: CommentAccessResponse::from(comment.access),
        }
    }
}

/// One anchored comment thread on a document.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThreadResponse {
    pub id: String,
    pub asset_id: String,
    pub anchor: AnchorResponse,
    pub generation: i64,
    pub quoted_text: String,
    pub is_resolved: bool,
    pub resolved_at: Option<String>,
    pub resolved_by: Option<PersonRefResponse>,
    pub root_comment: CommentResponse,
    pub reply_count: i64,
    pub last_reply_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub access: ThreadAccessResponse,
}

/// A thread read through the routes of one kind holds an anchor of that kind: the service serves
/// one kind and a write takes the form of its asset.
pub(super) fn wrong_anchor() -> ApiError {
    ApiError::new(ErrorCode::Internal).with_cause("a comment thread with an anchor of another kind")
}

impl TryFrom<Thread> for ThreadResponse {
    type Error = ApiError;

    fn try_from(thread: Thread) -> Result<Self, ApiError> {
        let ThreadAnchor::Text {
            range,
            generation,
            quoted_text,
        } = thread.anchor
        else {
            return Err(wrong_anchor());
        };
        Ok(Self {
            id: thread.id.to_string(),
            asset_id: thread.asset_id.to_string(),
            anchor: AnchorResponse::from(range),
            generation,
            quoted_text,
            is_resolved: thread.is_resolved,
            resolved_at: thread.resolved_at,
            resolved_by: thread.resolved_by.map(PersonRefResponse::from),
            root_comment: CommentResponse::from(thread.root_comment),
            reply_count: thread.reply_count,
            last_reply_at: thread.last_reply_at,
            created_at: thread.created_at,
            updated_at: thread.updated_at,
            access: ThreadAccessResponse::from(thread.access),
        })
    }
}

/// Page of comment threads.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThreadPageResponse {
    pub data: Vec<ThreadResponse>,
    pub next_cursor: Option<String>,
}

/// Page of comments in a thread.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommentPageResponse {
    pub data: Vec<CommentResponse>,
    pub next_cursor: Option<String>,
}

/// One mention candidate.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CandidateResponse {
    pub id: String,
    pub display_name: String,
    pub is_guest: bool,
}

impl From<Candidate> for CandidateResponse {
    fn from(candidate: Candidate) -> Self {
        Self {
            id: candidate.id.to_string(),
            display_name: candidate.display_name,
            is_guest: candidate.is_guest,
        }
    }
}

/// Page of mention candidates.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CandidatePageResponse {
    pub data: Vec<CandidateResponse>,
    pub next_cursor: Option<String>,
}
