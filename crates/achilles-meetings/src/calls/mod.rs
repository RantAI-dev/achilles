//! In-org calls (W3-7, docs/calendar-meetings.md "Calls"): ringing, accept, decline, cancel and leave
//! on a `meetings` row of kind `call`, the ring and idle timeout jobs, the conversation lifecycle
//! hook, the active-call reader and the large-group card. Media is the meetings code.

mod answer;
mod card;
pub(crate) mod closers;
pub(crate) mod end;
mod events;
mod jobs;
mod lifecycle;
pub(crate) mod queries;
mod reader;
mod start;
mod types;

use std::sync::Arc;

use achilles_db::jobs::{JobRegistry, JobRegistryError};
use achilles_message::{CardRegistry, CardRegistryError};
use achilles_perm::PermissionService;
use sqlx::PgPool;
use tokio::sync::Notify;

pub use achilles_message::CALL_CARD_TYPE;
pub use card::CallCardHandler;
pub use closers::{CallsContactPairHook, KIND_CONTACT_CLOSED, KIND_MEMBER_DEACTIVATED};
pub use lifecycle::CallsLifecycleHook;
pub use reader::PgActiveCallReader;
pub use types::{
    Call, CallEndReason, CallMediaKind, CallParticipant, CallParticipantState, CallScope,
    CallSnapshot, CallState, StartCallInput, StartedCall,
};

use crate::media::MediaPlane;

/// `scheduled_jobs.kind` of the 30 s ring timeout (dedupe key: the call id).
pub const KIND_RING_TIMEOUT: &str = "calls.ring_timeout";
/// `scheduled_jobs.kind` of the 60 s unconnected-call check (dedupe key: `{callId}:{idleEpoch}`).
pub const KIND_IDLE_TIMEOUT: &str = "calls.idle_timeout";
/// `scheduled_jobs.kind` that marks a large-group card ended (dedupe key: the call id).
pub const KIND_CARD_ENDED: &str = "calls.card_ended";
/// A channel rings when it has at most this many active members, the initiator included.
pub const MAX_RINGING_GROUP_MEMBERS: usize = 12;

/// Registers all call scheduled job handlers (`calls.ring_timeout`, `calls.idle_timeout`,
/// `calls.card_ended`, `calls.contact_closed`, and `calls.member_deactivated`) on `registry`.
pub fn register_call_job_handlers(
    registry: JobRegistry,
    media: Option<Arc<dyn MediaPlane>>,
) -> Result<JobRegistry, JobRegistryError> {
    let registry = jobs::register_call_job_handlers(registry, media)?;
    closers::register_closer_job_handlers(registry)
}

/// Registers the `calls.call` card handler on `registry`.
pub fn register_call_card(registry: &mut CardRegistry) -> Result<(), CardRegistryError> {
    registry.register(Arc::new(CallCardHandler))
}

/// The calls service. Every transition is one transaction. Its lock order: the conversation's
/// `chat_channel_counters` row first, before any other row; then the shared contact pair locks of a
/// cross-org pair check and the shared `org_members` rows of the people a call may ring; then `calls`, `call_participants` by user,
/// conversations and messages, `meetings`, `meeting_participants` by user.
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
}
