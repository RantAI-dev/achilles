//! The `expiresAt` of a link (W4-2b, Behaviour 15 and 17): an instant PostgreSQL reads, after now,
//! and at most 365 days from now. The database reads the text, so a client's offset and the server
//! clock never disagree, and a malformed value is a `400`, not a `500`.

use sqlx::PgConnection;

use crate::error::WorkspaceError;

/// Refuses `raw` unless PostgreSQL reads it as a timestamp that is after now and at most 365 days
/// ahead. The instant itself is refused: a link that expires now is already expired.
pub(super) async fn check_expiry(conn: &mut PgConnection, raw: &str) -> Result<(), WorkspaceError> {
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
    Err(WorkspaceError::field(
        "/expiresAt",
        "invalid",
        "Expiry must be a time in the future, at most 365 days ahead.",
    ))
}
