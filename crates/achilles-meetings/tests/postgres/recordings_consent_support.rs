//! Helpers for the tests of the stored answers to "this meeting is being recorded".

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_meetings::recordings_for_test::{StayIntervals, consent_view};
use achilles_meetings::{
    AddParticipantsInput, Caller, ConsentDecision, ConsentInput, EgressPlane, MeetingError,
    RecordingConsent, RecordingService, RecordingWakes, WebhookOutcome, apply_livekit_webhook,
};
use sqlx::PgPool;
use uuid::Uuid;

use crate::recordings_support::{
    FakeEgressPlane, RecordingFixture, default_recording_config, make_recording_service,
};
use crate::support::{caller, insert_member};

/// Somebody with a row on the roster of the fixture's meeting.
pub struct Person {
    pub participant_id: Uuid,
    pub caller: Caller,
}

pub fn recording_service(pool: &PgPool) -> RecordingService {
    make_recording_service(
        pool.clone(),
        Some(FakeEgressPlane::new() as Arc<dyn EgressPlane>),
        &default_recording_config(),
        RecordingWakes::new(None),
    )
}

pub async fn participant_id_of(pool: &PgPool, meeting_id: Uuid, user_id: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2")
        .bind(meeting_id)
        .bind(user_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

pub async fn host(pool: &PgPool, fix: &RecordingFixture) -> Person {
    Person {
        participant_id: participant_id_of(pool, fix.meeting_id, fix.host_id).await,
        caller: caller(fix.org_id, fix.host_id, OrgRole::Member),
    }
}

/// Invites a new person of the organization to the fixture's meeting, which has no lobby.
pub async fn admitted(pool: &PgPool, fix: &RecordingFixture, name: &str, role: OrgRole) -> Person {
    let user_id = insert_member(pool, fix.org_id, name, role).await;
    fix.service
        .add_participants(
            &caller(fix.org_id, fix.host_id, OrgRole::Member),
            fix.meeting_id,
            AddParticipantsInput {
                user_ids: vec![user_id.to_string()],
            },
        )
        .await
        .unwrap();
    let person = Person {
        participant_id: participant_id_of(pool, fix.meeting_id, user_id).await,
        caller: caller(fix.org_id, user_id, role),
    };
    let state: String =
        sqlx::query_scalar("SELECT admission_state FROM meeting_participants WHERE id = $1")
            .bind(person.participant_id)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(state, "admitted");
    person
}

pub fn stay(connection_id: &str, revision: i32) -> ConsentInput {
    ConsentInput {
        connection_id: connection_id.to_owned(),
        decision: ConsentDecision::Stay,
        revision,
    }
}

pub fn withdraw(connection_id: &str, revision: i32) -> ConsentInput {
    ConsentInput {
        connection_id: connection_id.to_owned(),
        decision: ConsentDecision::Withdraw,
        revision,
    }
}

/// Stores an answer of `person` to a recording of the fixture's meeting.
pub async fn answer(
    pool: &PgPool,
    fix: &RecordingFixture,
    person: &Person,
    recording_id: Uuid,
    input: ConsentInput,
) -> Result<RecordingConsent, MeetingError> {
    recording_service(pool)
        .store_consent(&person.caller, fix.meeting_id, recording_id, &input)
        .await
}

/// Stores a Stay of `person` on `PA_1` to `PA_50`, as many connections as one person may use.
pub async fn stay_on_every_allowed_connection(
    pool: &PgPool,
    fix: &RecordingFixture,
    person: &Person,
    recording_id: Uuid,
) {
    for n in 1..=50 {
        answer(pool, fix, person, recording_id, stay(&format!("PA_{n}"), 1))
            .await
            .unwrap();
    }
}

pub fn assert_err_code<T: std::fmt::Debug>(
    result: Result<T, MeetingError>,
    expected: ErrorCode,
    expected_status: u16,
) {
    let api = ApiError::from(result.unwrap_err());
    assert_eq!((api.code(), api.status()), (expected, expected_status));
}

/// Participant, connection, revision, decision and source of a stored answer.
pub type StoredAnswer = (Uuid, String, i32, String, String);

/// Every stored answer of a recording, in the order the rows were written.
pub async fn stored_answers(pool: &PgPool, recording_id: Uuid) -> Vec<StoredAnswer> {
    sqlx::query_as(
        "SELECT participant_id, connection_id, revision, decision, source \
         FROM meeting_recording_consents WHERE recording_id = $1 ORDER BY decided_at, id",
    )
    .bind(recording_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// An answer to the notice, as `stored_answers` reads it.
pub fn prompt(person: &Person, connection: &str, revision: i32, decision: &str) -> StoredAnswer {
    (
        person.participant_id,
        connection.to_owned(),
        revision,
        decision.to_owned(),
        "prompt".to_owned(),
    )
}

/// `(consent_seq, consent_view_seq)` of the capture job, or `None` without one.
pub async fn counters(pool: &PgPool, recording_id: Uuid) -> Option<(i64, i64)> {
    sqlx::query_as(
        "SELECT consent_seq, consent_view_seq FROM meeting_recording_jobs \
         WHERE recording_id = $1 AND kind = 'capture'",
    )
    .bind(recording_id)
    .fetch_optional(pool)
    .await
    .unwrap()
}

pub async fn view_of(pool: &PgPool, recording_id: Uuid) -> StayIntervals {
    let mut conn = pool.acquire().await.unwrap();
    consent_view(&mut conn, recording_id).await.unwrap()
}

/// `(identity, connection, still open)` of each interval of the view.
pub async fn intervals_of(pool: &PgPool, recording_id: Uuid) -> Vec<(String, String, bool)> {
    view_of(pool, recording_id)
        .await
        .intervals
        .into_iter()
        .map(|i| (i.identity, i.connection_id, i.to_us.is_none()))
        .collect()
}

pub fn interval(person: &Person, connection: &str, is_open: bool) -> (String, String, bool) {
    (
        person.participant_id.hyphenated().to_string(),
        connection.to_owned(),
        is_open,
    )
}

/// Applies the media server's report that a connection joined or left the room.
pub async fn connection_event(
    pool: &PgPool,
    fix: &RecordingFixture,
    event: &str,
    person: &Person,
    connection_id: &str,
) {
    let body = serde_json::json!({
        "id": format!("EV_{}", Uuid::now_v7().simple()),
        "event": event,
        "room": { "name": fix.room_name },
        "participant": {
            "identity": person.participant_id.hyphenated().to_string(),
            "sid": connection_id,
        },
    });
    let outcome = apply_livekit_webhook(pool, body.to_string().as_bytes())
        .await
        .unwrap();
    assert_eq!(outcome, WebhookOutcome::Handled);
}

/// The connection the media server last reported for a person.
pub async fn reported_connection(pool: &PgPool, person: &Person) -> Option<String> {
    sqlx::query_scalar("SELECT livekit_sid FROM meeting_participants WHERE id = $1")
        .bind(person.participant_id)
        .fetch_one(pool)
        .await
        .unwrap()
}
