//! The byte-bounded outbound queue of one document socket (W4-3 PR B, plan item 14). The room pushes
//! frames and the socket's writer pops them. A broadcast shares one `Arc<[u8]>` across the queues
//! of its recipients, and each queue counts the bytes against its own cap.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tokio::sync::{Notify, watch};

use crate::protocol::{Close, ServerFrame, encode_server_frame};
use crate::transport::DocOutbound;

/// Why a frame was not queued.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PushError {
    /// The frame does not fit in the bytes the queue has left. The socket is closed 1013.
    Full,
    /// The queue is closing or closed, so nothing more is sent.
    Closed,
}

/// What the writer takes from the queue next.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Next {
    /// A close is queued: no frame is taken as a normal message; the queued `ERROR` frame
    /// and close are drained instead.
    Closed,
    /// The next frame to send.
    Frame(DocOutbound),
    /// Nothing is queued.
    Empty,
}

struct Queued {
    message: DocOutbound,
    /// The bytes this entry counts against the cap. Control frames count none.
    counted: usize,
}

struct State {
    queue: VecDeque<Queued>,
    bytes: usize,
    closed: bool,
}

/// The outbound queue of one socket. The socket's writer waits on `notified` and pops.
pub(crate) struct Outbox {
    cap: usize,
    state: Mutex<State>,
    wake: Notify,
    closed_tx: watch::Sender<bool>,
}

impl Outbox {
    pub(crate) fn new(cap: usize) -> Arc<Self> {
        Arc::new(Self {
            cap,
            state: Mutex::new(State {
                queue: VecDeque::new(),
                bytes: 0,
                closed: false,
            }),
            wake: Notify::new(),
            closed_tx: watch::channel(false).0,
        })
    }

    /// Queues one binary frame, refused when it does not fit under the cap.
    pub(crate) fn push(&self, frame: Arc<[u8]>) -> Result<(), PushError> {
        let mut state = self.lock();
        if state.closed {
            return Err(PushError::Closed);
        }
        let len = frame.len();
        if state.bytes.saturating_add(len) > self.cap {
            return Err(PushError::Full);
        }
        state.bytes += len;
        state.queue.push_back(Queued {
            message: DocOutbound::Binary(frame),
            counted: len,
        });
        drop(state);
        self.wake.notify_one();
        Ok(())
    }

    /// Drops every frame still queued, then queues the close as the next thing written. A
    /// disconnect, a shutdown or a room close takes effect at once, ahead of what the peer has
    /// not read yet. A close already queued wins: the first close stands.
    pub(crate) fn close_dropping_queued(&self, close: Close) {
        let mut state = self.lock();
        if state.closed {
            return;
        }
        state.queue.clear();
        state.bytes = 0;
        state.closed = true;
        queue_close(&mut state, close);
        drop(state);
        let _ = self.closed_tx.send_replace(true);
        self.wake.notify_one();
    }

    /// Whether a close is already queued: nothing more will be pushed.
    pub(crate) fn is_closed(&self) -> bool {
        self.lock().closed
    }

    /// A signal that resolves once a close is queued, so a write under way can notice a room
    /// close at once instead of finishing its frame first.
    pub(crate) fn closed_signal(&self) -> watch::Receiver<bool> {
        self.closed_tx.subscribe()
    }

    /// Whether a message is queued for the writer.
    pub(crate) fn has_queued(&self) -> bool {
        !self.lock().queue.is_empty()
    }

    /// The next message to send, if any.
    pub(crate) fn pop(&self) -> Option<DocOutbound> {
        let mut state = self.lock();
        let item = state.queue.pop_front()?;
        state.bytes = state.bytes.saturating_sub(item.counted);
        Some(item.message)
    }

    /// Takes the next message under one lock, deciding about a queued close in the same
    /// lock. A close that lands since the writer last looked is therefore never missed by
    /// a first read and then acted on by a second: the writer either takes a frame from
    /// before the close, or is told to drain the close (its `ERROR` frame first).
    pub(crate) fn next(&self) -> Next {
        let mut state = self.lock();
        if state.closed {
            return Next::Closed;
        }
        match state.queue.pop_front() {
            Some(item) => {
                state.bytes = state.bytes.saturating_sub(item.counted);
                Next::Frame(item.message)
            }
            None => Next::Empty,
        }
    }

    /// Resolves when a message is queued, or the queue closes. A wake that came before the call is
    /// kept, so the writer never sleeps through one.
    pub(crate) async fn notified(&self) {
        self.wake.notified().await;
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Appends the `ERROR` frame of a 44xx close (if any) and the close itself.
fn queue_close(state: &mut State, close: Close) {
    if let Some(code) = close.error {
        let frame: Arc<[u8]> = encode_server_frame(&ServerFrame::Error {
            code: code.to_owned(),
        })
        .into();
        state.queue.push_back(Queued {
            message: DocOutbound::Binary(frame),
            counted: 0,
        });
    }
    state.queue.push_back(Queued {
        message: DocOutbound::Close {
            code: close.code,
            reason: String::new(),
        },
        counted: 0,
    });
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;
    use crate::protocol::CLOSE_TRY_AGAIN_LATER;

    fn frame(len: usize) -> Arc<[u8]> {
        vec![0_u8; len].into()
    }

    #[test]
    fn a_frame_that_does_not_fit_the_cap_is_refused_and_the_rest_still_fit() {
        let queue = Outbox::new(10);
        queue.push(frame(6)).expect("6 of 10 bytes fit");
        assert_eq!(queue.push(frame(5)), Err(PushError::Full));
        queue.push(frame(4)).expect("exactly the cap fits");
        assert_eq!(queue.push(frame(1)), Err(PushError::Full));
    }

    #[test]
    fn popping_frees_its_bytes_for_later_frames() {
        let queue = Outbox::new(10);
        queue.push(frame(10)).expect("fits");
        assert!(matches!(queue.pop(), Some(DocOutbound::Binary(_))));
        queue.push(frame(10)).expect("the popped bytes are free");
    }

    #[test]
    fn a_close_past_a_full_queue_drops_the_queue_and_still_closes() {
        let queue = Outbox::new(4);
        queue.push(frame(4)).expect("fits");
        queue.close_dropping_queued(Close::plain(CLOSE_TRY_AGAIN_LATER));
        assert_eq!(
            queue.pop(),
            Some(DocOutbound::Close {
                code: CLOSE_TRY_AGAIN_LATER,
                reason: String::new()
            })
        );
        assert!(queue.pop().is_none());
    }

    #[test]
    fn a_44xx_close_queues_its_error_frame_right_before_the_close() {
        let queue = Outbox::new(4);
        queue.close_dropping_queued(Close::coded(crate::protocol::CLOSE_FORBIDDEN));
        let error = queue.pop().expect("the error frame");
        assert!(matches!(error, DocOutbound::Binary(_)));
        assert!(matches!(
            queue.pop(),
            Some(DocOutbound::Close { code: 4403, .. })
        ));
    }

    #[test]
    fn dropping_queued_frames_makes_the_close_the_next_message() {
        let queue = Outbox::new(100);
        queue.push(frame(10)).expect("fits");
        queue.push(frame(10)).expect("fits");
        assert!(!queue.is_closed());
        queue.close_dropping_queued(Close::coded(crate::protocol::CLOSE_UNAUTHORIZED));
        assert!(queue.is_closed());
        assert!(matches!(queue.pop(), Some(DocOutbound::Binary(_))));
        assert!(matches!(
            queue.pop(),
            Some(DocOutbound::Close { code: 4401, .. })
        ));
        assert_eq!(queue.pop(), None);
        // The first close stands: a later urgent close changes nothing.
        queue.close_dropping_queued(Close::plain(1013));
        assert_eq!(queue.pop(), None);
    }

    #[test]
    fn nothing_is_queued_once_the_queue_is_closed() {
        let queue = Outbox::new(100);
        queue.close_dropping_queued(Close::plain(1001));
        assert_eq!(queue.push(frame(1)), Err(PushError::Closed));
        queue.close_dropping_queued(Close::plain(1013));
        let mut codes = Vec::new();
        while let Some(message) = queue.pop() {
            if let DocOutbound::Close { code, .. } = message {
                codes.push(code);
            }
        }
        assert_eq!(codes, vec![1001], "the second close was ignored");
    }

    #[test]
    fn a_close_taken_since_the_look_still_puts_the_error_frame_before_the_close() {
        let queue = Outbox::new(100);
        queue.push(frame(10)).expect("fits");
        assert!(matches!(queue.next(), Next::Frame(DocOutbound::Binary(_))));
        queue.push(frame(10)).expect("fits");
        // The second frame is gone whatever the writer does next: the close dropped it. What
        // `next()` decides under one lock is that no frame is handed out ahead of the queued
        // close, so the writer goes to drain the close's ERROR frame before `Close(4403)`.
        // That the socket really writes them in that order is pinned at the socket level in
        // `tests/outbox_close_order.rs`.
        queue.close_dropping_queued(Close::coded(crate::protocol::CLOSE_FORBIDDEN));
        assert_eq!(queue.next(), Next::Closed);
        assert!(matches!(queue.pop(), Some(DocOutbound::Binary(_))));
        assert!(matches!(
            queue.pop(),
            Some(DocOutbound::Close { code: 4403, .. })
        ));
        assert_eq!(queue.next(), Next::Closed);
    }

    #[test]
    fn next_on_an_empty_open_queue_is_empty() {
        let queue = Outbox::new(100);
        assert_eq!(queue.next(), Next::Empty);
    }

    #[tokio::test]
    async fn a_wake_before_the_wait_is_not_lost() {
        let queue = Outbox::new(100);
        queue.push(frame(1)).expect("fits");
        tokio::time::timeout(std::time::Duration::from_secs(1), queue.notified())
            .await
            .expect("the earlier push left a wake");
    }
}
