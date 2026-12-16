//! The `expiresAt` of a link (W4-2b, Behaviour 15 and 17): an RFC 3339 instant with an explicit
//! offset, after now, and at most 365 days from now. PostgreSQL also reads "tomorrow" and a time with
//! no offset (in the session zone), so the shape is checked first, in Rust. PostgreSQL then checks
//! the calendar, and a client's offset and the server clock never disagree. A malformed value is a
//! `400`, not a `500`.

use sqlx::PgConnection;

use crate::error::WorkspaceError;
use crate::lists::cursor::is_rfc3339;

/// Refuses `raw` unless it is RFC 3339 with an offset, a timestamp after now, and at most 365 days
/// ahead. The instant itself is refused: a link that expires now is already expired.
pub(super) async fn check_expiry(conn: &mut PgConnection, raw: &str) -> Result<(), WorkspaceError> {
    if is_rfc3339(raw) {
        let readable: bool = sqlx::query_scalar("SELECT pg_input_is_valid($1, 'timestamptz')")
            .bind(raw)
            .fetch_one(&mut *conn)
            .await?;
        if readable {
            let (future, within): (bool, bool) = sqlx::query_as(
                "SELECT $1::timestamptz > now(), $1::timestamptz <= now() + interval '365 days'",
            )
            .bind(raw)
            .fetch_one(&mut *conn)
            .await?;
            if future && within {
                return Ok(());
            }
        }
    }
    Err(WorkspaceError::field(
        "/expiresAt",
        "invalid",
        "Expiry must be an RFC 3339 time with an offset, in the future and at most 365 days ahead.",
    ))
}
