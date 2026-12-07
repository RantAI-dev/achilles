//! Meetings (W3-5): the `MediaPlane` port and its LiveKit and noop adapters, 60 s join tokens, the
//! signed LiveKit webhook, the meeting lifecycle and the reaper and eviction jobs.
//! docs/calendar-meetings.md "Meetings" is the spec.

mod caller;
mod error;
mod jobs;
pub mod livekit;
mod media;
mod membership;
mod queries;
mod service;
mod types;
mod validation;
mod webhook;

pub use caller::Caller;
pub use error::MeetingError;
pub use jobs::{
    MeetingsDeleteRoomHandler, MeetingsReapHandler, MeetingsRemoveParticipantHandler,
    register_job_handlers,
};
pub use media::{BoxFuture, JoinGrant, JoinToken, MediaError, MediaPlane, RoomConfig};
pub use membership::MeetingsMembershipHook;
pub use queries::{KIND_DELETE_ROOM, KIND_REAP, KIND_REMOVE_PARTICIPANT};
pub use service::MeetingService;
pub use types::{
    AdmissionState, CreateMeetingInput, EndReason, JoinMeetingResponse, Meeting, MeetingDetail,
    MeetingKind, MeetingParticipant, MeetingStatus, Page, ParticipantRole, SeedMeetingInput,
    SeedMeetingParticipant,
};
pub use webhook::{WebhookOutcome, apply_livekit_webhook};
