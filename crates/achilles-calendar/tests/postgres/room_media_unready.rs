//! A room photo and its thumbnail are refused for a blob that is not `ready`, one uploaded in parts
//! included.

use achilles_calendar::{ContactsError, CreateRoom, RoomMediaService, RoomService};
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;
use super::unready::{Unready, unready_blob};

#[tokio::test]
async fn a_room_refuses_every_unready_blob() {
    let db = TestDb::new().await;
    let (org, owner, _guest) = setup_org_and_users(&db.pool).await;
    let media = RoomMediaService::new(db.pool.clone());
    let room = RoomService::new(db.pool.clone())
        .create(
            &owner,
            CreateRoom {
                name: "Parts room".to_owned(),
                floor: None,
                capacity: 8,
                equipment: None,
                color: None,
                is_approval_required: None,
                notes: None,
            },
        )
        .await
        .unwrap()
        .id;
    let ready = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, \
           storage_key, uploaded_at, expires_at, detected_type) \
         VALUES ($1, $2, $3, 2048, 'image/png', 'room.png', 'ready', 'blobs/room', now(), \
           now() + interval '1 day', 'image/png')",
    )
    .bind(ready)
    .bind(org)
    .bind(vec![0_u8; 32])
    .execute(&db.pool)
    .await
    .unwrap();

    for kind in Unready::ALL {
        let blob = unready_blob(&db.pool, org, owner.user_id, kind).await;
        let added = media.add(&owner, room, blob).await;
        assert!(
            matches!(added, Err(ContactsError::UnsupportedMediaType)),
            "{kind:?} photo: {added:?}"
        );
        let added = media
            .add_with_thumbnail(&owner, room, ready, Some(blob))
            .await;
        assert!(
            matches!(added, Err(ContactsError::UnsupportedMediaType)),
            "{kind:?} thumbnail: {added:?}"
        );
    }

    let stored: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_room_media")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(stored, 0);
    db.finish().await;
}
