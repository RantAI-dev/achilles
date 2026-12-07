//! Meeting rooms: CRUD, archive/unarchive, and guest-blocked audit recording.

use std::collections::HashSet;

use achilles_audit::{AuditEvent, Outcome};
use achilles_contacts::{Caller, ContactsError, Page, PageRequest};
use achilles_core::error::FieldError;
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

pub const MAX_ROOM_NAME_LEN: usize = 120;
pub const MAX_ROOM_FLOOR_LEN: usize = 80;
pub const MAX_ROOM_CAPACITY: i64 = 1000;
pub const MAX_EQUIPMENT_ITEMS: usize = 20;
pub const MAX_EQUIPMENT_ITEM_LEN: usize = 60;
pub const MAX_ROOM_NOTES_LEN: usize = 500;
pub const DEFAULT_ROOM_COLOR: &str = "blue";
const UQ_ROOM_ACTIVE_NAME: &str = "uq_meeting_rooms_org_id_lower_name";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MeetingRoom {
    pub id: Uuid,
    pub name: String,
    pub floor: String,
    pub capacity: i32,
    pub equipment: Vec<String>,
    pub color: String,
    pub is_approval_required: bool,
    pub notes: String,
    pub archived_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug)]
pub struct CreateRoom {
    pub name: String,
    pub floor: Option<String>,
    pub capacity: i64,
    pub equipment: Option<Vec<String>>,
    pub color: Option<String>,
    pub is_approval_required: Option<bool>,
    pub notes: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct UpdateRoom {
    pub name: Option<Option<String>>,
    pub floor: Option<Option<String>>,
    pub capacity: Option<Option<i64>>,
    pub equipment: Option<Option<Vec<String>>>,
    pub color: Option<Option<String>>,
    pub is_approval_required: Option<Option<bool>>,
    pub notes: Option<Option<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedRoom {
    pub name: String,
    pub floor: String,
    pub capacity: i32,
    pub equipment: Vec<String>,
    pub color: String,
    pub is_approval_required: bool,
    pub notes: String,
}

#[derive(Clone)]
pub struct RoomService {
    pool: PgPool,
}

impl RoomService {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Records a `calendar.room_booking_blocked` audit row in its own transaction when a guest
    /// attempts any `/v1/calendar/rooms*` route. A nil UUID is recorded as `None` because
    /// `audit_logs` rejects nil object ids.
    pub async fn record_guest_blocked(
        &self,
        caller: &Caller,
        object_id: Option<Uuid>,
        operation: &str,
    ) -> Result<(), ContactsError> {
        let object_id = object_id.filter(|id| !id.is_nil());
        let event = AuditEvent {
            org_id: Some(caller.org_id),
            actor: caller.actor()?,
            request_id: caller.request_id.clone(),
            action: "calendar.room_booking_blocked".to_owned(),
            object_type: Some("meeting_room".to_owned()),
            object_id,
            outcome: Outcome::Blocked,
            metadata: json!({ "operation": operation }),
        };
        let mut tx = self.pool.begin().await?;
        achilles_audit::record(&mut tx, &event).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Lists meeting rooms in id order. Guests are rejected.
    pub async fn list(
        &self,
        caller: &Caller,
        include_archived: bool,
        page: PageRequest,
    ) -> Result<Page<MeetingRoom>, ContactsError> {
        caller.require_not_guest()?;
        let rows: Vec<RoomRow> = sqlx::query_as(
            "SELECT id, name, floor, capacity, equipment, color, approval_required, notes, \
                    to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
             FROM meeting_rooms \
             WHERE org_id = $1 \
               AND ($2::bool OR archived_at IS NULL) \
               AND ($3::uuid IS NULL OR id > $3::uuid) \
             ORDER BY id ASC \
             LIMIT $4",
        )
        .bind(caller.org_id)
        .bind(include_archived)
        .bind(page.after)
        .bind(page.fetch_limit())
        .fetch_all(&self.pool)
        .await?;

        let rooms: Vec<MeetingRoom> = rows.into_iter().map(RoomRow::into_domain).collect();
        Ok(Page::from_rows(page, rooms, |r| r.id))
    }

    /// Reads one meeting room (archived or active) in the caller's org. Guests are rejected.
    pub async fn get(&self, caller: &Caller, room_id: Uuid) -> Result<MeetingRoom, ContactsError> {
        caller.require_not_guest()?;
        let row: Option<RoomRow> = sqlx::query_as(
            "SELECT id, name, floor, capacity, equipment, color, approval_required, notes, \
                    to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
             FROM meeting_rooms \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .fetch_optional(&self.pool)
        .await?;

        row.map(RoomRow::into_domain).ok_or(ContactsError::NotFound)
    }

    /// Creates a meeting room. Owners and admins only.
    pub async fn create(
        &self,
        caller: &Caller,
        input: CreateRoom,
    ) -> Result<MeetingRoom, ContactsError> {
        self.create_with_id(caller, Uuid::now_v7(), input).await
    }

    /// Creates a meeting room with a deterministic id (for `seed-dev` only).
    pub async fn create_with_id(
        &self,
        caller: &Caller,
        id: Uuid,
        input: CreateRoom,
    ) -> Result<MeetingRoom, ContactsError> {
        caller.require_org_admin()?;
        let valid = validate_create_room(&input)?;

        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;

        let row: RoomRow = sqlx::query_as(
            "INSERT INTO meeting_rooms \
                (id, org_id, name, floor, capacity, equipment, color, approval_required, notes) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
             RETURNING id, name, floor, capacity, equipment, color, approval_required, notes, \
                       to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at",
        )
        .bind(id)
        .bind(caller.org_id)
        .bind(&valid.name)
        .bind(&valid.floor)
        .bind(valid.capacity)
        .bind(&valid.equipment)
        .bind(&valid.color)
        .bind(valid.is_approval_required)
        .bind(&valid.notes)
        .fetch_one(&mut *tx)
        .await
        .map_err(map_room_db_error)?;

        caller
            .audit(
                &mut tx,
                "calendar.room_created",
                "meeting_room",
                id,
                json!({}),
            )
            .await?;

        tx.commit().await?;
        Ok(row.into_domain())
    }

    /// Partially updates an active meeting room. Owners and admins only.
    pub async fn update(
        &self,
        caller: &Caller,
        room_id: Uuid,
        input: UpdateRoom,
    ) -> Result<MeetingRoom, ContactsError> {
        caller.require_org_admin()?;
        let patch = validate_update_room(&input)?;

        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;

        let existing = lock_room(&mut tx, caller.org_id, room_id)
            .await?
            .ok_or(ContactsError::NotFound)?;

        if existing.archived_at.is_some() {
            return Err(ContactsError::Conflict(
                "Archived meeting rooms cannot be edited.",
            ));
        }

        let mut changed_fields: Vec<&'static str> = Vec::new();
        let next_name = match patch.name {
            Some(v) => {
                changed_fields.push("name");
                v
            }
            None => existing.name,
        };
        let next_floor = match patch.floor {
            Some(v) => {
                changed_fields.push("floor");
                v
            }
            None => existing.floor,
        };
        let next_capacity = match patch.capacity {
            Some(v) => {
                changed_fields.push("capacity");
                v
            }
            None => existing.capacity,
        };
        let next_equipment = match patch.equipment {
            Some(v) => {
                changed_fields.push("equipment");
                v
            }
            None => existing.equipment,
        };
        let next_color = match patch.color {
            Some(v) => {
                changed_fields.push("color");
                v
            }
            None => existing.color,
        };
        let next_approval = match patch.is_approval_required {
            Some(v) => {
                changed_fields.push("isApprovalRequired");
                v
            }
            None => existing.approval_required,
        };
        let next_notes = match patch.notes {
            Some(v) => {
                changed_fields.push("notes");
                v
            }
            None => existing.notes,
        };

        let updated: RoomRow = sqlx::query_as(
            "UPDATE meeting_rooms \
             SET name = $3, floor = $4, capacity = $5, equipment = $6, color = $7, \
                 approval_required = $8, notes = $9, updated_at = now() \
             WHERE org_id = $1 AND id = $2 \
             RETURNING id, name, floor, capacity, equipment, color, approval_required, notes, \
                       to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .bind(&next_name)
        .bind(&next_floor)
        .bind(next_capacity)
        .bind(&next_equipment)
        .bind(&next_color)
        .bind(next_approval)
        .bind(&next_notes)
        .fetch_one(&mut *tx)
        .await
        .map_err(map_room_db_error)?;

        caller
            .audit(
                &mut tx,
                "calendar.room_updated",
                "meeting_room",
                room_id,
                json!({ "fields": changed_fields }),
            )
            .await?;

        tx.commit().await?;
        Ok(updated.into_domain())
    }

    /// Archives a meeting room. Idempotent: archiving an already-archived room returns `200` with
    /// no audit row.
    pub async fn archive(
        &self,
        caller: &Caller,
        room_id: Uuid,
    ) -> Result<MeetingRoom, ContactsError> {
        caller.require_org_admin()?;

        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;

        let existing = lock_room(&mut tx, caller.org_id, room_id)
            .await?
            .ok_or(ContactsError::NotFound)?;

        if existing.archived_at.is_some() {
            tx.commit().await?;
            return Ok(existing.into_domain());
        }

        let updated: RoomRow = sqlx::query_as(
            "UPDATE meeting_rooms \
             SET archived_at = now(), updated_at = now() \
             WHERE org_id = $1 AND id = $2 \
             RETURNING id, name, floor, capacity, equipment, color, approval_required, notes, \
                       to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .fetch_one(&mut *tx)
        .await?;

        caller
            .audit(
                &mut tx,
                "calendar.room_archived",
                "meeting_room",
                room_id,
                json!({}),
            )
            .await?;

        tx.commit().await?;
        Ok(updated.into_domain())
    }

    /// Unarchives a meeting room. Idempotent when already active; returns `409` if another active
    /// room in the org already uses the same name ignoring case.
    pub async fn unarchive(
        &self,
        caller: &Caller,
        room_id: Uuid,
    ) -> Result<MeetingRoom, ContactsError> {
        caller.require_org_admin()?;

        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;

        let existing = lock_room(&mut tx, caller.org_id, room_id)
            .await?
            .ok_or(ContactsError::NotFound)?;

        if existing.archived_at.is_none() {
            tx.commit().await?;
            return Ok(existing.into_domain());
        }

        let updated: RoomRow = sqlx::query_as(
            "UPDATE meeting_rooms \
             SET archived_at = NULL, updated_at = now() \
             WHERE org_id = $1 AND id = $2 \
             RETURNING id, name, floor, capacity, equipment, color, approval_required, notes, \
                       to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(map_room_db_error)?;

        caller
            .audit(
                &mut tx,
                "calendar.room_unarchived",
                "meeting_room",
                room_id,
                json!({}),
            )
            .await?;

        tx.commit().await?;
        Ok(updated.into_domain())
    }
}

/// Validates a room creation payload, reporting all field errors together.
pub fn validate_create_room(input: &CreateRoom) -> Result<ValidatedRoom, ContactsError> {
    let mut errors = Vec::new();
    let name = validate_room_name(&input.name, &mut errors);
    let floor = match &input.floor {
        Some(f) => validate_room_floor(f, &mut errors),
        None => Some(String::new()),
    };
    let capacity = validate_room_capacity(input.capacity, &mut errors);
    let equipment = match &input.equipment {
        Some(items) => validate_room_equipment(items, &mut errors),
        None => Some(Vec::new()),
    };
    let color = match &input.color {
        Some(c) => validate_room_color(c, &mut errors),
        None => Some(DEFAULT_ROOM_COLOR.to_owned()),
    };
    let notes = match &input.notes {
        Some(n) => validate_room_notes(n, &mut errors),
        None => Some(String::new()),
    };

    if let (Some(name), Some(floor), Some(capacity), Some(equipment), Some(color), Some(notes)) =
        (name, floor, capacity, equipment, color, notes)
        && errors.is_empty()
    {
        Ok(ValidatedRoom {
            name,
            floor,
            capacity,
            equipment,
            color,
            is_approval_required: input.is_approval_required.unwrap_or(false),
            notes,
        })
    } else {
        Err(ContactsError::Invalid(errors))
    }
}

#[derive(Clone, Debug, Default)]
struct ValidatedRoomPatch {
    name: Option<String>,
    floor: Option<String>,
    capacity: Option<i32>,
    equipment: Option<Vec<String>>,
    color: Option<String>,
    is_approval_required: Option<bool>,
    notes: Option<String>,
}

fn validate_update_room(input: &UpdateRoom) -> Result<ValidatedRoomPatch, ContactsError> {
    let mut errors = Vec::new();

    let name = match &input.name {
        None => None,
        Some(None) => {
            errors.push(field_error(
                "/name",
                "invalid",
                "Enter a room name between 1 and 120 characters.",
            ));
            None
        }
        Some(Some(raw)) => validate_room_name(raw, &mut errors),
    };

    let floor = match &input.floor {
        None => None,
        Some(None) => {
            errors.push(field_error("/floor", "invalid", "Floor cannot be null."));
            None
        }
        Some(Some(raw)) => validate_room_floor(raw, &mut errors),
    };

    let capacity = match input.capacity {
        None => None,
        Some(None) => {
            errors.push(field_error(
                "/capacity",
                "out_of_range",
                "Capacity must be between 1 and 1000.",
            ));
            None
        }
        Some(Some(raw)) => validate_room_capacity(raw, &mut errors),
    };

    let equipment = match &input.equipment {
        None => None,
        Some(None) => {
            errors.push(field_error(
                "/equipment",
                "invalid",
                "Equipment cannot be null.",
            ));
            None
        }
        Some(Some(items)) => validate_room_equipment(items, &mut errors),
    };

    let color = match &input.color {
        None => None,
        Some(None) => {
            errors.push(field_error(
                "/color",
                "invalid",
                "Use \"blue\", \"emerald\", \"amber\", or \"sky\".",
            ));
            None
        }
        Some(Some(raw)) => validate_room_color(raw, &mut errors),
    };

    let is_approval_required = match input.is_approval_required {
        None => None,
        Some(None) => {
            errors.push(field_error(
                "/isApprovalRequired",
                "invalid",
                "isApprovalRequired cannot be null.",
            ));
            None
        }
        Some(Some(v)) => Some(v),
    };

    let notes = match &input.notes {
        None => None,
        Some(None) => {
            errors.push(field_error("/notes", "invalid", "Notes cannot be null."));
            None
        }
        Some(Some(raw)) => validate_room_notes(raw, &mut errors),
    };

    if errors.is_empty() {
        Ok(ValidatedRoomPatch {
            name,
            floor,
            capacity,
            equipment,
            color,
            is_approval_required,
            notes,
        })
    } else {
        Err(ContactsError::Invalid(errors))
    }
}

fn validate_room_name(raw: &str, errors: &mut Vec<FieldError>) -> Option<String> {
    let trimmed = raw.trim();
    let len = trimmed.chars().count();
    if len == 0 || len > MAX_ROOM_NAME_LEN || trimmed.chars().any(char::is_control) {
        errors.push(field_error(
            "/name",
            "invalid",
            "Enter a room name between 1 and 120 characters without control characters.",
        ));
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn validate_room_floor(raw: &str, errors: &mut Vec<FieldError>) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.chars().count() > MAX_ROOM_FLOOR_LEN || trimmed.chars().any(char::is_control) {
        errors.push(field_error(
            "/floor",
            "invalid",
            "Floor must be at most 80 characters without control characters.",
        ));
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn validate_room_capacity(raw: i64, errors: &mut Vec<FieldError>) -> Option<i32> {
    if (1..=MAX_ROOM_CAPACITY).contains(&raw) {
        i32::try_from(raw).ok()
    } else {
        errors.push(field_error(
            "/capacity",
            "out_of_range",
            "Capacity must be between 1 and 1000.",
        ));
        None
    }
}

fn validate_room_equipment(items: &[String], errors: &mut Vec<FieldError>) -> Option<Vec<String>> {
    if items.len() > MAX_EQUIPMENT_ITEMS {
        errors.push(field_error(
            "/equipment",
            "invalid",
            "List at most 20 equipment items.",
        ));
        return None;
    }

    let mut seen = HashSet::with_capacity(items.len());
    let mut normalized = Vec::with_capacity(items.len());
    for item in items {
        let trimmed = item.trim();
        let len = trimmed.chars().count();
        if len == 0 || len > MAX_EQUIPMENT_ITEM_LEN || trimmed.chars().any(char::is_control) {
            errors.push(field_error(
                "/equipment",
                "invalid",
                "Each equipment item must be 1 to 60 characters without control characters.",
            ));
            return None;
        }
        if !seen.insert(trimmed.to_lowercase()) {
            errors.push(field_error(
                "/equipment",
                "invalid",
                "Equipment items must be unique.",
            ));
            return None;
        }
        normalized.push(trimmed.to_owned());
    }
    Some(normalized)
}

fn validate_room_color(raw: &str, errors: &mut Vec<FieldError>) -> Option<String> {
    if matches!(raw, "blue" | "emerald" | "amber" | "sky") {
        Some(raw.to_owned())
    } else {
        errors.push(field_error(
            "/color",
            "invalid",
            "Use \"blue\", \"emerald\", \"amber\", or \"sky\".",
        ));
        None
    }
}

fn validate_room_notes(raw: &str, errors: &mut Vec<FieldError>) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.chars().count() > MAX_ROOM_NOTES_LEN
        || trimmed
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        errors.push(field_error(
            "/notes",
            "invalid",
            "Notes must be at most 500 characters without control characters.",
        ));
        None
    } else {
        Some(trimmed.to_owned())
    }
}

async fn lock_room(
    tx: &mut PgConnection,
    org_id: Uuid,
    room_id: Uuid,
) -> Result<Option<RoomRow>, sqlx::Error> {
    sqlx::query_as(
        "SELECT id, name, floor, capacity, equipment, color, approval_required, notes, \
                to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
         FROM meeting_rooms \
         WHERE org_id = $1 AND id = $2 \
         FOR UPDATE",
    )
    .bind(org_id)
    .bind(room_id)
    .fetch_optional(tx)
    .await
}

fn map_room_db_error(err: sqlx::Error) -> ContactsError {
    match &err {
        sqlx::Error::Database(db_err) if db_err.constraint() == Some(UQ_ROOM_ACTIVE_NAME) => {
            ContactsError::Conflict("An active meeting room with that name already exists.")
        }
        _ => ContactsError::Database(err),
    }
}

#[derive(sqlx::FromRow)]
struct RoomRow {
    id: Uuid,
    name: String,
    floor: String,
    capacity: i32,
    equipment: Vec<String>,
    color: String,
    approval_required: bool,
    notes: String,
    archived_at: Option<String>,
    created_at: String,
    updated_at: String,
}

impl RoomRow {
    fn into_domain(self) -> MeetingRoom {
        MeetingRoom {
            id: self.id,
            name: self.name,
            floor: self.floor,
            capacity: self.capacity,
            equipment: self.equipment,
            color: self.color,
            is_approval_required: self.approval_required,
            notes: self.notes,
            archived_at: self.archived_at,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

fn field_error(field: &str, code: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: code.to_owned(),
        message: message.to_owned(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use super::*;

    fn fields(err: ContactsError) -> Vec<String> {
        match err {
            ContactsError::Invalid(errors) => {
                let mut f: Vec<String> = errors.into_iter().map(|e| e.field).collect();
                f.sort();
                f
            }
            other => panic!("expected Invalid, got {other:?}"),
        }
    }

    #[test]
    fn validates_all_room_fields_together_and_applies_defaults() {
        let valid = validate_create_room(&CreateRoom {
            name: "  Room A  ".to_owned(),
            floor: None,
            capacity: 12,
            equipment: Some(vec![" 4K Display ".to_owned(), "Whiteboard".to_owned()]),
            color: None,
            is_approval_required: None,
            notes: Some("Line 1\n\tLine 2".to_owned()),
        })
        .unwrap();
        assert_eq!(valid.name, "Room A");
        assert_eq!(valid.floor, "");
        assert_eq!(valid.color, "blue");
        assert!(!valid.is_approval_required);
        assert_eq!(valid.equipment, ["4K Display", "Whiteboard"]);

        let err = validate_create_room(&CreateRoom {
            name: "".to_owned(),
            floor: Some("f".repeat(81)),
            capacity: 0,
            equipment: Some(vec!["Display".to_owned(), "display".to_owned()]),
            color: Some("red".to_owned()),
            is_approval_required: None,
            notes: Some("n".repeat(501)),
        })
        .unwrap_err();
        assert_eq!(
            fields(err),
            [
                "/capacity",
                "/color",
                "/equipment",
                "/floor",
                "/name",
                "/notes"
            ]
        );

        let too_many = validate_create_room(&CreateRoom {
            name: "Room".to_owned(),
            floor: None,
            capacity: 4,
            equipment: Some((0..21).map(|i| format!("Item {i}")).collect()),
            color: None,
            is_approval_required: None,
            notes: None,
        })
        .unwrap_err();
        assert_eq!(fields(too_many), ["/equipment"]);

        let null_err = validate_update_room(&UpdateRoom {
            name: Some(None),
            floor: Some(None),
            capacity: Some(None),
            equipment: Some(None),
            color: Some(None),
            is_approval_required: Some(None),
            notes: Some(None),
        })
        .unwrap_err();
        assert_eq!(
            fields(null_err),
            [
                "/capacity",
                "/color",
                "/equipment",
                "/floor",
                "/isApprovalRequired",
                "/name",
                "/notes"
            ]
        );
    }
}
