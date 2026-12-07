//! Shared test fixtures and fake `MediaPlane` for `achilles-meetings` PostgreSQL tests.

use std::sync::{Arc, Mutex};

use achilles_auth::OrgRole;
use achilles_meetings::{
    BoxFuture, Caller, JoinGrant, JoinToken, MediaError, MediaPlane, MeetingService, RoomConfig,
};
use achilles_perm::PgPermissionService;
use sqlx::PgPool;
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MediaCall {
    CreateRoom {
        room: String,
        config: RoomConfig,
    },
    DeleteRoom {
        room: String,
    },
    RemoveParticipant {
        room: String,
        identity: String,
    },
    MuteParticipant {
        room: String,
        identity: String,
    },
    MuteAll {
        room: String,
        keep_identity: String,
    },
    IssueJoinToken {
        room: String,
        identity: String,
        now_secs: i64,
    },
}

#[derive(Default)]
pub struct FakeMediaPlane {
    pub calls: Mutex<Vec<MediaCall>>,
    pub create_room_error: Mutex<Option<MediaError>>,
    pub delete_room_error: Mutex<Option<MediaError>>,
    pub remove_participant_error: Mutex<Option<MediaError>>,
    pub mute_error: Mutex<Option<MediaError>>,
}

impl FakeMediaPlane {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn take_calls(&self) -> Vec<MediaCall> {
        std::mem::take(&mut *self.calls.lock().unwrap())
    }
}

impl MediaPlane for FakeMediaPlane {
    fn create_room<'a>(
        &'a self,
        room: &'a str,
        config: RoomConfig,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(MediaCall::CreateRoom {
                room: room.to_owned(),
                config,
            });
            if let Some(err) = self.create_room_error.lock().unwrap().clone() {
                return Err(err);
            }
            Ok(())
        })
    }

    fn delete_room<'a>(&'a self, room: &'a str) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(MediaCall::DeleteRoom {
                room: room.to_owned(),
            });
            if let Some(err) = self.delete_room_error.lock().unwrap().clone() {
                return Err(err);
            }
            Ok(())
        })
    }

    fn remove_participant<'a>(
        &'a self,
        room: &'a str,
        identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async move {
            self.calls
                .lock()
                .unwrap()
                .push(MediaCall::RemoveParticipant {
                    room: room.to_owned(),
                    identity: identity.to_owned(),
                });
            if let Some(err) = self.remove_participant_error.lock().unwrap().clone() {
                return Err(err);
            }
            Ok(())
        })
    }

    fn mute_participant<'a>(
        &'a self,
        room: &'a str,
        identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(MediaCall::MuteParticipant {
                room: room.to_owned(),
                identity: identity.to_owned(),
            });
            if let Some(err) = self.mute_error.lock().unwrap().clone() {
                return Err(err);
            }
            Ok(())
        })
    }

    fn mute_all<'a>(
        &'a self,
        room: &'a str,
        keep_identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(MediaCall::MuteAll {
                room: room.to_owned(),
                keep_identity: keep_identity.to_owned(),
            });
            if let Some(err) = self.mute_error.lock().unwrap().clone() {
                return Err(err);
            }
            Ok(())
        })
    }

    fn issue_join_token(
        &self,
        room: &str,
        grant: &JoinGrant,
        now_secs: i64,
    ) -> Result<JoinToken, MediaError> {
        self.calls.lock().unwrap().push(MediaCall::IssueJoinToken {
            room: room.to_owned(),
            identity: grant.identity.clone(),
            now_secs,
        });
        Ok(JoinToken {
            token: format!("tok_{}_{}", room, grant.identity),
            expires_at_secs: now_secs + 60,
        })
    }
}

pub fn make_service(pool: PgPool, media: Option<Arc<dyn MediaPlane>>) -> MeetingService {
    let perm = Arc::new(PgPermissionService::new(pool.clone()));
    MeetingService::new(pool, perm, media, "wss://meet.example.test")
}

pub async fn insert_org(pool: &PgPool, name: &str) -> Uuid {
    let org_id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(org_id)
        .bind(name)
        .execute(pool)
        .await
        .unwrap();
    org_id
}

pub async fn insert_member(pool: &PgPool, org_id: Uuid, name: &str, role: OrgRole) -> Uuid {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) VALUES ($1, $2, 'hash', 'active')",
    )
    .bind(user_id)
    .bind(name)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(user_id)
        .bind(role.as_str())
        .execute(pool)
        .await
        .unwrap();
    user_id
}

pub fn caller(org_id: Uuid, user_id: Uuid, role: OrgRole) -> Caller {
    Caller {
        user_id,
        org_id,
        role,
        request_id: None,
    }
}
