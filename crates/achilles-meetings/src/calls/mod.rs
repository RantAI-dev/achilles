//! In-org calls (W3-7, docs/calendar-meetings.md "Calls"): ringing, accept, decline, cancel and leave
//! on a `meetings` row of kind `call`, the ring and idle timeout jobs, the conversation lifecycle
//! hook, the active-call reader and the large-group card. Media is the meetings code.
//!
//! The public surface below is the contract the server is built against; the bodies are filled in
//! by the calls slice.

mod card;
mod types;

use std::collections::HashMap;
use std::sync::Arc;

use achilles_audit::AuditContext;
use achilles_core::calls::{ActiveCallError, ActiveCallReader, ActiveCallSummary, BoxFuture};
use achilles_db::jobs::{JobRegistry, JobRegistryError};
use achilles_message::{
    CardRegistry, ConversationCloseReason, ConversationLifecycleHook, LifecycleHookError,
};
use achilles_perm::PermissionService;
use sqlx::{PgPool, Postgres, Transaction};
use tokio::sync::Notify;
use uuid::Uuid;

pub use card::CallCardHandler;
pub use types::{
    Call, CallEndReason, CallMediaKind, CallParticipant, CallParticipantState, CallScope,
    CallSnapshot, CallState, StartCallInput, StartedCall,
};

use crate::caller::Caller;
use crate::error::MeetingError;
use crate::media::MediaPlane;

/// `scheduled_jobs.kind` of the 30 s ring timeout (dedupe key: the call id).
pub const KIND_RING_TIMEOUT: &str = "calls.ring_timeout";
/// `scheduled_jobs.kind` of the 60 s unconnected-call check (dedupe key: `{callId}:{idleEpoch}`).
pub const KIND_IDLE_TIMEOUT: &str = "calls.idle_timeout";
/// `scheduled_jobs.kind` that marks a large-group card ended (dedupe key: the call id).
pub const KIND_CARD_ENDED: &str = "calls.card_ended";
/// Card type of the "Join call" card a non-ringing group call posts.
pub const CALL_CARD_TYPE: &str = "calls.call";
/// A channel rings when it has at most this many active members, the initiator included.
pub const MAX_RINGING_GROUP_MEMBERS: usize = 12;

const NOT_BUILT: &str = "calls are not implemented yet";

/// The calls service. Every transition is one transaction in the lock order of the plan.
#[allow(dead_code, reason = "the stub bodies do not read the fields yet")]
pub struct CallService {
    pub(crate) pool: PgPool,
    pub(crate) perm: Arc<dyn PermissionService>,
    pub(crate) media: Option<Arc<dyn MediaPlane>>,
    /// Woken after a commit that wrote outbox rows.
    pub(crate) notify: Arc<Notify>,
    /// Holds the `calls.call` card handler; the large-group card is posted through it.
    pub(crate) cards: Arc<CardRegistry>,
}

impl CallService {
    #[must_use]
    pub fn new(
        pool: PgPool,
        perm: Arc<dyn PermissionService>,
        media: Option<Arc<dyn MediaPlane>>,
        notify: Arc<Notify>,
        cards: Arc<CardRegistry>,
    ) -> Self {
        Self {
            pool,
            perm,
            media,
            notify,
            cards,
        }
    }

    /// `POST /v1/calls`: starts a call, or joins the conversation's live call (`created = false`).
    pub async fn start_call(
        &self,
        _caller: &Caller,
        _input: StartCallInput,
    ) -> Result<StartedCall, MeetingError> {
        Err(MeetingError::Internal(NOT_BUILT.to_owned()))
    }

    /// `GET /v1/calls/{id}`.
    pub async fn get_call(&self, _caller: &Caller, _call_id: Uuid) -> Result<Call, MeetingError> {
        Err(MeetingError::Internal(NOT_BUILT.to_owned()))
    }

    /// `GET /v1/calls/active`: live calls on the caller's conversations, newest first.
    pub async fn list_active(&self, _caller: &Caller) -> Result<Vec<Call>, MeetingError> {
        Err(MeetingError::Internal(NOT_BUILT.to_owned()))
    }

    /// `POST /v1/calls/{id}/accept`.
    pub async fn accept(
        &self,
        _caller: &Caller,
        _call_id: Uuid,
        _client_id: Uuid,
    ) -> Result<Call, MeetingError> {
        Err(MeetingError::Internal(NOT_BUILT.to_owned()))
    }

    /// `POST /v1/calls/{id}/decline`.
    pub async fn decline(&self, _caller: &Caller, _call_id: Uuid) -> Result<Call, MeetingError> {
        Err(MeetingError::Internal(NOT_BUILT.to_owned()))
    }

    /// `POST /v1/calls/{id}/cancel`.
    pub async fn cancel(&self, _caller: &Caller, _call_id: Uuid) -> Result<Call, MeetingError> {
        Err(MeetingError::Internal(NOT_BUILT.to_owned()))
    }

    /// `POST /v1/calls/{id}/leave`.
    pub async fn leave(&self, _caller: &Caller, _call_id: Uuid) -> Result<Call, MeetingError> {
        Err(MeetingError::Internal(NOT_BUILT.to_owned()))
    }
}

/// Registers `calls.ring_timeout`, `calls.idle_timeout` and `calls.card_ended` on `registry`.
pub fn register_call_job_handlers(
    registry: JobRegistry,
    _media: Option<Arc<dyn MediaPlane>>,
) -> Result<JobRegistry, JobRegistryError> {
    Ok(registry)
}

/// The calls implementation of [`ConversationLifecycleHook`].
#[derive(Clone, Copy, Debug, Default)]
pub struct CallsLifecycleHook;

impl ConversationLifecycleHook for CallsLifecycleHook {
    fn member_left<'a, 'c>(
        &'a self,
        _tx: &'a mut Transaction<'c, Postgres>,
        _audit: &'a AuditContext,
        _conversation_id: Uuid,
        _org_id: Uuid,
        _user_id: Uuid,
    ) -> achilles_auth::BoxFuture<'a, Result<(), LifecycleHookError>>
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
    ) -> achilles_auth::BoxFuture<'a, Result<(), LifecycleHookError>>
    where
        'c: 'a,
    {
        Box::pin(async { Ok(()) })
    }
}

/// The real [`ActiveCallReader`], bound only with a media plane.
#[derive(Clone)]
pub struct PgActiveCallReader {
    pool: PgPool,
}

impl PgActiveCallReader {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl ActiveCallReader for PgActiveCallReader {
    fn active_calls<'a>(
        &'a self,
        _org_id: Uuid,
        _user_id: Uuid,
        _conversation_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashMap<Uuid, ActiveCallSummary>, ActiveCallError>> {
        let _pool = &self.pool;
        Box::pin(async { Ok(HashMap::new()) })
    }
}
