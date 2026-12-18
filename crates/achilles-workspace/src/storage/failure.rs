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

/// A storage invariant that does not hold, such as a count that would go below zero.
pub(crate) fn invariant(message: &str) -> StorageHookError {
    StorageHookError {
        hook: HOOK,
        message: message.to_owned(),
        is_retryable: false,
    }
}
