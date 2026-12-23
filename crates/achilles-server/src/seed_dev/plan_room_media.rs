//! Read-only preflight classification for room photos: store the bytes and attach, attach an
//! already stored blob, or skip a photo that is already attached.

use sqlx::PgConnection;
use sqlx::types::Uuid;

use super::super::fixtures::RoomMediaSpec;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::seed_dev) enum RoomMediaAction {
    /// The blob is missing: store its bytes, then attach it.
    StoreAndAttach,
    /// The blob is stored and matches the fixture, but the room has no row for it yet.
    Attach,
    /// The row and its blob already match the fixture.
    Skip,
}

type StoredBlobRow = (Uuid, String, Option<String>, String, i64, Option<Vec<u8>>);
type StoredMediaRow = (Uuid, Uuid, i32, String);

pub(super) async fn classify_room_media(
    conn: &mut PgConnection,
    item: &RoomMediaSpec,
) -> Result<RoomMediaAction, String> {
    let blob = sqlx::query_as::<_, StoredBlobRow>(
        "SELECT org_id, status, detected_type, content_type, size, sha256 \
         FROM blobs WHERE id = $1",
    )
    .bind(item.blob_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;
    let blob_stored = match blob {
        None => false,
        Some((org_id, status, detected, content_type, size, sha256)) => {
            let matches = org_id == item.org_id
                && status == "ready"
                && detected.as_deref() == Some(item.content_type.as_str())
                && content_type == item.content_type
                && size == i64::try_from(item.bytes.len()).unwrap_or(-1)
                && sha256.as_deref() == Some(item.sha256.as_slice());
            if !matches {
                return Err(format!(
                    "conflict: blob {} does not match room photo fixture {}",
                    item.blob_id, item.id
                ));
            }
            true
        }
    };

    let row = sqlx::query_as::<_, StoredMediaRow>(
        "SELECT room_id, blob_id, position, kind FROM meeting_room_media \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(item.org_id)
    .bind(item.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;
    if let Some((room_id, blob_id, position, kind)) = row {
        if room_id != item.room_id
            || blob_id != item.blob_id
            || position != item.position
            || kind != item.kind.as_str()
        {
            return Err(format!(
                "conflict: room photo {} does not match fixture",
                item.id
            ));
        }
        return Ok(RoomMediaAction::Skip);
    }

    // A different row may already hold this slot or this blob in the room.
    let taken: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM meeting_room_media \
         WHERE org_id = $1 AND room_id = $2 AND (position = $3 OR blob_id = $4) LIMIT 1",
    )
    .bind(item.org_id)
    .bind(item.room_id)
    .bind(item.position)
    .bind(item.blob_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;
    if let Some(other) = taken {
        return Err(format!(
            "conflict: room {} position {} is already taken by photo {other}",
            item.room_id, item.position
        ));
    }

    Ok(if blob_stored {
        RoomMediaAction::Attach
    } else {
        RoomMediaAction::StoreAndAttach
    })
}
