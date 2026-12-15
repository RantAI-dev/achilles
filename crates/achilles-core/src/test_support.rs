//! Helpers shared by the unit tests of this crate.

use std::task::{Context, Poll, Waker};

use crate::meetings::BoxFuture;

/// Polls a future that never waits; the no-op ports are ready at once, and core has no runtime.
#[allow(clippy::panic, reason = "test helper")]
pub(crate) fn ready<T>(mut fut: BoxFuture<'_, T>) -> T {
    let mut cx = Context::from_waker(Waker::noop());
    match fut.as_mut().poll(&mut cx) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("a no-op port future was pending"),
    }
}
