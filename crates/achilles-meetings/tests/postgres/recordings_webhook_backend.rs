//! PostgreSQL tests that an Egress event moves only a recording made by Egress. A recording of the
//! other recorder is answered like a recording that does not exist.

use achilles_meetings::{
    RecordingStatus, WebhookApplied, WebhookOutcome, apply_livekit_webhook_event,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{JobState, job_of, rust_recording_in};
use crate::recordings_control_support::exec;
use crate::recordings_support::{
    RecordingFixture, recording_status_and_reason, setup_live_meeting,
};

fn plain_key(org_id: Uuid, recording_id: Uuid) -> String {
    format!(
        "egress/{}/{}.mp4",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

async fn send(pool: &PgPool, event_id: &str, event: &str, info: Value) -> WebhookApplied {
    let body =
        serde_json::to_vec(&json!({ "id": event_id, "event": event, "egressInfo": info })).unwrap();
    apply_livekit_webhook_event(pool, &body).await.unwrap()
}

/// The three events of an Egress job that asks for `key` in the fixture's room: it became
/// active, it failed without a file, and it ended with a file.
fn events_for(fix: &RecordingFixture, egress_id: &str, key: &str) -> [(&'static str, Value); 3] {
    let asked = json!({ "fileOutputs": [{ "filepath": key }] });
    [
        (
            "egress_started",
            json!({
                "egressId": egress_id, "roomName": fix.room_name,
                "status": "EGRESS_ACTIVE", "roomComposite": asked,
            }),
        ),
        (
            "egress_ended",
            json!({
                "egressId": egress_id, "roomName": fix.room_name,
                "status": "EGRESS_FAILED", "roomComposite": asked,
            }),
        ),
        (
            "egress_ended",
            json!({
                "egressId": egress_id, "roomName": fix.room_name,
                "status": "EGRESS_COMPLETE",
                "fileResults": [{
                    "filename": key, "location": "https://s3.local/done.mp4",
                    "size": 8192, "duration": "15900000000"
                }],
            }),
        ),
    ]
}

/// What an event may not change on a recording of the other recorder.
#[derive(Debug, PartialEq, Eq)]
struct Untouched {
    status: RecordingStatus,
    egress_id: Option<String>,
    has_recorder_left: bool,
    updated_at: String,
    capture: Option<JobState>,
}

async fn read(pool: &PgPool, recording_id: Uuid) -> Untouched {
    let (egress_id, has_recorder_left, updated_at): (Option<String>, bool, String) =
        sqlx::query_as(
            "SELECT egress_id, recorder_left_at IS NOT NULL, updated_at::text \
             FROM meeting_recordings WHERE id = $1",
        )
        .bind(recording_id)
        .fetch_one(pool)
        .await
        .unwrap();
    Untouched {
        status: recording_status_and_reason(pool, recording_id).await.0,
        egress_id,
        has_recorder_left,
        updated_at,
        capture: job_of(pool, recording_id, "capture").await,
    }
}

#[tokio::test]
async fn an_egress_event_with_the_key_of_the_other_recorder_moves_nothing() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    for status in [RecordingStatus::Starting, RecordingStatus::Recording] {
        let rec = rust_recording_in(&db.pool, &fix, status).await;
        let before = read(&db.pool, rec).await;
        assert_eq!(before.capture.as_ref().unwrap().status, "queued");
        // A recording id that no row has gets the same three events.
        let nobody = Uuid::now_v7();

        let ours = events_for(&fix, "EG_other", &plain_key(fix.org_id, rec));
        let unknown = events_for(&fix, "EG_nobody", &plain_key(fix.org_id, nobody));
        for (idx, ((event, info), (_, unknown_info))) in ours.into_iter().zip(unknown).enumerate() {
            let label = format!("{status:?}, {event} {idx}");
            let id = format!("evt_{}_{idx}", rec.simple());
            let applied = send(&db.pool, &id, event, info).await;
            let id = format!("evt_{}_{idx}", nobody.simple());
            let applied_unknown = send(&db.pool, &id, event, unknown_info).await;
            assert_eq!(applied.outcome, WebhookOutcome::Handled, "{label}");
            assert_eq!(
                (applied.wake_reconcile, applied.wake_hash),
                (applied_unknown.wake_reconcile, applied_unknown.wake_hash),
                "{label}: answered as for a recording that does not exist"
            );
            assert_eq!(read(&db.pool, rec).await, before, "{label}");
        }
        // One recording is active at a time: this one makes room for the next state.
        exec(
            &db.pool,
            "DELETE FROM meeting_recordings WHERE id = $1",
            rec,
        )
        .await;
    }

    db.finish().await;
}

#[tokio::test]
async fn an_egress_event_never_finds_the_other_recorder_by_an_egress_id() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    // No code gives such a row an Egress id. Should one ever hold one, an event that names it
    // still moves nothing.
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    exec(
        &db.pool,
        "UPDATE meeting_recordings SET egress_id = 'EG_held' WHERE id = $1",
        rec,
    )
    .await;
    let before = read(&db.pool, rec).await;

    let key = plain_key(fix.org_id, rec);
    for (idx, (event, info)) in events_for(&fix, "EG_held", &key).into_iter().enumerate() {
        let id = format!("evt_held_{idx}");
        let applied = send(&db.pool, &id, event, info).await;
        assert_eq!(applied.outcome, WebhookOutcome::Handled, "{event} {idx}");
        assert_eq!(read(&db.pool, rec).await, before, "{event} {idx}");
    }

    // Neither does a recorder that is reported to have left the room under that id.
    let left = serde_json::to_vec(&json!({
        "id": "evt_held_left",
        "event": "participant_left",
        "room": { "name": fix.room_name },
        "participant": { "identity": "EG_held", "sid": "PA_held", "kind": "EGRESS" },
    }))
    .unwrap();
    let applied = apply_livekit_webhook_event(&db.pool, &left).await.unwrap();
    assert_eq!(applied.outcome, WebhookOutcome::Handled);
    assert_eq!(read(&db.pool, rec).await, before, "participant_left");

    db.finish().await;
}
