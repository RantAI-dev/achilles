//! One recording from its start to its deletion, with the calls a recorder program makes. The
//! recorder is built and deployed apart from the server, so the names, the format and the limits
//! both sides rely on are written out here. A change of one of them needs a change of both.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_meetings::{
    CaptureEnd, ComposeResult, ControlError, HashOutcome, LogObjectMeta,
    MAX_LOG_OBJECTS_PER_RECORDING, MAX_SEALED_LOG_OBJECT_BYTES, Missing, RecordingFileType,
    RecordingStatus, RecordingWakes, VerifiedRecording, hash_once, open_log_object,
    seal_log_object,
};

use crate::pg::TestDb;
use crate::recordings_control_support::{FakeOutputStore, control, keyring};
use crate::recordings_hash_support::{FakeRecordingBlobStore, VerifyBehavior, make_deps};
use crate::recordings_purge_support::{FakePurgeStore, left_of, pass, purge_deps};
use crate::recordings_support::{
    default_recording_config, make_recording_service, recording_status_and_reason,
    setup_live_meeting,
};
use crate::support::caller;

const SAID: [&[u8]; 2] = [
    b"the forecast for the third quarter",
    b"who signs the lease",
];
const FILE_BYTES: u64 = 48_211;

#[tokio::test]
async fn a_recording_goes_from_its_start_to_its_deletion_through_the_recorder_calls() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let wakes = RecordingWakes::new(None);
    let config = default_recording_config();
    let service = make_recording_service(db.pool.clone(), None, &config, wakes)
        .with_rust_recorder(Arc::new(keyring()));
    let outputs = FakeOutputStore::new();
    let recorder = control(&db.pool).with_output_store(outputs.clone());
    let status = async |id| recording_status_and_reason(&db.pool, id).await.0;
    assert!(recorder.claim_capture("capture-1").await.unwrap().is_none());

    // The program in the room.
    let started = service.start(&host, fix.meeting_id).await.unwrap();
    let id = started.id;
    let grant = recorder.claim_capture("capture-1").await.unwrap().unwrap();
    assert_eq!((grant.recording_id, grant.org_id), (id, fix.org_id));
    assert_eq!(
        grant.log_prefix,
        format!("recording-logs/{}/{id}/", fix.org_id)
    );
    let fence = grant.lease.fence;
    assert_eq!((fence, grant.lease.stop_requested), (1, false));
    let lease = recorder.renew_capture(id, fence, true).await.unwrap();
    assert_eq!(status(id).await, RecordingStatus::Recording);

    let logs = FakePurgeStore::new();
    let mut stored = Vec::new();
    // A number is given to one upload only, so an object can count behind a gap. The gap stays.
    for (seq, said) in [0, 65].into_iter().zip(SAID) {
        let sealed = seal_log_object(&grant.log_key, id, 1, seq, said).unwrap();
        // 8 bytes of name and version, 12 of the nonce, 16 of the tag.
        assert_eq!(sealed.len(), said.len() + 36);
        assert!(sealed.starts_with(b"ACHLOGE1"));
        let meta = LogObjectMeta {
            seq,
            first_us: 1_000_000 + i64::from(seq),
            last_us: 2_000_000 + i64::from(seq),
            bytes: sealed.len() as u64,
            sha256: [7; 32],
            missing: Missing::default(),
        };
        recorder
            .record_log_object(id, fence, meta, lease.consent_seq)
            .await
            .unwrap();
        logs.put(&format!("{}{fence:010}-{seq:06}.mlog", grant.log_prefix));
        stored.push((meta, sealed));
    }

    service.stop(&host, fix.meeting_id, id).await.unwrap();
    let lease = recorder.renew_capture(id, fence, true).await.unwrap();
    assert!(lease.stop_requested);
    let end = CaptureEnd {
        duration_ms: 10_000,
    };
    recorder.finish_capture(id, fence, end).await.unwrap();
    assert_eq!(status(id).await, RecordingStatus::Composing);
    let late = recorder.renew_capture(id, fence, true).await;
    assert!(matches!(late, Err(ControlError::Lost)), "{late:?}");

    // The program that makes the file.
    let grant = recorder.claim_compose("compose-1").await.unwrap().unwrap();
    assert_eq!(grant.recording_id, id);
    let objects: Vec<_> = grant.objects.iter().map(|o| (o.fence, o.meta)).collect();
    let expected: Vec<_> = stored.iter().map(|(meta, _)| (fence, *meta)).collect();
    assert_eq!(objects, expected);
    for ((meta, sealed), said) in stored.iter().zip(SAID) {
        let opened = open_log_object(&grant.log_key, id, 1, meta.seq, sealed).unwrap();
        assert_eq!(opened, said);
    }
    let file = format!("egress/{}/{id}.f0000000001.mp4", fix.org_id);
    assert_eq!(grant.output_key, file);
    outputs.put(&file, FILE_BYTES);
    logs.put(&file);
    let result = ComposeResult {
        size_bytes: FILE_BYTES,
        duration_ms: 10_000,
    };
    recorder
        .finish_compose(id, grant.lease.fence, result)
        .await
        .unwrap();
    assert_eq!(status(id).await, RecordingStatus::Processing);

    // The server takes the file, here a WebM one, and the log goes.
    let blobs = FakeRecordingBlobStore::new();
    let found = VerifiedRecording {
        size_bytes: i64::try_from(FILE_BYTES).unwrap(),
        file_type: RecordingFileType::Webm,
        ..FakeRecordingBlobStore::default_verified()
    };
    blobs.push_verify(&file, VerifyBehavior::Immediate(Ok(found)));
    let outcome = hash_once(&make_deps(db.pool.clone(), blobs)).await.unwrap();
    assert_eq!(outcome, HashOutcome::Ready);
    assert_eq!(status(id).await, RecordingStatus::Ready);
    pass(&purge_deps(&db.pool, &logs)).await;
    assert_eq!(left_of(&logs, fix.org_id, id), [file]);

    service.delete(&host, fix.meeting_id, id).await.unwrap();
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recordings WHERE id = $1")
        .bind(id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(left, 0);
    db.finish().await;
}

#[test]
fn the_limits_of_a_recording_log_are_the_ones_the_recorder_keeps() {
    assert_eq!(MAX_SEALED_LOG_OBJECT_BYTES, 67_108_864);
    assert_eq!(MAX_LOG_OBJECTS_PER_RECORDING, 16_384);
}
