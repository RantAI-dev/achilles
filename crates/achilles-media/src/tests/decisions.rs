//! Joining with a token that is older than what was decided about its bearer.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

use std::time::{SystemTime, UNIX_EPOCH};

use crabkit_proto as pb;
use pb::signal_response::Message as Resp;

use super::{ROOM, decoded, ended, join_params, quiet_config, started};
use crate::{
    ApiError, EngineHandle, HostError, JoinCheck, JoinError, JoinParams, Session, Started,
};

fn now() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    i64::try_from(since.as_secs()).unwrap()
}

fn signed_at(issued_at: i64) -> JoinCheck {
    JoinCheck {
        issued_at,
        participant_sid: None,
    }
}

async fn join(handle: &EngineHandle, identity: &str, issued_at: i64) -> Result<Session, HostError> {
    let params = join_params(ROOM, identity);
    handle.join_with_token(params, signed_at(issued_at)).await
}

async fn may_join(handle: &EngineHandle, identity: &str, issued_at: i64) -> bool {
    let answer = handle
        .may_join(ROOM.into(), identity.into(), issued_at)
        .await;
    match answer {
        Ok(()) => true,
        Err(HostError::Withdrawn) => false,
        Err(other) => panic!("{other}"),
    }
}

#[tokio::test]
async fn a_removed_person_joins_only_with_a_newer_token() {
    let Started { handle, thread, .. } = started(quiet_config());
    let before = now();
    let _session = join(&handle, "rina", before).await.unwrap();
    let removed = handle.remove_participant(ROOM.into(), "rina".into()).await;
    removed.unwrap();

    assert!(!may_join(&handle, "rina", before).await);
    let again = join(&handle, "rina", before).await;
    assert!(matches!(again, Err(HostError::Withdrawn)), "{again:?}");
    // The others are not concerned, and neither is the person with a token of later.
    assert!(may_join(&handle, "bayu", before).await);
    assert!(may_join(&handle, "rina", now() + 2).await);
    let _session = join(&handle, "rina", now() + 2).await.unwrap();

    handle.shutdown().await;
    ended(thread);
}

/// Somebody who lost the connection for a moment is not there when the removal comes.
#[tokio::test]
async fn a_removal_counts_when_the_person_or_the_room_is_not_there() {
    let Started { handle, thread, .. } = started(quiet_config());
    let issued_at = now();
    let removed = handle.remove_participant(ROOM.into(), "rina".into()).await;
    assert!(matches!(removed, Err(HostError::Api(_))), "{removed:?}");
    assert!(!may_join(&handle, "rina", issued_at).await);
    assert!(may_join(&handle, "bayu", issued_at).await);

    let deleted = handle.delete_room(ROOM.into()).await;
    assert!(matches!(deleted, Err(HostError::Api(_))), "{deleted:?}");
    assert!(!may_join(&handle, "bayu", issued_at).await);

    handle.shutdown().await;
    ended(thread);
}

#[tokio::test]
async fn an_older_token_gets_the_rights_of_now() {
    let Started { handle, thread, .. } = started(quiet_config());
    let issued_at = now();
    let first = join(&handle, "rina", issued_at).await.unwrap();
    let current = handle.current(first.id).await.unwrap();
    assert_eq!(current.room, ROOM);
    assert_eq!(current.info.identity, "rina");
    assert!(current.info.permission.unwrap().can_publish);

    let rights = pb::ParticipantPermission {
        can_subscribe: true,
        can_publish_data: true,
        ..Default::default()
    };
    let changed = handle.update_participant(pb::UpdateParticipantRequest {
        room: ROOM.into(),
        identity: "rina".into(),
        permission: Some(rights.clone()),
        ..Default::default()
    });
    changed.await.unwrap();
    let current = handle.current(first.id).await.unwrap();
    assert_eq!(current.info.permission, Some(rights.clone()));

    let second = join(&handle, "rina", issued_at).await.unwrap();
    let current = handle.current(second.id).await.unwrap();
    assert_eq!(current.info.permission, Some(rights));
    let ended_session = handle.current(first.id).await;
    assert!(
        matches!(ended_session, Err(HostError::SessionEnded)),
        "{ended_session:?}"
    );

    handle.shutdown().await;
    ended(thread);
}

/// Whoever asks: the server API is one of several callers.
#[tokio::test]
async fn an_update_with_an_unknown_source_changes_nothing() {
    let Started { handle, thread, .. } = started(quiet_config());
    let session = join(&handle, "rina", now()).await.unwrap();
    let before = handle.current(session.id).await.unwrap();
    let update = pb::UpdateParticipantRequest {
        room: ROOM.into(),
        identity: "rina".into(),
        name: "Rina H.".into(),
        permission: Some(pb::ParticipantPermission {
            can_publish: true,
            can_publish_sources: vec![pb::TrackSource::Camera as i32, 999],
            ..Default::default()
        }),
        ..Default::default()
    };
    let refused = handle.update_participant(update).await;
    assert!(
        matches!(refused, Err(HostError::Api(ApiError::InvalidArgument(_)))),
        "{refused:?}"
    );
    assert_eq!(handle.current(session.id).await.unwrap(), before);
    handle.shutdown().await;
    ended(thread);
}

#[tokio::test]
async fn a_resume_needs_the_participant_the_client_had() {
    let Started { handle, thread, .. } = started(quiet_config());
    let first = handle.join(join_params(ROOM, "rina")).await.unwrap();
    let resume = |sid: &str| {
        let params = JoinParams {
            reconnect: true,
            ..join_params(ROOM, "rina")
        };
        let check = JoinCheck {
            issued_at: now(),
            participant_sid: Some(sid.into()),
        };
        handle.join_with_token(params, check)
    };
    let other = resume("PA_somebody").await;
    let Err(HostError::Join(JoinError::StateMismatch(leave))) = other else {
        panic!("{other:?}")
    };
    assert_eq!(leave.action(), pb::leave_request::Action::Reconnect);

    let mut resumed = resume(&first.participant_sid).await.unwrap();
    assert_eq!(resumed.participant_sid, first.participant_sid);
    let message = resumed.signals.recv().await.unwrap();
    assert!(matches!(decoded(&message), Some(Resp::Reconnect(_))));

    handle.shutdown().await;
    ended(thread);
}
