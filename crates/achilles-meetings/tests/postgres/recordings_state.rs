//! PostgreSQL tests for `meeting_recordings` schema, constraints, transitions, events, trigger,
//! and lock order.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

use achilles_auth::OrgRole;
use achilles_db::outbox::{Fanout, OutboxRouter, RealtimeEvent, process_one_outbox_row};
use achilles_meetings::recordings_for_test::{
    NewRecording, ProcessingInput, ReasonRule, bind_egress_id, clear_recorder_left,
    insert_starting, lock_active_recording_of_meeting, lock_recording, resolve_recording,
    set_recorder_left, stop_active_recording_in_tx, to_failed, to_processing, to_ready,
    to_recording, to_stopping,
};
use achilles_meetings::{
    RecordingEndReason, RecordingStatus, RecordingWakes, register_outbox_handlers,
};
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_support::{
    add_roster_with_all_states, create_recording_in_status, default_recording_config,
    insert_ready_blob, make_recording_service, recording_status_and_reason, setup_live_meeting,
};
use crate::support::{caller, insert_member, insert_org};

#[derive(Default, Clone)]
pub(crate) struct TestFanout {
    events: Arc<Mutex<Vec<(Uuid, Uuid, RealtimeEvent)>>>,
}

impl TestFanout {
    pub(crate) fn take(&self) -> Vec<(Uuid, Uuid, RealtimeEvent)> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

impl Fanout for TestFanout {
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: RealtimeEvent) {
        self.events.lock().unwrap().push((org_id, user_id, event));
    }
}

const ALL_STATUSES: [RecordingStatus; 6] = [
    RecordingStatus::Starting,
    RecordingStatus::Recording,
    RecordingStatus::Stopping,
    RecordingStatus::Processing,
    RecordingStatus::Ready,
    RecordingStatus::Failed,
];

fn is_transition_allowed(from: RecordingStatus, to: RecordingStatus) -> bool {
    matches!(
        (from, to),
        (
            RecordingStatus::Starting,
            RecordingStatus::Recording
                | RecordingStatus::Stopping
                | RecordingStatus::Processing
                | RecordingStatus::Failed
        ) | (
            RecordingStatus::Recording,
            RecordingStatus::Stopping | RecordingStatus::Processing | RecordingStatus::Failed
        ) | (
            RecordingStatus::Stopping,
            RecordingStatus::Processing | RecordingStatus::Failed
        ) | (
            RecordingStatus::Processing,
            RecordingStatus::Ready | RecordingStatus::Failed
        ) | (RecordingStatus::Failed, RecordingStatus::Processing)
    )
}

#[tokio::test]
async fn transition_matrix_allows_only_valid_edges_and_emits_events_only_on_change() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    for from in ALL_STATUSES {
        for to in ALL_STATUSES {
            if to == RecordingStatus::Starting {
                // `starting` has no incoming transition function; verify no transition leaves `from` as `starting`
                continue;
            }
            let rec_id = create_recording_in_status(
                &db.pool,
                fix.org_id,
                fix.meeting_id,
                fix.session_number,
                &fix.room_name,
                Some(fix.host_id),
                from,
            )
            .await;

            let events_before: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM outbox_events WHERE payload->>'recordingId' = $1",
            )
            .bind(rec_id.hyphenated().to_string())
            .fetch_one(&db.pool)
            .await
            .unwrap();

            let blob_id = if to == RecordingStatus::Ready {
                Some(insert_ready_blob(&db.pool, fix.org_id).await)
            } else {
                None
            };

            let mut tx = db.pool.begin().await.unwrap();
            let changed = match to {
                RecordingStatus::Starting | RecordingStatus::Composing => unreachable!(),
                RecordingStatus::Recording => to_recording(&mut tx, rec_id).await.unwrap(),
                RecordingStatus::Stopping => {
                    to_stopping(&mut tx, rec_id, RecordingEndReason::HostStopped)
                        .await
                        .unwrap()
                }
                RecordingStatus::Processing => to_processing(
                    &mut tx,
                    rec_id,
                    ProcessingInput {
                        size_bytes: 1024,
                        duration_seconds: Some(15),
                        reason_if_unset: RecordingEndReason::EgressInterrupted,
                    },
                )
                .await
                .unwrap(),
                RecordingStatus::Ready => to_ready(&mut tx, rec_id, blob_id.unwrap(), 1024, 0)
                    .await
                    .unwrap(),
                RecordingStatus::Failed => to_failed(
                    &mut tx,
                    rec_id,
                    RecordingEndReason::EgressLost,
                    ReasonRule::KeepFirst,
                )
                .await
                .unwrap(),
            };
            tx.commit().await.unwrap();

            let expected_allowed = is_transition_allowed(from, to);
            assert_eq!(changed, expected_allowed, "edge {from:?} -> {to:?}");

            let (actual_status, _) = recording_status_and_reason(&db.pool, rec_id).await;
            let expected_status = if expected_allowed { to } else { from };
            assert_eq!(
                actual_status, expected_status,
                "status after {from:?} -> {to:?}"
            );

            let events_after: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM outbox_events WHERE payload->>'recordingId' = $1",
            )
            .bind(rec_id.hyphenated().to_string())
            .fetch_one(&db.pool)
            .await
            .unwrap();
            if expected_allowed {
                let expected_delta = if to == RecordingStatus::Ready { 2 } else { 1 };
                assert_eq!(events_after, events_before + expected_delta);
            } else {
                assert_eq!(events_after, events_before);
            }

            // Clean up any active row before next iteration.
            sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
                .bind(rec_id)
                .execute(&db.pool)
                .await
                .unwrap();
        }
    }

    db.finish().await;
}

#[tokio::test]
async fn reason_precedence_override_and_recovery_rules_hold() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    // 1. First reason wins across stopping -> processing -> failed (KeepFirst).
    let r1 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    {
        let mut tx = db.pool.begin().await.unwrap();
        assert!(
            to_stopping(&mut tx, r1, RecordingEndReason::MaxDuration)
                .await
                .unwrap()
        );
        assert!(
            to_processing(
                &mut tx,
                r1,
                ProcessingInput {
                    size_bytes: 5000,
                    duration_seconds: None,
                    reason_if_unset: RecordingEndReason::EgressInterrupted,
                },
            )
            .await
            .unwrap()
        );
        assert!(
            to_failed(
                &mut tx,
                r1,
                RecordingEndReason::ProcessingFailed,
                ReasonRule::KeepFirst,
            )
            .await
            .unwrap()
        );
        tx.commit().await.unwrap();
    }
    assert_eq!(
        recording_status_and_reason(&db.pool, r1).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::MaxDuration)
        )
    );

    // 2. Failed with `egress_lost` recovers to `processing` with `egress_interrupted`.
    {
        let mut tx = db.pool.begin().await.unwrap();
        let rec_lost = create_recording_in_status_in_tx(&mut tx, &fix).await;
        assert!(
            to_failed(
                &mut tx,
                rec_lost,
                RecordingEndReason::EgressLost,
                ReasonRule::KeepFirst,
            )
            .await
            .unwrap()
        );
        assert!(
            to_processing(
                &mut tx,
                rec_lost,
                ProcessingInput {
                    size_bytes: 2048,
                    duration_seconds: Some(33),
                    reason_if_unset: RecordingEndReason::EgressInterrupted,
                },
            )
            .await
            .unwrap()
        );
        tx.commit().await.unwrap();
        assert_eq!(
            recording_status_and_reason(&db.pool, rec_lost).await,
            (
                RecordingStatus::Processing,
                Some(RecordingEndReason::EgressInterrupted)
            )
        );
        sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
            .bind(rec_lost)
            .execute(&db.pool)
            .await
            .unwrap();
    }

    // A failed row recovers for 23 hours after its end; later its file may already be going.
    for (ended_ago, recovers) in [("22 hours 59 minutes", true), ("23 hours 1 minute", false)] {
        let mut tx = db.pool.begin().await.unwrap();
        let late = create_recording_in_status_in_tx(&mut tx, &fix).await;
        let reason = RecordingEndReason::EgressLost;
        assert!(
            to_failed(&mut tx, late, reason, ReasonRule::KeepFirst)
                .await
                .unwrap()
        );
        sqlx::query("UPDATE meeting_recordings SET ended_at = now() - $2::interval WHERE id = $1")
            .bind(late)
            .bind(ended_ago)
            .execute(&mut *tx)
            .await
            .unwrap();
        let input = ProcessingInput {
            size_bytes: 2048,
            duration_seconds: Some(33),
            reason_if_unset: reason,
        };
        let changed = to_processing(&mut tx, late, input).await.unwrap();
        assert_eq!(changed, recovers, "ended {ended_ago} ago");
        tx.rollback().await.unwrap();
    }

    // 3. Failed with `host_stopped` recovers and keeps `host_stopped`.
    let r3 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Stopping,
    )
    .await;
    {
        let mut tx = db.pool.begin().await.unwrap();
        assert!(
            to_failed(
                &mut tx,
                r3,
                RecordingEndReason::EgressLost,
                ReasonRule::KeepFirst,
            )
            .await
            .unwrap()
        );
        assert!(
            to_processing(
                &mut tx,
                r3,
                ProcessingInput {
                    size_bytes: 100,
                    duration_seconds: None,
                    reason_if_unset: RecordingEndReason::EgressInterrupted,
                },
            )
            .await
            .unwrap()
        );
        tx.commit().await.unwrap();
    }
    assert_eq!(
        recording_status_and_reason(&db.pool, r3).await,
        (
            RecordingStatus::Processing,
            Some(RecordingEndReason::HostStopped)
        )
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(r3)
        .execute(&db.pool)
        .await
        .unwrap();

    // 4. Failed with `processing_failed` CANNOT recover to `processing`.
    let r4 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    {
        let mut tx = db.pool.begin().await.unwrap();
        assert!(
            to_failed(
                &mut tx,
                r4,
                RecordingEndReason::ProcessingFailed,
                ReasonRule::Override,
            )
            .await
            .unwrap()
        );
        assert!(
            !to_processing(
                &mut tx,
                r4,
                ProcessingInput {
                    size_bytes: 100,
                    duration_seconds: Some(1),
                    reason_if_unset: RecordingEndReason::EgressInterrupted,
                },
            )
            .await
            .unwrap()
        );
        tx.commit().await.unwrap();
    }
    assert_eq!(
        recording_status_and_reason(&db.pool, r4).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::ProcessingFailed)
        )
    );

    // 5. `Override` with `egress_lost` overrides `host_stopped` but NEVER replaces `start_timeout`.
    let r5 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Stopping,
    )
    .await;
    {
        let mut tx = db.pool.begin().await.unwrap();
        assert!(
            to_failed(
                &mut tx,
                r5,
                RecordingEndReason::EgressLost,
                ReasonRule::Override,
            )
            .await
            .unwrap()
        );
        tx.commit().await.unwrap();
    }
    assert_eq!(
        recording_status_and_reason(&db.pool, r5).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::EgressLost)
        )
    );

    let r6 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;
    {
        let mut tx = db.pool.begin().await.unwrap();
        assert!(
            to_stopping(&mut tx, r6, RecordingEndReason::StartTimeout)
                .await
                .unwrap()
        );
        assert!(
            to_failed(
                &mut tx,
                r6,
                RecordingEndReason::EgressLost,
                ReasonRule::Override,
            )
            .await
            .unwrap()
        );
        tx.commit().await.unwrap();
    }
    assert_eq!(
        recording_status_and_reason(&db.pool, r6).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::StartTimeout)
        )
    );

    db.finish().await;
}

async fn create_recording_in_status_in_tx(
    tx: &mut sqlx::PgConnection,
    fix: &crate::recordings_support::RecordingFixture,
) -> Uuid {
    let id = Uuid::now_v7();
    assert!(
        insert_starting(
            tx,
            &NewRecording {
                id,
                org_id: fix.org_id,
                meeting_id: fix.meeting_id,
                session_number: fix.session_number,
                livekit_room_name: fix.room_name.clone(),
                started_by: Some(fix.host_id),
            },
        )
        .await
        .unwrap()
    );
    id
}

#[tokio::test]
async fn metadata_helpers_to_ready_attempt_guard_and_stop_active_recording() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    // No active recording yet -> stop_active_recording_in_tx returns false.
    {
        let mut tx = db.pool.begin().await.unwrap();
        assert!(
            lock_active_recording_of_meeting(&mut tx, fix.meeting_id)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            !stop_active_recording_in_tx(&mut tx, fix.meeting_id)
                .await
                .unwrap()
        );
        tx.commit().await.unwrap();
    }

    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;

    {
        let mut tx = db.pool.begin().await.unwrap();
        assert!(bind_egress_id(&mut tx, rec_id, "EG_first").await.unwrap());
        assert!(!bind_egress_id(&mut tx, rec_id, "EG_second").await.unwrap());
        assert!(set_recorder_left(&mut tx, rec_id).await.unwrap());
        assert!(!set_recorder_left(&mut tx, rec_id).await.unwrap());
        assert!(clear_recorder_left(&mut tx, rec_id).await.unwrap());
        assert!(!clear_recorder_left(&mut tx, rec_id).await.unwrap());
        assert!(to_recording(&mut tx, rec_id).await.unwrap());
        assert!(
            stop_active_recording_in_tx(&mut tx, fix.meeting_id)
                .await
                .unwrap()
        );
        // Already stopping -> second call is a no-op.
        assert!(
            !stop_active_recording_in_tx(&mut tx, fix.meeting_id)
                .await
                .unwrap()
        );

        let locked = lock_recording(&mut tx, rec_id).await.unwrap().unwrap();
        assert_eq!(locked.row.egress_id.as_deref(), Some("EG_first"));
        assert!(locked.meeting_is_live_in_room);
        assert_eq!(locked.host_org_id, fix.org_id);
        assert!(locked.row.stop_requested_at_ms.is_some());
        assert_eq!(
            locked.row.end_reason,
            Some(RecordingEndReason::MeetingEnded)
        );

        assert!(
            to_processing(
                &mut tx,
                rec_id,
                ProcessingInput {
                    size_bytes: 1234,
                    duration_seconds: None,
                    reason_if_unset: RecordingEndReason::EgressInterrupted,
                },
            )
            .await
            .unwrap()
        );
        // set_recorder_left is ignored once no longer active.
        assert!(!set_recorder_left(&mut tx, rec_id).await.unwrap());
        tx.commit().await.unwrap();
    }

    // Attempt mismatch fails to transition to ready.
    let blob_id = insert_ready_blob(&db.pool, fix.org_id).await;
    {
        let mut tx = db.pool.begin().await.unwrap();
        assert!(!to_ready(&mut tx, rec_id, blob_id, 2048, 1).await.unwrap());
        assert!(to_ready(&mut tx, rec_id, blob_id, 2048, 0).await.unwrap());
        tx.commit().await.unwrap();
    }
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await,
        (
            RecordingStatus::Ready,
            Some(RecordingEndReason::MeetingEnded)
        )
    );

    db.finish().await;
}

#[tokio::test]
async fn recording_changed_receivers_and_exact_payload_keys() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, true).await;
    let roster = add_roster_with_all_states(&db.pool, &fix).await;

    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;

    let rows = sqlx::query(
        "SELECT target_org_id, target_user_id, payload \
         FROM outbox_events \
         WHERE event_type = 'meeting.recording_changed' AND payload->>'recordingId' = $1",
    )
    .bind(rec_id.hyphenated().to_string())
    .fetch_all(&db.pool)
    .await
    .unwrap();

    let expected_users: BTreeSet<Uuid> =
        [fix.host_id, roster.admitted, roster.pending, roster.waiting]
            .into_iter()
            .collect();
    let actual_users: BTreeSet<Uuid> = rows
        .iter()
        .map(|r| r.try_get::<Uuid, _>("target_user_id").unwrap())
        .collect();
    assert_eq!(actual_users, expected_users);
    assert!(!actual_users.contains(&roster.rejected));

    let expected_keys: BTreeSet<&str> = [
        "meetingId",
        "recordingId",
        "sessionNumber",
        "status",
        "isDeletable",
        "isConsentEnforced",
        "isOptIn",
        "startedBy",
        "startedAt",
        "endedAt",
        "endReason",
        "updatedAt",
    ]
    .into_iter()
    .collect();

    for row in &rows {
        assert_eq!(row.try_get::<Uuid, _>("target_org_id").unwrap(), fix.org_id);
        let payload: Value = row.try_get("payload").unwrap();
        let obj = payload.as_object().unwrap();
        let actual_keys: BTreeSet<&str> = obj.keys().map(String::as_str).collect();
        assert_eq!(actual_keys, expected_keys);
        assert_eq!(obj["status"], "starting");
        assert!(obj["endedAt"].is_null());
        assert!(obj["endReason"].is_null());
        assert!(obj["startedAt"].as_str().unwrap().ends_with('Z'));
        assert!(obj["updatedAt"].as_str().unwrap().ends_with('Z'));
    }

    db.finish().await;
}

#[tokio::test]
async fn recording_deleted_reaches_session_readers_only() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, true).await;
    let roster = add_roster_with_all_states(&db.pool, &fix).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Ready,
    )
    .await;

    let router = register_outbox_handlers(OutboxRouter::new()).unwrap();
    let fanout = TestFanout::default();
    while process_one_outbox_row(&db.pool, &router, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    fanout.take();

    let svc = make_recording_service(
        db.pool.clone(),
        None,
        &default_recording_config(),
        RecordingWakes::new(None),
    );
    svc.delete(&host_c, fix.meeting_id, rec_id).await.unwrap();

    // One aggregate row. The recording row is gone by delivery, so the session number travels in
    // the payload and receivers resolve from it, the same as `meeting.recording_ready`.
    let rows = sqlx::query(
        "SELECT aggregate_type, delivery_mode, payload FROM outbox_events \
         WHERE event_type = 'meeting.recording_deleted' AND payload->>'recordingId' = $1",
    )
    .bind(rec_id.hyphenated().to_string())
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        rows[0].try_get::<String, _>("aggregate_type").unwrap(),
        "meeting"
    );
    assert_eq!(
        rows[0].try_get::<String, _>("delivery_mode").unwrap(),
        "aggregate"
    );
    assert_eq!(
        rows[0].try_get::<Value, _>("payload").unwrap(),
        json!({
            "meetingId": fix.meeting_id.hyphenated().to_string(),
            "recordingId": rec_id.hyphenated().to_string(),
            "sessionNumber": fix.session_number,
        })
    );

    while process_one_outbox_row(&db.pool, &router, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    let delivered: Vec<_> = fanout
        .take()
        .into_iter()
        .filter(|(_, _, evt)| evt.event_type == "meeting.recording_deleted")
        .collect();

    // The host and the admitted person may list the session. Pending, waiting and rejected people
    // may not, so they get nothing, even though they get `meeting.recording_changed`.
    let recipients: BTreeSet<Uuid> = delivered.iter().map(|(_, u, _)| *u).collect();
    assert_eq!(
        recipients,
        [fix.host_id, roster.admitted].into_iter().collect()
    );
    for (_, _, evt) in &delivered {
        assert_eq!(
            evt.data,
            json!({
                "meetingId": fix.meeting_id.hyphenated().to_string(),
                "recordingId": rec_id.hyphenated().to_string(),
            })
        );
    }

    db.finish().await;
}

#[tokio::test]
async fn recording_ready_resolves_receivers_at_delivery_time_and_handles_kicked_or_non_ready() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, true).await;
    let roster = add_roster_with_all_states(&db.pool, &fix).await;
    let to_kick = insert_member(&db.pool, fix.org_id, "ToKick", OrgRole::Member).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            achilles_meetings::AddParticipantsInput {
                user_ids: vec![to_kick.to_string()],
            },
        )
        .await
        .unwrap();
    fix.service
        .admit_participant(&host_c, fix.meeting_id, to_kick)
        .await
        .unwrap();

    let router = register_outbox_handlers(OutboxRouter::new()).unwrap();
    let fanout = TestFanout::default();
    while process_one_outbox_row(&db.pool, &router, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    fanout.take();

    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Ready,
    )
    .await;

    // Kick `to_kick` AFTER `meeting.recording_ready` was inserted, BEFORE delivery.
    fix.service
        .kick_participant(&host_c, fix.meeting_id, to_kick)
        .await
        .unwrap();

    while process_one_outbox_row(&db.pool, &router, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    let delivered = fanout.take();
    let ready_events: Vec<_> = delivered
        .into_iter()
        .filter(|(_, _, evt)| evt.event_type == "meeting.recording_ready")
        .collect();

    let recipients: BTreeSet<Uuid> = ready_events.iter().map(|(_, u, _)| *u).collect();
    assert_eq!(
        recipients,
        [fix.host_id, roster.admitted].into_iter().collect()
    );
    assert!(!recipients.contains(&to_kick));

    for (_, _, evt) in &ready_events {
        assert_eq!(
            evt.data["meetingId"],
            fix.meeting_id.hyphenated().to_string()
        );
        let rec_obj = evt.data["recording"].as_object().unwrap();
        assert_eq!(rec_obj["id"], rec_id.hyphenated().to_string());
        assert_eq!(rec_obj["status"], "ready");
        assert_eq!(rec_obj["contentType"], "video/mp4");
        assert_eq!(rec_obj["sizeBytes"], 4096);
    }

    // Non-ready or deleted recording produces zero deliveries.
    let proc_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    sqlx::query(
        "INSERT INTO outbox_events \
             (id, org_id, event_type, aggregate_type, aggregate_id, payload, delivery_mode, status, attempts, available_at) \
         VALUES ($1, $2, 'meeting.recording_ready', 'meeting', $3, $4, 'aggregate', 'pending', 0, now())",
    )
    .bind(Uuid::now_v7())
    .bind(fix.org_id)
    .bind(fix.meeting_id)
    .bind(json!({
        "meetingId": fix.meeting_id.hyphenated().to_string(),
        "recordingId": proc_id.hyphenated().to_string(),
    }))
    .execute(&db.pool)
    .await
    .unwrap();

    while process_one_outbox_row(&db.pool, &router, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    let extra_ready: Vec<_> = fanout
        .take()
        .into_iter()
        .filter(|(_, _, evt)| evt.event_type == "meeting.recording_ready")
        .collect();
    assert!(extra_ready.is_empty());

    db.finish().await;
}

#[tokio::test]
async fn unique_active_index_blocks_across_two_orgs_until_terminal() {
    let db = TestDb::new().await;
    let fix1 = setup_live_meeting(&db.pool, false).await;
    let fix2 = setup_live_meeting(&db.pool, false).await;

    let id1 = Uuid::now_v7();
    let id2 = Uuid::now_v7();
    {
        let mut tx = db.pool.begin().await.unwrap();
        assert!(
            insert_starting(
                &mut tx,
                &NewRecording {
                    id: id1,
                    org_id: fix1.org_id,
                    meeting_id: fix1.meeting_id,
                    session_number: fix1.session_number,
                    livekit_room_name: fix1.room_name.clone(),
                    started_by: Some(fix1.host_id),
                },
            )
            .await
            .unwrap()
        );
        // Second org is blocked while first is active.
        assert!(
            !insert_starting(
                &mut tx,
                &NewRecording {
                    id: id2,
                    org_id: fix2.org_id,
                    meeting_id: fix2.meeting_id,
                    session_number: fix2.session_number,
                    livekit_room_name: fix2.room_name.clone(),
                    started_by: Some(fix2.host_id),
                },
            )
            .await
            .unwrap()
        );
        assert!(
            to_processing(
                &mut tx,
                id1,
                ProcessingInput {
                    size_bytes: 512,
                    duration_seconds: Some(1),
                    reason_if_unset: RecordingEndReason::HostStopped,
                },
            )
            .await
            .unwrap()
        );
        // Once processing (non-active), second org can start.
        assert!(
            insert_starting(
                &mut tx,
                &NewRecording {
                    id: id2,
                    org_id: fix2.org_id,
                    meeting_id: fix2.meeting_id,
                    session_number: fix2.session_number,
                    livekit_room_name: fix2.room_name.clone(),
                    started_by: Some(fix2.host_id),
                },
            )
            .await
            .unwrap()
        );
        tx.commit().await.unwrap();
    }

    db.finish().await;
}

#[tokio::test]
async fn every_check_constraint_is_enforced() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let blob_id = insert_ready_blob(&db.pool, fix.org_id).await;

    let valid_id = Uuid::now_v7();
    let valid_key = format!(
        "egress/{}/{}.mp4",
        fix.org_id.hyphenated(),
        valid_id.hyphenated()
    );
    let long_str = "x".repeat(129);

    let bad_queries = vec![
        // session_number <= 0
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key) \
             VALUES ($1, $2, $3, 0, 'starting', 'room', $4)",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key),
        // invalid status
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key) \
             VALUES ($1, $2, $3, 1, 'paused', 'room', $4)",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key),
        // empty room_name
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key) \
             VALUES ($1, $2, $3, 1, 'starting', '', $4)",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key),
        // room_name > 128 chars
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key) \
             VALUES ($1, $2, $3, 1, 'starting', $5, $4)",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key)
        .bind(&long_str),
        // mismatched storage_key
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key) \
             VALUES ($1, $2, $3, 1, 'starting', 'room', 'egress/wrong.mp4')",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id),
        // empty egress_id
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key, egress_id) \
             VALUES ($1, $2, $3, 1, 'starting', 'room', $4, '')",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key),
        // egress_id > 128 chars
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key, egress_id) \
             VALUES ($1, $2, $3, 1, 'starting', 'room', $4, $5)",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key)
        .bind(&long_str),
        // invalid end_reason
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key, end_reason) \
             VALUES ($1, $2, $3, 1, 'stopping', 'room', $4, 'mystery')",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key),
        // duration_seconds < 0
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key, duration_seconds) \
             VALUES ($1, $2, $3, 1, 'starting', 'room', $4, -1)",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key),
        // size_bytes <= 0
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key, size_bytes) \
             VALUES ($1, $2, $3, 1, 'starting', 'room', $4, 0)",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key),
        // ready without blob_id
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key, ended_at, end_reason) \
             VALUES ($1, $2, $3, 1, 'ready', 'room', $4, now(), 'host_stopped')",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key),
        // non-ready with blob_id
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key, ended_at, end_reason, blob_id) \
             VALUES ($1, $2, $3, 1, 'processing', 'room', $4, now(), 'host_stopped', $5)",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key)
        .bind(blob_id),
        // processing without ended_at
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key, end_reason) \
             VALUES ($1, $2, $3, 1, 'processing', 'room', $4, 'host_stopped')",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key),
        // starting with ended_at
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key, ended_at) \
             VALUES ($1, $2, $3, 1, 'starting', 'room', $4, now())",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key),
        // stopping without end_reason
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key) \
             VALUES ($1, $2, $3, 1, 'stopping', 'room', $4)",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key),
        // starting with end_reason
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key, end_reason) \
             VALUES ($1, $2, $3, 1, 'starting', 'room', $4, 'host_stopped')",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key),
        // processing_attempts > 5
        sqlx::query(
            "INSERT INTO meeting_recordings (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key, processing_attempts) \
             VALUES ($1, $2, $3, 1, 'starting', 'room', $4, 6)",
        )
        .bind(valid_id)
        .bind(fix.org_id)
        .bind(fix.meeting_id)
        .bind(&valid_key),
    ];

    for q in bad_queries {
        let err = q.execute(&db.pool).await.unwrap_err();
        let code = err
            .as_database_error()
            .and_then(|d| d.code())
            .map(|c| c.to_string());
        assert_eq!(
            code.as_deref(),
            Some("23514"),
            "expected CHECK violation, got {err}"
        );
    }

    db.finish().await;
}

#[tokio::test]
async fn delete_trigger_records_only_processing_keys_across_cascades() {
    let db = TestDb::new().await;

    // 1. Direct delete of a processing recording inserts into orphan table; other statuses do not.
    let fix1 = setup_live_meeting(&db.pool, false).await;
    for status in [
        RecordingStatus::Starting,
        RecordingStatus::Recording,
        RecordingStatus::Stopping,
        RecordingStatus::Ready,
        RecordingStatus::Failed,
    ] {
        let id = create_recording_in_status(
            &db.pool,
            fix1.org_id,
            fix1.meeting_id,
            fix1.session_number,
            &fix1.room_name,
            Some(fix1.host_id),
            status,
        )
        .await;
        sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
            .bind(id)
            .execute(&db.pool)
            .await
            .unwrap();
    }
    let count_non_proc: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(count_non_proc, 0);

    let p_direct = create_recording_in_status(
        &db.pool,
        fix1.org_id,
        fix1.meeting_id,
        fix1.session_number,
        &fix1.room_name,
        Some(fix1.host_id),
        RecordingStatus::Processing,
    )
    .await;
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(p_direct)
        .execute(&db.pool)
        .await
        .unwrap();

    // 2. Deleting a meeting cascades to processing recording.
    let p_meeting = create_recording_in_status(
        &db.pool,
        fix1.org_id,
        fix1.meeting_id,
        fix1.session_number,
        &fix1.room_name,
        Some(fix1.host_id),
        RecordingStatus::Processing,
    )
    .await;
    sqlx::query("DELETE FROM meetings WHERE id = $1")
        .bind(fix1.meeting_id)
        .execute(&db.pool)
        .await
        .unwrap();

    // 3. Deleting an organization cascades and orphan key survives org delete.
    let fix2 = setup_live_meeting(&db.pool, false).await;
    let p_org = create_recording_in_status(
        &db.pool,
        fix2.org_id,
        fix2.meeting_id,
        fix2.session_number,
        &fix2.room_name,
        Some(fix2.host_id),
        RecordingStatus::Processing,
    )
    .await;
    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix2.org_id)
        .execute(&db.pool)
        .await
        .unwrap();

    // 4. Deleting host membership cascades through meeting to processing recording.
    let fix3 = setup_live_meeting(&db.pool, false).await;
    let p_member = create_recording_in_status(
        &db.pool,
        fix3.org_id,
        fix3.meeting_id,
        fix3.session_number,
        &fix3.room_name,
        Some(fix3.host_id),
        RecordingStatus::Processing,
    )
    .await;
    sqlx::query("DELETE FROM org_members WHERE org_id = $1 AND user_id = $2")
        .bind(fix3.org_id)
        .bind(fix3.host_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let recorded_keys: BTreeSet<String> =
        sqlx::query_scalar("SELECT storage_key FROM meeting_recording_orphan_keys")
            .fetch_all(&db.pool)
            .await
            .unwrap()
            .into_iter()
            .collect();
    let expected_keys: BTreeSet<String> = [
        format!(
            "egress/{}/{}.mp4",
            fix1.org_id.hyphenated(),
            p_direct.hyphenated()
        ),
        format!(
            "egress/{}/{}.mp4",
            fix1.org_id.hyphenated(),
            p_meeting.hyphenated()
        ),
        format!(
            "egress/{}/{}.mp4",
            fix2.org_id.hyphenated(),
            p_org.hyphenated()
        ),
        format!(
            "egress/{}/{}.mp4",
            fix3.org_id.hyphenated(),
            p_member.hyphenated()
        ),
    ]
    .into_iter()
    .collect();
    assert_eq!(recorded_keys, expected_keys);

    db.finish().await;
}

#[tokio::test]
async fn ready_recording_allows_meeting_and_org_deletes_but_blocks_blob_delete() {
    let db = TestDb::new().await;
    let fix1 = setup_live_meeting(&db.pool, false).await;
    let r1 = create_recording_in_status(
        &db.pool,
        fix1.org_id,
        fix1.meeting_id,
        fix1.session_number,
        &fix1.room_name,
        Some(fix1.host_id),
        RecordingStatus::Ready,
    )
    .await;
    let blob_id: Uuid = sqlx::query_scalar("SELECT blob_id FROM meeting_recordings WHERE id = $1")
        .bind(r1)
        .fetch_one(&db.pool)
        .await
        .unwrap();

    // Deleting a blob still referenced by a ready recording fails with SQLSTATE 23503.
    let err = sqlx::query("DELETE FROM blobs WHERE id = $1")
        .bind(blob_id)
        .execute(&db.pool)
        .await
        .unwrap_err();
    let code = err
        .as_database_error()
        .and_then(|d| d.code())
        .map(|c| c.to_string());
    assert_eq!(code.as_deref(), Some("23503"));

    // Deleting the meeting with a ready recording succeeds (blob stays).
    sqlx::query("DELETE FROM meetings WHERE id = $1")
        .bind(fix1.meeting_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let blob_still_there: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1")
        .bind(blob_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(blob_still_there, 1);

    // Deleting an organization that owns a ready recording and its blob succeeds.
    let fix2 = setup_live_meeting(&db.pool, false).await;
    create_recording_in_status(
        &db.pool,
        fix2.org_id,
        fix2.meeting_id,
        fix2.session_number,
        &fix2.room_name,
        Some(fix2.host_id),
        RecordingStatus::Ready,
    )
    .await;
    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix2.org_id)
        .execute(&db.pool)
        .await
        .unwrap();

    db.finish().await;
}

#[tokio::test]
async fn lock_recording_waits_for_uncommitted_org_delete_then_returns_none_without_deadlock() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;

    // Resolve without lock succeeds before delete.
    {
        let mut conn = db.pool.acquire().await.unwrap();
        assert_eq!(
            resolve_recording(&mut conn, rec_id).await.unwrap(),
            Some((fix.org_id, fix.meeting_id))
        );
    }

    // Tx 1 deletes the organization and stays uncommitted.
    let mut del_tx = db.pool.begin().await.unwrap();
    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(&mut *del_tx)
        .await
        .unwrap();

    // Tx 2 calls `lock_recording` in a spawned task; first gets its backend PID so we can observe
    // it blocking on the `organizations` lock without sleeping.
    let mut tx2 = db.pool.begin().await.unwrap();
    let tx2_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx2)
        .await
        .unwrap();

    let lock_handle = tokio::spawn(async move {
        let locked = lock_recording(&mut tx2, rec_id).await?;
        tx2.commit().await?;
        Ok::<_, achilles_meetings::MeetingError>(locked)
    });

    // Wait until Tx 2 is blocked on a PostgreSQL lock.
    for _ in 0..500 {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted)",
        )
        .bind(tx2_pid)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        if waiting {
            break;
        }
        tokio::task::yield_now().await;
    }

    del_tx.commit().await.unwrap();

    let locked = lock_handle.await.unwrap().unwrap();
    assert!(locked.is_none());

    // Sanity check: unrelated org still exists cleanly.
    let _other_org = insert_org(&db.pool, "Survivor").await;

    db.finish().await;
}
