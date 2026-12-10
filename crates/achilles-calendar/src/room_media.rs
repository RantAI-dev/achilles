//! Photos and short videos of a meeting room: attach a ready blob, list, reorder, remove, and the
//! lookup a download needs. Every write locks the room row first (`lock_room`), so the item limit
//! and the gap-free positions hold under concurrent writers.

use std::collections::HashSet;

use achilles_contacts::{Caller, ContactsError};
use achilles_core::error::FieldError;
use base64ct::{Base64UrlUnpadded, Encoding};
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::room_media_thumbnail::{DownloadVariant, check_thumbnail, thumbnail_field_error};
use crate::rooms::lock_room;

/// At most this many photos and videos per room; the next add is `room_media_limit_reached`.
pub const MAX_ROOM_MEDIA: i64 = 10;
/// Largest accepted image, in bytes (10 MiB).
pub const MAX_IMAGE_BYTES: i64 = 10_485_760;
/// Largest accepted video, in bytes (25 MiB, the default blob maximum).
pub const MAX_VIDEO_BYTES: i64 = 26_214_400;
/// The page size when `limit` is absent.
pub const DEFAULT_MEDIA_PAGE: u32 = 20;
/// The largest page; a larger `limit` is lowered to this.
pub const MAX_MEDIA_PAGE: u32 = 50;

const UQ_ROOM_MEDIA_BLOB: &str = "uq_meeting_room_media_room_id_blob_id";

/// What a media item is, read from the blob's detected type.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MediaKind {
    Image,
    Video,
}

impl MediaKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Video => "video",
        }
    }

    /// The kind of a media type the room accepts, or `None` for every other type.
    #[must_use]
    pub fn of_media_type(media_type: &str) -> Option<Self> {
        match media_type {
            "image/jpeg" | "image/png" | "image/webp" => Some(Self::Image),
            "video/mp4" | "video/webm" => Some(Self::Video),
            _ => None,
        }
    }

    /// The largest size this kind accepts, in bytes.
    #[must_use]
    pub const fn max_bytes(self) -> i64 {
        match self {
            Self::Image => MAX_IMAGE_BYTES,
            Self::Video => MAX_VIDEO_BYTES,
        }
    }
}

/// One photo or video of a room.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoomMedia {
    pub id: Uuid,
    pub room_id: Uuid,
    pub blob_id: Uuid,
    pub kind: MediaKind,
    pub content_type: String,
    pub size_bytes: i64,
    pub position: i32,
    pub is_cover: bool,
    pub has_thumbnail: bool,
    pub created_at: String,
    pub updated_at: String,
}

/// A page of a room's media, in position order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoomMediaPage {
    pub data: Vec<RoomMedia>,
    pub next_cursor: Option<String>,
}

/// A validated list request: at most `limit` items after the `(position, id)` key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MediaPageRequest {
    pub limit: u32,
    pub after: Option<(i32, Uuid)>,
}

impl MediaPageRequest {
    /// Parses the raw `limit` and `cursor` query values. Both errors are reported together.
    pub fn parse(limit: Option<&str>, cursor: Option<&str>) -> Result<Self, ContactsError> {
        let mut errors = Vec::new();
        let limit = match limit {
            None => DEFAULT_MEDIA_PAGE,
            Some(raw) => match raw.trim().parse::<i64>() {
                Ok(n) if n >= 1 => u32::try_from(n)
                    .unwrap_or(MAX_MEDIA_PAGE)
                    .min(MAX_MEDIA_PAGE),
                Err(e) if *e.kind() == std::num::IntErrorKind::PosOverflow => MAX_MEDIA_PAGE,
                _ => {
                    errors.push(field_error("limit", "Use a whole number of at least 1."));
                    DEFAULT_MEDIA_PAGE
                }
            },
        };
        let after = match cursor {
            None => None,
            Some(raw) => match decode_cursor(raw) {
                Some(key) => Some(key),
                None => {
                    errors.push(field_error(
                        "cursor",
                        "Use the nextCursor of a previous page.",
                    ));
                    None
                }
            },
        };
        if errors.is_empty() {
            Ok(Self { limit, after })
        } else {
            Err(ContactsError::Invalid(errors))
        }
    }
}

/// Room media reads and writes. Writes need the org admin role; reads need any non-guest.
#[derive(Clone)]
pub struct RoomMediaService {
    pool: PgPool,
}

impl RoomMediaService {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Lists one page of a room's media. Archived rooms still list. Guests are rejected.
    pub async fn list(
        &self,
        caller: &Caller,
        room_id: Uuid,
        page: MediaPageRequest,
    ) -> Result<RoomMediaPage, ContactsError> {
        caller.require_not_guest()?;
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM meeting_rooms WHERE org_id = $1 AND id = $2)",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .fetch_one(&self.pool)
        .await?;
        if !exists {
            return Err(ContactsError::NotFound);
        }

        let (after_position, after_id) = match page.after {
            Some((position, id)) => (Some(position), Some(id)),
            None => (None, None),
        };
        let rows: Vec<MediaRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{MEDIA_SELECT} \
             WHERE m.org_id = $1 AND m.room_id = $2 \
               AND ($3::integer IS NULL OR (m.position, m.id) > ($3::integer, $4::uuid)) \
             ORDER BY m.position, m.id \
             LIMIT $5"
        )))
        .bind(caller.org_id)
        .bind(room_id)
        .bind(after_position)
        .bind(after_id)
        .bind(i64::from(page.limit) + 1)
        .fetch_all(&self.pool)
        .await?;

        let mut data: Vec<RoomMedia> = rows.into_iter().map(MediaRow::into_domain).collect();
        let limit = usize::try_from(page.limit).unwrap_or(usize::MAX);
        let next_cursor = if data.len() > limit {
            data.truncate(limit);
            data.last()
                .map(|last| encode_cursor(last.position, last.id))
        } else {
            None
        };
        Ok(RoomMediaPage { data, next_cursor })
    }

    /// Appends a ready blob to a room as its next photo or video, with no thumbnail.
    pub async fn add(
        &self,
        caller: &Caller,
        room_id: Uuid,
        blob_id: Uuid,
    ) -> Result<RoomMedia, ContactsError> {
        self.add_with_thumbnail(caller, room_id, blob_id, None)
            .await
    }

    /// Appends a ready blob to a room as its next photo or video. The blob must be ready, its
    /// detected type must be accepted and equal its declared type, and it must fit the limit for
    /// its kind. A thumbnail is checked the same way (`check_thumbnail`) and needs a photo; it
    /// must differ from the photo. Archived rooms reject new media with `conflict`. The caller
    /// checks that it owns both blobs before calling.
    pub async fn add_with_thumbnail(
        &self,
        caller: &Caller,
        room_id: Uuid,
        blob_id: Uuid,
        thumbnail_blob_id: Option<Uuid>,
    ) -> Result<RoomMedia, ContactsError> {
        self.attach(caller, room_id, blob_id, thumbnail_blob_id, None)
            .await
    }

    /// Attaches an already stored ready blob under a deterministic id and position (for `seed-dev`
    /// only). The checks and the audit row are the same as `add`, and both commit with the row.
    pub async fn seed_with_id(
        &self,
        caller: &Caller,
        id: Uuid,
        room_id: Uuid,
        blob_id: Uuid,
        position: i32,
    ) -> Result<RoomMedia, ContactsError> {
        self.attach(caller, room_id, blob_id, None, Some((id, position)))
            .await
    }

    async fn attach(
        &self,
        caller: &Caller,
        room_id: Uuid,
        blob_id: Uuid,
        thumbnail_blob_id: Option<Uuid>,
        fixed: Option<(Uuid, i32)>,
    ) -> Result<RoomMedia, ContactsError> {
        caller.require_org_admin()?;
        if thumbnail_blob_id == Some(blob_id) {
            return Err(thumbnail_field_error(
                "The thumbnail must be a different upload from the photo.",
            ));
        }
        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;

        let room = lock_room(&mut tx, caller.org_id, room_id)
            .await?
            .ok_or(ContactsError::NotFound)?;
        if room.archived_at.is_some() {
            return Err(ContactsError::Conflict(
                "Archived meeting rooms cannot get new photos or videos.",
            ));
        }

        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM meeting_room_media WHERE org_id = $1 AND room_id = $2",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .fetch_one(&mut *tx)
        .await?;
        if count >= MAX_ROOM_MEDIA {
            return Err(ContactsError::RoomMediaLimitReached);
        }

        // Shared lock: a blob cannot change between this check and the insert.
        let blob: Option<(String, Option<String>, String, i64)> = sqlx::query_as(
            "SELECT status, detected_type, content_type, size \
             FROM blobs WHERE org_id = $1 AND id = $2 FOR SHARE",
        )
        .bind(caller.org_id)
        .bind(blob_id)
        .fetch_optional(&mut *tx)
        .await?;
        let (status, detected, content_type, size_bytes) = blob.ok_or(ContactsError::NotFound)?;
        let kind = match detected.as_deref().and_then(MediaKind::of_media_type) {
            Some(kind)
                if status == "ready" && detected.as_deref() == Some(content_type.as_str()) =>
            {
                kind
            }
            _ => return Err(ContactsError::UnsupportedMediaType),
        };
        if size_bytes > kind.max_bytes() {
            return Err(ContactsError::PayloadTooLarge);
        }
        if let Some(thumbnail) = thumbnail_blob_id {
            if kind == MediaKind::Video {
                return Err(thumbnail_field_error("A video cannot have a thumbnail."));
            }
            check_thumbnail(&mut tx, caller.org_id, thumbnail).await?;
        }

        // Gap-free positions under the room lock: the next position is the current count.
        let (id, position) = match fixed {
            Some(placed) => placed,
            None => (
                Uuid::now_v7(),
                i32::try_from(count).map_err(|_| ContactsError::RoomMediaLimitReached)?,
            ),
        };
        sqlx::query(
            "INSERT INTO meeting_room_media \
               (id, org_id, room_id, blob_id, kind, position, created_by, thumbnail_blob_id) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        )
        .bind(id)
        .bind(caller.org_id)
        .bind(room_id)
        .bind(blob_id)
        .bind(kind.as_str())
        .bind(position)
        .bind(caller.user_id)
        .bind(thumbnail_blob_id)
        .execute(&mut *tx)
        .await
        .map_err(map_media_db_error)?;

        let media = fetch_media(&mut tx, caller.org_id, id).await?;
        caller
            .audit(
                &mut tx,
                "calendar.room_media_added",
                "meeting_room",
                room_id,
                json!({
                    "mediaId": id,
                    "blobId": blob_id,
                    "kind": kind.as_str(),
                    "thumbnailBlobId": thumbnail_blob_id,
                }),
            )
            .await?;
        tx.commit().await?;
        Ok(media)
    }

    /// Puts a room's media in the order `media_ids` lists. The list must name every current item
    /// exactly once, or the call is `invalid_request` on `/mediaIds`. Archived rooms allow it.
    pub async fn reorder(
        &self,
        caller: &Caller,
        room_id: Uuid,
        media_ids: &[Uuid],
    ) -> Result<RoomMediaPage, ContactsError> {
        caller.require_org_admin()?;
        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;
        lock_room(&mut tx, caller.org_id, room_id)
            .await?
            .ok_or(ContactsError::NotFound)?;

        let current: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM meeting_room_media WHERE org_id = $1 AND room_id = $2 \
             ORDER BY position, id",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .fetch_all(&mut *tx)
        .await?;
        let distinct: HashSet<&Uuid> = media_ids.iter().collect();
        let complete = distinct.len() == media_ids.len()
            && media_ids.len() == current.len()
            && media_ids.iter().all(|id| current.contains(id));
        if !complete {
            return Err(ContactsError::Invalid(vec![field_error(
                "/mediaIds",
                "List each photo or video of this room exactly once.",
            )]));
        }

        sqlx::query(
            "UPDATE meeting_room_media AS m \
             SET position = v.pos, updated_at = now() \
             FROM (SELECT t.id, (t.ord - 1)::integer AS pos \
                   FROM unnest($3::uuid[]) WITH ORDINALITY AS t(id, ord)) AS v \
             WHERE m.org_id = $1 AND m.room_id = $2 AND m.id = v.id",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .bind(media_ids)
        .execute(&mut *tx)
        .await?;

        let data = fetch_room_media(&mut tx, caller.org_id, room_id).await?;
        caller
            .audit(
                &mut tx,
                "calendar.room_media_reordered",
                "meeting_room",
                room_id,
                json!({ "mediaIds": media_ids.iter().map(Uuid::to_string).collect::<Vec<_>>() }),
            )
            .await?;
        tx.commit().await?;
        Ok(RoomMediaPage {
            data,
            next_cursor: None,
        })
    }

    /// Removes one photo or video and closes the gap in positions. The blob, its thumbnail and
    /// their objects are deleted 24 hours later, unless something else still uses them.
    /// Archived rooms allow it.
    pub async fn remove(
        &self,
        caller: &Caller,
        room_id: Uuid,
        media_id: Uuid,
    ) -> Result<(), ContactsError> {
        caller.require_org_admin()?;
        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;
        lock_room(&mut tx, caller.org_id, room_id)
            .await?
            .ok_or(ContactsError::NotFound)?;

        let (position, blob_id, thumbnail_blob_id): (i32, Uuid, Option<Uuid>) = sqlx::query_as(
            "SELECT position, blob_id, thumbnail_blob_id FROM meeting_room_media \
             WHERE org_id = $1 AND room_id = $2 AND id = $3 FOR UPDATE",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .bind(media_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(ContactsError::NotFound)?;

        sqlx::query(
            "DELETE FROM meeting_room_media WHERE org_id = $1 AND room_id = $2 AND id = $3",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .bind(media_id)
        .execute(&mut *tx)
        .await?;
        achilles_blobs::schedule_blob_reclaim(&mut tx, caller.org_id, blob_id).await?;
        if let Some(thumbnail) = thumbnail_blob_id {
            achilles_blobs::schedule_blob_reclaim(&mut tx, caller.org_id, thumbnail).await?;
        }
        sqlx::query(
            "UPDATE meeting_room_media SET position = position - 1, updated_at = now() \
             WHERE org_id = $1 AND room_id = $2 AND position > $3",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .bind(position)
        .execute(&mut *tx)
        .await?;

        caller
            .audit(
                &mut tx,
                "calendar.room_media_removed",
                "meeting_room",
                room_id,
                json!({ "mediaId": media_id, "blobId": blob_id }),
            )
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// The blob behind one of a room's media items, for the download route. The thumbnail variant
    /// falls back to the photo when the item has none. The room check is the authorization.
    /// Guests are rejected.
    pub async fn blob_for_download(
        &self,
        caller: &Caller,
        room_id: Uuid,
        media_id: Uuid,
        variant: DownloadVariant,
    ) -> Result<Uuid, ContactsError> {
        caller.require_not_guest()?;
        let (blob_id, thumbnail_blob_id): (Uuid, Option<Uuid>) = sqlx::query_as(
            "SELECT m.blob_id, m.thumbnail_blob_id FROM meeting_room_media m \
             JOIN meeting_rooms r ON r.org_id = m.org_id AND r.id = m.room_id \
             WHERE m.org_id = $1 AND m.room_id = $2 AND m.id = $3",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .bind(media_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(ContactsError::NotFound)?;
        Ok(match (variant, thumbnail_blob_id) {
            (DownloadVariant::Thumbnail, Some(thumbnail)) => thumbnail,
            _ => blob_id,
        })
    }
}

/// The media columns. `is_cover` is derived: the image with the lowest position in its room.
const MEDIA_SELECT: &str = "SELECT m.id, m.room_id, m.blob_id, m.kind, b.content_type, \
       b.size AS size_bytes, m.position, \
       (m.thumbnail_blob_id IS NOT NULL) AS has_thumbnail, \
       (m.kind = 'image' AND m.position = (\
          SELECT min(c.position) FROM meeting_room_media c \
          WHERE c.org_id = m.org_id AND c.room_id = m.room_id AND c.kind = 'image')) AS is_cover, \
       to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
       to_char(m.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
     FROM meeting_room_media m \
     JOIN blobs b ON b.org_id = m.org_id AND b.id = m.blob_id";

async fn fetch_media(
    conn: &mut PgConnection,
    org_id: Uuid,
    id: Uuid,
) -> Result<RoomMedia, ContactsError> {
    let row: MediaRow = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{MEDIA_SELECT} WHERE m.org_id = $1 AND m.id = $2"
    )))
    .bind(org_id)
    .bind(id)
    .fetch_one(conn)
    .await?;
    Ok(row.into_domain())
}

async fn fetch_room_media(
    conn: &mut PgConnection,
    org_id: Uuid,
    room_id: Uuid,
) -> Result<Vec<RoomMedia>, ContactsError> {
    let rows: Vec<MediaRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{MEDIA_SELECT} WHERE m.org_id = $1 AND m.room_id = $2 ORDER BY m.position, m.id"
    )))
    .bind(org_id)
    .bind(room_id)
    .fetch_all(conn)
    .await?;
    Ok(rows.into_iter().map(MediaRow::into_domain).collect())
}

fn map_media_db_error(err: sqlx::Error) -> ContactsError {
    match &err {
        sqlx::Error::Database(db_err) if db_err.constraint() == Some(UQ_ROOM_MEDIA_BLOB) => {
            ContactsError::Conflict("That photo or video is already in this room.")
        }
        _ => ContactsError::Database(err),
    }
}

fn encode_cursor(position: i32, id: Uuid) -> String {
    Base64UrlUnpadded::encode_string(format!("{position}:{id}").as_bytes())
}

fn decode_cursor(raw: &str) -> Option<(i32, Uuid)> {
    let bytes = Base64UrlUnpadded::decode_vec(raw).ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let (position, id) = text.split_once(':')?;
    Some((position.parse().ok()?, Uuid::parse_str(id).ok()?))
}

fn field_error(field: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: "invalid".to_owned(),
        message: message.to_owned(),
    }
}

#[derive(sqlx::FromRow)]
struct MediaRow {
    id: Uuid,
    room_id: Uuid,
    blob_id: Uuid,
    kind: String,
    content_type: String,
    size_bytes: i64,
    position: i32,
    has_thumbnail: bool,
    is_cover: bool,
    created_at: String,
    updated_at: String,
}

impl MediaRow {
    fn into_domain(self) -> RoomMedia {
        RoomMedia {
            id: self.id,
            room_id: self.room_id,
            blob_id: self.blob_id,
            // The CHECK constraint allows only these two kinds.
            kind: if self.kind == "video" {
                MediaKind::Video
            } else {
                MediaKind::Image
            },
            content_type: self.content_type,
            size_bytes: self.size_bytes,
            position: self.position,
            has_thumbnail: self.has_thumbnail,
            is_cover: self.is_cover,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}
