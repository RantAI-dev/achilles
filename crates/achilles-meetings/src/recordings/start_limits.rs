//! The limits a `rust` recording meets when it starts. Its raw log stays in object storage until
//! the file is put together, and one compose runs at a time, so a start is refused while too much
//! log is stored or too much compose work waits. Nothing starts a `rust` recording yet, so nothing
//! calls this yet.

use sqlx::PgConnection;

use crate::error::MeetingError;

/// The raw logs of all recordings together, in bytes: 48 GiB. Provisional until the size of a
/// log per hour is measured.
pub const MAX_STORED_LOG_BYTES: i64 = 48 * 1024 * 1024 * 1024;

/// The recorded time of all recordings that wait to be put together, in seconds: 8 hours.
/// Provisional until the speed of a compose run is measured.
pub const MAX_WAITING_COMPOSE_SECONDS: i64 = 8 * 60 * 60;

/// Refuses the start of a `rust` recording with [`MeetingError::RecordingQueueFull`] when the
/// stored raw logs are at or above [`MAX_STORED_LOG_BYTES`], or the recordings in `composing`
/// are at or above [`MAX_WAITING_COMPOSE_SECONDS`] together. Both sums are over the whole
/// installation, as the compose queue is. Call it inside the start transaction.
///
/// The check takes no lock, so two starts at the same moment can both pass. Each adds one
/// recording, which its own limits bound.
pub async fn check_rust_start_limits(conn: &mut PgConnection) -> Result<(), MeetingError> {
    let (log_bytes, waiting_seconds): (i64, i64) = sqlx::query_as(
        "SELECT \
             (SELECT COALESCE(sum(bytes), 0)::bigint FROM meeting_recording_log_objects), \
             (SELECT COALESCE(sum(COALESCE( \
                  duration_seconds, \
                  GREATEST(0, trunc(extract(epoch FROM (ended_at - started_at)))::integer) \
              )), 0)::bigint \
              FROM meeting_recordings WHERE status = 'composing')",
    )
    .fetch_one(conn)
    .await?;
    if log_bytes >= MAX_STORED_LOG_BYTES || waiting_seconds >= MAX_WAITING_COMPOSE_SECONDS {
        return Err(MeetingError::RecordingQueueFull);
    }
    Ok(())
}
