//! Meeting recording domain types, state transitions, outbox events, and session access.

mod access;
mod consent;
mod control;
mod decide;
mod decide_rust;
pub(crate) mod events;
mod expected_ready;
pub(crate) mod finish;
mod hash_give_up;
mod hash_worker;
mod library;
mod log_crypto;
mod ownership;
mod purge;
mod reconcile;
mod reconcile_rust;
mod service;
mod start_limits;
mod start_retry;
mod store;
mod transitions;
mod types;
pub(crate) mod webhook;

pub use consent::{ConsentDecision, ConsentInput, RecordingConsent};
pub use control::{
    CaptureEnd, CaptureGrant, ComposeFailure, ComposeGrant, ComposeResult, ConsentInterval,
    ConsentView, ConsentWithdrawal, ControlError, Lease, LimitKind, LogObjectMeta, Missing,
    RecorderControl, StoredLogObject,
};
pub use events::recording_event_for_pages;
pub use hash_worker::{
    HashOutcome, RecordingHashDeps, drain_orphan_recording_keys, hash_once,
    run_recording_hash_worker,
};
pub use log_crypto::{
    KeyMissing, LogKey, LogKeyConfigError, LogKeyring, MAX_LOG_OBJECT_BYTES,
    MAX_LOG_OBJECTS_PER_RECORDING, MAX_SEALED_LOG_OBJECT_BYTES, OpenError, SealError,
    open_log_object, seal_log_object,
};
pub use ownership::recording_owned_keys;
pub use purge::{
    OpenUpload, OpenUploadsPage, PurgeObjectPage, PurgeReport, RecordingPurgeDeps,
    RecordingPurgeStore, SecondNetReport, purge_once, purge_second_net_once, run_recording_purge,
};
pub use reconcile::{
    ReconcileReport, RecordingReconcileDeps, reconcile_once, run_recording_reconcile,
};
pub use reconcile_rust::run_rust_recording_reconcile;
pub use service::{RecordingService, RecordingWakes};
pub use start_limits::{
    MAX_STORED_LOG_BYTES, MAX_WAITING_COMPOSE_SECONDS, check_rust_start_limits,
};
pub use store::{
    MAX_RECORDING_BYTES, NewRecordingBlob, RecordingBlobStore, RecordingFileType,
    RecordingOutputStore, RecordingStoreError, VerifiedRecording,
};
pub(crate) use transitions::stop_active_recording_in_tx;
pub(crate) use types::RecorderBackend;
pub use types::{ActiveRecording, MeetingRecording, RecordingEndReason, RecordingStatus};

/// Test-only wrappers exposing `pub(crate)` transition and access functions to integration tests.
#[doc(hidden)]
pub mod for_test {
    use sqlx::PgConnection;
    use uuid::Uuid;

    use crate::error::MeetingError;

    pub use super::access::ReadableRecording;
    pub use super::consent::{StayInterval, StayIntervals, Withdrawal};
    pub use super::hash_worker::{
        HashWorkerTimings, drain_orphan_recording_keys_with, hash_once_with_timings,
        run_recording_hash_worker_with_timings,
    };
    pub use super::purge::{
        PurgeTimings, purge_once_with, purge_second_net_once_with, run_recording_purge_with_timings,
    };
    pub use super::reconcile::{
        ReconcileTimings, reconcile_once_with_memory, run_recording_reconcile_with_timings,
    };
    pub use super::reconcile_rust::{ReconcileMemory, rust_reconcile_once};
    pub use super::transitions::{
        LockedRecording, NewRecording, ProcessingInput, ReasonRule, RecordingRow, StartBackend,
    };
    pub use super::types::{RecorderBackend, recording_output_key};

    pub async fn resolve_recording(
        conn: &mut PgConnection,
        recording_id: Uuid,
    ) -> Result<Option<(Uuid, Uuid)>, MeetingError> {
        super::transitions::resolve_recording(conn, recording_id).await
    }

    pub async fn lock_recording(
        conn: &mut PgConnection,
        recording_id: Uuid,
    ) -> Result<Option<LockedRecording>, MeetingError> {
        super::transitions::lock_recording(conn, recording_id).await
    }

    pub async fn lock_active_recording_of_meeting(
        conn: &mut PgConnection,
        meeting_id: Uuid,
    ) -> Result<Option<RecordingRow>, MeetingError> {
        super::transitions::lock_active_recording_of_meeting(conn, meeting_id).await
    }

    pub async fn insert_starting(
        conn: &mut PgConnection,
        new: &NewRecording,
    ) -> Result<bool, MeetingError> {
        super::transitions::insert_starting(conn, new, StartBackend::Egress).await
    }

    /// Starts a `rust` recording with a key row of the test's choice.
    pub async fn insert_starting_rust(
        conn: &mut PgConnection,
        new: &NewRecording,
        key_salt: &[u8; 32],
        master_key_id: &str,
    ) -> Result<bool, MeetingError> {
        let backend = StartBackend::Rust {
            key_salt,
            master_key_id,
        };
        super::transitions::insert_starting(conn, new, backend).await
    }

    pub async fn to_composing(
        conn: &mut PgConnection,
        recording_id: Uuid,
        reason: super::RecordingEndReason,
        duration_seconds: Option<i64>,
    ) -> Result<bool, MeetingError> {
        super::transitions::to_composing(conn, recording_id, reason, duration_seconds).await
    }

    pub async fn end_capture(
        conn: &mut PgConnection,
        recording_id: Uuid,
        reason: super::RecordingEndReason,
        rule: ReasonRule,
    ) -> Result<bool, MeetingError> {
        super::transitions::end_capture(conn, recording_id, reason, rule).await
    }

    pub async fn composing_to_processing(
        conn: &mut PgConnection,
        recording_id: Uuid,
        output_key: &str,
        size_bytes: i64,
        duration_seconds: Option<i64>,
    ) -> Result<bool, MeetingError> {
        super::transitions::composing_to_processing(
            conn,
            recording_id,
            output_key,
            size_bytes,
            duration_seconds,
        )
        .await
    }

    pub async fn processing_to_composing(
        conn: &mut PgConnection,
        recording_id: Uuid,
        claimed_attempt: i32,
        claimed_lease_until_us: i64,
        retry_delay: std::time::Duration,
    ) -> Result<bool, MeetingError> {
        super::transitions::processing_to_composing(
            conn,
            recording_id,
            Some((claimed_attempt, claimed_lease_until_us)),
            retry_delay,
        )
        .await
    }

    pub async fn composing_to_failed(
        conn: &mut PgConnection,
        recording_id: Uuid,
        last_error: &str,
    ) -> Result<bool, MeetingError> {
        super::transitions::composing_to_failed(conn, recording_id, last_error).await
    }

    /// Claims the next hash attempt as the hash worker does. Returns the attempt number and the
    /// lease, in microseconds, that the claim is fenced on.
    pub async fn claim_processing_attempt(
        conn: &mut PgConnection,
        recording_id: Uuid,
        expected_attempt: i32,
        lease_duration: std::time::Duration,
    ) -> Result<Option<(i32, i64)>, MeetingError> {
        let claimed = super::transitions::claim_processing_attempt(
            conn,
            recording_id,
            expected_attempt,
            lease_duration,
        )
        .await?;
        Ok(claimed.map(|claim| (claim.attempt, claim.lease_until_us)))
    }

    /// The Stay intervals a recorder reads.
    pub async fn consent_view(
        conn: &mut PgConnection,
        recording_id: Uuid,
    ) -> Result<StayIntervals, MeetingError> {
        super::consent::consent_view(conn, recording_id).await
    }

    pub async fn bind_egress_id(
        conn: &mut PgConnection,
        recording_id: Uuid,
        egress_id: &str,
    ) -> Result<bool, MeetingError> {
        super::transitions::bind_egress_id(conn, recording_id, egress_id).await
    }

    pub async fn set_recorder_left(
        conn: &mut PgConnection,
        recording_id: Uuid,
    ) -> Result<bool, MeetingError> {
        super::transitions::set_recorder_left(conn, recording_id).await
    }

    pub async fn clear_recorder_left(
        conn: &mut PgConnection,
        recording_id: Uuid,
    ) -> Result<bool, MeetingError> {
        super::transitions::clear_recorder_left(conn, recording_id).await
    }

    pub async fn to_recording(
        conn: &mut PgConnection,
        recording_id: Uuid,
    ) -> Result<bool, MeetingError> {
        super::transitions::to_recording(conn, recording_id).await
    }

    pub async fn to_stopping(
        conn: &mut PgConnection,
        recording_id: Uuid,
        reason: super::RecordingEndReason,
    ) -> Result<bool, MeetingError> {
        super::transitions::to_stopping(conn, recording_id, reason).await
    }

    pub async fn to_processing(
        conn: &mut PgConnection,
        recording_id: Uuid,
        input: ProcessingInput,
    ) -> Result<bool, MeetingError> {
        super::transitions::to_processing(conn, recording_id, input).await
    }

    pub async fn to_failed(
        conn: &mut PgConnection,
        recording_id: Uuid,
        reason: super::RecordingEndReason,
        rule: ReasonRule,
    ) -> Result<bool, MeetingError> {
        super::transitions::to_failed(conn, recording_id, reason, rule).await
    }

    pub async fn to_ready(
        conn: &mut PgConnection,
        recording_id: Uuid,
        blob_id: Uuid,
        size_bytes: i64,
        claimed_attempt: i32,
    ) -> Result<bool, MeetingError> {
        super::transitions::to_ready(conn, recording_id, blob_id, size_bytes, claimed_attempt).await
    }

    pub async fn stop_active_recording_in_tx(
        conn: &mut PgConnection,
        meeting_id: Uuid,
    ) -> Result<bool, MeetingError> {
        super::transitions::stop_active_recording_in_tx(conn, meeting_id).await
    }

    pub async fn list_readable_recordings(
        conn: &mut PgConnection,
        org_id: Uuid,
        user_id: Uuid,
        meeting_id: Uuid,
        cursor: Option<(&str, Uuid)>,
        limit: i64,
    ) -> Result<Vec<ReadableRecording>, MeetingError> {
        super::access::list_readable_recordings(conn, org_id, user_id, meeting_id, cursor, limit)
            .await
    }

    pub async fn find_readable_recording(
        conn: &mut PgConnection,
        org_id: Uuid,
        user_id: Uuid,
        meeting_id: Uuid,
        recording_id: Uuid,
    ) -> Result<Option<ReadableRecording>, MeetingError> {
        super::access::find_readable_recording(conn, org_id, user_id, meeting_id, recording_id)
            .await
    }
}
