//! Whether a database error refuses the data it came from. The outbox and the storage repair
//! both need the same answer, so the list of refusing SQLSTATE classes lives here once.

/// Whether `err` is a refusal of the row itself: the database raised an error for the row's
/// write with a SQLSTATE in class 22 (data exception), 23 (integrity constraint violation), 27
/// (triggered data change violation) or P0 (PL/pgSQL `RAISE`, such as a trigger's `P0001`). Only
/// a refusal moves a row toward closing. Every other error says nothing about the row: a
/// connection, transaction or server-state error (08, 25, 28, 3D, 40, 53, 55, 57 and the rest),
/// and class 42 too (insufficient privilege, undefined table), which is a deployment error that
/// hits every row alike. Counting class 42 would close and fail every pending row. A row that
/// is held for it is not sent again, and a restart tries it.
pub fn refuses_row(err: &sqlx::Error) -> bool {
    match err {
        sqlx::Error::Database(db) => matches!(
            db.code().as_deref().and_then(|code| code.get(..2)),
            Some("22" | "23" | "27" | "P0")
        ),
        _ => false,
    }
}
