//! Whether a database error refuses the data it came from, and whether a fresh transaction may
//! clear it. The outbox and the storage repair both need the same answers, so the lists of
//! refusing SQLSTATE classes and of undecodable errors live here once.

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

/// Whether a retry of the same work can clear `err`, and after how much waiting: a refusal
/// of the data stays the same on every retry (a database error of class 22, 23, 27 or P0,
/// see [`refuses_row`], a value the code cannot decode, or a missing/out-of-bounds column,
/// which is a bug in this code); a lock timeout (`55P03`), a statement timeout (`57014`) or
/// an exhausted pool already waited out their budget; everything else may clear on a fresh
/// attempt (a deadlock, a failover or shutdown, a lost connection, a worker that stopped).
/// This is the one place the SQLSTATEs are named; error types that wrap a database failure
/// in a string carry the answer as [`RetryClass`].
#[must_use]
pub fn retry_class(err: &sqlx::Error) -> achilles_core::error::RetryClass {
    use achilles_core::error::RetryClass;

    if refuses_row(err)
        || matches!(
            err,
            sqlx::Error::ColumnDecode { .. }
                | sqlx::Error::Decode(_)
                | sqlx::Error::TypeNotFound { .. }
                | sqlx::Error::ColumnNotFound(_)
                | sqlx::Error::ColumnIndexOutOfBounds { .. }
        )
    {
        return RetryClass::Refused;
    }
    let timed_out = matches!(err, sqlx::Error::PoolTimedOut)
        || matches!(
            err,
            sqlx::Error::Database(db) if matches!(db.code().as_deref(), Some("55P03") | Some("57014"))
        );
    if timed_out {
        RetryClass::TimedOut
    } else {
        RetryClass::Retryable
    }
}

/// Whether a retry of the same work can clear `err` (see [`retry_class`]).
#[must_use]
pub fn is_retryable_error(err: &sqlx::Error) -> bool {
    retry_class(err).is_retryable()
}

#[cfg(test)]
mod tests {
    use std::borrow::Cow;
    use std::fmt;

    use super::{is_retryable_error, retry_class};

    /// A database error that carries only a SQLSTATE code, as the server reports it.
    #[derive(Debug)]
    struct CodeError(&'static str);

    impl fmt::Display for CodeError {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(f, "database error")
        }
    }

    impl std::error::Error for CodeError {}

    impl sqlx::error::DatabaseError for CodeError {
        fn message(&self) -> &str {
            "database error"
        }

        fn code(&self) -> Option<Cow<'_, str>> {
            Some(Cow::Borrowed(self.0))
        }

        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
            self
        }

        fn kind(&self) -> sqlx::error::ErrorKind {
            sqlx::error::ErrorKind::Other
        }
    }

    fn database_error(code: &'static str) -> sqlx::Error {
        sqlx::Error::Database(Box::new(CodeError(code)))
    }

    #[test]
    fn timeouts_classify_as_timed_out_not_plain_retryable() {
        use achilles_core::error::RetryClass;

        assert_eq!(
            retry_class(&database_error("55P03")),
            RetryClass::TimedOut,
            "a lock timeout already waited out the lock_timeout budget"
        );
        assert_eq!(
            retry_class(&database_error("57014")),
            RetryClass::TimedOut,
            "a statement timeout already waited out its budget"
        );
        assert_eq!(
            retry_class(&sqlx::Error::PoolTimedOut),
            RetryClass::TimedOut,
            "an exhausted pool already waited out the acquire budget"
        );
        assert_eq!(retry_class(&database_error("57P01")), RetryClass::Retryable);
        assert_eq!(retry_class(&database_error("23514")), RetryClass::Refused);
    }

    #[test]
    fn an_error_is_retryable_unless_the_data_is_refused_or_undecodable() {
        for code in [
            "40P01", "40001", "55P03", "57P01", "57014", "53300", "53200", "08006", "08003",
            "25P02",
        ] {
            assert!(
                is_retryable_error(&database_error(code)),
                "{code} clears on a fresh transaction"
            );
        }
        for code in ["23514", "23503", "22001", "27000", "P0001"] {
            assert!(
                !is_retryable_error(&database_error(code)),
                "{code} refuses the data"
            );
        }
        assert!(
            is_retryable_error(&sqlx::Error::PoolTimedOut),
            "a pool timeout clears on a fresh transaction"
        );
        assert!(
            is_retryable_error(&sqlx::Error::Io(std::io::Error::other("connection reset"))),
            "a lost connection clears on a fresh transaction"
        );
        assert!(
            !is_retryable_error(&sqlx::Error::Decode("bad value".into())),
            "a value the code cannot decode stays the same on a retry"
        );
        assert!(
            !is_retryable_error(&sqlx::Error::TypeNotFound {
                type_name: "uuid".into()
            }),
            "a type the code does not know stays the same on a retry"
        );
        assert!(
            !is_retryable_error(&sqlx::Error::ColumnNotFound("id".to_owned())),
            "a column this code asks for and the query does not select is a bug here, \
             never a failover a retry clears"
        );
        assert!(
            !is_retryable_error(&sqlx::Error::ColumnIndexOutOfBounds { index: 3, len: 2 }),
            "an out-of-bounds column index is a bug here, never a failover a retry clears"
        );
    }
}
