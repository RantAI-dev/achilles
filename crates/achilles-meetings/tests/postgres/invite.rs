//! PostgreSQL service tests for adding people to a meeting (docs/calendar-meetings.md "Meetings"):
//! the roster cap, refusals by meeting kind, idempotency, re-invites after a kick, and the audit and
//! outbox rows each write produces.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_meetings::{
    AddParticipantsInput, AdmissionState, CreateMeetingInput, MediaPlane, MeetingDetail,
    MeetingError,
};
use sqlx::Row;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

struct Fixture {
    db: TestDb,
    org: Uuid,
    host: Uuid,
    svc: achilles_meetings::MeetingService,
}

impl Fixture {
    async fn new() -> Self {
        let db = TestDb::new().await;
        let org = insert_org(&db.pool, "Org").await;
        let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
        let media = FakeMediaPlane::new();
        let svc = make_service(
            db.pool.clone(),
            Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
        );
        Self { db, org, host, svc }
    }

    /// Drops this test's database, as every other PostgreSQL test file does.
    async fn finish(self) {
        self.db.finish().await;
    }

    fn host_c(&self) -> achilles_meetings::Caller {
        caller(self.org, self.host, OrgRole::Member)
    }

    async fn meeting(&self, invitees: &[Uuid], lobby: bool) -> MeetingDetail {
        self.svc
            .create_meeting(
                &self.host_c(),
                CreateMeetingInput {
                    kind: "instant".to_owned(),
                    title: "Vendor review".to_owned(),
                    participant_ids: invitees.iter().map(Uuid::to_string).collect(),
                    is_lobby_enabled: lobby,
                },
            )
            .await
            .unwrap()
    }

    async fn add(&self, meeting_id: Uuid, ids: &[Uuid]) -> Result<MeetingDetail, MeetingError> {
        self.svc
            .add_participants(
                &self.host_c(),
                meeting_id,
                AddParticipantsInput {
                    user_ids: ids.iter().map(Uuid::to_string).collect(),
                },
            )
            .await
    }

    async fn count(&self, sql: &'static str, id: Uuid) -> i64 {
        sqlx::query_scalar::<_, i64>(sql)
            .bind(id)
            .fetch_one(&self.db.pool)
            .await
            .unwrap()
    }

    async fn audit_rows(&self, meeting_id: Uuid) -> i64 {
        self.count(
            "SELECT count(*) FROM audit_logs WHERE action = 'meeting.participants_added' AND object_id = $1",
            meeting_id,
        )
        .await
    }

    async fn outbox_rows(&self, event_type: &str, meeting_id: Uuid) -> i64 {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM outbox_events WHERE event_type = $1 AND aggregate_id = $2",
        )
        .bind(event_type)
        .bind(meeting_id)
        .fetch_one(&self.db.pool)
        .await
        .unwrap()
    }

    async fn roster_rows(&self, meeting_id: Uuid) -> i64 {
        self.count(
            "SELECT count(*) FROM meeting_participants WHERE meeting_id = $1",
            meeting_id,
        )
        .await
    }

    async fn make_members(&self, n: usize) -> Vec<Uuid> {
        let mut ids = Vec::with_capacity(n);
        for i in 0..n {
            ids.push(
                insert_member(
                    &self.db.pool,
                    self.org,
                    &format!("Person {i}"),
                    OrgRole::Member,
                )
                .await,
            );
        }
        ids
    }
}

fn state_of(detail: &MeetingDetail, user: Uuid) -> AdmissionState {
    detail
        .participants
        .iter()
        .find(|p| p.user_id == user)
        .unwrap()
        .admission_state
}

#[tokio::test]
async fn add_writes_roster_audit_and_outbox_rows_for_a_new_member() {
    let f = Fixture::new().await;
    let bob = insert_member(&f.db.pool, f.org, "Bob", OrgRole::Member).await;
    let m = f.meeting(&[], false).await;
    let mid = m.meeting.id;

    let after = f.add(mid, &[bob]).await.unwrap();
    assert_eq!(state_of(&after, bob), AdmissionState::Admitted);
    assert_eq!(after.participants.len(), 2);
    let bob_detail = f
        .svc
        .get_meeting(&caller(f.org, bob, OrgRole::Member), mid)
        .await
        .unwrap();
    assert_eq!(bob_detail.meeting.id, mid);

    let row = sqlx::query(
        "SELECT aggregate_type, delivery_mode, target_user_id, payload \
         FROM outbox_events WHERE event_type = 'meeting.invited' AND aggregate_id = $1",
    )
    .bind(mid)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    let aggregate_type: String = row.try_get("aggregate_type").unwrap();
    let delivery_mode: String = row.try_get("delivery_mode").unwrap();
    let target_user: Uuid = row.try_get("target_user_id").unwrap();
    let payload: serde_json::Value = row.try_get("payload").unwrap();
    assert_eq!(aggregate_type, "meeting");
    assert_eq!(delivery_mode, "consumer_only");
    assert_eq!(target_user, bob);
    assert_eq!(payload["meetingId"], mid.to_string());
    assert_eq!(payload["title"], "Vendor review");
    assert_eq!(payload["inviterId"], f.host.to_string());

    let metadata: serde_json::Value = sqlx::query_scalar(
        "SELECT metadata FROM audit_logs WHERE action = 'meeting.participants_added' AND object_id = $1",
    )
    .bind(mid)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(metadata["userIds"], serde_json::json!([bob.to_string()]));
    f.finish().await;
}

#[tokio::test]
async fn lobby_on_makes_a_new_invitee_pending() {
    let f = Fixture::new().await;
    let bob = insert_member(&f.db.pool, f.org, "Bob", OrgRole::Member).await;
    let m = f.meeting(&[], true).await;
    let after = f.add(m.meeting.id, &[bob]).await.unwrap();
    assert_eq!(state_of(&after, bob), AdmissionState::Pending);
    f.finish().await;
}

#[tokio::test]
async fn cap_counts_rejected_rows_and_refuses_the_whole_request() {
    let f = Fixture::new().await;
    let people = f.make_members(100).await;
    // 97 invitees plus the host: 98 rows.
    let m = f.meeting(&people[..97], false).await;
    let mid = m.meeting.id;
    assert_eq!(f.roster_rows(mid).await, 98);

    // Three new ids would make 101 rows: nobody is added.
    let err = f.add(mid, &people[97..100]).await.unwrap_err();
    assert!(matches!(err, MeetingError::ParticipantLimitReached));
    assert_eq!(f.roster_rows(mid).await, 98);
    assert_eq!(f.audit_rows(mid).await, 0);

    // Two new ids reach exactly 100 rows.
    f.add(mid, &people[97..99]).await.unwrap();
    assert_eq!(f.roster_rows(mid).await, 100);

    // One more new id is over the cap.
    assert!(matches!(
        f.add(mid, &people[99..]).await.unwrap_err(),
        MeetingError::ParticipantLimitReached
    ));

    // A kicked person already has a row: re-inviting adds no row, so 100 rows stays within the cap.
    f.svc
        .kick_participant(&f.host_c(), mid, people[0])
        .await
        .unwrap();
    assert_eq!(f.roster_rows(mid).await, 100);
    // Mixed with a new id, the whole request is refused and the kicked person stays out.
    assert!(matches!(
        f.add(mid, &[people[0], people[99]]).await.unwrap_err(),
        MeetingError::ParticipantLimitReached
    ));
    let back = f.add(mid, &[people[0]]).await.unwrap();
    assert_eq!(state_of(&back, people[0]), AdmissionState::Admitted);
    assert_eq!(f.roster_rows(mid).await, 100);
    f.finish().await;
}

#[tokio::test]
async fn calls_calendar_linked_and_ended_meetings_are_refused() {
    let f = Fixture::new().await;
    let bob = insert_member(&f.db.pool, f.org, "Bob", OrgRole::Member).await;

    let in_org_call = f.meeting(&[], false).await.meeting.id;
    sqlx::query("UPDATE meetings SET kind = 'call' WHERE id = $1")
        .bind(in_org_call)
        .execute(&f.db.pool)
        .await
        .unwrap();
    assert!(matches!(
        f.add(in_org_call, &[bob]).await.unwrap_err(),
        MeetingError::Conflict(_)
    ));

    let cross_org_call = f.meeting(&[], false).await.meeting.id;
    sqlx::query("UPDATE meetings SET kind = 'call', org_id = NULL WHERE id = $1")
        .bind(cross_org_call)
        .execute(&f.db.pool)
        .await
        .unwrap();
    assert!(matches!(
        f.add(cross_org_call, &[bob]).await.unwrap_err(),
        MeetingError::Conflict(_)
    ));

    let linked = f.meeting(&[], false).await.meeting.id;
    sqlx::query("UPDATE meetings SET calendar_event_id = $2 WHERE id = $1")
        .bind(linked)
        .bind(Uuid::now_v7())
        .execute(&f.db.pool)
        .await
        .unwrap();
    assert!(matches!(
        f.add(linked, &[bob]).await.unwrap_err(),
        MeetingError::ManagedByCalendar
    ));
    assert_eq!(f.roster_rows(linked).await, 1);

    let ended = f.meeting(&[], false).await.meeting.id;
    f.svc.end_meeting(&f.host_c(), ended).await.unwrap();
    assert!(matches!(
        f.add(ended, &[bob]).await.unwrap_err(),
        MeetingError::MeetingEnded
    ));
    f.finish().await;
}

#[tokio::test]
async fn adding_someone_already_on_the_roster_writes_nothing() {
    let f = Fixture::new().await;
    let bob = insert_member(&f.db.pool, f.org, "Bob", OrgRole::Member).await;
    let carol = insert_member(&f.db.pool, f.org, "Carol", OrgRole::Member).await;
    let m = f.meeting(&[carol], false).await;
    let mid = m.meeting.id;
    f.add(mid, &[bob]).await.unwrap();

    let audit_before = f.audit_rows(mid).await;
    let outbox_before = f.outbox_rows("meeting.invited", mid).await
        + f.outbox_rows("meeting.roster_changed", mid).await;
    let total_audit: i64 = sqlx::query_scalar("SELECT count(*) FROM audit_logs")
        .fetch_one(&f.db.pool)
        .await
        .unwrap();

    let again = f.add(mid, &[bob, carol]).await.unwrap();
    assert_eq!(again.participants.len(), 3);
    assert_eq!(state_of(&again, carol), AdmissionState::Admitted);
    assert_eq!(f.audit_rows(mid).await, audit_before);
    assert_eq!(
        f.outbox_rows("meeting.invited", mid).await
            + f.outbox_rows("meeting.roster_changed", mid).await,
        outbox_before
    );
    let total_audit_after: i64 = sqlx::query_scalar("SELECT count(*) FROM audit_logs")
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(total_audit_after, total_audit);
    f.finish().await;
}

#[tokio::test]
async fn kicked_person_is_reinvited_on_their_old_row_and_tuple() {
    let f = Fixture::new().await;
    let bob = insert_member(&f.db.pool, f.org, "Bob", OrgRole::Member).await;
    let m = f.meeting(&[], false).await;
    let mid = m.meeting.id;
    f.add(mid, &[bob]).await.unwrap();
    f.svc.join_meeting(&f.host_c(), mid).await.unwrap();
    f.svc.kick_participant(&f.host_c(), mid, bob).await.unwrap();
    let granted_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE action = 'permission.granted'")
            .fetch_one(&f.db.pool)
            .await
            .unwrap();

    let back = f.add(mid, &[bob]).await.unwrap();
    assert_eq!(state_of(&back, bob), AdmissionState::Admitted);
    assert_eq!(f.roster_rows(mid).await, 2);
    assert_eq!(f.outbox_rows("meeting.invited", mid).await, 2);
    assert_eq!(f.audit_rows(mid).await, 2);
    let granted_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE action = 'permission.granted'")
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(granted_after, granted_before, "a re-invite writes no tuple");

    let lobby = f.meeting(&[], true).await;
    f.add(lobby.meeting.id, &[bob]).await.unwrap();
    f.svc
        .join_meeting(&f.host_c(), lobby.meeting.id)
        .await
        .unwrap();
    f.svc
        .kick_participant(&f.host_c(), lobby.meeting.id, bob)
        .await
        .unwrap();
    let again = f.add(lobby.meeting.id, &[bob]).await.unwrap();
    assert_eq!(state_of(&again, bob), AdmissionState::Pending);
    f.finish().await;
}

#[tokio::test]
async fn roster_frames_go_to_every_visible_participant_but_the_host() {
    let f = Fixture::new().await;
    let peer = insert_member(&f.db.pool, f.org, "Peer", OrgRole::Member).await;
    let newbie = insert_member(&f.db.pool, f.org, "Newbie", OrgRole::Member).await;
    let guest = insert_member(&f.db.pool, f.org, "Guest", OrgRole::Guest).await;
    let waiting = insert_member(&f.db.pool, f.org, "Waiting", OrgRole::Member).await;
    let m = f.meeting(&[peer, waiting], false).await;
    let mid = m.meeting.id;
    sqlx::query("UPDATE meeting_participants SET admission_state = 'waiting' WHERE meeting_id = $1 AND user_id = $2")
        .bind(mid)
        .bind(waiting)
        .execute(&f.db.pool)
        .await
        .unwrap();

    f.add(mid, &[newbie, guest]).await.unwrap();
    let mut targets: Vec<Uuid> = sqlx::query_scalar(
        "SELECT target_user_id FROM outbox_events WHERE event_type = 'meeting.roster_changed' AND aggregate_id = $1",
    )
    .bind(mid)
    .fetch_all(&f.db.pool)
    .await
    .unwrap();
    targets.sort();
    let mut expected = vec![peer, waiting, newbie, guest];
    expected.sort();
    assert_eq!(targets, expected);
    assert!(!targets.contains(&f.host));

    // A kicked person gets no frame for a later add.
    f.svc.join_meeting(&f.host_c(), mid).await.unwrap();
    f.svc
        .kick_participant(&f.host_c(), mid, peer)
        .await
        .unwrap();
    let carol = insert_member(&f.db.pool, f.org, "Carol", OrgRole::Member).await;
    f.add(mid, &[carol]).await.unwrap();
    let to_peer: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events WHERE event_type = 'meeting.roster_changed' AND aggregate_id = $1 AND target_user_id = $2",
    )
    .bind(mid)
    .bind(peer)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(
        to_peer, 2,
        "the kicked person keeps the frames from before and at the kick, but none for a later add"
    );
    f.finish().await;
}

#[tokio::test]
async fn non_host_is_forbidden_and_an_outsider_is_not_found() {
    let f = Fixture::new().await;
    let bob = insert_member(&f.db.pool, f.org, "Bob", OrgRole::Member).await;
    let carol = insert_member(&f.db.pool, f.org, "Carol", OrgRole::Member).await;
    let m = f.meeting(&[bob], false).await;
    let bob_c = caller(f.org, bob, OrgRole::Member);
    let err = f
        .svc
        .add_participants(
            &bob_c,
            m.meeting.id,
            AddParticipantsInput {
                user_ids: vec![carol.to_string()],
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(err, MeetingError::PermissionDenied));
    let outsider = caller(f.org, carol, OrgRole::Member);
    let err = f
        .svc
        .add_participants(
            &outsider,
            m.meeting.id,
            AddParticipantsInput {
                user_ids: vec![bob.to_string()],
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(err, MeetingError::NotFound));
    f.finish().await;
}

#[tokio::test]
async fn other_org_and_inactive_users_refuse_at_their_index_and_add_nobody() {
    let f = Fixture::new().await;
    let bob = insert_member(&f.db.pool, f.org, "Bob", OrgRole::Member).await;
    let other_org = insert_org(&f.db.pool, "Other").await;
    let stranger = insert_member(&f.db.pool, other_org, "Stranger", OrgRole::Member).await;
    let m = f.meeting(&[], false).await;
    let err = f.add(m.meeting.id, &[bob, stranger]).await.unwrap_err();
    let MeetingError::Invalid(errors) = err else {
        panic!("expected invalid_request, got {err:?}");
    };
    let fields: Vec<&str> = errors.iter().map(|e| e.field.as_str()).collect();
    assert_eq!(fields, vec!["/userIds/1"]);
    assert_eq!(errors[0].code, "not_found");
    assert_eq!(f.roster_rows(m.meeting.id).await, 1);
    assert_eq!(f.audit_rows(m.meeting.id).await, 0);
    f.finish().await;
}
