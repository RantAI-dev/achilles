//! Applies the room photos of `room-media.json`: stores each missing blob through the blob
//! service, then attaches the photo through the calendar service with the fixture's ids and position.

use std::collections::HashMap;

use achilles_blobs::{BlobService, Caller};
use achilles_calendar::{Caller as CalendarCaller, RoomMediaService};
use bytes::Bytes;
use sqlx::PgPool;
use sqlx::types::Uuid;

use super::super::fixtures::{UserSpec, ValidatedFixtures};
use super::super::plan::{RoomMediaAction, SeedPlan};

pub(super) async fn apply_room_media(
    pool: &PgPool,
    blobs: Option<&BlobService>,
    fixtures: &ValidatedFixtures,
    plan: &SeedPlan,
    owners_by_org: &HashMap<Uuid, &UserSpec>,
) -> Result<(), String> {
    for (item, action) in fixtures.room_media.iter().zip(&plan.room_media) {
        if *action == RoomMediaAction::Skip {
            continue;
        }
        let owner = owners_by_org
            .get(&item.org_id)
            .ok_or_else(|| format!("missing owner for calendar org {}", item.org_id))?;

        if *action == RoomMediaAction::StoreAndAttach {
            let blobs = blobs.ok_or_else(|| {
                "room photos need blob storage: ACHILLES_S3_ENDPOINT is not set".to_owned()
            })?;
            let caller = Caller {
                org_id: owner.org_id,
                user_id: owner.id,
                is_guest: false,
                request_id: None,
            };
            blobs
                .create_ready(
                    &caller,
                    item.blob_id,
                    &item.file_name,
                    &item.content_type,
                    Bytes::from(item.bytes.clone()),
                )
                .await
                .map_err(|err| format!("failed to store room photo {}: {err}", item.id))?;
        }

        let caller = CalendarCaller {
            org_id: owner.org_id,
            user_id: owner.id,
            role: owner.role,
            request_id: None,
        };
        RoomMediaService::new(pool.clone())
            .seed_with_id(&caller, item.id, item.room_id, item.blob_id, item.position)
            .await
            .map_err(|err| format!("failed to attach room photo {}: {err}", item.id))?;
    }
    Ok(())
}
