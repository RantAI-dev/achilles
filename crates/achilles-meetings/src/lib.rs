//! Meetings (W3-5, W3-6): the `MediaPlane` port and its LiveKit and noop adapters, 60 s join tokens, the
//! signed LiveKit webhook, the meeting lifecycle, the reaper and eviction jobs, the lobby and host
//! controls, the calendar conference hook, and in-org calls (W3-7, the `calls` module).
//! docs/calendar-meetings.md "Meetings" is the spec.

mod admission;
mod calendar_notice;
mod caller;
pub mod calls;
mod conference;
mod egress;
mod error;
mod host_controls;
mod invite;
mod invite_events;
mod jobs;
mod join_eligible;
mod leftover_repair;
pub mod livekit;
mod lobby;
mod media;
mod membership;
pub mod messages;
mod presence;
mod queries;
mod recordings;
mod roster;
mod series_gate;
mod service;
mod session_access;
mod session_repair;
mod sessions;
mod status_events;
mod types;
mod validation;
mod webhook;

pub use calendar_notice::{
    CalendarNoticeHandler, PgMeetingOpenCheck, register_calendar_notice_handler,
};
pub use caller::Caller;
pub use conference::{MeetingsConferenceProvisioner, PgLiveMeetingAvailability};
pub use egress::{EgressFile, EgressJob, EgressPlane, EgressStatus};
pub use error::MeetingError;
pub use invite::AddParticipantsInput;
pub use jobs::{
    MeetingsDeleteRoomHandler, MeetingsReapHandler, MeetingsRemoveParticipantHandler,
    register_job_handlers,
};
pub use leftover_repair::{
    LeftoverRepairReport, repair_leftover_meetings_once, repair_leftover_meetings_with_batch,
    run_leftover_repair, run_leftover_repair_every,
};
pub use media::{BoxFuture, JoinGrant, JoinToken, MediaError, MediaPlane, RoomConfig};
pub use membership::MeetingsMembershipHook;
pub use messages::{
    MeetingMessage, MeetingOutboxHandler, SendMeetingMessageInput,
    insert_message_created_event_for_test, register_outbox_handlers,
};
pub use queries::{KIND_DELETE_ROOM, KIND_REAP, KIND_REMOVE_PARTICIPANT};
#[doc(hidden)]
pub use recordings::for_test as recordings_for_test;
pub use recordings::{
    ActiveRecording, HashOutcome, MAX_RECORDING_BYTES, MeetingRecording, NewRecordingBlob,
    ReconcileReport, RecordingBlobStore, RecordingEndReason, RecordingFileType, RecordingHashDeps,
    RecordingOutputStore, RecordingReconcileDeps, RecordingService, RecordingStatus,
    RecordingStoreError, RecordingWakes, VerifiedRecording, drain_orphan_recording_keys, hash_once,
    reconcile_once, recording_event_for_pages, recording_owned_keys, run_recording_hash_worker,
    run_recording_reconcile, run_rust_recording_reconcile,
};
pub use recordings::{
    CaptureEnd, CaptureGrant, ComposeFailure, ComposeGrant, ComposeResult, ConsentInterval,
    ConsentView, ConsentWithdrawal, ControlError, Lease, LimitKind, LogObjectMeta, Missing,
    RecorderControl, StoredLogObject,
};
pub use recordings::{ConsentDecision, ConsentInput, RecordingConsent};
pub use recordings::{
    KeyMissing, LogKey, LogKeyConfigError, LogKeyring, MAX_LOG_OBJECT_BYTES,
    MAX_LOG_OBJECTS_PER_RECORDING, MAX_SEALED_LOG_OBJECT_BYTES, OpenError, SealError,
    open_log_object, seal_log_object,
};
pub use recordings::{
    MAX_STORED_LOG_BYTES, MAX_WAITING_COMPOSE_SECONDS, OpenUpload, OpenUploadsPage,
    PurgeObjectPage, PurgeReport, RecordingPurgeDeps, RecordingPurgeStore, SecondNetReport,
    check_rust_start_limits, purge_once, purge_second_net_once, run_recording_purge,
};
pub use service::MeetingService;
pub use session_access::{ReadableSessions, session_readers_for_test};
pub use session_repair::{repair_live_sessions_once, run_session_repair};
pub use types::{
    AdmissionState, CreateMeetingInput, EndReason, JoinMeetingResponse, Meeting, MeetingDetail,
    MeetingKind, MeetingParticipant, MeetingScheduleState, MeetingStatus, Page, ParticipantRole,
    SeedMeetingInput, SeedMeetingParticipant, UpdateMeetingSettingsInput,
};
pub use webhook::{
    WebhookApplied, WebhookOutcome, apply_livekit_webhook, apply_livekit_webhook_event,
};
