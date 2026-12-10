//! Room photos and videos against PostgreSQL: the attach checks, the item limit under concurrent
//! writers, gap-free positions after reorder and remove, the cover rule, and archived rooms.

use achilles_auth::OrgRole;
use achilles_calendar::{
    Caller, ContactsError, CreateRoom, DownloadVariant, MediaKind, MediaPageRequest,
    RoomMediaService, RoomService,
};
use sqlx::PgPool;
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;

const IMAGE: &str = "image/png";
const VIDEO: &str = "video/mp4";
const WEBP: &str = "image/webp";

async fn room(pool: &PgPool, owner: &Caller) -> Uuid {
    RoomService::new(pool.clone())
        .create(
            owner,
            CreateRoom {
                name: format!("Media room {}", Uuid::now_v7().simple()),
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
        .id
}

/// Inserts a blob row of `org_id`. A `ready` blob gets a storage key and an upload time, as
/// `BlobService::complete` writes them; `detected` is what the sniff read from its bytes.
async fn blob(
    pool: &PgPool,
    org_id: Uuid,
    content_type: &str,
    detected: Option<&str>,
    size: i64,
    ready: bool,
) -> Uuid {
    let id = Uuid::now_v7();
    let (status, storage_key, uploaded_at) = if ready {
        (
            "ready",
            Some(format!("blobs/{org_id}/{id}/attempt")),
            Some(()),
        )
    } else {
        ("pending", None, None)
    };
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, \
           storage_key, uploaded_at, expires_at, detected_type) \
         VALUES ($1, $2, $3, $4, $5, 'upload.bin', $6, $7, \
           CASE WHEN $8 THEN now() END, now() + interval '1 day', $9)",
    )
    .bind(id)
    .bind(org_id)
    .bind(vec![0u8; 32])
    .bind(size)
    .bind(content_type)
    .bind(status)
    .bind(storage_key)
    .bind(uploaded_at.is_some())
    .bind(detected)
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn ready_image(pool: &PgPool, org_id: Uuid) -> Uuid {
    blob(pool, org_id, IMAGE, Some(IMAGE), 2048, true).await
}

async fn all(service: &RoomMediaService, caller: &Caller, room_id: Uuid) -> Vec<Uuid> {
    service
        .list(
            caller,
            room_id,
            MediaPageRequest {
                limit: 50,
                after: None,
            },
        )
        .await
        .unwrap()
        .data
        .into_iter()
        .map(|m| m.id)
        .collect()
}

#[tokio::test]
async fn add_positions_cover_and_gap_closing_remove() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let rooms = RoomService::new(db.pool.clone());
    let media = RoomMediaService::new(db.pool.clone());
    let room_id = room(&db.pool, &owner).await;

    let video_blob = blob(&db.pool, org_id, VIDEO, Some(VIDEO), 4096, true).await;
    let video = media.add(&owner, room_id, video_blob).await.unwrap();
    assert_eq!(
        (video.kind, video.position, video.is_cover),
        (MediaKind::Video, 0, false)
    );
    let photo = media
        .add(&owner, room_id, ready_image(&db.pool, org_id).await)
        .await
        .unwrap();
    assert_eq!(
        (photo.kind, photo.position, photo.is_cover),
        (MediaKind::Image, 1, true)
    );
    let second = media
        .add(&owner, room_id, ready_image(&db.pool, org_id).await)
        .await
        .unwrap();
    assert_eq!(second.position, 2);
    assert!(!second.is_cover);

    let room_row = rooms.get(&owner, room_id).await.unwrap();
    assert_eq!(room_row.cover_media_id, Some(photo.id));
    assert_eq!(room_row.media_count, 3);

    // Reversing puts the first image at position 0 and makes it the cover.
    let reordered = media
        .reorder(&owner, room_id, &[second.id, photo.id, video.id])
        .await
        .unwrap();
    assert_eq!(
        reordered
            .data
            .iter()
            .map(|m| m.position)
            .collect::<Vec<_>>(),
        [0, 1, 2]
    );
    assert_eq!(
        rooms.get(&owner, room_id).await.unwrap().cover_media_id,
        Some(second.id)
    );

    // Removing the middle item closes the gap.
    media.remove(&owner, room_id, photo.id).await.unwrap();
    let left = media
        .list(
            &owner,
            room_id,
            MediaPageRequest {
                limit: 50,
                after: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        left.data
            .iter()
            .map(|m| (m.id, m.position))
            .collect::<Vec<_>>(),
        [(second.id, 0), (video.id, 1)]
    );
    assert!(matches!(
        media.remove(&owner, room_id, photo.id).await,
        Err(ContactsError::NotFound)
    ));
    db.finish().await;
}

#[tokio::test]
async fn attach_refuses_unready_unknown_mistyped_and_oversized_blobs() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let media = RoomMediaService::new(db.pool.clone());
    let room_id = room(&db.pool, &owner).await;

    let pending = blob(&db.pool, org_id, IMAGE, Some(IMAGE), 2048, false).await;
    assert!(matches!(
        media.add(&owner, room_id, pending).await,
        Err(ContactsError::UnsupportedMediaType)
    ));
    let pdf = blob(&db.pool, org_id, IMAGE, Some("application/pdf"), 2048, true).await;
    assert!(matches!(
        media.add(&owner, room_id, pdf).await,
        Err(ContactsError::UnsupportedMediaType)
    ));
    let never_sniffed = blob(&db.pool, org_id, IMAGE, None, 2048, true).await;
    assert!(matches!(
        media.add(&owner, room_id, never_sniffed).await,
        Err(ContactsError::UnsupportedMediaType)
    ));
    let declared_jpeg = blob(&db.pool, org_id, "image/jpeg", Some(IMAGE), 2048, true).await;
    assert!(matches!(
        media.add(&owner, room_id, declared_jpeg).await,
        Err(ContactsError::UnsupportedMediaType)
    ));
    let too_big = blob(&db.pool, org_id, IMAGE, Some(IMAGE), 10_485_761, true).await;
    assert!(matches!(
        media.add(&owner, room_id, too_big).await,
        Err(ContactsError::PayloadTooLarge)
    ));
    let exact = blob(&db.pool, org_id, IMAGE, Some(IMAGE), 10_485_760, true).await;
    assert!(media.add(&owner, room_id, exact).await.is_ok());
    assert!(matches!(
        media.add(&owner, room_id, exact).await,
        Err(ContactsError::Conflict(_))
    ));
    db.finish().await;
}

#[tokio::test]
async fn concurrent_adds_at_nine_items_only_one_wins() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let media = RoomMediaService::new(db.pool.clone());
    let room_id = room(&db.pool, &owner).await;
    for _ in 0..9 {
        media
            .add(&owner, room_id, ready_image(&db.pool, org_id).await)
            .await
            .unwrap();
    }

    let (a, b) = (
        ready_image(&db.pool, org_id).await,
        ready_image(&db.pool, org_id).await,
    );
    let (first, second) =
        tokio::join!(media.add(&owner, room_id, a), media.add(&owner, room_id, b));
    let outcomes = [first, second];
    assert_eq!(
        outcomes.iter().filter(|r| r.is_ok()).count(),
        1,
        "{outcomes:?}"
    );
    assert!(
        outcomes
            .iter()
            .any(|r| matches!(r, Err(ContactsError::RoomMediaLimitReached)))
    );
    assert_eq!(all(&media, &owner, room_id).await.len(), 10);
    db.finish().await;
}

#[tokio::test]
async fn members_list_but_cannot_write_and_archived_rooms_refuse_only_new_media() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let member_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Media Member', '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(member_id)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(member_id)
    .execute(&db.pool)
    .await
    .unwrap();
    let member = Caller {
        user_id: member_id,
        org_id,
        role: OrgRole::Member,
        request_id: None,
    };
    let media = RoomMediaService::new(db.pool.clone());
    let room_id = room(&db.pool, &owner).await;
    let kept = media
        .add(&owner, room_id, ready_image(&db.pool, org_id).await)
        .await
        .unwrap();

    assert!(matches!(
        media
            .add(&member, room_id, ready_image(&db.pool, org_id).await)
            .await,
        Err(ContactsError::PermissionDenied)
    ));
    assert!(matches!(
        media.remove(&member, room_id, kept.id).await,
        Err(ContactsError::PermissionDenied)
    ));
    assert_eq!(all(&media, &member, room_id).await, vec![kept.id]);
    assert_eq!(
        media
            .blob_for_download(&member, room_id, kept.id, DownloadVariant::Original)
            .await
            .unwrap(),
        kept.blob_id
    );

    RoomService::new(db.pool.clone())
        .archive(&owner, room_id)
        .await
        .unwrap();
    assert_eq!(all(&media, &member, room_id).await, vec![kept.id]);
    assert!(matches!(
        media
            .add(&owner, room_id, ready_image(&db.pool, org_id).await)
            .await,
        Err(ContactsError::Conflict(_))
    ));
    media.remove(&owner, room_id, kept.id).await.unwrap();
    assert!(all(&media, &owner, room_id).await.is_empty());
    db.finish().await;
}

#[tokio::test]
async fn thumbnail_is_stored_and_the_thumbnail_variant_downloads_it() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let media = RoomMediaService::new(db.pool.clone());
    let room_id = room(&db.pool, &owner).await;
    let photo = ready_image(&db.pool, org_id).await;
    let thumb = blob(&db.pool, org_id, WEBP, Some(WEBP), 4096, true).await;

    let added = media
        .add_with_thumbnail(&owner, room_id, photo, Some(thumb))
        .await
        .unwrap();
    assert!(added.has_thumbnail);
    assert_eq!(
        media
            .blob_for_download(&owner, room_id, added.id, DownloadVariant::Thumbnail)
            .await
            .unwrap(),
        thumb
    );
    assert_eq!(
        media
            .blob_for_download(&owner, room_id, added.id, DownloadVariant::Original)
            .await
            .unwrap(),
        photo
    );

    let plain = media
        .add_with_thumbnail(&owner, room_id, ready_image(&db.pool, org_id).await, None)
        .await
        .unwrap();
    assert!(!plain.has_thumbnail);
    let fallback = media
        .blob_for_download(&owner, room_id, plain.id, DownloadVariant::Thumbnail)
        .await
        .unwrap();
    assert_eq!(fallback, plain.blob_id);
    db.finish().await;
}

#[tokio::test]
async fn a_bad_thumbnail_refuses_the_photo_too() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let media = RoomMediaService::new(db.pool.clone());
    let room_id = room(&db.pool, &owner).await;

    let too_big = blob(&db.pool, org_id, WEBP, Some(WEBP), 262_145, true).await;
    assert!(matches!(
        media
            .add_with_thumbnail(
                &owner,
                room_id,
                ready_image(&db.pool, org_id).await,
                Some(too_big)
            )
            .await,
        Err(ContactsError::PayloadTooLarge)
    ));
    let pdf = blob(&db.pool, org_id, WEBP, Some("application/pdf"), 2048, true).await;
    assert!(matches!(
        media
            .add_with_thumbnail(
                &owner,
                room_id,
                ready_image(&db.pool, org_id).await,
                Some(pdf)
            )
            .await,
        Err(ContactsError::UnsupportedMediaType)
    ));
    let unready = blob(&db.pool, org_id, WEBP, Some(WEBP), 2048, false).await;
    assert!(matches!(
        media
            .add_with_thumbnail(
                &owner,
                room_id,
                ready_image(&db.pool, org_id).await,
                Some(unready)
            )
            .await,
        Err(ContactsError::UnsupportedMediaType)
    ));
    let photo = ready_image(&db.pool, org_id).await;
    assert!(matches!(
        media
            .add_with_thumbnail(&owner, room_id, photo, Some(photo))
            .await,
        Err(ContactsError::Invalid(_))
    ));
    let video = blob(&db.pool, org_id, VIDEO, Some(VIDEO), 4096, true).await;
    let small = blob(&db.pool, org_id, WEBP, Some(WEBP), 2048, true).await;
    assert!(matches!(
        media
            .add_with_thumbnail(&owner, room_id, video, Some(small))
            .await,
        Err(ContactsError::Invalid(_))
    ));
    assert!(all(&media, &owner, room_id).await.is_empty());

    let exact = blob(&db.pool, org_id, WEBP, Some(WEBP), 262_144, true).await;
    let kept = media
        .add_with_thumbnail(
            &owner,
            room_id,
            ready_image(&db.pool, org_id).await,
            Some(exact),
        )
        .await
        .unwrap();
    assert!(kept.has_thumbnail);
    db.finish().await;
}
