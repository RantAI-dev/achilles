//! Shared PostgreSQL fixtures, `FakeEgressPlane`, and helpers for recording tests.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use achilles_auth::OrgRole;
use achilles_core::config::RecordingConfig;
use achilles_meetings::recordings_for_test::{
    NewRecording, ProcessingInput, ReasonRule, insert_starting, to_failed, to_processing, to_ready,
    to_recording, to_stopping,
};
use achilles_meetings::{
    AdmissionState, BoxFuture, CreateMeetingInput, EgressJob, EgressPlane, EgressStatus,
    MediaError, MediaPlane, MeetingError, MeetingService, RecordingEndReason,
    RecordingReconcileDeps, RecordingService, RecordingStatus, RecordingWakes,
};
use achilles_perm::PgPermissionService;
use sqlx::{PgPool, Row};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EgressCall {
    Start { room: String, storage_key: String },
    Stop { egress_id: String },
    ListRoom { room: String },
    ListActive,
    HasRecorder { room: String },
}

pub struct EgressGate {
    entered_rx: Option<oneshot::Receiver<()>>,
    release_tx: oneshot::Sender<()>,
}

impl EgressGate {
    pub async fn wait_entered(&mut self) {
        if let Some(rx) = self.entered_rx.take() {
            let _ = rx.await;
        }
    }

    pub fn release(self) {
        let _ = self.release_tx.send(());
    }
}

struct ArmedGate {
    entered_tx: oneshot::Sender<()>,
    release_rx: oneshot::Receiver<()>,
}

#[derive(Default)]
pub struct FakeEgressPlane {
    calls: Mutex<Vec<EgressCall>>,
    start_gates: Mutex<VecDeque<ArmedGate>>,
    stop_gates: Mutex<VecDeque<ArmedGate>>,
    list_room_gates: Mutex<VecDeque<ArmedGate>>,
    list_active_gates: Mutex<VecDeque<ArmedGate>>,
    has_recorder_gates: Mutex<VecDeque<ArmedGate>>,
    start_answers: Mutex<VecDeque<Result<EgressJob, MediaError>>>,
    stop_answers: Mutex<VecDeque<Result<(), MediaError>>>,
    list_room_answers: Mutex<VecDeque<Result<Vec<EgressJob>, MediaError>>>,
    list_active_answers: Mutex<VecDeque<Result<Vec<EgressJob>, MediaError>>>,
    has_recorder_answers: Mutex<VecDeque<Result<bool, MediaError>>>,
    next_seq: AtomicU64,
}

impl FakeEgressPlane {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn take_calls(&self) -> Vec<EgressCall> {
        std::mem::take(&mut *self.calls.lock().unwrap())
    }

    pub fn calls(&self) -> Vec<EgressCall> {
        self.calls.lock().unwrap().clone()
    }

    fn push_gate(queue: &Mutex<VecDeque<ArmedGate>>) -> EgressGate {
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        queue.lock().unwrap().push_back(ArmedGate {
            entered_tx,
            release_rx,
        });
        EgressGate {
            entered_rx: Some(entered_rx),
            release_tx,
        }
    }

    pub fn push_start_gate(&self) -> EgressGate {
        Self::push_gate(&self.start_gates)
    }

    pub fn push_stop_gate(&self) -> EgressGate {
        Self::push_gate(&self.stop_gates)
    }

    pub fn push_list_room_gate(&self) -> EgressGate {
        Self::push_gate(&self.list_room_gates)
    }

    pub fn push_list_active_gate(&self) -> EgressGate {
        Self::push_gate(&self.list_active_gates)
    }

    pub fn push_has_recorder_gate(&self) -> EgressGate {
        Self::push_gate(&self.has_recorder_gates)
    }

    pub fn push_start_answer(&self, answer: Result<EgressJob, MediaError>) {
        self.start_answers.lock().unwrap().push_back(answer);
    }

    pub fn push_stop_answer(&self, answer: Result<(), MediaError>) {
        self.stop_answers.lock().unwrap().push_back(answer);
    }

    pub fn push_list_room_answer(&self, answer: Result<Vec<EgressJob>, MediaError>) {
        self.list_room_answers.lock().unwrap().push_back(answer);
    }

    pub fn push_list_active_answer(&self, answer: Result<Vec<EgressJob>, MediaError>) {
        self.list_active_answers.lock().unwrap().push_back(answer);
    }

    pub fn push_has_recorder_answer(&self, answer: Result<bool, MediaError>) {
        self.has_recorder_answers.lock().unwrap().push_back(answer);
    }

    async fn pass_gate(queue: &Mutex<VecDeque<ArmedGate>>) {
        let gate = queue.lock().unwrap().pop_front();
        if let Some(gate) = gate {
            let _ = gate.entered_tx.send(());
            let _ = gate.release_rx.await;
        }
    }
}

impl EgressPlane for FakeEgressPlane {
    fn start<'a>(
        &'a self,
        room: &'a str,
        storage_key: &'a str,
    ) -> BoxFuture<'a, Result<EgressJob, MediaError>> {
        let room = room.to_owned();
        let storage_key = storage_key.to_owned();
        Box::pin(async move {
            self.calls.lock().unwrap().push(EgressCall::Start {
                room: room.clone(),
                storage_key: storage_key.clone(),
            });
            Self::pass_gate(&self.start_gates).await;
            if let Some(answer) = self.start_answers.lock().unwrap().pop_front() {
                return answer;
            }
            let seq = self.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
            Ok(EgressJob {
                egress_id: format!("EG_fake_{seq}"),
                room_name: room,
                requested_key: Some(storage_key),
                status: EgressStatus::Active,
                file: None,
            })
        })
    }

    fn stop<'a>(&'a self, egress_id: &'a str) -> BoxFuture<'a, Result<(), MediaError>> {
        let egress_id = egress_id.to_owned();
        Box::pin(async move {
            self.calls
                .lock()
                .unwrap()
                .push(EgressCall::Stop { egress_id });
            Self::pass_gate(&self.stop_gates).await;
            self.stop_answers
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or(Ok(()))
        })
    }

    fn list_room<'a>(&'a self, room: &'a str) -> BoxFuture<'a, Result<Vec<EgressJob>, MediaError>> {
        let room = room.to_owned();
        Box::pin(async move {
            self.calls
                .lock()
                .unwrap()
                .push(EgressCall::ListRoom { room });
            Self::pass_gate(&self.list_room_gates).await;
            self.list_room_answers
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| Ok(Vec::new()))
        })
    }

    fn list_active<'a>(&'a self) -> BoxFuture<'a, Result<Vec<EgressJob>, MediaError>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(EgressCall::ListActive);
            Self::pass_gate(&self.list_active_gates).await;
            self.list_active_answers
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| Ok(Vec::new()))
        })
    }

    fn has_recorder<'a>(&'a self, room: &'a str) -> BoxFuture<'a, Result<bool, MediaError>> {
        let room = room.to_owned();
        Box::pin(async move {
            self.calls
                .lock()
                .unwrap()
                .push(EgressCall::HasRecorder { room });
            Self::pass_gate(&self.has_recorder_gates).await;
            self.has_recorder_answers
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or(Ok(false))
        })
    }
}

pub fn default_recording_config() -> RecordingConfig {
    RecordingConfig {
        egress_enabled: true,
        org_quota_bytes: 53_687_091_200,
    }
}

pub fn make_recording_service(
    pool: PgPool,
    egress: Option<Arc<dyn EgressPlane>>,
    config: &RecordingConfig,
    wakes: RecordingWakes,
) -> RecordingService {
    let perm = Arc::new(PgPermissionService::new(pool.clone()));
    RecordingService::new(pool, perm, egress, config, wakes)
}

pub struct RecordingFixture {
    pub org_id: Uuid,
    pub host_id: Uuid,
    pub meeting_id: Uuid,
    pub room_name: String,
    pub session_number: i32,
    pub service: MeetingService,
}

pub struct RosterMembers {
    pub admitted: Uuid,
    pub pending: Uuid,
    pub waiting: Uuid,
    pub rejected: Uuid,
}

pub async fn setup_live_meeting(pool: &PgPool, lobby: bool) -> RecordingFixture {
    let org_id = insert_org(pool, "RecordingOrg").await;
    let host_id = insert_member(pool, org_id, "Host", OrgRole::Member).await;
    let media = FakeMediaPlane::new();
    let service = make_service(pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org_id, host_id, OrgRole::Member);

    let detail = service
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Recorded Sync".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: lobby,
            },
        )
        .await
        .unwrap();
    let meeting_id = detail.meeting.id;
    let joined = service.join_meeting(&host_c, meeting_id).await.unwrap();

    let session_number: i32 =
        sqlx::query_scalar("SELECT session_number FROM meetings WHERE id = $1")
            .bind(meeting_id)
            .fetch_one(pool)
            .await
            .unwrap();

    RecordingFixture {
        org_id,
        host_id,
        meeting_id,
        room_name: joined.room_name,
        session_number,
        service,
    }
}

pub async fn add_roster_with_all_states(pool: &PgPool, fix: &RecordingFixture) -> RosterMembers {
    let admitted = insert_member(pool, fix.org_id, "Admitted", OrgRole::Member).await;
    let pending = insert_member(pool, fix.org_id, "Pending", OrgRole::Member).await;
    let waiting = insert_member(pool, fix.org_id, "Waiting", OrgRole::Member).await;
    let rejected = insert_member(pool, fix.org_id, "Rejected", OrgRole::Member).await;

    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            achilles_meetings::AddParticipantsInput {
                user_ids: vec![
                    admitted.to_string(),
                    pending.to_string(),
                    waiting.to_string(),
                    rejected.to_string(),
                ],
            },
        )
        .await
        .unwrap();

    fix.service
        .admit_participant(&host_c, fix.meeting_id, admitted)
        .await
        .unwrap();
    let waiting_c = caller(fix.org_id, waiting, OrgRole::Member);
    assert!(matches!(
        fix.service.join_meeting(&waiting_c, fix.meeting_id).await,
        Err(MeetingError::MeetingNotAdmitted)
    ));
    fix.service
        .deny_participant(&host_c, fix.meeting_id, rejected)
        .await
        .unwrap();

    let states: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT user_id, admission_state FROM meeting_participants WHERE meeting_id = $1",
    )
    .bind(fix.meeting_id)
    .fetch_all(pool)
    .await
    .unwrap();
    for (uid, expected) in [
        (admitted, AdmissionState::Admitted),
        (pending, AdmissionState::Pending),
        (waiting, AdmissionState::Waiting),
        (rejected, AdmissionState::Rejected),
    ] {
        let actual = states
            .iter()
            .find(|(id, _)| *id == uid)
            .map(|(_, st)| st.as_str());
        assert_eq!(actual, Some(expected.as_str()));
    }

    RosterMembers {
        admitted,
        pending,
        waiting,
        rejected,
    }
}

pub async fn insert_ready_blob(pool: &PgPool, org_id: Uuid) -> Uuid {
    let blob_id = Uuid::now_v7();
    let storage_key = format!(
        "egress/{}/blob-{}.mp4",
        org_id.hyphenated(),
        blob_id.hyphenated()
    );
    sqlx::query(
        "INSERT INTO blobs \
             (id, org_id, sha256, size, content_type, filename, status, storage_key, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, 4096, 'video/mp4', 'recording.mp4', 'ready', $4, now() + interval '1 day', now())",
    )
    .bind(blob_id)
    .bind(org_id)
    .bind(vec![1_u8; 32])
    .bind(&storage_key)
    .execute(pool)
    .await
    .unwrap();
    blob_id
}

pub async fn create_recording_in_status(
    pool: &PgPool,
    org_id: Uuid,
    meeting_id: Uuid,
    session_number: i32,
    room_name: &str,
    started_by: Option<Uuid>,
    target: RecordingStatus,
) -> Uuid {
    let id = Uuid::now_v7();
    let blob_id = if target == RecordingStatus::Ready {
        Some(insert_ready_blob(pool, org_id).await)
    } else {
        None
    };

    let mut tx = pool.begin().await.unwrap();
    let inserted = insert_starting(
        &mut tx,
        &NewRecording {
            id,
            org_id,
            meeting_id,
            session_number,
            livekit_room_name: room_name.to_owned(),
            started_by,
        },
    )
    .await
    .unwrap();
    assert!(inserted, "expected insert_starting to succeed");

    match target {
        RecordingStatus::Starting => {}
        RecordingStatus::Recording => {
            assert!(to_recording(&mut tx, id).await.unwrap());
        }
        RecordingStatus::Stopping => {
            assert!(to_recording(&mut tx, id).await.unwrap());
            assert!(
                to_stopping(&mut tx, id, RecordingEndReason::HostStopped)
                    .await
                    .unwrap()
            );
        }
        RecordingStatus::Composing => panic!("an egress row is never composing"),
        RecordingStatus::Processing => {
            assert!(to_recording(&mut tx, id).await.unwrap());
            assert!(
                to_processing(
                    &mut tx,
                    id,
                    ProcessingInput {
                        size_bytes: 2048,
                        duration_seconds: Some(12),
                        reason_if_unset: RecordingEndReason::EgressInterrupted,
                    },
                )
                .await
                .unwrap()
            );
        }
        RecordingStatus::Ready => {
            assert!(to_recording(&mut tx, id).await.unwrap());
            assert!(
                to_processing(
                    &mut tx,
                    id,
                    ProcessingInput {
                        size_bytes: 2048,
                        duration_seconds: Some(12),
                        reason_if_unset: RecordingEndReason::HostStopped,
                    },
                )
                .await
                .unwrap()
            );
            assert!(
                to_ready(&mut tx, id, blob_id.unwrap(), 4096, 0)
                    .await
                    .unwrap()
            );
        }
        RecordingStatus::Failed => {
            assert!(
                to_failed(
                    &mut tx,
                    id,
                    RecordingEndReason::EgressLost,
                    ReasonRule::KeepFirst,
                )
                .await
                .unwrap()
            );
        }
    }

    tx.commit().await.unwrap();
    id
}

pub async fn recording_status_and_reason(
    pool: &PgPool,
    recording_id: Uuid,
) -> (RecordingStatus, Option<RecordingEndReason>) {
    let row = sqlx::query("SELECT status, end_reason FROM meeting_recordings WHERE id = $1")
        .bind(recording_id)
        .fetch_one(pool)
        .await
        .unwrap();
    let status_raw: String = row.try_get("status").unwrap();
    let reason_raw: Option<String> = row.try_get("end_reason").unwrap();
    (
        RecordingStatus::parse(&status_raw).unwrap(),
        reason_raw.as_deref().and_then(RecordingEndReason::parse),
    )
}

/// The egress id bound to a recording, or `None` while none is bound.
pub async fn egress_id_of(pool: &PgPool, recording_id: Uuid) -> Option<String> {
    sqlx::query_scalar("SELECT egress_id FROM meeting_recordings WHERE id = $1")
        .bind(recording_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Reconcile dependencies over the fake plane, for `reconcile_once` in tests.
pub fn make_reconcile_deps(
    pool: PgPool,
    fake: &Arc<FakeEgressPlane>,
    enabled: bool,
    wakes: RecordingWakes,
) -> RecordingReconcileDeps {
    RecordingReconcileDeps {
        pool,
        egress: Arc::clone(fake) as Arc<dyn EgressPlane>,
        enabled,
        wakes,
    }
}
