//! Counters for the cost and limit tests. Per thread, so tests running in parallel do not mix.
//! Without the `test-support` feature the handler's calls do nothing.

#[cfg(any(test, feature = "test-support"))]
use std::cell::Cell;

#[cfg(any(test, feature = "test-support"))]
thread_local! {
    static STEPS: Cell<usize> = const { Cell::new(0) };
    static RECOUNTS: Cell<usize> = const { Cell::new(0) };
}

/// The steps this thread took in `check_update` and `validate_changes`: one for every stored
/// value, entry, id, block or item the handler reads or walks there, the block recount included.
/// Building the room state does not count.
#[cfg(any(test, feature = "test-support"))]
pub fn steps() -> usize {
    STEPS.with(Cell::get)
}

#[cfg(any(test, feature = "test-support"))]
pub fn reset_steps() {
    STEPS.with(|count| count.set(0));
}

/// The whole-document block recounts this thread ran in `check_update` and `validate_changes`.
#[cfg(any(test, feature = "test-support"))]
pub fn block_recounts() -> usize {
    RECOUNTS.with(Cell::get)
}

#[cfg(any(test, feature = "test-support"))]
pub fn reset_block_recounts() {
    RECOUNTS.with(|count| count.set(0));
}

/// The handler calls this where it reads or walks stored content.
pub(crate) fn count_steps(_steps: usize) {
    #[cfg(any(test, feature = "test-support"))]
    STEPS.with(|count| count.set(count.get().saturating_add(_steps)));
}

/// The handler calls this at each block recount.
pub(crate) fn count_block_recount() {
    #[cfg(any(test, feature = "test-support"))]
    RECOUNTS.with(|count| count.set(count.get().saturating_add(1)));
}
