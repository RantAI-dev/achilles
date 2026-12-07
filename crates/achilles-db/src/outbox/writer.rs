//! The generic outbox writer. Chat keeps its own INSERT because it fills `thread_seq` and
//! `quoted_thread_seq` from `messages` in the same statement (W2-13, W2-17).

use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::OutboxError;

/// How the dispatcher delivers a row (`outbox_events.delivery_mode`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeliveryMode {
    /// To the recipients the handler registered for the row's aggregate type returns.
    Aggregate,
    /// The stored payload to the row's target only, with no handler.
    Targeted,
    /// To no socket; only outbox consumers (notifications, search) read the row.
    ConsumerOnly,
}

impl DeliveryMode {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Aggregate => "aggregate",
            Self::Targeted => "targeted",
            Self::ConsumerOnly => "consumer_only",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "aggregate" => Some(Self::Aggregate),
            "targeted" => Some(Self::Targeted),
            "consumer_only" => Some(Self::ConsumerOnly),
            _ => None,
        }
    }
}

/// One row to write in the caller's transaction.
#[derive(Clone, Debug, PartialEq)]
pub struct NewOutboxEvent {
    pub id: Uuid,
    pub org_id: Option<Uuid>,
    pub event_type: String,
    pub aggregate_type: String,
    pub aggregate_id: Uuid,
    pub delivery_mode: DeliveryMode,
    /// `(org_id, user_id)`; required for [`DeliveryMode::Targeted`].
    pub target: Option<(Uuid, Uuid)>,
    pub payload: Value,
}

/// Inserts `event` as a pending row on `conn`. The caller wakes the dispatcher after its commit.
pub async fn insert_outbox_event(
    conn: &mut PgConnection,
    event: &NewOutboxEvent,
) -> Result<(), OutboxError> {
    if event.delivery_mode == DeliveryMode::Targeted && event.target.is_none() {
        return Err(OutboxError::InvalidEvent("a targeted event needs a target"));
    }
    let (target_org_id, target_user_id) = event.target.unzip();
    sqlx::query(
        "INSERT INTO outbox_events \
         (id, org_id, event_type, aggregate_type, aggregate_id, target_org_id, target_user_id, \
          payload, delivery_mode, status, attempts, available_at, created_at, updated_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', 0, now(), now(), now())",
    )
    .bind(event.id)
    .bind(event.org_id)
    .bind(&event.event_type)
    .bind(&event.aggregate_type)
    .bind(event.aggregate_id)
    .bind(target_org_id)
    .bind(target_user_id)
    .bind(&event.payload)
    .bind(event.delivery_mode.as_str())
    .execute(&mut *conn)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delivery_modes_round_trip_through_their_column_values() {
        for mode in [
            DeliveryMode::Aggregate,
            DeliveryMode::Targeted,
            DeliveryMode::ConsumerOnly,
        ] {
            assert_eq!(DeliveryMode::parse(mode.as_str()), Some(mode));
        }
        assert_eq!(DeliveryMode::parse("broadcast"), None);
    }
}
