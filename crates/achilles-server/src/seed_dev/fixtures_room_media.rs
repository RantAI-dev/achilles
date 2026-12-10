//! Parsing and validation of `room-media.json` for `seed-dev`: the photos of the seeded rooms.
//! Each image is read from `room-media/` next to the JSON file and checked against its declared
//! size, digest and media type before any database write.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use achilles_blobs::sniff;
use achilles_calendar::MediaKind;
use achilles_calendar::room_media::MAX_ROOM_MEDIA;
use serde::Deserialize;
use sha2_011::{Digest, Sha256};
use sqlx::types::Uuid;

use super::{FixtureError, fail, parse_ref_uuid, parse_unique_uuid};

const FILE: &str = "room-media.json";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RawRoomMedia {
    pub items: Vec<RawRoomMediaItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RawRoomMediaItem {
    pub id: String,
    pub blob_id: String,
    pub room_id: String,
    pub position: i32,
    pub file: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub sha256: String,
}

/// One validated photo: its rows and blob, and the bytes that go to the object store.
#[derive(Debug, Clone)]
pub(crate) struct RoomMediaSpec {
    pub id: Uuid,
    pub blob_id: Uuid,
    pub org_id: Uuid,
    pub room_id: Uuid,
    pub position: i32,
    pub kind: MediaKind,
    pub file_name: String,
    pub content_type: String,
    pub sha256: [u8; 32],
    pub bytes: Vec<u8>,
}

/// Validates `raw` against the seeded rooms of `calendar`, reading each file from `dir/room-media/`.
pub(crate) fn validate_room_media(
    dir: &Path,
    raw: &RawRoomMedia,
    calendar: Option<&super::CalendarSpec>,
) -> Result<Vec<RoomMediaSpec>, FixtureError> {
    let (org_id, room_ids) = match calendar {
        Some(spec) => (
            spec.org_id,
            spec.rooms
                .iter()
                .map(|room| room.id)
                .collect::<HashSet<Uuid>>(),
        ),
        None => (Uuid::nil(), HashSet::new()),
    };
    let mut seen_ids = HashSet::new();
    let mut items = Vec::with_capacity(raw.items.len());
    for (idx, item) in raw.items.iter().enumerate() {
        let prefix = format!("/items/{idx}");
        let id = parse_unique_uuid(FILE, &format!("{prefix}/id"), &item.id, &mut seen_ids)?;
        let blob_id = parse_unique_uuid(
            FILE,
            &format!("{prefix}/blobId"),
            &item.blob_id,
            &mut seen_ids,
        )?;
        let room_id = parse_ref_uuid(FILE, &format!("{prefix}/roomId"), &item.room_id)?;
        if !room_ids.contains(&room_id) {
            return fail(
                FILE,
                &format!("{prefix}/roomId"),
                "not a seeded meeting room",
            );
        }
        if item.position < 0 {
            return fail(FILE, &format!("{prefix}/position"), "must be 0 or more");
        }
        let Some(kind) = MediaKind::of_media_type(&item.content_type) else {
            return fail(
                FILE,
                &format!("{prefix}/contentType"),
                "must be image/jpeg, image/png, image/webp, video/mp4 or video/webm",
            );
        };
        let plain_name = !item.file.is_empty()
            && !item.file.contains(['/', '\\'])
            && item.file != "."
            && item.file != "..";
        if !plain_name {
            return fail(
                FILE,
                &format!("{prefix}/file"),
                "must be a file name in room-media/",
            );
        }
        let bytes = fs::read(dir.join("room-media").join(&item.file)).map_err(|err| {
            FixtureError::at(
                FILE,
                &format!("{prefix}/file"),
                &format!("cannot read room-media/{}: {err}", item.file),
            )
        })?;
        if i64::try_from(bytes.len()).ok() != Some(item.size_bytes) {
            return fail(
                FILE,
                &format!("{prefix}/sizeBytes"),
                "does not match the file",
            );
        }
        if item.size_bytes > kind.max_bytes() {
            return fail(
                FILE,
                &format!("{prefix}/sizeBytes"),
                "larger than this kind allows",
            );
        }
        let sha256: [u8; 32] = Sha256::digest(&bytes).into();
        if hex::encode(sha256) != item.sha256.to_ascii_lowercase() {
            return fail(
                FILE,
                &format!("{prefix}/sha256"),
                "does not match the file bytes",
            );
        }
        if sniff::detect(&bytes) != Some(item.content_type.as_str()) {
            return fail(
                FILE,
                &format!("{prefix}/contentType"),
                "the file bytes are not this media type",
            );
        }
        items.push(RoomMediaSpec {
            id,
            blob_id,
            org_id,
            room_id,
            position: item.position,
            kind,
            file_name: item.file.clone(),
            content_type: item.content_type.clone(),
            sha256,
            bytes,
        });
    }
    validate_room_positions(&items)?;
    Ok(items)
}

/// Each room holds at most `MAX_ROOM_MEDIA` photos, numbered 0, 1, 2 ... with no gap.
fn validate_room_positions(items: &[RoomMediaSpec]) -> Result<(), FixtureError> {
    let mut by_room: HashMap<Uuid, Vec<i32>> = HashMap::new();
    for item in items {
        by_room.entry(item.room_id).or_default().push(item.position);
    }
    for (room_id, mut positions) in by_room {
        if i64::try_from(positions.len()).map_or(true, |n| n > MAX_ROOM_MEDIA) {
            return fail(
                FILE,
                "/items",
                &format!("room {room_id} has too many photos"),
            );
        }
        positions.sort_unstable();
        let gap_free = positions
            .iter()
            .enumerate()
            .all(|(expected, &position)| i64::try_from(expected).ok() == Some(i64::from(position)));
        if !gap_free {
            return fail(
                FILE,
                "/items",
                &format!("positions of room {room_id} must be 0, 1, 2 ... with no gap"),
            );
        }
    }
    Ok(())
}
