//! How the storage code reports a failed statement: a hook error for the CRDT and blob callers, and a
//! blob error for the upload guard. The messages are for the server log only.

use achilles_core::workspace_hooks::StorageHookError;

/// The hook name every storage error carries in its log line.
pub(crate) const HOOK: &str = "workspace_storage";

/// Maps a database or connection error to the hook error the caller sees. A failure that a fresh
/// transaction can clear is retryable, so the caller may run its transaction again; see
/// [`achilles_db::is_retryable_error`].
pub(crate) fn hook_failure(err: sqlx::Error) -> StorageHookError {
    let is_retryable = achilles_db::is_retryable_error(&err);
    StorageHookError {
        hook: HOOK,
        message: err.to_string(),
        is_retryable,
    }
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
    use super::hook_failure;

    #[test]
    fn a_lost_connection_wrapped_by_a_hook_failure_is_retryable() {
        let err = hook_failure(sqlx::Error::Io(std::io::Error::other("connection reset")));
        assert!(
            err.is_retryable,
            "a lost connection clears on a fresh transaction: {err}"
        );
    }
}
