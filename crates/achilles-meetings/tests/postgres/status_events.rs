//! `meeting.status_changed` and lobby `meeting.roster_changed` outbox frames: one row per
//! participant row in the same transaction as the status or admission write.

use std::collections::BTreeSet;
use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::meetings::{ConferenceProvisioner, ProvisionConferenceRequest};
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use achilles_meetings::calls::{CallMediaKind, StartCallInput};
use achilles_meetings::{
    CreateMeetingInput, KIND_REAP, MediaError, MediaPlane, MeetingError, MeetingKind,
    MeetingsConferenceProvisioner, SeedMeetingInput, SeedMeetingParticipant,
    UpdateMeetingSettingsInput, register_job_handlers,
};
use serde_json::Value;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::calls_service::{insert_accepted_contact, insert_dm, insert_ext_dm, make_call_service};
use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

pub(crate) struct FrameRow {
    pub(crate) org_id: Option<Uuid>,
    pub(crate) target_org_id: Option<Uuid>,
    pub(crate) target_user_id: Option<Uuid>,
    pub(crate) payload: Value,
}

pub(crate) async fn frames(pool: &PgPool, meeting_id: Uuid, event_type: &str) -> Vec<FrameRow> {
    let rows = sqlx::query(
        "SELECT org_id, target_org_id, target_user_id, payload FROM outbox_events \
         WHERE aggregate_id = $1 AND event_type = $2 \
         ORDER BY target_org_id ASC, target_user_id ASC",
    )
    .bind(meeting_id)
    .bind(event_type)
    .fetch_all(pool)
    .await
    .unwrap();
    rows.iter()
        .map(|row| FrameRow {
            org_id: row.try_get("org_id").unwrap(),
            target_org_id: row.try_get("target_org_id").unwrap(),
            target_user_id: row.try_get("target_user_id").unwrap(),
            payload: row.try_get("payload").unwrap(),
        })
        .collect()
}

fn targets(rows: &[FrameRow]) -> BTreeSet<(Uuid, Uuid)> {
    rows.iter()
        .filter_map(|row| match (row.target_org_id, row.target_user_id) {
            (Some(org), Some(user)) => Some((org, user)),
            _ => None,
        })
        .collect()
}

pub(crate) async fn participant_targets(pool: &PgPool, meeting_id: Uuid) -> BTreeSet<(Uuid, Uuid)> {
    sqlx::query_as::<_, (Uuid, Uuid)>(
        "SELECT participant_org_id, user_id FROM meeting_participants WHERE meeting_id = $1",
    )
    .bind(meeting_id)
    .fetch_all(pool)
    .await
    .unwrap()
    .into_iter()
    .collect()
}

fn with_status<'a>(rows: &'a [FrameRow], status: &str) -> Vec<&'a FrameRow> {
    rows.iter()
        .filter(|row| row.payload["status"] == status)
        .collect()
}

/// Every row targets exactly the expected participants, in their own org, for this meeting.
pub(crate) fn assert_frame_targets(
    rows: &[FrameRow],
    meeting_id: Uuid,
    expected: &BTreeSet<(Uuid, Uuid)>,
) {
    assert_eq!(rows.len(), expected.len(), "one row per participant");
    assert_eq!(targets(rows), *expected);
    for row in rows {
        assert_eq!(
            row.org_id, row.target_org_id,
            "row org is the participant org"
        );
        assert_eq!(
            row.payload["meetingId"],
            meeting_id.hyphenated().to_string().as_str()
        );
    }
}

fn assert_status_frames(
    rows: &[&FrameRow],
    meeting_id: Uuid,
    expected: &BTreeSet<(Uuid, Uuid)>,
    status: &str,
    started_at_null: bool,
) {
    let owned: Vec<FrameRow> = rows
        .iter()
        .map(|row| FrameRow {
            org_id: row.org_id,
            target_org_id: row.target_org_id,
            target_user_id: row.target_user_id,
            payload: row.payload.clone(),
        })
        .collect();
    assert_frame_targets(&owned, meeting_id, expected);
    for row in rows {
        assert_eq!(row.payload["status"], status);
        assert_eq!(
            row.payload["startedAt"].is_null(),
            started_at_null,
            "startedAt nullness for status {status}: {}",
            row.payload["startedAt"]
        );
        assert!(
            row.payload["updatedAt"]
                .as_str()
                .is_some_and(|s| s.ends_with('Z')),
            "updatedAt format: {}",
            row.payload["updatedAt"]
        );
    }
}

pub(crate) async fn create_meeting(
    svc: &achilles_meetings::MeetingService,
    host_c: &achilles_meetings::Caller,
    kind: &str,
    title: &str,
    invitees: &[Uuid],
    lobby: bool,
) -> Uuid {
    let detail = svc
        .create_meeting(
            host_c,
            CreateMeetingInput {
                kind: kind.to_owned(),
                title: title.to_owned(),
                participant_ids: invitees.iter().map(|u| u.to_string()).collect(),
                is_lobby_enabled: lobby,
            },
        )
        .await
        .unwrap();
    detail.meeting.id
}

// Behaviour 1: creating writes one idle frame per participant, actor included.
#[tokio::test]
async fn create_emits_idle_status_changed_to_every_participant() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let carol = insert_member(&db.pool, org, "Carol", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    let mid = create_meeting(&svc, &host_c, "scheduled", "Planning", &[bob, carol], false).await;
    let expected = participant_targets(&db.pool, mid).await;
    assert_eq!(expected.len(), 3);
    let rows = frames(&db.pool, mid, "meeting.status_changed").await;
    assert_status_frames(&with_status(&rows, "idle"), mid, &expected, "idle", true);
    for row in &rows {
        assert!(row.payload["endedAt"].is_null());
        assert!(row.payload["endReason"].is_null());
    }

    // An instant meeting with only the host writes exactly the host's frame.
    let solo = create_meeting(&svc, &host_c, "instant", "Solo", &[], false).await;
    let solo_expected = participant_targets(&db.pool, solo).await;
    let solo_rows = frames(&db.pool, solo, "meeting.status_changed").await;
    assert_status_frames(
        &with_status(&solo_rows, "idle"),
        solo,
        &solo_expected,
        "idle",
        true,
    );

    db.finish().await;
}

// Behaviours 1+2: a calendar-event create emits idle frames; the ON CONFLICT sync writes none.
#[tokio::test]
async fn conference_create_emits_and_conflict_writes_no_status_row() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let port = MeetingsConferenceProvisioner::new(db.pool.clone(), "https://work.example.test");
    let event = Uuid::now_v7();
    let request = |attendees: Vec<Uuid>| ProvisionConferenceRequest {
        org_id: org,
        host_user_id: host,
        calendar_event_id: event,
        title: "Weekly".to_owned(),
        attendee_user_ids: attendees,
    };

    let first = port.provision(request(vec![bob])).await.unwrap();
    let mid = first.meeting_id;
    let expected = participant_targets(&db.pool, mid).await;
    assert_eq!(expected.len(), 2);
    let rows = frames(&db.pool, mid, "meeting.status_changed").await;
    assert_status_frames(&with_status(&rows, "idle"), mid, &expected, "idle", true);

    // Same event again: the insert wins nothing, the roster syncs, and no new row is written.
    let again = port.provision(request(vec![bob])).await.unwrap();
    assert_eq!(again.meeting_id, mid);
    let after = frames(&db.pool, mid, "meeting.status_changed").await;
    assert_eq!(
        after.len(),
        rows.len(),
        "conflict path writes no status frame"
    );
    assert_status_frames(&with_status(&after, "idle"), mid, &expected, "idle", true);

    db.finish().await;
}

// Behaviour 3: the first join writes live frames with a startedAt, in the join transaction.
#[tokio::test]
async fn first_join_emits_live_with_started_at() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    let mid = create_meeting(&svc, &host_c, "instant", "Live soon", &[bob], false).await;
    let expected = participant_targets(&db.pool, mid).await;

    svc.join_meeting(&host_c, mid).await.unwrap();

    let rows = frames(&db.pool, mid, "meeting.status_changed").await;
    assert_status_frames(&with_status(&rows, "live"), mid, &expected, "live", false);
    for row in with_status(&rows, "live") {
        let started = row.payload["startedAt"].as_str().unwrap();
        assert!(started.ends_with('Z') && started.contains('T'), "{started}");
    }

    db.finish().await;
}

// Behaviour 4: a failed room creation reverts to idle and emits idle frames with startedAt null.
#[tokio::test]
async fn failed_room_create_revert_emits_idle_only_after_revert() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(
        db.pool.clone(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    );
    let host_c = caller(org, host, OrgRole::Member);

    let mid = create_meeting(&svc, &host_c, "scheduled", "Revert me", &[bob], false).await;
    let expected = participant_targets(&db.pool, mid).await;

    *media.create_room_error.lock().unwrap() = Some(MediaError::Upstream(503));
    let err = svc.join_meeting(&host_c, mid).await.unwrap_err();
    assert!(matches!(err, MeetingError::UpstreamFailed(_)), "{err:?}");

    let status: String = sqlx::query_scalar("SELECT status FROM meetings WHERE id = $1")
        .bind(mid)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(status, "idle");

    let rows = frames(&db.pool, mid, "meeting.status_changed").await;
    // Create (idle), join (live), revert (idle): two idle sets, one live set.
    assert_eq!(with_status(&rows, "idle").len(), expected.len() * 2);
    assert_eq!(with_status(&rows, "live").len(), expected.len());
    assert_status_frames(&with_status(&rows, "live"), mid, &expected, "live", false);

    db.finish().await;
}

async fn run_reap_for(db: &TestDb, org: Uuid, meeting_id: Uuid, media: Arc<dyn MediaPlane>) {
    sqlx::query(
        "UPDATE scheduled_jobs SET run_at = now() \
         WHERE kind = $1 AND status = 'pending' AND payload->>'meetingId' = $2",
    )
    .bind(KIND_REAP)
    .bind(meeting_id.hyphenated().to_string())
    .execute(&db.pool)
    .await
    .unwrap();
    let registry = register_job_handlers(JobRegistry::new(), Some(media)).unwrap();
    let report = run_due_jobs_for_org(&db.pool, &registry, org, Some(KIND_REAP), 0, 50)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1, "reap ran for {meeting_id}");
}

// Behaviour 5: the reap writes idle (scheduled) or ended (instant, empty / max duration).
#[tokio::test]
async fn reap_emits_idle_or_ended_status_frames() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let media_dyn: Arc<dyn MediaPlane> = Arc::clone(&media) as Arc<dyn MediaPlane>;
    let svc = make_service(db.pool.clone(), Some(Arc::clone(&media_dyn)));
    let host_c = caller(org, host, OrgRole::Member);

    // Scheduled, empty 61 s: live -> idle, startedAt cleared.
    let sched = create_meeting(&svc, &host_c, "scheduled", "Sched", &[bob], false).await;
    svc.join_meeting(&host_c, sched).await.unwrap();
    sqlx::query(
        "UPDATE meetings SET started_at = now() - interval '2 minutes', \
         empty_since = now() - interval '61 seconds' WHERE id = $1",
    )
    .bind(sched)
    .execute(&db.pool)
    .await
    .unwrap();
    run_reap_for(&db, org, sched, Arc::clone(&media_dyn)).await;
    let sched_expected = participant_targets(&db.pool, sched).await;
    let sched_rows = frames(&db.pool, sched, "meeting.status_changed").await;
    // Two idle sets (create + reap) and one live set (join).
    assert_eq!(
        with_status(&sched_rows, "idle").len(),
        sched_expected.len() * 2
    );
    assert_eq!(with_status(&sched_rows, "ended").len(), 0);

    // Instant, empty 61 s: live -> ended with endReason empty.
    let instant = create_meeting(&svc, &host_c, "instant", "Instant", &[bob], false).await;
    svc.join_meeting(&host_c, instant).await.unwrap();
    sqlx::query(
        "UPDATE meetings SET started_at = now() - interval '2 minutes', \
         empty_since = now() - interval '61 seconds' WHERE id = $1",
    )
    .bind(instant)
    .execute(&db.pool)
    .await
    .unwrap();
    run_reap_for(&db, org, instant, Arc::clone(&media_dyn)).await;
    let instant_expected = participant_targets(&db.pool, instant).await;
    let instant_rows = frames(&db.pool, instant, "meeting.status_changed").await;
    let ended = with_status(&instant_rows, "ended");
    assert_status_frames(&ended, instant, &instant_expected, "ended", false);
    for row in &ended {
        assert_eq!(row.payload["endReason"], "empty");
        assert!(row.payload["endedAt"].as_str().is_some());
    }

    // Instant past 12 h: live -> ended with endReason max_duration.
    let long = create_meeting(&svc, &host_c, "instant", "Long", &[], false).await;
    svc.join_meeting(&host_c, long).await.unwrap();
    sqlx::query("UPDATE meetings SET started_at = now() - interval '13 hours' WHERE id = $1")
        .bind(long)
        .execute(&db.pool)
        .await
        .unwrap();
    run_reap_for(&db, org, long, Arc::clone(&media_dyn)).await;
    let long_rows = frames(&db.pool, long, "meeting.status_changed").await;
    for row in with_status(&long_rows, "ended") {
        assert_eq!(row.payload["endReason"], "max_duration");
    }
    assert_eq!(with_status(&long_rows, "ended").len(), 1);

    db.finish().await;
}

// Behaviour 6: host end emits ended (instant) or idle (scheduled live); idle scheduled writes nothing.
#[tokio::test]
async fn host_end_emits_status_frames() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    // Instant, live: ended / host_ended.
    let instant_live = create_meeting(&svc, &host_c, "instant", "IL", &[bob], false).await;
    svc.join_meeting(&host_c, instant_live).await.unwrap();
    svc.end_meeting(&host_c, instant_live).await.unwrap();
    let expected = participant_targets(&db.pool, instant_live).await;
    let rows = frames(&db.pool, instant_live, "meeting.status_changed").await;
    let ended = with_status(&rows, "ended");
    assert_status_frames(&ended, instant_live, &expected, "ended", false);
    for row in &ended {
        assert_eq!(row.payload["endReason"], "host_ended");
    }

    // Scheduled, live: back to idle with startedAt cleared.
    let sched_live = create_meeting(&svc, &host_c, "scheduled", "SL", &[bob], false).await;
    svc.join_meeting(&host_c, sched_live).await.unwrap();
    svc.end_meeting(&host_c, sched_live).await.unwrap();
    let sched_rows = frames(&db.pool, sched_live, "meeting.status_changed").await;
    assert_eq!(with_status(&sched_rows, "idle").len(), expected.len() * 2);
    assert_eq!(with_status(&sched_rows, "ended").len(), 0);

    // Instant, idle: ended.
    let instant_idle = create_meeting(&svc, &host_c, "instant", "II", &[bob], false).await;
    svc.end_meeting(&host_c, instant_idle).await.unwrap();
    let idle_rows = frames(&db.pool, instant_idle, "meeting.status_changed").await;
    assert_eq!(with_status(&idle_rows, "ended").len(), expected.len());

    // Scheduled, idle: no write at all, so no new frame.
    let sched_idle = create_meeting(&svc, &host_c, "scheduled", "SI", &[bob], false).await;
    let before = frames(&db.pool, sched_idle, "meeting.status_changed")
        .await
        .len();
    svc.end_meeting(&host_c, sched_idle).await.unwrap();
    let after = frames(&db.pool, sched_idle, "meeting.status_changed")
        .await
        .len();
    assert_eq!(before, expected.len());
    assert_eq!(after, before);

    db.finish().await;
}

// Behaviour 7: conference cancellation emits ended for a live or an idle meeting.
#[tokio::test]
async fn conference_cancel_emits_ended() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let port = MeetingsConferenceProvisioner::new(db.pool.clone(), "https://work.example.test");
    let provision = |event: Uuid| ProvisionConferenceRequest {
        org_id: org,
        host_user_id: host,
        calendar_event_id: event,
        title: "Weekly".to_owned(),
        attendee_user_ids: vec![bob],
    };

    // Idle cancellation.
    let idle_event = Uuid::now_v7();
    let idle_mid = port
        .provision(provision(idle_event))
        .await
        .unwrap()
        .meeting_id;
    port.cancel(org, idle_mid).await.unwrap();
    let idle_expected = participant_targets(&db.pool, idle_mid).await;
    let idle_rows = frames(&db.pool, idle_mid, "meeting.status_changed").await;
    let idle_ended = with_status(&idle_rows, "ended");
    assert_status_frames(&idle_ended, idle_mid, &idle_expected, "ended", true);
    for row in &idle_ended {
        assert_eq!(row.payload["endReason"], "host_ended");
    }

    // Live cancellation.
    let live_event = Uuid::now_v7();
    let live_mid = port
        .provision(provision(live_event))
        .await
        .unwrap()
        .meeting_id;
    svc.join_meeting(&host_c, live_mid).await.unwrap();
    port.cancel(org, live_mid).await.unwrap();
    let live_expected = participant_targets(&db.pool, live_mid).await;
    let live_rows = frames(&db.pool, live_mid, "meeting.status_changed").await;
    assert_status_frames(
        &with_status(&live_rows, "ended"),
        live_mid,
        &live_expected,
        "ended",
        false,
    );

    db.finish().await;
}

// Behaviours 1+8: starting a call emits idle frames; ending it emits ended frames.
#[tokio::test]
async fn call_create_and_end_emit_status_frames() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let media_dyn: Arc<dyn MediaPlane> = Arc::clone(&media) as Arc<dyn MediaPlane>;
    let call_svc = make_call_service(db.pool.clone(), Some(Arc::clone(&media_dyn)));
    let svc = make_service(db.pool.clone(), Some(Arc::clone(&media_dyn)));
    let alice_c = caller(org, alice, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    // Ringing call cancelled while its meeting is still idle.
    let dm1 = insert_dm(&db.pool, org, alice, bob).await;
    let started = call_svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm1,
                media_kind: CallMediaKind::Video,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    assert!(started.created);
    let meeting_id = started.call.snapshot.meeting_id;
    let call_id = started.call.snapshot.id;
    let expected = participant_targets(&db.pool, meeting_id).await;
    assert_eq!(expected.len(), 2);
    let rows = frames(&db.pool, meeting_id, "meeting.status_changed").await;
    assert_status_frames(
        &with_status(&rows, "idle"),
        meeting_id,
        &expected,
        "idle",
        true,
    );

    call_svc.cancel(&alice_c, call_id).await.unwrap();
    let rows = frames(&db.pool, meeting_id, "meeting.status_changed").await;
    // The meeting never went live, so its frames carry no startedAt.
    assert_status_frames(
        &with_status(&rows, "ended"),
        meeting_id,
        &expected,
        "ended",
        true,
    );

    // Accepted call in the same conversation whose meeting went live on join, then ended by leaving.
    let started2 = call_svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm1,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let meeting2 = started2.call.snapshot.meeting_id;
    let call2 = started2.call.snapshot.id;
    call_svc
        .accept(&bob_c, call2, Uuid::now_v7())
        .await
        .unwrap();
    svc.join_meeting(&alice_c, meeting2).await.unwrap();
    let expected2 = participant_targets(&db.pool, meeting2).await;
    call_svc.leave(&alice_c, call2).await.unwrap();
    let rows2 = frames(&db.pool, meeting2, "meeting.status_changed").await;
    assert_status_frames(
        &with_status(&rows2, "live"),
        meeting2,
        &expected2,
        "live",
        false,
    );
    assert_status_frames(
        &with_status(&rows2, "ended"),
        meeting2,
        &expected2,
        "ended",
        false,
    );

    db.finish().await;
}

async fn outbox_count(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM outbox_events")
        .fetch_one(pool)
        .await
        .unwrap()
}

// Behaviour 10: a rolled-back write leaves no frame. start_call writes the status frame before its
// `calls` insert, so a failing insert must roll the meeting, its participants and the frame back.
#[tokio::test]
async fn rolled_back_start_call_writes_no_status_frame() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let call_svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org, alice, OrgRole::Member);
    let dm = insert_dm(&db.pool, org, alice, bob).await;
    let start = || StartCallInput {
        conversation_id: dm,
        media_kind: CallMediaKind::Video,
        client_id: Uuid::now_v7(),
    };

    sqlx::raw_sql(
        "CREATE FUNCTION fail_call_insert() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN RAISE EXCEPTION 'forced call insert failure'; END $$; \
         CREATE TRIGGER fail_call_insert BEFORE INSERT ON calls \
         FOR EACH ROW EXECUTE FUNCTION fail_call_insert();",
    )
    .execute(&db.pool)
    .await
    .unwrap();

    let outbox_before = outbox_count(&db.pool).await;
    let result = call_svc.start_call(&alice_c, start()).await;
    assert!(result.is_err(), "the forced calls insert fails start_call");

    // Nothing the failed start wrote survives: no meeting in the conversation, no new outbox row.
    let meetings: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meetings WHERE conversation_id = $1")
            .bind(dm)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(meetings, 0, "the rolled-back meeting row is gone");
    assert_eq!(
        outbox_count(&db.pool).await,
        outbox_before,
        "the outbox gets no new row"
    );
    let status_frames: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events WHERE event_type = 'meeting.status_changed'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(status_frames, 0);

    // Control: the same call succeeds once the forced insert is gone, and writes its frames. So the
    // failure above came from the insert, not from a return before the status write.
    sqlx::query("DROP TRIGGER fail_call_insert ON calls")
        .execute(&db.pool)
        .await
        .unwrap();
    let started = call_svc.start_call(&alice_c, start()).await.unwrap();
    let meeting_id = started.call.snapshot.meeting_id;
    let expected = participant_targets(&db.pool, meeting_id).await;
    let rows = frames(&db.pool, meeting_id, "meeting.status_changed").await;
    assert_status_frames(
        &with_status(&rows, "idle"),
        meeting_id,
        &expected,
        "idle",
        true,
    );

    db.finish().await;
}

// Behaviour 9: pending and rejected participant rows still receive status frames.
#[tokio::test]
async fn status_frames_include_pending_and_rejected_participants() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    // Lobby on: Bob starts pending and still gets the create frames.
    let mid = create_meeting(&svc, &host_c, "scheduled", "Lobby", &[bob], true).await;
    let expected = participant_targets(&db.pool, mid).await;
    let rows = frames(&db.pool, mid, "meeting.status_changed").await;
    assert_status_frames(&with_status(&rows, "idle"), mid, &expected, "idle", true);

    // Kick Bob (rejected), then the host joins: live frames still reach Bob's row.
    svc.kick_participant(&host_c, mid, bob).await.unwrap();
    svc.join_meeting(&host_c, mid).await.unwrap();
    let rows = frames(&db.pool, mid, "meeting.status_changed").await;
    assert_status_frames(&with_status(&rows, "live"), mid, &expected, "live", false);

    db.finish().await;
}

// Behaviour 9: on a cross-org call each row is addressed in the participant's own org.
#[tokio::test]
async fn status_frames_use_each_participants_own_org_on_cross_org_call() {
    let db = TestDb::new().await;
    let org1 = insert_org(&db.pool, "Org1").await;
    let org2 = insert_org(&db.pool, "Org2").await;
    let alice = insert_member(&db.pool, org1, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org2, "Bob", OrgRole::Member).await;
    let ext_dm = insert_ext_dm(&db.pool, org1, alice, org2, bob).await;
    insert_accepted_contact(&db.pool, org1, alice, org2, bob).await;

    let media = FakeMediaPlane::new();
    let call_svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org1, alice, OrgRole::Member);

    let started = call_svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: ext_dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let meeting_id = started.call.snapshot.meeting_id;

    let meeting_org: Option<Uuid> = sqlx::query_scalar("SELECT org_id FROM meetings WHERE id = $1")
        .bind(meeting_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(meeting_org, None, "cross-org call meeting has no org");

    let expected = participant_targets(&db.pool, meeting_id).await;
    assert_eq!(expected, BTreeSet::from([(org1, alice), (org2, bob)]));
    let rows = frames(&db.pool, meeting_id, "meeting.status_changed").await;
    assert_status_frames(
        &with_status(&rows, "idle"),
        meeting_id,
        &expected,
        "idle",
        true,
    );

    db.finish().await;
}

// seed-dev shares the insert helper and must leave no unpublished outbox row, so a seeded meeting
// writes no status frame.
#[tokio::test]
async fn seeded_meeting_writes_no_status_frame() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Owner).await;
    let guest = insert_member(&db.pool, org, "Guest", OrgRole::Member).await;

    let svc = make_service(db.pool.clone(), None);
    let host_c = caller(org, host, OrgRole::Owner);
    let meeting_id = Uuid::now_v7();

    let mut tx = db.pool.begin().await.unwrap();
    svc.seed_meeting_in_tx(
        &mut tx,
        &host_c,
        SeedMeetingInput {
            id: meeting_id,
            host_participant_id: Uuid::now_v7(),
            kind: MeetingKind::Instant,
            title: "Seeded standup".to_owned(),
            participants: vec![SeedMeetingParticipant {
                id: Uuid::now_v7(),
                user_id: guest,
                role: OrgRole::Member,
            }],
        },
    )
    .await
    .unwrap();

    tx.commit().await.unwrap();

    let frames: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox_events WHERE aggregate_id = $1")
            .bind(meeting_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(frames, 0);
    let meeting_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE id = $1")
        .bind(meeting_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(meeting_rows, 1);

    db.finish().await;
}

async fn assert_roster_frames_to_all(db: &TestDb, meeting_id: Uuid) {
    let expected = participant_targets(&db.pool, meeting_id).await;
    let rows = frames(&db.pool, meeting_id, "meeting.roster_changed").await;
    assert_frame_targets(&rows, meeting_id, &expected);
}

// Behaviour 11: admit, deny and a knock write roster frames to every participant, actor included.
#[tokio::test]
async fn lobby_admit_deny_and_knock_emit_roster_to_every_participant() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let carol = insert_member(&db.pool, org, "Carol", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    // Admit: pending Bob becomes admitted; host, Bob and Carol all get a frame.
    let admit_mid = create_meeting(&svc, &host_c, "scheduled", "Admit", &[bob, carol], true).await;
    svc.admit_participant(&host_c, admit_mid, bob)
        .await
        .unwrap();
    assert_roster_frames_to_all(&db, admit_mid).await;
    // Admitting Bob again changes nothing and writes no new frame, as the demo door does.
    let before = frames(&db.pool, admit_mid, "meeting.roster_changed")
        .await
        .len();
    svc.admit_participant(&host_c, admit_mid, bob)
        .await
        .unwrap();
    assert_eq!(
        frames(&db.pool, admit_mid, "meeting.roster_changed")
            .await
            .len(),
        before
    );

    // Deny: pending Carol becomes rejected; again every participant gets a frame.
    let deny_mid = create_meeting(&svc, &host_c, "scheduled", "Deny", &[bob, carol], true).await;
    svc.deny_participant(&host_c, deny_mid, carol)
        .await
        .unwrap();
    assert_roster_frames_to_all(&db, deny_mid).await;
    // Denying Carol again changes nothing and writes no new frame.
    let before = frames(&db.pool, deny_mid, "meeting.roster_changed")
        .await
        .len();
    svc.deny_participant(&host_c, deny_mid, carol)
        .await
        .unwrap();
    assert_eq!(
        frames(&db.pool, deny_mid, "meeting.roster_changed")
            .await
            .len(),
        before
    );

    // Knock: pending Bob tries to join, moves to waiting, and everyone gets a frame.
    let knock_mid = create_meeting(&svc, &host_c, "scheduled", "Knock", &[bob, carol], true).await;
    let err = svc.join_meeting(&bob_c, knock_mid).await.unwrap_err();
    assert!(matches!(err, MeetingError::MeetingNotAdmitted), "{err:?}");
    let admission: String = sqlx::query_scalar(
        "SELECT admission_state FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(knock_mid)
    .bind(bob)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(admission, "waiting");
    assert_roster_frames_to_all(&db, knock_mid).await;

    db.finish().await;
}

// Behaviour 11: a lobby toggle emits roster frames only when it changed admission states.
#[tokio::test]
async fn lobby_toggle_emits_roster_only_when_admission_changes() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    // Lobby off with a pending Bob: one flip, frames to both participants.
    let mid = create_meeting(&svc, &host_c, "scheduled", "Toggle", &[bob], true).await;
    svc.update_settings(
        &host_c,
        mid,
        UpdateMeetingSettingsInput {
            is_locked: None,
            is_lobby_enabled: Some(false),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_roster_frames_to_all(&db, mid).await;

    // Lobby on with an admitted, not-connected Bob: Bob flips to pending, frames to host and Bob.
    let lobby_on = create_meeting(&svc, &host_c, "scheduled", "LobbyOn", &[bob], false).await;
    let before_admission: String = sqlx::query_scalar(
        "SELECT admission_state FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(lobby_on)
    .bind(bob)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(before_admission, "admitted");
    svc.update_settings(
        &host_c,
        lobby_on,
        UpdateMeetingSettingsInput {
            is_locked: None,
            is_lobby_enabled: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let admission: String = sqlx::query_scalar(
        "SELECT admission_state FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(lobby_on)
    .bind(bob)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(admission, "pending");
    assert_roster_frames_to_all(&db, lobby_on).await;

    // Host-only meeting: turning the lobby on flips nobody, so no roster frame.
    let solo = create_meeting(&svc, &host_c, "scheduled", "Solo", &[], false).await;
    svc.update_settings(
        &host_c,
        solo,
        UpdateMeetingSettingsInput {
            is_locked: None,
            is_lobby_enabled: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        frames(&db.pool, solo, "meeting.roster_changed").await.len(),
        0
    );

    // A lock-only change flips no admission state either.
    svc.update_settings(
        &host_c,
        mid,
        UpdateMeetingSettingsInput {
            is_locked: Some(true),
            is_lobby_enabled: None,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let mid_expected = participant_targets(&db.pool, mid).await;
    assert_eq!(
        frames(&db.pool, mid, "meeting.roster_changed").await.len(),
        mid_expected.len(),
        "lock-only change adds no roster frame"
    );

    db.finish().await;
}
