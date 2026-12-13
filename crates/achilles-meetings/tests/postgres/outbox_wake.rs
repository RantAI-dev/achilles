//! Table-driven PostgreSQL test for `MeetingService` outbox dispatcher wake permits.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_meetings::{
    AddParticipantsInput, BoxFuture, CreateMeetingInput, JoinGrant, JoinToken, MediaError,
    MediaPlane, MeetingError, MeetingKind, RoomConfig, SeedMeetingInput, SeedMeetingParticipant,
    UpdateMeetingSettingsInput,
};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

struct WakeConsumingMedia {
    inner: Arc<FakeMediaPlane>,
    wake: Arc<Notify>,
    consume_on_create_fail: AtomicBool,
}

impl MediaPlane for WakeConsumingMedia {
    fn create_room<'a>(
        &'a self,
        room: &'a str,
        config: RoomConfig,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async move {
            let res = self.inner.create_room(room, config).await;
            if res.is_err() && self.consume_on_create_fail.load(Ordering::SeqCst) {
                // Consume the start commit's permit so the outer assertion proves the revert
                // commit itself grants a fresh wake permit.
                tokio::time::timeout(Duration::from_millis(30), self.wake.notified())
                    .await
                    .expect("start commit must wake before create_room failure reverts");
            }
            res
        })
    }

    fn delete_room<'a>(&'a self, room: &'a str) -> BoxFuture<'a, Result<(), MediaError>> {
        self.inner.delete_room(room)
    }

    fn remove_participant<'a>(
        &'a self,
        room: &'a str,
        identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        self.inner.remove_participant(room, identity)
    }

    fn mute_participant<'a>(
        &'a self,
        room: &'a str,
        identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        self.inner.mute_participant(room, identity)
    }

    fn mute_all<'a>(
        &'a self,
        room: &'a str,
        keep_identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        self.inner.mute_all(room, keep_identity)
    }

    fn issue_join_token(
        &self,
        room: &str,
        grant: &JoinGrant,
        now_secs: i64,
    ) -> Result<JoinToken, MediaError> {
        self.inner.issue_join_token(room, grant, now_secs)
    }
}

async fn assert_wake_permit(wake: &Notify, expected: bool, label: &str) {
    let timed = tokio::time::timeout(Duration::from_millis(30), wake.notified()).await;
    assert_eq!(
        timed.is_ok(),
        expected,
        "wake permit expectation failed for: {label}"
    );
}

#[derive(Clone, Copy)]
enum WakeCase {
    Create,
    CreateRefusedGuest,
    JoinKnock,
    JoinStart,
    JoinRevertOnRoomFailure,
    JoinRefusedRejected,
    Settings,
    SettingsRefusedNonHost,
    Admit,
    AdmitRefusedNonHost,
    Deny,
    DenyRefusedAdmitted,
    Kick,
    KickRefusedHost,
    End,
    EndRefusedNonHost,
    AddParticipants,
    AddParticipantsRefusedInvalid,
    SeedInTx,
}

#[tokio::test]
async fn write_methods_grant_wake_permit_and_refused_or_seed_grant_none() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let guest = insert_member(&db.pool, org, "Guest", OrgRole::Guest).await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let carol = insert_member(&db.pool, org, "Carol", OrgRole::Member).await;
    let dave = insert_member(&db.pool, org, "Dave", OrgRole::Member).await;

    let wake = Arc::new(Notify::new());
    let inner_media = FakeMediaPlane::new();
    let media = Arc::new(WakeConsumingMedia {
        inner: Arc::clone(&inner_media),
        wake: Arc::clone(&wake),
        consume_on_create_fail: AtomicBool::new(false),
    });
    let svc = make_service(
        db.pool.clone(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    )
    .with_outbox_wake(Arc::clone(&wake));

    let host_c = caller(org, host, OrgRole::Member);
    let guest_c = caller(org, guest, OrgRole::Guest);
    let alice_c = caller(org, alice, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    let cases = [
        ("create_refused_guest", WakeCase::CreateRefusedGuest, false),
        ("seed_in_tx", WakeCase::SeedInTx, false),
        ("create", WakeCase::Create, true),
        (
            "settings_refused_non_host",
            WakeCase::SettingsRefusedNonHost,
            false,
        ),
        ("settings", WakeCase::Settings, true),
        ("join_knock", WakeCase::JoinKnock, true),
        (
            "admit_refused_non_host",
            WakeCase::AdmitRefusedNonHost,
            false,
        ),
        ("admit", WakeCase::Admit, true),
        (
            "deny_refused_admitted",
            WakeCase::DenyRefusedAdmitted,
            false,
        ),
        ("deny", WakeCase::Deny, true),
        (
            "join_refused_rejected",
            WakeCase::JoinRefusedRejected,
            false,
        ),
        (
            "join_revert_room_failure",
            WakeCase::JoinRevertOnRoomFailure,
            true,
        ),
        ("join_start", WakeCase::JoinStart, true),
        ("kick_refused_host", WakeCase::KickRefusedHost, false),
        ("kick", WakeCase::Kick, true),
        (
            "add_participants_refused",
            WakeCase::AddParticipantsRefusedInvalid,
            false,
        ),
        ("add_participants", WakeCase::AddParticipants, true),
        ("end_refused_non_host", WakeCase::EndRefusedNonHost, false),
        ("end", WakeCase::End, true),
    ];

    let mut meeting_id: Option<Uuid> = None;

    for (label, case, expect_permit) in cases {
        match case {
            WakeCase::CreateRefusedGuest => {
                assert!(matches!(
                    svc.create_meeting(
                        &guest_c,
                        CreateMeetingInput {
                            kind: "scheduled".to_owned(),
                            title: "Denied".to_owned(),
                            participant_ids: vec![],
                            is_lobby_enabled: false,
                        },
                    )
                    .await,
                    Err(MeetingError::PermissionDenied)
                ));
            }
            WakeCase::SeedInTx => {
                let mut tx = db.pool.begin().await.unwrap();
                svc.seed_meeting_in_tx(
                    &mut tx,
                    &host_c,
                    SeedMeetingInput {
                        id: Uuid::now_v7(),
                        host_participant_id: Uuid::now_v7(),
                        kind: MeetingKind::Scheduled,
                        title: "Seeded".to_owned(),
                        participants: vec![SeedMeetingParticipant {
                            id: Uuid::now_v7(),
                            user_id: alice,
                            role: OrgRole::Member,
                        }],
                    },
                )
                .await
                .unwrap();
                tx.commit().await.unwrap();
            }
            WakeCase::Create => {
                let created = svc
                    .create_meeting(
                        &host_c,
                        CreateMeetingInput {
                            kind: "scheduled".to_owned(),
                            title: "Wake Test".to_owned(),
                            participant_ids: vec![alice.to_string(), bob.to_string()],
                            is_lobby_enabled: false,
                        },
                    )
                    .await
                    .unwrap();
                meeting_id = Some(created.meeting.id);
            }
            WakeCase::SettingsRefusedNonHost => {
                let mid = meeting_id.unwrap();
                assert!(matches!(
                    svc.update_settings(
                        &alice_c,
                        mid,
                        UpdateMeetingSettingsInput {
                            is_locked: Some(true),
                            is_lobby_enabled: None,
                            ..Default::default()
                        },
                    )
                    .await,
                    Err(MeetingError::PermissionDenied)
                ));
            }
            WakeCase::Settings => {
                let mid = meeting_id.unwrap();
                svc.update_settings(
                    &host_c,
                    mid,
                    UpdateMeetingSettingsInput {
                        is_locked: None,
                        is_lobby_enabled: Some(true),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            }
            WakeCase::JoinKnock => {
                let mid = meeting_id.unwrap();
                assert!(matches!(
                    svc.join_meeting(&alice_c, mid).await,
                    Err(MeetingError::MeetingNotAdmitted)
                ));
            }
            WakeCase::AdmitRefusedNonHost => {
                let mid = meeting_id.unwrap();
                assert!(matches!(
                    svc.admit_participant(&bob_c, mid, alice).await,
                    Err(MeetingError::PermissionDenied)
                ));
            }
            WakeCase::Admit => {
                let mid = meeting_id.unwrap();
                svc.admit_participant(&host_c, mid, alice).await.unwrap();
            }
            WakeCase::DenyRefusedAdmitted => {
                let mid = meeting_id.unwrap();
                assert!(matches!(
                    svc.deny_participant(&host_c, mid, alice).await,
                    Err(MeetingError::Conflict(_))
                ));
            }
            WakeCase::Deny => {
                let mid = meeting_id.unwrap();
                svc.deny_participant(&host_c, mid, bob).await.unwrap();
            }
            WakeCase::JoinRefusedRejected => {
                let mid = meeting_id.unwrap();
                assert!(matches!(
                    svc.join_meeting(&bob_c, mid).await,
                    Err(MeetingError::MeetingRejected)
                ));
            }
            WakeCase::JoinRevertOnRoomFailure => {
                let mid = meeting_id.unwrap();
                media.consume_on_create_fail.store(true, Ordering::SeqCst);
                *inner_media.create_room_error.lock().unwrap() = Some(MediaError::Upstream(500));
                assert!(matches!(
                    svc.join_meeting(&host_c, mid).await,
                    Err(MeetingError::UpstreamFailed(_))
                ));
                *inner_media.create_room_error.lock().unwrap() = None;
                media.consume_on_create_fail.store(false, Ordering::SeqCst);
            }
            WakeCase::JoinStart => {
                let mid = meeting_id.unwrap();
                svc.join_meeting(&host_c, mid).await.unwrap();
            }
            WakeCase::KickRefusedHost => {
                let mid = meeting_id.unwrap();
                assert!(matches!(
                    svc.kick_participant(&host_c, mid, host).await,
                    Err(MeetingError::Conflict(_))
                ));
            }
            WakeCase::Kick => {
                let mid = meeting_id.unwrap();
                svc.kick_participant(&host_c, mid, alice).await.unwrap();
            }
            WakeCase::AddParticipantsRefusedInvalid => {
                let mid = meeting_id.unwrap();
                assert!(matches!(
                    svc.add_participants(
                        &host_c,
                        mid,
                        AddParticipantsInput {
                            user_ids: vec![Uuid::now_v7().to_string()],
                        },
                    )
                    .await,
                    Err(MeetingError::Invalid(_))
                ));
            }
            WakeCase::AddParticipants => {
                let mid = meeting_id.unwrap();
                svc.add_participants(
                    &host_c,
                    mid,
                    AddParticipantsInput {
                        user_ids: vec![carol.to_string(), dave.to_string()],
                    },
                )
                .await
                .unwrap();
            }
            WakeCase::EndRefusedNonHost => {
                let mid = meeting_id.unwrap();
                assert!(matches!(
                    svc.end_meeting(&alice_c, mid).await,
                    Err(MeetingError::NotFound | MeetingError::PermissionDenied)
                ));
            }
            WakeCase::End => {
                let mid = meeting_id.unwrap();
                svc.end_meeting(&host_c, mid).await.unwrap();
            }
        }

        assert_wake_permit(&wake, expect_permit, label).await;
    }

    db.finish().await;
}
