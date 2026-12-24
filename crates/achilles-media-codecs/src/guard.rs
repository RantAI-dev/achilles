//! The one way into the codec crates: a panic there becomes an error here.
//!
//! The panic hook of the program runs before that, and the default one writes the place and the text
//! of the panic to stderr. The codecs put nothing but numbers of a packet at most into that text.
//! Drops are not guarded: the codec types used here have no `impl Drop`, so it only frees memory.

use std::panic::{AssertUnwindSafe, catch_unwind};

/// The codec panicked, now or in an earlier call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Panicked;

/// Every call into a codec crate goes through here. What the call changed is in an unknown state
/// after a panic, so a caller must not use it again. [`Contained`] sees to that for a codec object.
pub(crate) fn guarded<T>(call: impl FnOnce() -> T) -> Result<T, Panicked> {
    catch_unwind(AssertUnwindSafe(|| {
        #[cfg(test)]
        forced::maybe_panic();
        call()
    }))
    .map_err(|_| Panicked)
}

/// A codec object that is dropped at its first panic. Every later call answers `Panicked`.
pub(crate) struct Contained<C>(Option<C>);

impl<C> Contained<C> {
    pub(crate) fn new(codec: C) -> Self {
        Self(Some(codec))
    }

    /// Like `new`, for a codec whose making can panic. After that every call answers `Panicked`.
    pub(crate) fn made(make: impl FnOnce() -> C) -> Self {
        Self(guarded(make).ok())
    }

    pub(crate) fn call<T>(&mut self, call: impl FnOnce(&mut C) -> T) -> Result<T, Panicked> {
        let codec = self.0.as_mut().ok_or(Panicked)?;
        let result = guarded(|| call(codec));
        if result.is_err() {
            self.0 = None;
        }
        result
    }

    #[cfg(test)]
    pub(crate) fn get(&self) -> Option<&C> {
        self.0.as_ref()
    }
}

/// Lets a unit test make a later call panic. It is not compiled into the crate.
#[cfg(test)]
pub(crate) mod forced {
    use std::cell::Cell;

    thread_local! {
        static CALLS_LEFT: Cell<Option<usize>> = const { Cell::new(None) };
    }

    /// The call after the next `calls` calls on this thread panics.
    pub(crate) fn panic_after(calls: usize) {
        CALLS_LEFT.set(Some(calls));
    }

    /// Takes the order back, and says whether it was still waiting.
    pub(crate) fn cancel() -> bool {
        CALLS_LEFT.take().is_some()
    }

    #[allow(clippy::panic, reason = "the panic is what the tests ask for")]
    pub(super) fn maybe_panic() {
        match CALLS_LEFT.get() {
            Some(0) => {
                CALLS_LEFT.set(None);
                panic!("forced by a test");
            }
            Some(n) => CALLS_LEFT.set(Some(n - 1)),
            None => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_build_unwinds() {
        // Cargo ignores `panic` for its test profile, so the manifest is read as well.
        let manifest = include_str!("../../../Cargo.toml");
        assert!(!manifest.contains("panic = \"abort\""));
        forced::panic_after(0);
        assert_eq!(guarded(|| ()), Err(Panicked));
    }

    #[test]
    fn a_codec_is_dropped_at_its_first_panic() {
        let codec = std::rc::Rc::new(());
        let alive = std::rc::Rc::downgrade(&codec);
        let mut contained = Contained::new(codec);
        assert_eq!(contained.call(|_| 1), Ok(1));
        forced::panic_after(0);
        assert_eq!(contained.call(|_| 2), Err(Panicked));
        assert_eq!(alive.strong_count(), 0);
        assert_eq!(contained.call(|_| 3), Err(Panicked));
    }
}
