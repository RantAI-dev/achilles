//! The wait for something that happens on a real thread. A room builds and applies its documents
//! on the blocking pool, and a count of yields can run out before that thread has run.

use std::time::{Duration, Instant};

/// The wall-clock bound of [`wait_until`]: it only turns a hang into a failure.
const HANG: Duration = Duration::from_secs(10);

/// Yields until `done`, and returns false when it is still not so after [`HANG`] of real time. Paused
/// tokio time does not move: this task never goes idle, and the short sleeps are the thread's own.
pub async fn wait_until(mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + HANG;
    let mut turns = 0_u32;
    while !done() {
        if Instant::now() >= deadline {
            return false;
        }
        tokio::task::yield_now().await;
        turns = turns.wrapping_add(1);
        if turns.is_multiple_of(64) {
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    true
}
