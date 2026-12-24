//! A bounded channel out of the engine thread that counts bytes as well as items.
//!
//! The sender never waits: an item that does not fit is refused, and the caller decides what a
//! refusal means. There is one sender, so its check and its send cannot race with another sender;
//! the receiver only ever makes room.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use tokio::sync::{Notify, mpsc};

struct Shared {
    bytes: AtomicUsize,
    /// Told each time the receiver takes an item.
    freed: Notify,
}

pub(crate) struct Sender<T> {
    tx: mpsc::Sender<(T, usize)>,
    shared: Arc<Shared>,
    max_bytes: usize,
}

pub(crate) struct Receiver<T> {
    rx: mpsc::Receiver<(T, usize)>,
    shared: Arc<Shared>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refused {
    /// The item count or the byte count is at its limit.
    Full,
    /// The receiver is gone.
    Closed,
}

/// A channel for at most `max_items` items of at most `max_bytes` together.
pub(crate) fn channel<T>(max_items: usize, max_bytes: usize) -> (Sender<T>, Receiver<T>) {
    let (tx, rx) = mpsc::channel(max_items.max(1));
    let shared = Arc::new(Shared {
        bytes: AtomicUsize::new(0),
        freed: Notify::new(),
    });
    let sender = Sender {
        tx,
        shared: shared.clone(),
        max_bytes: max_bytes.max(1),
    };
    (sender, Receiver { rx, shared })
}

impl<T> Sender<T> {
    /// Sends what `make` returns if `size` more bytes fit. `make` is not called otherwise, so a
    /// refused item is never built.
    pub(crate) fn try_send(&self, size: usize, make: impl FnOnce() -> T) -> Result<(), Refused> {
        if self.tx.is_closed() {
            return Err(Refused::Closed);
        }
        let queued = self.shared.bytes.load(Ordering::Acquire);
        if self.tx.capacity() == 0 || queued.saturating_add(size) > self.max_bytes {
            return Err(Refused::Full);
        }
        self.shared.bytes.fetch_add(size, Ordering::AcqRel);
        self.tx.try_send((make(), size)).map_err(|error| {
            self.shared.bytes.fetch_sub(size, Ordering::AcqRel);
            match error {
                mpsc::error::TrySendError::Full(_) => Refused::Full,
                mpsc::error::TrySendError::Closed(_) => Refused::Closed,
            }
        })
    }

    pub(crate) fn items(&self) -> usize {
        self.tx.max_capacity().saturating_sub(self.tx.capacity())
    }

    pub(crate) fn bytes(&self) -> usize {
        self.shared.bytes.load(Ordering::Acquire)
    }

    pub(crate) fn max_items(&self) -> usize {
        self.tx.max_capacity()
    }

    pub(crate) fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.tx.is_closed()
    }

    /// Ends when the receiver is gone.
    pub(crate) async fn closed(&self) {
        self.tx.closed().await;
    }

    /// Ends when the receiver has taken an item since the last call.
    pub(crate) async fn freed(&self) {
        self.shared.freed.notified().await;
    }
}

impl<T> Receiver<T> {
    /// The next item, or `None` when the sender is gone and nothing is left.
    pub(crate) async fn recv(&mut self) -> Option<T> {
        let taken = self.rx.recv().await;
        self.account(taken)
    }

    /// The next item if one waits.
    pub(crate) fn try_recv(&mut self) -> Option<T> {
        let taken = self.rx.try_recv().ok();
        self.account(taken)
    }

    fn account(&self, taken: Option<(T, usize)>) -> Option<T> {
        let (item, size) = taken?;
        self.shared.bytes.fetch_sub(size, Ordering::AcqRel);
        self.shared.freed.notify_one();
        Some(item)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

    use super::*;

    #[test]
    fn it_refuses_the_item_over_the_count_and_takes_one_again_after_a_read() {
        let (tx, mut rx) = channel::<u8>(2, 100);
        assert_eq!(tx.try_send(1, || 1), Ok(()));
        assert_eq!(tx.try_send(1, || 2), Ok(()));
        assert_eq!(tx.try_send(1, || 3), Err(Refused::Full));
        assert_eq!((tx.items(), tx.bytes()), (2, 2));
        assert_eq!(rx.try_recv(), Some(1));
        assert_eq!(tx.try_send(1, || 4), Ok(()));
        assert_eq!(
            (rx.try_recv(), rx.try_recv(), rx.try_recv()),
            (Some(2), Some(4), None)
        );
        assert_eq!((tx.items(), tx.bytes()), (0, 0));
    }

    #[test]
    fn it_refuses_the_item_over_the_bytes_without_building_it() {
        let (tx, mut rx) = channel::<Vec<u8>>(100, 10);
        assert_eq!(tx.try_send(6, || vec![0; 6]), Ok(()));
        let mut built = false;
        let refused = tx.try_send(5, || {
            built = true;
            vec![0; 5]
        });
        assert_eq!((refused, built), (Err(Refused::Full), false));
        assert_eq!(tx.try_send(4, || vec![0; 4]), Ok(()));
        assert_eq!(tx.bytes(), 10);
        // An item larger than the whole budget never fits, also into an empty channel.
        while rx.try_recv().is_some() {}
        assert_eq!(tx.try_send(11, || vec![0; 11]), Err(Refused::Full));
    }

    #[test]
    fn it_says_when_the_receiver_is_gone() {
        let (tx, rx) = channel::<u8>(2, 100);
        drop(rx);
        assert!(tx.is_closed());
        assert_eq!(tx.try_send(1, || 1), Err(Refused::Closed));
        assert_eq!(tx.bytes(), 0);
    }

    #[tokio::test]
    async fn the_sender_hears_of_room() {
        let (tx, mut rx) = channel::<u8>(1, 100);
        assert_eq!(tx.try_send(1, || 1), Ok(()));
        assert_eq!(rx.recv().await, Some(1));
        // The read came first: the notice is kept for the next wait.
        tokio::time::timeout(std::time::Duration::from_secs(1), tx.freed())
            .await
            .expect("told about the read");
        drop(tx);
        assert_eq!(rx.recv().await, None);
    }
}
