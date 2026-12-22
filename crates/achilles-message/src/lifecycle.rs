//! `ConversationLifecycleHook` (W3-7, docs/calendar-meetings.md "Calls"): chat tells other modules,
//! inside its own transaction, that a person left a conversation or that the conversation closed.
//! The calls module revokes that person's call access, or ends the live call.

use achilles_audit::AuditContext;
use achilles_auth::BoxFuture;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

/// Why a conversation closed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConversationCloseReason {
    Dissolved,
    Archived,
}

/// A lifecycle hook failure; `cause` is for logs only, and `retry` is how a
/// fresh transaction may clear it (the shared classification where the database
/// error was known, [`achilles_core::error::RetryClass::Refused`] otherwise).
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("conversation lifecycle hook failed: {cause}")]
pub struct LifecycleHookError {
    pub cause: String,
    pub retry: achilles_core::error::RetryClass,
}

/// Called by `achilles-message` inside the transaction that changes the roster or closes the
/// conversation, while that transaction holds the `chat_channel_counters` row lock. An `Err` rolls
/// the whole change back. The hook must not commit.
pub trait ConversationLifecycleHook: Send + Sync {
    /// `(org_id, user_id)` left or was removed from `conversation_id` (its roster row is already
    /// deleted in `tx`). Not called when the same change empties the roster and archives the
    /// conversation: [`Self::conversation_closed`] is called instead.
    fn member_left<'a, 'c>(
        &'a self,
        tx: &'a mut Transaction<'c, Postgres>,
        audit: &'a AuditContext,
        conversation_id: Uuid,
        org_id: Uuid,
        user_id: Uuid,
    ) -> BoxFuture<'a, Result<(), LifecycleHookError>>
    where
        'c: 'a;

    /// `conversation_id` was dissolved or archived in `tx`. `departed` is the `(org_id, user_id)`
    /// whose leave emptied the roster and archived it, so the hook revokes that person too.
    fn conversation_closed<'a, 'c>(
        &'a self,
        tx: &'a mut Transaction<'c, Postgres>,
        audit: &'a AuditContext,
        conversation_id: Uuid,
        reason: ConversationCloseReason,
        departed: Option<(Uuid, Uuid)>,
    ) -> BoxFuture<'a, Result<(), LifecycleHookError>>
    where
        'c: 'a;
}

/// The default: nothing else reacts to roster or lifecycle changes.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopConversationLifecycleHook;

impl ConversationLifecycleHook for NoopConversationLifecycleHook {
    fn member_left<'a, 'c>(
        &'a self,
        _tx: &'a mut Transaction<'c, Postgres>,
        _audit: &'a AuditContext,
        _conversation_id: Uuid,
        _org_id: Uuid,
        _user_id: Uuid,
    ) -> BoxFuture<'a, Result<(), LifecycleHookError>>
    where
        'c: 'a,
    {
        Box::pin(async { Ok(()) })
    }

    fn conversation_closed<'a, 'c>(
        &'a self,
        _tx: &'a mut Transaction<'c, Postgres>,
        _audit: &'a AuditContext,
        _conversation_id: Uuid,
        _reason: ConversationCloseReason,
        _departed: Option<(Uuid, Uuid)>,
    ) -> BoxFuture<'a, Result<(), LifecycleHookError>>
    where
        'c: 'a,
    {
        Box::pin(async { Ok(()) })
    }
}
