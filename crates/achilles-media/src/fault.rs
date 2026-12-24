//! Faults that tests plant on the engine thread. Not part of a normal build.

/// Text no log line may ever show.
pub(crate) const SECRET_IN_THE_MESSAGE: &str = "Maya Lindqvist a=ice-pwd:4hQ2";

#[derive(Debug, Clone, Copy)]
pub(crate) enum Fault {
    /// Panic while the command is handled.
    Command,
    /// Panic in the task of this session the next time it hands a message over.
    SessionTask(crate::session::SessionId),
    /// Leave the engine borrowed and send it a datagram, so that its own receive loop panics.
    ReceiveLoop,
    /// Keep the engine thread from doing anything for this long.
    Stall(std::time::Duration),
}

/// Panics at the caller's place, with a message that must not be logged.
#[track_caller]
#[allow(clippy::panic, reason = "a test plants this panic on purpose")]
pub(crate) fn trip() -> ! {
    panic!("{SECRET_IN_THE_MESSAGE}")
}
