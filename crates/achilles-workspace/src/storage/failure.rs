//! How the storage code reports a failed statement: a hook error for the CRDT and blob callers, and a
//! blob error for the upload guard. The messages are for the server log only.

use achilles_core::workspace_hooks::StorageHookError;

/// The hook name every storage error carries in its log line.
pub(crate) const HOOK: &str = "workspace_storage";

/// Maps a database error to the hook error the caller sees. A deadlock, a serialization failure or
/// a lock timeout is retryable, so the caller may run its transaction again.
pub(crate) fn hook_failure(err: sqlx::Error) -> StorageHookError {
    let is_retryable = err
        .as_database_error()
        .and_then(|db| db.code())
        .is_some_and(|code| is_retryable_sqlstate(&code));
    StorageHookError {
        hook: HOOK,
        message: err.to_string(),
        is_retryable,
    }
}

/// Whether a retry of the transaction can clear an error with this SQLSTATE: a deadlock, a
/// serialization failure or a lock timeout.
pub(crate) fn is_retryable_sqlstate(code: &str) -> bool {
    matches!(code, "40P01" | "40001" | "55P03")
}

/// Whether a retry of the same work can clear `err`. A refusal of the data stays the same on every
/// retry: a database error of class 22, 23, 27 or P0 (see [`achilles_db::refuses_row`]), or a value
/// the code cannot decode. Everything else may clear: a deadlock, a timeout, a failover or
/// shutdown, a lost connection, an exhausted pool, a worker that stopped.
pub(crate) fn is_retryable_error(err: &sqlx::Error) -> bool {
    !(achilles_db::refuses_row(err)
        || matches!(
            err,
            sqlx::Error::ColumnDecode { .. }
                | sqlx::Error::Decode(_)
                | sqlx::Error::TypeNotFound { .. }
        ))
}

/// A storage invariant that does not hold, such as a count that would go below zero.
pub(crate) fn invariant(message: &str) -> StorageHookError {
    StorageHookError {
        hook: HOOK,
        message: message.to_owned(),
        is_retryable: false,
    }
}

#[cfg(test)]
mod tests {
    use std::borrow::Cow;
    use std::fmt;

    use super::hook_failure;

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
    fn a_lost_connection_wrapped_by_a_hook_failure_is_retryable() {
        let err = hook_failure(sqlx::Error::Io(std::io::Error::other("connection reset")));
        assert!(
            err.is_retryable,
            "a lost connection clears on a fresh transaction: {err}"
        );
    }

    #[test]
    fn a_hook_failure_is_retryable_unless_the_data_is_refused() {
        for code in [
            "40P01", "40001", "55P03", "57P01", "57014", "53300", "53200", "08006", "08003",
            "25P02",
        ] {
            assert!(
                hook_failure(database_error(code)).is_retryable,
                "{code} clears on a fresh transaction"
            );
        }
        for code in ["23514", "23503", "22001", "27000", "P0001"] {
            assert!(
                !hook_failure(database_error(code)).is_retryable,
                "{code} refuses the data"
            );
        }
        assert!(
            hook_failure(sqlx::Error::PoolTimedOut).is_retryable,
            "a pool timeout clears on a fresh transaction"
        );
        assert!(
            !hook_failure(sqlx::Error::Decode("bad value".into())).is_retryable,
            "a value the code cannot decode stays the same on a retry"
        );
    }
}
