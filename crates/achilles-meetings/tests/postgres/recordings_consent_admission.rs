//! PostgreSQL tests for the order between an answer and what takes the person out of the meeting:
//! a kick, a roster that leaves them out, a deactivated membership. Whoever locks first goes
//! first, and nothing is stored for a person once their removal has committed.

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{MembershipHook, OrgRole};
use achilles_core::error_codes::ErrorCode;
use achilles_core::meetings::{ConferenceProvisioner, ProvisionConferenceRequest};
use achilles_meetings::recordings_for_test::{RecorderBackend, lock_recording};
use achilles_meetings::{
    ConsentDecision, ConsentInput, EgressPlane, MediaPlane, MeetingsConferenceProvisioner,
    MeetingsMembershipHook, RecordingStatus, RecordingWakes,
};
use sqlx::{PgPool, Postgres, Transaction};
use tokio::sync::Barrier;
use tokio::task::JoinHandle;
use uuid::Uuid;

use super::egress_recording;
use crate::messages_races::backend_pid;
use crate::pg::TestDb;
use crate::recordings_composing_support::{rows_in, rust_recording_in};
use crate::recordings_consent_recorder::answer_until_gone;
use crate::recordings_consent_support::{
    Person, answer, assert_err_code, connection_event, counters, host, participant_id_of, prompt,
    recording_service, stay, stored_answers,
};
use crate::recordings_control_support::second_pool;
use crate::recordings_support::{
    FakeEgressPlane, RecordingFixture, default_recording_config, make_recording_service,
    setup_live_meeting,
};
use crate::support::{FakeMediaPlane, caller, insert_member, make_service};

const PATIENCE: Duration = Duration::from_secs(20);

/// Every answer that can be stored. An `egress` recording takes no withdrawal.
const ANSWERS: [(RecorderBackend, ConsentDecision); 3] = [
    (RecorderBackend::Rust, ConsentDecision::Stay),
    (RecorderBackend::Rust, ConsentDecision::Withdraw),
    (RecorderBackend::Egress, ConsentDecision::Stay),
];

/// What takes a person out of a meeting.
#[derive(Clone, Copy, Debug)]
enum Removal {
    Kick,
    Roster,
    Deactivation,
}

/// The ids of the fixture's meeting, which belongs to a calendar event, for a task of its own.
#[derive(Clone, Copy)]
struct Scene {
    org_id: Uuid,
    host_id: Uuid,
    meeting_id: Uuid,
    event_id: Uuid,
}

impl Scene {
    async fn new(pool: &PgPool, fix: &RecordingFixture) -> Self {
        let scene = Self {
            org_id: fix.org_id,
            host_id: fix.host_id,
            meeting_id: fix.meeting_id,
            event_id: Uuid::now_v7(),
        };
        sqlx::query("UPDATE meetings SET calendar_event_id = $2 WHERE id = $1")
            .bind(scene.meeting_id)
            .bind(scene.event_id)
            .execute(pool)
            .await
            .unwrap();
        scene
    }

    /// Makes `attendees` and the host the whole roster of the meeting.
    async fn sync_roster(&self, pool: &PgPool, attendees: Vec<Uuid>) {
        MeetingsConferenceProvisioner::new(pool.clone(), "https://work.example")
            .sync_roster(
                self.meeting_id,
                ProvisionConferenceRequest {
                    org_id: self.org_id,
                    host_user_id: self.host_id,
                    calendar_event_id: self.event_id,
                    title: "Quarterly planning".to_owned(),
                    attendee_user_ids: attendees,
                },
            )
            .await
            .unwrap();
    }

    /// New people of the organization who are the whole roster next to the host, each of them
    /// connected to the room.
    async fn invite<const N: usize>(
        &self,
        pool: &PgPool,
        fix: &RecordingFixture,
        names: [&str; N],
    ) -> [Person; N] {
        let mut user_ids = Vec::with_capacity(N);
        for name in names {
            user_ids.push(insert_member(pool, self.org_id, name, OrgRole::Member).await);
        }
        self.sync_roster(pool, user_ids.clone()).await;
        let mut people = Vec::with_capacity(N);
        for user_id in user_ids {
            let person = Person {
                participant_id: participant_id_of(pool, self.meeting_id, user_id).await,
                caller: caller(self.org_id, user_id, OrgRole::Member),
            };
            let connection = format!("PA_{}", user_id.simple());
            connection_event(pool, fix, "participant_joined", &person, &connection).await;
            people.push(person);
        }
        people.try_into().ok().unwrap()
    }

    /// Takes `user_id` out of the meeting and leaves `others` on the roster.
    async fn remove(self, pool: PgPool, how: Removal, user_id: Uuid, others: Vec<Uuid>) {
        match how {
            Removal::Kick => {
                make_service(pool, Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>))
                    .kick_participant(
                        &caller(self.org_id, self.host_id, OrgRole::Member),
                        self.meeting_id,
                        user_id,
                    )
                    .await
                    .unwrap();
            }
            Removal::Roster => self.sync_roster(&pool, others).await,
            // The order of the admin's deactivation: the membership, then what depends on it.
            Removal::Deactivation => {
                let mut tx = pool.begin().await.unwrap();
                sqlx::query(
                    "UPDATE org_members SET deactivated_at = now(), updated_at = now() \
                     WHERE org_id = $1 AND user_id = $2",
                )
                .bind(self.org_id)
                .bind(user_id)
                .execute(&mut *tx)
                .await
                .unwrap();
                MeetingsMembershipHook::default()
                    .membership_changed(&mut tx, self.org_id, user_id, false)
                    .await
                    .unwrap();
                tx.commit().await.unwrap();
            }
        }
    }
}

/// Waits until a backend is held up by one of `holders` and returns its pid. `task` is who has to
/// wait: it must not end before that.
async fn waiter_on<T>(pool: &PgPool, holders: &[i32], task: &JoinHandle<T>, who: &str) -> i32 {
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        let waiter: Option<i32> = sqlx::query_scalar(
            "SELECT pid FROM pg_stat_activity \
             WHERE datname = current_database() AND pg_blocking_pids(pid) && $1 \
             LIMIT 1",
        )
        .bind(holders)
        .fetch_optional(pool)
        .await
        .unwrap();
        if let Some(pid) = waiter {
            return pid;
        }
        assert!(!task.is_finished(), "{who} ended without waiting");
        assert!(
            tokio::time::Instant::now() < deadline,
            "{who} neither waited nor ended"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

async fn end_of<T>(task: JoinHandle<T>, who: &str) -> T {
    tokio::time::timeout(PATIENCE, task)
        .await
        .unwrap_or_else(|_| panic!("{who} never ended"))
        .unwrap()
}

/// Holds what the answers of a person wait for last, right before they are stored: the capture
/// job, or without one the lock on the answers of that person.
async fn hold_last_lock(
    gates: &PgPool,
    backend: RecorderBackend,
    recording_id: Uuid,
    person: &Person,
) -> (Transaction<'static, Postgres>, i32) {
    let mut tx = gates.begin().await.unwrap();
    let pid = backend_pid(&mut tx).await;
    match backend {
        RecorderBackend::Rust => {
            let locked = sqlx::query(
                "SELECT 1 FROM meeting_recording_jobs \
                 WHERE recording_id = $1 AND kind = 'capture' FOR UPDATE",
            )
            .bind(recording_id)
            .fetch_all(&mut *tx)
            .await
            .unwrap();
            assert_eq!(locked.len(), 1);
        }
        RecorderBackend::Egress => {
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
                .bind(format!(
                    "meeting_recording_consents:{recording_id}:{}",
                    person.participant_id
                ))
                .execute(&mut *tx)
                .await
                .unwrap();
        }
    }
    (tx, pid)
}

/// An active recording in which `person` stays on `PA_a`, revision 1.
async fn recording_with_a_stay(
    pool: &PgPool,
    fix: &RecordingFixture,
    backend: RecorderBackend,
    person: &Person,
) -> Uuid {
    let rec = match backend {
        RecorderBackend::Rust => rust_recording_in(pool, fix, RecordingStatus::Recording).await,
        RecorderBackend::Egress => egress_recording(pool, fix, RecordingStatus::Recording).await,
    };
    answer(pool, fix, person, rec, stay("PA_a", 1))
        .await
        .unwrap();
    rec
}

async fn delete_recording(pool: &PgPool, recording_id: Uuid) {
    let mut tx = pool.begin().await.unwrap();
    lock_recording(&mut tx, recording_id)
        .await
        .unwrap()
        .unwrap();
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(recording_id)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

/// The second answer on `PA_a`, in a task of its own.
fn spawn_answer(
    pool: &PgPool,
    scene: Scene,
    recording_id: Uuid,
    person: &Person,
    decision: ConsentDecision,
) -> JoinHandle<Result<achilles_meetings::RecordingConsent, achilles_meetings::MeetingError>> {
    let svc = recording_service(pool);
    let who = person.caller.clone();
    let input = ConsentInput {
        connection_id: "PA_a".to_owned(),
        decision,
        revision: 2,
    };
    tokio::spawn(async move {
        svc.store_consent(&who, scene.meeting_id, recording_id, &input)
            .await
    })
}

/// The removal has its locks when the answer arrives, and commits while the answer waits. The
/// last lock before the insert is held too, so an answer that read the admission before the
/// removal ended would go on after it.
async fn removal_first(how: Removal) {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let scene = Scene::new(&db.pool, &fix).await;
    let gates = second_pool(&db.pool).await;

    for (backend, decision) in ANSWERS {
        let label = format!("{how:?}, {backend:?}, {decision:?}");
        let [ana, ben] = scene.invite(&db.pool, &fix, ["Ana", "Ben"]).await;
        let rec = recording_with_a_stay(&db.pool, &fix, backend, &ana).await;
        let before = counters(&db.pool, rec).await;

        // Every removal locks this row after the meeting or the membership, and stops here.
        let mut row_gate = gates.begin().await.unwrap();
        let row_gate_pid = backend_pid(&mut row_gate).await;
        sqlx::query("SELECT 1 FROM meeting_participants WHERE id = $1 FOR UPDATE")
            .bind(ana.participant_id)
            .fetch_one(&mut *row_gate)
            .await
            .unwrap();
        let (last_lock, last_lock_pid) = hold_last_lock(&gates, backend, rec, &ana).await;

        let removal = tokio::spawn(scene.remove(
            db.pool.clone(),
            how,
            ana.caller.user_id,
            vec![ben.caller.user_id],
        ));
        let removal_pid = waiter_on(&gates, &[row_gate_pid], &removal, "the removal").await;
        let late = spawn_answer(&db.pool, scene, rec, &ana, decision);
        waiter_on(&gates, &[removal_pid, last_lock_pid], &late, "the answer").await;

        row_gate.commit().await.unwrap();
        end_of(removal, "the removal").await;
        last_lock.commit().await.unwrap();
        let refused = end_of(late, "the answer").await;

        assert!(refused.is_err(), "{label}: stored after the removal");
        assert_err_code(refused, ErrorCode::NotFound, 404);
        assert_eq!(
            stored_answers(&db.pool, rec).await,
            vec![prompt(&ana, "PA_a", 1, "stay")],
            "{label}"
        );
        assert_eq!(counters(&db.pool, rec).await, before, "{label}");
        delete_recording(&db.pool, rec).await;
    }
    gates.close().await;
    db.finish().await;
}

/// The answer has read the admission when the removal arrives: the removal waits for it.
async fn answer_first(how: Removal) {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let scene = Scene::new(&db.pool, &fix).await;
    let gates = second_pool(&db.pool).await;

    for (backend, decision) in ANSWERS {
        let label = format!("{how:?}, {backend:?}, {decision:?}");
        let [ana, ben] = scene.invite(&db.pool, &fix, ["Ana", "Ben"]).await;
        let rec = recording_with_a_stay(&db.pool, &fix, backend, &ana).await;

        let (last_lock, last_lock_pid) = hold_last_lock(&gates, backend, rec, &ana).await;
        let early = spawn_answer(&db.pool, scene, rec, &ana, decision);
        let answer_pid = waiter_on(&gates, &[last_lock_pid], &early, "the answer").await;
        let removal = tokio::spawn(scene.remove(
            db.pool.clone(),
            how,
            ana.caller.user_id,
            vec![ben.caller.user_id],
        ));
        waiter_on(&gates, &[answer_pid], &removal, "the removal").await;

        last_lock.commit().await.unwrap();
        let stored = end_of(early, "the answer").await.unwrap();
        assert_eq!((stored.decision, stored.revision), (decision, 2), "{label}");
        end_of(removal, "the removal").await;

        // The removal took effect: nothing more is stored for this person.
        assert_err_code(
            answer(&db.pool, &fix, &ana, rec, stay("PA_a", 3)).await,
            ErrorCode::NotFound,
            404,
        );
        assert_eq!(
            stored_answers(&db.pool, rec).await,
            vec![
                prompt(&ana, "PA_a", 1, "stay"),
                prompt(&ana, "PA_a", 2, decision.as_str()),
            ],
            "{label}"
        );
        delete_recording(&db.pool, rec).await;
    }
    gates.close().await;
    db.finish().await;
}

#[tokio::test]
async fn an_answer_that_waits_for_a_kick_is_not_stored() {
    removal_first(Removal::Kick).await;
}

#[tokio::test]
async fn an_answer_that_waits_for_a_roster_removal_is_not_stored() {
    removal_first(Removal::Roster).await;
}

#[tokio::test]
async fn an_answer_that_waits_for_a_deactivation_is_not_stored() {
    removal_first(Removal::Deactivation).await;
}

#[tokio::test]
async fn a_kick_waits_for_an_answer_that_came_first() {
    answer_first(Removal::Kick).await;
}

#[tokio::test]
async fn a_roster_removal_waits_for_an_answer_that_came_first() {
    answer_first(Removal::Roster).await;
}

#[tokio::test]
async fn a_deactivation_waits_for_an_answer_that_came_first() {
    answer_first(Removal::Deactivation).await;
}

/// Answers that shared the lock on the meeting would pass a removal that waits for it, and could
/// keep it waiting for as long as they come.
#[tokio::test]
async fn an_answer_does_not_pass_a_kick_that_waits_for_another_answer() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let scene = Scene::new(&db.pool, &fix).await;
    let gates = second_pool(&db.pool).await;
    let [ana, ben] = scene.invite(&db.pool, &fix, ["Ana", "Ben"]).await;
    // Answers of two people to an `egress` recording have no lock in common after the meeting.
    let rec = egress_recording(&db.pool, &fix, RecordingStatus::Recording).await;

    let (last_lock, last_lock_pid) =
        hold_last_lock(&gates, RecorderBackend::Egress, rec, &ana).await;
    let first = spawn_answer(&db.pool, scene, rec, &ana, ConsentDecision::Stay);
    let first_pid = waiter_on(&gates, &[last_lock_pid], &first, "the first answer").await;
    let kick = tokio::spawn(scene.remove(
        db.pool.clone(),
        Removal::Kick,
        ben.caller.user_id,
        Vec::new(),
    ));
    let kick_pid = waiter_on(&gates, &[first_pid], &kick, "the kick").await;
    let second = spawn_answer(&db.pool, scene, rec, &ben, ConsentDecision::Stay);
    waiter_on(&gates, &[kick_pid], &second, "the second answer").await;

    last_lock.commit().await.unwrap();
    end_of(first, "the first answer").await.unwrap();
    end_of(kick, "the kick").await;
    assert_err_code(
        end_of(second, "the second answer").await,
        ErrorCode::NotFound,
        404,
    );
    assert_eq!(
        stored_answers(&db.pool, rec).await,
        vec![prompt(&ana, "PA_a", 2, "stay")]
    );
    gates.close().await;
    db.finish().await;
}

async fn answers_by(pool: &PgPool, recording_id: Uuid, participant_id: Uuid) -> usize {
    stored_answers(pool, recording_id)
        .await
        .iter()
        .filter(|row| row.0 == participant_id)
        .count()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn removals_and_a_delete_against_answers_never_deadlock() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let scene = Scene::new(&db.pool, &fix).await;
    let removers = second_pool(&db.pool).await;
    let mut stored_before_a_removal = 0;

    for round in 0..36_u64 {
        let people = scene
            .invite(&db.pool, &fix, ["Ana", "Ben", "Cleo", "Dina"])
            .await;
        let [ana, ben, cleo, dina] = &people;
        let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
        // Every other round the answers get a head start, a little longer each time.
        let head_start = Duration::from_millis(if round % 2 == 0 { round } else { 0 });
        // Every third round the delete comes with the removals, otherwise after them.
        let is_delete_at_once = round % 3 == 0;

        let start = Arc::new(Barrier::new(8));
        let writers: Vec<_> = people
            .iter()
            .map(|person| {
                tokio::spawn(answer_until_gone(
                    db.pool.clone(),
                    person.caller.clone(),
                    scene.meeting_id,
                    rec,
                    Arc::clone(&start),
                ))
            })
            .collect();
        let stays_on_roster: Vec<Uuid> = [ana, cleo, dina]
            .iter()
            .map(|person| person.caller.user_id)
            .collect();
        let removals: Vec<_> = [
            (Removal::Kick, ana),
            (Removal::Roster, ben),
            (Removal::Deactivation, cleo),
        ]
        .into_iter()
        .map(|(how, person)| {
            let (pool, start) = (removers.clone(), Arc::clone(&start));
            let (user_id, participant_id) = (person.caller.user_id, person.participant_id);
            let others = stays_on_roster.clone();
            tokio::spawn(async move {
                start.wait().await;
                tokio::time::sleep(head_start).await;
                scene.remove(pool.clone(), how, user_id, others).await;
                (participant_id, answers_by(&pool, rec, participant_id).await)
            })
        })
        .collect();

        start.wait().await;
        if is_delete_at_once {
            tokio::time::sleep(head_start).await;
            delete_recording(&removers, rec).await;
        }
        let mut at_removal = Vec::new();
        for removal in removals {
            at_removal.push(end_of(removal, "a removal").await);
        }
        let mut writers = writers.into_iter();
        for writer in writers.by_ref().take(3) {
            end_of(writer, "a removed person").await;
        }
        if !is_delete_at_once {
            for (participant_id, count) in at_removal {
                assert_eq!(
                    answers_by(&removers, rec, participant_id).await,
                    count,
                    "round {round}: an answer was stored after the removal"
                );
                stored_before_a_removal += count;
            }
            // Dina is still answering.
            delete_recording(&removers, rec).await;
        }
        for writer in writers {
            end_of(writer, "the person who stayed").await;
        }
        assert_eq!(rows_in(&removers, "meeting_recording_consents").await, 0);
    }
    assert!(
        stored_before_a_removal > 0,
        "no answer was stored before a removal"
    );
    removers.close().await;
    db.finish().await;
}

#[tokio::test]
async fn the_host_answers_whatever_their_admission_says() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, true).await;
    let host = host(&db.pool, &fix).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    sqlx::query("UPDATE meeting_participants SET admission_state = 'waiting' WHERE id = $1")
        .bind(host.participant_id)
        .execute(&db.pool)
        .await
        .unwrap();

    answer(&db.pool, &fix, &host, rec, stay("PA_host", 1))
        .await
        .unwrap();
    assert_eq!(
        stored_answers(&db.pool, rec).await,
        vec![prompt(&host, "PA_host", 1, "stay")]
    );
    db.finish().await;
}

#[tokio::test]
async fn a_start_with_a_connection_is_refused_when_the_caller_stops_being_the_host() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host = host(&db.pool, &fix).await;
    let egress = FakeEgressPlane::new();
    let svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&egress) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        RecordingWakes::new(None),
    );
    let events = rows_in(&db.pool, "outbox_events").await;
    let audits = rows_in(&db.pool, "audit_logs").await;

    // The start has passed its check of the host when it waits for the meeting.
    let mut gate = db.pool.begin().await.unwrap();
    let gate_pid = backend_pid(&mut gate).await;
    sqlx::query("SELECT 1 FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(fix.meeting_id)
        .fetch_one(&mut *gate)
        .await
        .unwrap();
    let (who, meeting_id) = (host.caller.clone(), fix.meeting_id);
    let start = tokio::spawn(async move {
        svc.start_from_connection(&who, meeting_id, Some("PA_host"))
            .await
    });
    waiter_on(&db.pool, &[gate_pid], &start, "the start").await;
    sqlx::query("UPDATE meeting_participants SET role = 'participant' WHERE id = $1")
        .bind(host.participant_id)
        .execute(&mut *gate)
        .await
        .unwrap();
    gate.commit().await.unwrap();

    let refused = end_of(start, "the start").await;
    assert!(refused.is_err(), "the recording started: {refused:?}");
    assert_err_code(refused, ErrorCode::PermissionDenied, 403);
    assert_eq!(rows_in(&db.pool, "meeting_recordings").await, 0);
    assert_eq!(rows_in(&db.pool, "meeting_recording_consents").await, 0);
    assert_eq!(rows_in(&db.pool, "outbox_events").await, events);
    assert_eq!(rows_in(&db.pool, "audit_logs").await, audits);
    assert!(egress.calls().is_empty(), "the media server was asked");
    db.finish().await;
}

/// The host with a service that can start a recording, and the media server it would ask.
async fn host_who_can_start(
    pool: &PgPool,
    fix: &RecordingFixture,
) -> (
    Person,
    achilles_meetings::RecordingService,
    Arc<FakeEgressPlane>,
) {
    let egress = FakeEgressPlane::new();
    let svc = make_recording_service(
        pool.clone(),
        Some(Arc::clone(&egress) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        RecordingWakes::new(None),
    );
    (host(pool, fix).await, svc, egress)
}

#[tokio::test]
async fn a_start_that_waits_for_a_deactivation_of_its_caller_is_refused() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let (host, svc, egress) = host_who_can_start(&db.pool, &fix).await;

    // The order of the admin's deactivation: the membership, then what depends on it.
    let mut admin = db.pool.begin().await.unwrap();
    let admin_pid = backend_pid(&mut admin).await;
    sqlx::query(
        "UPDATE org_members SET deactivated_at = now(), updated_at = now() \
         WHERE org_id = $1 AND user_id = $2",
    )
    .bind(fix.org_id)
    .bind(fix.host_id)
    .execute(&mut *admin)
    .await
    .unwrap();
    let (who, meeting_id) = (host.caller.clone(), fix.meeting_id);
    let start = tokio::spawn(async move {
        svc.start_from_connection(&who, meeting_id, Some("PA_host"))
            .await
    });
    waiter_on(&db.pool, &[admin_pid], &start, "the start").await;
    MeetingsMembershipHook::default()
        .membership_changed(&mut admin, fix.org_id, fix.host_id, false)
        .await
        .unwrap();
    admin.commit().await.unwrap();

    let refused = end_of(start, "the start").await;
    assert!(refused.is_err(), "the recording started: {refused:?}");
    assert_err_code(refused, ErrorCode::NotFound, 404);
    assert_eq!(rows_in(&db.pool, "meeting_recordings").await, 0);
    assert_eq!(rows_in(&db.pool, "meeting_recording_consents").await, 0);
    assert!(egress.calls().is_empty(), "the media server was asked");
    db.finish().await;
}

#[tokio::test]
async fn a_deactivation_waits_for_a_start_of_that_person_that_came_first() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let scene = Scene::new(&db.pool, &fix).await;
    let gates = second_pool(&db.pool).await;
    let (host, svc, _egress) = host_who_can_start(&db.pool, &fix).await;

    // The start has checked the membership when it waits for the organization.
    let mut gate = gates.begin().await.unwrap();
    let gate_pid = backend_pid(&mut gate).await;
    sqlx::query("SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE")
        .bind(fix.org_id)
        .fetch_one(&mut *gate)
        .await
        .unwrap();
    let (who, meeting_id) = (host.caller.clone(), fix.meeting_id);
    let start = tokio::spawn(async move {
        svc.start_from_connection(&who, meeting_id, Some("PA_host"))
            .await
    });
    let start_pid = waiter_on(&gates, &[gate_pid], &start, "the start").await;
    let deactivation = tokio::spawn(scene.remove(
        db.pool.clone(),
        Removal::Deactivation,
        fix.host_id,
        Vec::new(),
    ));
    waiter_on(&gates, &[start_pid], &deactivation, "the deactivation").await;
    gate.commit().await.unwrap();

    end_of(start, "the start").await.unwrap();
    end_of(deactivation, "the deactivation").await;
    assert_eq!(rows_in(&db.pool, "meeting_recordings").await, 1);
    assert_eq!(rows_in(&db.pool, "meeting_recording_consents").await, 1);
    gates.close().await;
    db.finish().await;
}
