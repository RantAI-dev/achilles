//! Room-hold computation and set-diff reconciliation for recurring events.

use std::collections::{BTreeMap, HashSet};

use achilles_contacts::ContactsError;
use jiff::Timestamp;
use sqlx::PgConnection;
use uuid::Uuid;

use super::super::error::CalendarError;
use super::super::rrule::{Occurrence, Rule, SeriesStart, expand};
use super::super::store::{
    is_booking_conflict, lock_active_room_for_booking, lock_room_for_booking,
};
use super::super::time::{format_timestamp_ms, parse_rfc3339_instant};

/// A room hold identified by `(event_id, instance_key, room_id, start_at, end_at)`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct RoomHold {
    pub event_id: Uuid,
    pub instance_key: Option<Timestamp>,
    pub room_id: Uuid,
    pub start_at: Timestamp,
    pub end_at: Timestamp,
}

#[derive(sqlx::FromRow)]
struct HoldDbRow {
    event_id: Uuid,
    instance_key: Option<String>,
    room_id: Uuid,
    start_at: String,
    end_at: String,
}

pub(crate) async fn fetch_series_holds(
    conn: &mut PgConnection,
    org_id: Uuid,
    event_ids: &[Uuid],
) -> Result<Vec<RoomHold>, CalendarError> {
    if event_ids.is_empty() {
        return Ok(Vec::new());
    }
    let rows: Vec<HoldDbRow> = sqlx::query_as(
        "SELECT event_id, \
                to_char(recurrence_instance_start AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS instance_key, \
                room_id, \
                to_char(lower(slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS start_at, \
                to_char(upper(slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS end_at \
         FROM room_bookings \
         WHERE org_id = $1 AND event_id = ANY($2)",
    )
    .bind(org_id)
    .bind(event_ids)
    .fetch_all(&mut *conn)
    .await?;

    let mut holds = Vec::with_capacity(rows.len());
    for row in rows {
        let instance_key = row
            .instance_key
            .as_deref()
            .map(parse_rfc3339_instant)
            .transpose()
            .map_err(|_| ContactsError::Conflict("Stored room hold key is invalid."))?;
        let start_at = parse_rfc3339_instant(&row.start_at)
            .map_err(|_| ContactsError::Conflict("Stored room hold start is invalid."))?;
        let end_at = parse_rfc3339_instant(&row.end_at)
            .map_err(|_| ContactsError::Conflict("Stored room hold end is invalid."))?;
        holds.push(RoomHold {
            event_id: row.event_id,
            instance_key,
            room_id: row.room_id,
            start_at,
            end_at,
        });
    }
    Ok(holds)
}

#[must_use]
pub(crate) fn wanted_holds_for_series(
    event_id: Uuid,
    rule: &Rule,
    start: &SeriesStart,
    room_id: Option<Uuid>,
) -> Vec<RoomHold> {
    let Some(room_id) = room_id else {
        return Vec::new();
    };
    if !rule.is_bounded() {
        return Vec::new();
    }
    expand(rule, start, None)
        .into_iter()
        .filter_map(|occ| match occ {
            Occurrence::Timed { start, end, .. } => Some(RoomHold {
                event_id,
                instance_key: Some(start),
                room_id,
                start_at: start,
                end_at: end,
            }),
            Occurrence::AllDay { .. } => None,
        })
        .collect()
}

pub(crate) struct HoldDiff {
    pub to_delete: Vec<RoomHold>,
    pub to_insert: Vec<RoomHold>,
    /// Rooms to lock in ascending order; `true` means active-room check (`lock_active_room_for_booking`).
    pub rooms_to_lock: Vec<(Uuid, bool)>,
}

impl HoldDiff {
    /// True when the wanted holds book a `(room, start, end)` slot the current holds did not,
    /// under any event row or instance key: `rooms_to_lock` holds `true` for a room exactly
    /// then. A guest edit may never book such a slot; re-holding the same slot under a new
    /// row (a split or an exception) is not a new booking. An unbounded series holds nothing
    /// materialized, so its wanted holds are empty and never book a new slot here; a room
    /// series must be bounded (`validate_room_rules`).
    #[must_use]
    pub(crate) fn books_new_slot(&self) -> bool {
        self.rooms_to_lock
            .iter()
            .any(|(_, needs_active)| *needs_active)
    }
}

/// Computes `current - wanted`, `wanted - current`, and the rooms to lock in ascending `Uuid`
/// order. A room that only loses holds, or keeps the same `(room_id, start_at, end_at)` slot
/// under a new `event_id`, gets `needs_active = false`; a room receiving a new or moved slot gets
/// `needs_active = true`.
#[must_use]
pub(crate) fn compute_hold_diff(current: &[RoomHold], wanted: &[RoomHold]) -> HoldDiff {
    let current_set: HashSet<&RoomHold> = current.iter().collect();
    let wanted_set: HashSet<&RoomHold> = wanted.iter().collect();

    let to_delete: Vec<RoomHold> = current
        .iter()
        .filter(|h| !wanted_set.contains(h))
        .cloned()
        .collect();
    let to_insert: Vec<RoomHold> = wanted
        .iter()
        .filter(|h| !current_set.contains(h))
        .cloned()
        .collect();

    let existing_slots: HashSet<(Uuid, Timestamp, Timestamp)> = current
        .iter()
        .map(|h| (h.room_id, h.start_at, h.end_at))
        .collect();

    let mut lock_map: BTreeMap<Uuid, bool> = BTreeMap::new();
    for h in &to_delete {
        lock_map.entry(h.room_id).or_insert(false);
    }
    for h in &to_insert {
        let is_new_or_moved = !existing_slots.contains(&(h.room_id, h.start_at, h.end_at));
        let entry = lock_map.entry(h.room_id).or_insert(false);
        if is_new_or_moved {
            *entry = true;
        }
    }

    HoldDiff {
        to_delete,
        to_insert,
        rooms_to_lock: lock_map.into_iter().collect(),
    }
}

pub(crate) async fn lock_rooms_for_diff(
    tx: &mut PgConnection,
    org_id: Uuid,
    rooms_to_lock: &[(Uuid, bool)],
) -> Result<(), ContactsError> {
    for &(room_id, needs_active) in rooms_to_lock {
        if needs_active {
            lock_active_room_for_booking(tx, org_id, room_id).await?;
        } else {
            lock_room_for_booking(tx, org_id, room_id).await?;
        }
    }
    Ok(())
}

pub(crate) async fn delete_holds(
    tx: &mut PgConnection,
    org_id: Uuid,
    to_delete: &[RoomHold],
) -> Result<(), sqlx::Error> {
    for h in to_delete {
        let key_str = h.instance_key.map(format_timestamp_ms);
        sqlx::query(
            "DELETE FROM room_bookings \
             WHERE org_id = $1 AND event_id = $2 \
               AND recurrence_instance_start IS NOT DISTINCT FROM $3::timestamptz",
        )
        .bind(org_id)
        .bind(h.event_id)
        .bind(key_str)
        .execute(&mut *tx)
        .await?;
    }
    Ok(())
}

/// Inserts `to_insert` holds; returns `Ok(Some(room_id))` if a booking exclusion conflict occurs.
pub(crate) async fn insert_holds(
    tx: &mut PgConnection,
    org_id: Uuid,
    to_insert: &[RoomHold],
) -> Result<Option<Uuid>, sqlx::Error> {
    for h in to_insert {
        let key_str = h.instance_key.map(format_timestamp_ms);
        let start_str = format_timestamp_ms(h.start_at);
        let end_str = format_timestamp_ms(h.end_at);
        if let Err(err) = sqlx::query(
            "INSERT INTO room_bookings (id, org_id, room_id, event_id, recurrence_instance_start, slot) \
             VALUES ($1, $2, $3, $4, $5::timestamptz, tstzrange($6::timestamptz, $7::timestamptz, '[)'))",
        )
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(h.room_id)
        .bind(h.event_id)
        .bind(key_str)
        .bind(start_str)
        .bind(end_str)
        .execute(&mut *tx)
        .await
        {
            if is_booking_conflict(&err) {
                return Ok(Some(h.room_id));
            }
            return Err(err);
        }
    }
    Ok(None)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    fn ts(s: &str) -> Timestamp {
        s.parse().unwrap()
    }

    #[test]
    fn hold_diff_leaves_unchanged_and_skips_active_lock_when_moving_slot_to_exception() {
        let master = Uuid::from_u128(1);
        let exc = Uuid::from_u128(2);
        let room_a = Uuid::from_u128(10);
        let room_b = Uuid::from_u128(20);
        let k0 = ts("2027-01-04T03:00:00Z");
        let k1 = ts("2027-01-11T03:00:00Z");
        let k2 = ts("2027-01-18T03:00:00Z");

        let current = vec![
            RoomHold {
                event_id: master,
                instance_key: Some(k0),
                room_id: room_a,
                start_at: k0,
                end_at: ts("2027-01-04T04:00:00Z"),
            },
            RoomHold {
                event_id: master,
                instance_key: Some(k1),
                room_id: room_a,
                start_at: k1,
                end_at: ts("2027-01-11T04:00:00Z"),
            },
        ];

        // k0 unchanged under master; k1 moved to exc with same slot; k2 added in room_b.
        let wanted = vec![
            current.first().unwrap().clone(),
            RoomHold {
                event_id: exc,
                instance_key: Some(k1),
                room_id: room_a,
                start_at: k1,
                end_at: ts("2027-01-11T04:00:00Z"),
            },
            RoomHold {
                event_id: master,
                instance_key: Some(k2),
                room_id: room_b,
                start_at: k2,
                end_at: ts("2027-01-18T04:00:00Z"),
            },
        ];

        let diff = compute_hold_diff(&current, &wanted);
        assert_eq!(diff.to_delete, vec![current.get(1).unwrap().clone()]);
        assert_eq!(diff.to_insert.len(), 2);
        // room_a kept the same slot under exc (needs_active=false); room_b got a new slot (true).
        assert_eq!(diff.rooms_to_lock, vec![(room_a, false), (room_b, true)]);
    }

    #[test]
    fn hold_diff_books_new_slot_ignores_the_holding_row_and_instance_key() {
        let master = Uuid::from_u128(1);
        let exc = Uuid::from_u128(2);
        let room_a = Uuid::from_u128(10);
        let room_b = Uuid::from_u128(20);
        let k0 = ts("2027-01-04T03:00:00Z");
        let hold = |event_id, room_id, start_at, end_at| RoomHold {
            event_id,
            instance_key: Some(k0),
            room_id,
            start_at,
            end_at,
        };
        let current = vec![hold(master, room_a, k0, ts("2027-01-04T04:00:00Z"))];

        // Same slot under the exception row: nothing new booked.
        let same_slot = vec![hold(exc, room_a, k0, ts("2027-01-04T04:00:00Z"))];
        assert!(!compute_hold_diff(&current, &same_slot).books_new_slot());
        // Shortening and an unbounded wanted set book nothing new.
        assert!(!compute_hold_diff(&current, &[]).books_new_slot());
        // A moved time, another room, or a longer end is a new slot.
        let moved = vec![hold(
            exc,
            room_a,
            ts("2027-01-04T05:00:00Z"),
            ts("2027-01-04T06:00:00Z"),
        )];
        assert!(compute_hold_diff(&current, &moved).books_new_slot());
        let other_room = vec![hold(exc, room_b, k0, ts("2027-01-04T04:00:00Z"))];
        assert!(compute_hold_diff(&current, &other_room).books_new_slot());
        let longer = vec![hold(exc, room_a, k0, ts("2027-01-04T05:00:00Z"))];
        assert!(compute_hold_diff(&current, &longer).books_new_slot());
    }
}
