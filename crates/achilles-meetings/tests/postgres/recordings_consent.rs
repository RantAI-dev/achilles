//! PostgreSQL tests for storing a person's answer to "this meeting is being recorded": who may
//! answer, which answer counts, the limits, and the host's own answer at the start.

#[path = "recordings_consent_admission.rs"]
mod admission;

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_meetings::calls::{CallMediaKind, StartCallInput};
use achilles_meetings::recordings_for_test::to_stopping;
use achilles_meetings::{ConsentDecision, MediaPlane, RecordingEndReason, RecordingStatus};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::calls_service::{insert_dm, make_call_service};
use crate::pg::TestDb;
use crate::recordings_composing_support::{
    WORK_TABLES, last_changed_payload, rows_in, rust_recording_in,
};
use crate::recordings_consent_support::{
    admitted, answer, assert_err_code, connection_event, counters, host, prompt, recording_service,
    reported_connection, stay, stay_on_every_allowed_connection, stored_answers, withdraw,
};
use crate::recordings_support::{
    RecordingFixture, add_roster_with_all_states, create_recording_in_status, setup_live_meeting,
};
use crate::support::{FakeMediaPlane, caller, insert_member};

async fn egress_recording(pool: &PgPool, fix: &RecordingFixture, status: RecordingStatus) -> Uuid {
    create_recording_in_status(
        pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        status,
    )
    .await
}

/// The whole row of a recording, to compare before and after.
async fn recording_row(pool: &PgPool, recording_id: Uuid) -> serde_json::Value {
    sqlx::query_scalar("SELECT to_jsonb(r) FROM meeting_recordings r WHERE id = $1")
        .bind(recording_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn each_connection_of_a_person_has_its_own_answer() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = egress_recording(&db.pool, &fix, RecordingStatus::Starting).await;

    let first = answer(&db.pool, &fix, &ana, rec, stay("PA_tab1", 1))
        .await
        .unwrap();
    assert_eq!(first.connection_id, "PA_tab1");
    assert_eq!(first.decision, ConsentDecision::Stay);
    assert_eq!(first.revision, 1);
    assert!(first.decided_at.ends_with('Z') && first.decided_at.len() == 24);

    // A second tab, and the connection after a reload: each starts at revision 1 again.
    answer(&db.pool, &fix, &ana, rec, stay("PA_tab2", 1))
        .await
        .unwrap();
    answer(&db.pool, &fix, &ana, rec, stay("PA_reload", 1))
        .await
        .unwrap();
    // Somebody who joins late answers for themselves.
    let late = admitted(&db.pool, &fix, "Late", OrgRole::Member).await;
    answer(&db.pool, &fix, &late, rec, stay("PA_late", 1))
        .await
        .unwrap();
    assert_eq!(
        stored_answers(&db.pool, rec).await,
        vec![
            prompt(&ana, "PA_tab1", 1, "stay"),
            prompt(&ana, "PA_tab2", 1, "stay"),
            prompt(&ana, "PA_reload", 1, "stay"),
            prompt(&late, "PA_late", 1, "stay"),
        ]
    );

    db.finish().await;
}

#[tokio::test]
async fn a_leave_changes_no_answer_whichever_arrives_first() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let ben = admitted(&db.pool, &fix, "Ben", OrgRole::Member).await;
    let rec = egress_recording(&db.pool, &fix, RecordingStatus::Recording).await;

    // The answer first, then the leave.
    connection_event(&db.pool, &fix, "participant_joined", &ana, "PA_ana").await;
    assert_eq!(
        reported_connection(&db.pool, &ana).await.as_deref(),
        Some("PA_ana")
    );
    answer(&db.pool, &fix, &ana, rec, stay("PA_ana", 1))
        .await
        .unwrap();
    connection_event(&db.pool, &fix, "participant_left", &ana, "PA_ana").await;
    assert_eq!(reported_connection(&db.pool, &ana).await, None);

    // The leave first, then the answer of the connection that is gone.
    connection_event(&db.pool, &fix, "participant_joined", &ben, "PA_ben").await;
    connection_event(&db.pool, &fix, "participant_left", &ben, "PA_ben").await;
    answer(&db.pool, &fix, &ben, rec, stay("PA_ben", 1))
        .await
        .unwrap();

    assert_eq!(
        stored_answers(&db.pool, rec).await,
        vec![
            prompt(&ana, "PA_ana", 1, "stay"),
            prompt(&ben, "PA_ben", 1, "stay"),
        ]
    );
    db.finish().await;
}

#[tokio::test]
async fn a_repeated_or_older_revision_answers_the_newest_row_and_changes_nothing() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;

    let newest = answer(&db.pool, &fix, &ana, rec, withdraw("PA_a", 3))
        .await
        .unwrap();
    let rows = stored_answers(&db.pool, rec).await;
    let seqs = counters(&db.pool, rec).await;
    assert_eq!(rows, vec![prompt(&ana, "PA_a", 3, "withdraw")]);

    // The same again, a Stay under the same number, and answers that were overtaken.
    for late in [
        withdraw("PA_a", 3),
        stay("PA_a", 3),
        stay("PA_a", 2),
        withdraw("PA_a", 1),
    ] {
        assert_eq!(
            answer(&db.pool, &fix, &ana, rec, late).await.unwrap(),
            newest
        );
    }
    assert_eq!(stored_answers(&db.pool, rec).await, rows);
    assert_eq!(counters(&db.pool, rec).await, seqs);

    // A newer one counts.
    let back = answer(&db.pool, &fix, &ana, rec, stay("PA_a", 4))
        .await
        .unwrap();
    assert_eq!((back.decision, back.revision), (ConsentDecision::Stay, 4));
    db.finish().await;
}

#[tokio::test]
async fn a_repeated_answer_is_still_answered_after_the_recording_ended() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    let first = answer(&db.pool, &fix, &ana, rec, stay("PA_a", 1))
        .await
        .unwrap();
    let mut tx = db.pool.begin().await.unwrap();
    assert!(
        to_stopping(&mut tx, rec, RecordingEndReason::HostStopped)
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();

    // The browser did not get the first answer and asks again.
    assert_eq!(
        answer(&db.pool, &fix, &ana, rec, stay("PA_a", 1))
            .await
            .unwrap(),
        first
    );
    assert_err_code(
        answer(&db.pool, &fix, &ana, rec, stay("PA_a", 2)).await,
        ErrorCode::RecordingNotActive,
        409,
    );
    db.finish().await;
}

#[tokio::test]
async fn a_connection_has_twenty_answers_and_a_person_fifty_connections() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let ben = admitted(&db.pool, &fix, "Ben", OrgRole::Member).await;
    let rec = egress_recording(&db.pool, &fix, RecordingStatus::Recording).await;

    for revision in 1..=20 {
        answer(&db.pool, &fix, &ana, rec, stay("PA_1", revision))
            .await
            .unwrap();
    }
    assert_err_code(
        answer(&db.pool, &fix, &ana, rec, stay("PA_1", 21)).await,
        ErrorCode::Conflict,
        409,
    );
    // A repeat is not a new answer.
    assert_eq!(
        answer(&db.pool, &fix, &ana, rec, stay("PA_1", 20))
            .await
            .unwrap()
            .revision,
        20
    );

    for n in 2..=50 {
        answer(&db.pool, &fix, &ana, rec, stay(&format!("PA_{n}"), 1))
            .await
            .unwrap();
    }
    assert_err_code(
        answer(&db.pool, &fix, &ana, rec, stay("PA_51", 1)).await,
        ErrorCode::Conflict,
        409,
    );
    // A connection that is known still answers, and so does another person.
    answer(&db.pool, &fix, &ana, rec, stay("PA_50", 2))
        .await
        .unwrap();
    answer(&db.pool, &fix, &ben, rec, stay("PA_51", 1))
        .await
        .unwrap();
    assert_eq!(stored_answers(&db.pool, rec).await.len(), 20 + 49 + 1 + 1);
    db.finish().await;
}

#[tokio::test]
async fn a_withdrawal_on_a_connection_above_the_limit_is_answered() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    stay_on_every_allowed_connection(&db.pool, &fix, &ana, rec).await;

    let out = answer(&db.pool, &fix, &ana, rec, withdraw("PA_51", 7))
        .await
        .unwrap();
    assert_eq!(
        (out.connection_id.as_str(), out.decision, out.revision),
        ("PA_51", ConsentDecision::Withdraw, 7)
    );

    // On a connection that stayed, a withdrawal ends the Stay.
    answer(&db.pool, &fix, &ana, rec, withdraw("PA_50", 2))
        .await
        .unwrap();
    assert_eq!(
        stored_answers(&db.pool, rec).await.last(),
        Some(&prompt(&ana, "PA_50", 2, "withdraw"))
    );
    db.finish().await;
}

#[tokio::test]
async fn a_withdrawal_on_a_connection_above_the_limit_stores_nothing() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    stay_on_every_allowed_connection(&db.pool, &fix, &ana, rec).await;
    let rows = stored_answers(&db.pool, rec).await;
    let seqs = counters(&db.pool, rec).await;
    assert_eq!(rows.len(), 50);

    for revision in 1..=2 {
        answer(&db.pool, &fix, &ana, rec, withdraw("PA_51", revision))
            .await
            .unwrap();
    }
    assert_eq!(stored_answers(&db.pool, rec).await, rows);
    assert_eq!(counters(&db.pool, rec).await, seqs);
    db.finish().await;
}

#[tokio::test]
async fn a_stay_on_a_connection_above_the_limit_is_refused() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    stay_on_every_allowed_connection(&db.pool, &fix, &ana, rec).await;

    assert_err_code(
        answer(&db.pool, &fix, &ana, rec, stay("PA_51", 1)).await,
        ErrorCode::Conflict,
        409,
    );
    assert_eq!(stored_answers(&db.pool, rec).await.len(), 50);
    db.finish().await;
}

#[tokio::test]
async fn answers_sent_at_once_do_not_pass_the_limit() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = egress_recording(&db.pool, &fix, RecordingStatus::Recording).await;
    for n in 1..=49 {
        answer(&db.pool, &fix, &ana, rec, stay(&format!("PA_{n}"), 1))
            .await
            .unwrap();
    }

    let mut at_once = tokio::task::JoinSet::new();
    for n in 50..58 {
        let svc = recording_service(&db.pool);
        let (who, meeting_id) = (ana.caller.clone(), fix.meeting_id);
        at_once.spawn(async move {
            svc.store_consent(&who, meeting_id, rec, &stay(&format!("PA_{n}"), 1))
                .await
        });
    }
    let mut stored = 0;
    while let Some(result) = at_once.join_next().await {
        match result.unwrap() {
            Ok(_) => stored += 1,
            Err(err) => assert_eq!(ApiError::from(err).code(), ErrorCode::Conflict),
        }
    }
    assert_eq!(stored, 1);
    assert_eq!(stored_answers(&db.pool, rec).await.len(), 50);
    db.finish().await;
}

#[tokio::test]
async fn a_connection_id_or_revision_out_of_bounds_is_an_invalid_request() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = egress_recording(&db.pool, &fix, RecordingStatus::Recording).await;

    let longest = "a".repeat(128);
    let too_long = "a".repeat(129);
    for bad in [
        stay("", 1),
        stay(&too_long, 1),
        stay("PA a", 1),
        stay("PA_é", 1),
        stay("PA_a\n", 1),
        stay("PA_a", 0),
        stay("PA_a", -1),
        withdraw("PA_a", 0),
        stay("PA_a", 1_000_001),
        stay("PA_a", i32::MAX),
    ] {
        assert_err_code(
            answer(&db.pool, &fix, &ana, rec, bad).await,
            ErrorCode::InvalidRequest,
            400,
        );
    }
    let svc = recording_service(&db.pool);
    let host_c = host(&db.pool, &fix).await.caller;
    assert_err_code(
        svc.start_from_connection(&host_c, fix.meeting_id, Some("PA a"))
            .await,
        ErrorCode::InvalidRequest,
        400,
    );
    assert_eq!(rows_in(&db.pool, "meeting_recording_consents").await, 0);
    answer(&db.pool, &fix, &ana, rec, stay(&longest, 1_000_000))
        .await
        .unwrap();

    // The table refuses what the service refuses.
    for (connection, revision, decision, source) in [
        ("PA a", 1, "stay", "prompt"),
        ("PA_a", 0, "stay", "prompt"),
        ("PA_a", 1, "maybe", "prompt"),
        ("PA_a", 1, "stay", "guess"),
    ] {
        let err = sqlx::query(
            "INSERT INTO meeting_recording_consents \
                 (id, org_id, recording_id, participant_id, connection_id, revision, decision, \
                  source, decided_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())",
        )
        .bind(Uuid::now_v7())
        .bind(fix.org_id)
        .bind(rec)
        .bind(ana.participant_id)
        .bind(connection)
        .bind(revision)
        .bind(decision)
        .bind(source)
        .execute(&db.pool)
        .await
        .unwrap_err();
        assert_eq!(
            err.as_database_error().unwrap().code().as_deref(),
            Some("23514")
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn only_an_admitted_participant_of_that_meeting_answers() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, true).await;
    let roster = add_roster_with_all_states(&db.pool, &fix).await;
    let other = setup_live_meeting(&db.pool, false).await;
    let outsider = insert_member(&db.pool, fix.org_id, "Outsider", OrgRole::Admin).await;
    let others_rec = egress_recording(&db.pool, &other, RecordingStatus::Failed).await;
    let rec = egress_recording(&db.pool, &fix, RecordingStatus::Recording).await;
    let svc = recording_service(&db.pool);

    for (label, org_id, user_id, role) in [
        ("pending", fix.org_id, roster.pending, OrgRole::Member),
        ("waiting", fix.org_id, roster.waiting, OrgRole::Member),
        ("rejected", fix.org_id, roster.rejected, OrgRole::Member),
        ("not invited", fix.org_id, outsider, OrgRole::Admin),
        ("another org", other.org_id, other.host_id, OrgRole::Member),
    ] {
        let err = svc
            .store_consent(
                &caller(org_id, user_id, role),
                fix.meeting_id,
                rec,
                &stay("PA_a", 1),
            )
            .await
            .unwrap_err();
        assert_eq!(ApiError::from(err).code(), ErrorCode::NotFound, "{label}");
    }

    // A recording of another meeting, by the id of either meeting, and one that does not exist.
    let admitted = caller(fix.org_id, roster.admitted, OrgRole::Member);
    for (meeting_id, recording_id) in [
        (fix.meeting_id, others_rec),
        (other.meeting_id, others_rec),
        (fix.meeting_id, Uuid::now_v7()),
    ] {
        assert_err_code(
            svc.store_consent(&admitted, meeting_id, recording_id, &stay("PA_a", 1))
                .await,
            ErrorCode::NotFound,
            404,
        );
    }
    assert_eq!(rows_in(&db.pool, "meeting_recording_consents").await, 0);

    svc.store_consent(&admitted, fix.meeting_id, rec, &stay("PA_a", 1))
        .await
        .unwrap();
    assert_eq!(rows_in(&db.pool, "meeting_recording_consents").await, 1);
    db.finish().await;
}

#[tokio::test]
async fn an_admitted_guest_stores_their_own_answer() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let guest = admitted(&db.pool, &fix, "Gita", OrgRole::Guest).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = egress_recording(&db.pool, &fix, RecordingStatus::Recording).await;

    answer(&db.pool, &fix, &ana, rec, stay("PA_ana", 5))
        .await
        .unwrap();
    // Even with another person's connection id the row is the guest's own.
    answer(&db.pool, &fix, &guest, rec, stay("PA_ana", 1))
        .await
        .unwrap();
    assert_eq!(
        stored_answers(&db.pool, rec).await,
        vec![
            prompt(&ana, "PA_ana", 5, "stay"),
            prompt(&guest, "PA_ana", 1, "stay"),
        ]
    );
    db.finish().await;
}

#[tokio::test]
async fn a_call_answers_a_conflict_to_its_people_and_not_found_to_others() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let callee = insert_member(&db.pool, fix.org_id, "Callee", OrgRole::Member).await;
    let outsider = insert_member(&db.pool, fix.org_id, "Outsider", OrgRole::Member).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let dm = insert_dm(&db.pool, fix.org_id, fix.host_id, callee).await;
    let call = make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    )
    .start_call(
        &host_c,
        StartCallInput {
            conversation_id: dm,
            media_kind: CallMediaKind::Audio,
            client_id: Uuid::now_v7(),
        },
    )
    .await
    .unwrap();
    let call_id = call.call.snapshot.meeting_id;

    let svc = recording_service(&db.pool);
    assert_err_code(
        svc.store_consent(&host_c, call_id, Uuid::now_v7(), &stay("PA_a", 1))
            .await,
        ErrorCode::Conflict,
        409,
    );
    assert_err_code(
        svc.store_consent(
            &caller(fix.org_id, outsider, OrgRole::Member),
            call_id,
            Uuid::now_v7(),
            &stay("PA_a", 1),
        )
        .await,
        ErrorCode::NotFound,
        404,
    );
    db.finish().await;
}

#[tokio::test]
async fn a_stay_leaves_an_egress_recording_as_it_was() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = egress_recording(&db.pool, &fix, RecordingStatus::Recording).await;
    let before = recording_row(&db.pool, rec).await;
    let events = rows_in(&db.pool, "outbox_events").await;

    answer(&db.pool, &fix, &ana, rec, stay("PA_a", 1))
        .await
        .unwrap();
    assert_eq!(recording_row(&db.pool, rec).await, before);
    for table in WORK_TABLES {
        assert_eq!(rows_in(&db.pool, table).await, 0, "{table}");
    }
    assert_eq!(rows_in(&db.pool, "outbox_events").await, events);

    // Taking it back is refused, and nothing is stored, also under a number that is taken.
    for refused in [
        withdraw("PA_a", 2),
        withdraw("PA_a", 1),
        withdraw("PA_b", 1),
    ] {
        assert_err_code(
            answer(&db.pool, &fix, &ana, rec, refused).await,
            ErrorCode::RecordingWithdrawalNotSupported,
            409,
        );
    }
    assert_eq!(
        stored_answers(&db.pool, rec).await,
        vec![prompt(&ana, "PA_a", 1, "stay")]
    );
    db.finish().await;
}

#[tokio::test]
async fn a_stay_needs_a_recording_that_starts_or_records() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    // The active one last: only one recording is active at a time.
    for status in [
        RecordingStatus::Processing,
        RecordingStatus::Ready,
        RecordingStatus::Failed,
        RecordingStatus::Stopping,
    ] {
        let rec = egress_recording(&db.pool, &fix, status).await;
        assert_err_code(
            answer(&db.pool, &fix, &ana, rec, stay("PA_a", 1)).await,
            ErrorCode::RecordingNotActive,
            409,
        );
    }
    assert_eq!(rows_in(&db.pool, "meeting_recording_consents").await, 0);
    db.finish().await;
}

#[tokio::test]
async fn a_start_stores_the_hosts_stay_only_with_a_connection_id() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host = host(&db.pool, &fix).await;
    let svc = recording_service(&db.pool);

    let silent = svc
        .start_from_connection(&host.caller, fix.meeting_id, None)
        .await
        .unwrap();
    assert_eq!(rows_in(&db.pool, "meeting_recording_consents").await, 0);
    let first = last_changed_payload(&db.pool, silent.id).await;
    assert_eq!(
        (&first["isConsentEnforced"], &first["isOptIn"]),
        (&json!(false), &json!(false))
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(silent.id)
        .execute(&db.pool)
        .await
        .unwrap();

    let named = svc
        .start_from_connection(&host.caller, fix.meeting_id, Some("PA_host"))
        .await
        .unwrap();
    assert_eq!(
        stored_answers(&db.pool, named.id).await,
        vec![(
            host.participant_id,
            "PA_host".to_owned(),
            1,
            "stay".to_owned(),
            "host_start".to_owned(),
        )]
    );
    // The notice's own first answer repeats what is there.
    let again = answer(&db.pool, &fix, &host, named.id, stay("PA_host", 1))
        .await
        .unwrap();
    assert_eq!(again.revision, 1);
    assert_eq!(stored_answers(&db.pool, named.id).await.len(), 1);

    // A start that is refused stores nothing.
    assert_err_code(
        svc.start_from_connection(&host.caller, fix.meeting_id, Some("PA_other"))
            .await,
        ErrorCode::RecordingAlreadyActive,
        409,
    );
    assert_eq!(rows_in(&db.pool, "meeting_recording_consents").await, 1);
    db.finish().await;
}

#[tokio::test]
async fn the_answer_and_the_event_say_what_the_recorder_of_that_recording_does() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);

    let egress = egress_recording(&db.pool, &fix, RecordingStatus::Recording).await;
    let active = |detail: achilles_meetings::MeetingDetail| {
        let active = detail.meeting.active_recording.unwrap();
        (active.id, active.is_consent_enforced, active.is_opt_in)
    };
    let detail = fix
        .service
        .get_meeting(&host_c, fix.meeting_id)
        .await
        .unwrap();
    assert_eq!(active(detail), (egress, false, false));
    let event = last_changed_payload(&db.pool, egress).await;
    assert_eq!(
        (&event["isConsentEnforced"], &event["isOptIn"]),
        (&json!(false), &json!(false))
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(egress)
        .execute(&db.pool)
        .await
        .unwrap();

    let rust = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    let detail = fix
        .service
        .get_meeting(&host_c, fix.meeting_id)
        .await
        .unwrap();
    assert_eq!(active(detail), (rust, false, true));
    let joined = fix
        .service
        .join_meeting(&host_c, fix.meeting_id)
        .await
        .unwrap();
    let joined = joined.active_recording.unwrap();
    assert_eq!(
        (joined.is_consent_enforced, joined.is_opt_in),
        (false, true)
    );
    let event = last_changed_payload(&db.pool, rust).await;
    assert_eq!(
        (&event["isConsentEnforced"], &event["isOptIn"]),
        (&json!(false), &json!(true))
    );
    db.finish().await;
}
