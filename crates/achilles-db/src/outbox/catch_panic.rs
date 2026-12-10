//! Catches a panic that unwinds out of the dispatcher's delivery future, so one poisoned row
//! cannot kill the outbox dispatcher task.

use std::any::Any;
use std::future::Future;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::pin::Pin;
use std::task::{Context, Poll};

use crate::BoxFuture;

/// The text of a panic payload, or "handler panicked" when it is neither `&str` nor `String`.
pub(crate) fn panic_message(payload: &(dyn Any + Send)) -> String {
    if let Some(message) = payload.downcast_ref::<&str>() {
        (*message).to_owned()
    } else if let Some(message) = payload.downcast_ref::<String>() {
        message.clone()
    } else {
        "handler panicked".to_owned()
    }
}

/// Polls a boxed inner future, turning a panic escaping it into `Err(message)` instead of an
/// unwind.
pub(crate) struct CatchUnwind<'a, T> {
    inner: BoxFuture<'a, T>,
}

impl<'a, T> CatchUnwind<'a, T> {
    pub(crate) fn wrap<F: Future<Output = T> + Send + 'a>(inner: F) -> Self {
        Self {
            inner: Box::pin(inner),
        }
    }
}

impl<T> Future for CatchUnwind<'_, T> {
    type Output = Result<T, String>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        // AssertUnwindSafe is sound: the dispatcher drops the row's transaction after this poll
        // and never reuses it, so a panic cannot leave borrowed state half-updated.
        let this = self.get_mut();
        match catch_unwind(AssertUnwindSafe(|| this.inner.as_mut().poll(cx))) {
            Ok(Poll::Ready(value)) => Poll::Ready(Ok(value)),
            Ok(Poll::Pending) => Poll::Pending,
            Err(payload) => Poll::Ready(Err(panic_message(&*payload))),
        }
    }
}

#[cfg(test)]
#[allow(clippy::panic, reason = "the panics are the behaviour under test")]
mod tests {
    use super::*;
    use std::task::Waker;

    struct PanicsWithStr;
    impl Future for PanicsWithStr {
        type Output = ();

        fn poll(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<()> {
            std::panic::panic_any("boom")
        }
    }

    struct PanicsWithString;
    impl Future for PanicsWithString {
        type Output = ();

        fn poll(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<()> {
            std::panic::panic_any(String::from("boom string"))
        }
    }

    struct PanicsWithOther;
    impl Future for PanicsWithOther {
        type Output = ();

        fn poll(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<()> {
            std::panic::panic_any(42_i32)
        }
    }

    struct PendingOnceThenPanics(u32);
    impl Future for PendingOnceThenPanics {
        type Output = ();

        fn poll(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<()> {
            let this = self.get_mut();
            this.0 += 1;
            if this.0 == 1 {
                return Poll::Pending;
            }
            std::panic::panic_any("late boom")
        }
    }

    #[test]
    fn a_ready_future_passes_its_value_through() {
        let mut wrapped = CatchUnwind::wrap(std::future::ready(7));
        assert_eq!(
            Pin::new(&mut wrapped).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Ready(Ok(7))
        );
    }

    #[test]
    fn a_str_panic_becomes_an_err_with_the_panic_message() {
        let mut wrapped = CatchUnwind::wrap(PanicsWithStr);
        assert_eq!(
            Pin::new(&mut wrapped).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Ready(Err("boom".to_owned()))
        );
    }

    #[test]
    fn a_string_panic_becomes_an_err_with_the_panic_message() {
        let mut wrapped = CatchUnwind::wrap(PanicsWithString);
        assert_eq!(
            Pin::new(&mut wrapped).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Ready(Err("boom string".to_owned()))
        );
    }

    #[test]
    fn a_panic_without_a_text_payload_says_handler_panicked() {
        let mut wrapped = CatchUnwind::wrap(PanicsWithOther);
        assert_eq!(
            Pin::new(&mut wrapped).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Ready(Err("handler panicked".to_owned()))
        );
    }

    #[test]
    fn a_future_that_pends_once_reports_its_panic_on_the_next_poll() {
        let mut wrapped = CatchUnwind::wrap(PendingOnceThenPanics(0));
        assert_eq!(
            Pin::new(&mut wrapped).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        );
        assert_eq!(
            Pin::new(&mut wrapped).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Ready(Err("late boom".to_owned()))
        );
    }
}
