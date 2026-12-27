//! One participant's signalling, from the engine's queue to a bounded channel.
//!
//! The engine's queue lives on the engine thread and cannot leave it. Each session therefore has
//! one small task there that encodes what the engine queued and hands it to a channel the shell
//! reads on its own runtime. The task never waits for the shell: when the channel is full, by
//! messages or by bytes, the participant is closed.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Instant;

use bytes::Bytes;
use crabkit_proto as pb;
use crabkit_rtc::{Engine, Joined, Pid, SignalQueue};

use crate::budget;
use crate::config::HostLimits;

/// Names one signalling connection of a participant. A resume gets a new one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct SessionId(u64);

/// What a join or a resume returns.
#[derive(Debug)]
pub struct Session {
    pub id: SessionId,
    /// The participant's `sid`, the same again after a resume.
    pub participant_sid: String,
    pub signals: SignalReceiver,
}

/// Why no more signal messages come.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalEnd {
    /// The engine ended the session: the participant left, was removed, resumed on another
    /// connection, or its room closed. The last message says which, when there is one and there
    /// was still room for it.
    Closed,
    /// The participant was closed because its messages were not read fast enough.
    TooSlow,
    /// The shell said the connection had closed, or the engine thread has ended.
    Stopped,
}

impl SignalEnd {
    fn from_u8(value: u8) -> Self {
        match value {
            1 => Self::Closed,
            2 => Self::TooSlow,
            _ => Self::Stopped,
        }
    }
}

/// The shell's end of a session: encoded `SignalResponse` messages, in order.
pub struct SignalReceiver {
    rx: budget::Receiver<Bytes>,
    end: Arc<AtomicU8>,
}

impl std::fmt::Debug for SignalReceiver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SignalReceiver").finish_non_exhaustive()
    }
}

impl SignalReceiver {
    /// The next message, or `None` when the session has ended. Dropping the receiver tells the
    /// engine that the signalling connection closed.
    pub async fn recv(&mut self) -> Option<Bytes> {
        self.rx.recv().await
    }

    /// The next message if one waits.
    pub fn try_recv(&mut self) -> Option<Bytes> {
        self.rx.try_recv()
    }

    /// Why the session ended. Read it after `recv` returned `None`.
    pub fn end(&self) -> SignalEnd {
        SignalEnd::from_u8(self.end.load(Ordering::Acquire))
    }
}

struct Entry {
    pid: Pid,
    queue: SignalQueue,
    /// Set when the signalling connection is gone: the task then only empties the queue.
    detached: Rc<Cell<bool>>,
    #[cfg(test)]
    fault: Rc<Cell<bool>>,
}

/// The open sessions of the engine thread.
pub(crate) struct Sessions {
    engine: Rc<RefCell<Engine>>,
    open: RefCell<HashMap<SessionId, Entry>>,
    next: Cell<u64>,
    /// Tasks that still hold a queue of the engine.
    tasks: Rc<Cell<usize>>,
    max_messages: usize,
    max_bytes: usize,
}

impl Sessions {
    pub(crate) fn new(engine: Rc<RefCell<Engine>>, limits: &HostLimits) -> Rc<Self> {
        Rc::new(Self {
            engine,
            open: RefCell::new(HashMap::new()),
            next: Cell::new(1),
            tasks: Rc::new(Cell::new(0)),
            max_messages: limits.signal_messages,
            max_bytes: limits.signal_bytes,
        })
    }

    /// Starts the task for a participant that just joined or resumed.
    pub(crate) fn open(self: &Rc<Self>, joined: Joined) -> Session {
        let id = SessionId(self.next.replace(self.next.get() + 1));
        let (tx, rx) = budget::channel(self.max_messages, self.max_bytes);
        let end = Arc::new(AtomicU8::new(0));
        let detached = Rc::new(Cell::new(false));
        let entry = Entry {
            pid: joined.pid,
            queue: joined.signal.clone(),
            detached: detached.clone(),
            #[cfg(test)]
            fault: Rc::new(Cell::new(false)),
        };
        let pump = Pump {
            sessions: self.clone(),
            id,
            pid: joined.pid,
            queue: joined.signal,
            out: Some(tx),
            end: end.clone(),
            detached,
            #[cfg(test)]
            fault: entry.fault.clone(),
            _alive: Alive::new(&self.tasks),
        };
        self.open.borrow_mut().insert(id, entry);
        tokio::task::spawn_local(pump.run());
        Session {
            id,
            participant_sid: joined.sid,
            signals: SignalReceiver { rx, end },
        }
    }

    /// The participant of an open session whose connection the engine still serves.
    pub(crate) fn participant(&self, id: SessionId) -> Option<Pid> {
        let open = self.open.borrow();
        open.get(&id)
            .filter(|entry| !entry.queue.is_closed())
            .map(|entry| entry.pid)
    }

    /// The signalling connection of `id` is gone. The engine keeps the participant for a resume
    /// when its media is up, and closes it otherwise. `false` if the session was not open.
    pub(crate) fn detach(&self, id: SessionId) -> bool {
        let Some(entry) = self.open.borrow_mut().remove(&id) else {
            return false;
        };
        entry.detached.set(true);
        self.engine
            .borrow_mut()
            .signal_closed(entry.pid, &entry.queue, Instant::now());
        true
    }

    pub(crate) fn open_count(&self) -> usize {
        self.open.borrow().len()
    }

    pub(crate) fn task_count(&self) -> usize {
        self.tasks.get()
    }

    /// Makes the task of `id` panic the next time it has something to hand over.
    #[cfg(test)]
    pub(crate) fn break_task(&self, id: SessionId) {
        if let Some(entry) = self.open.borrow().get(&id) {
            entry.fault.set(true);
        }
    }
}

/// Counts a running task, also when the task is dropped before it ends.
struct Alive(Rc<Cell<usize>>);

impl Alive {
    fn new(count: &Rc<Cell<usize>>) -> Self {
        count.set(count.get() + 1);
        Self(count.clone())
    }
}

impl Drop for Alive {
    fn drop(&mut self) {
        self.0.set(self.0.get().saturating_sub(1));
    }
}

struct Pump {
    sessions: Rc<Sessions>,
    id: SessionId,
    pid: Pid,
    queue: SignalQueue,
    /// `None` once the session ended for the shell.
    out: Option<budget::Sender<Bytes>>,
    end: Arc<AtomicU8>,
    detached: Rc<Cell<bool>>,
    #[cfg(test)]
    fault: Rc<Cell<bool>>,
    _alive: Alive,
}

enum Step {
    /// The engine queued messages.
    Batch,
    /// The engine closed the queue and it is empty.
    QueueClosed,
    /// The shell dropped its receiver.
    ReaderGone,
}

impl Pump {
    async fn run(mut self) {
        let mut batch = Vec::new();
        loop {
            match self.next(&mut batch).await {
                Step::Batch => self.hand_over(&mut batch),
                Step::QueueClosed => break,
                Step::ReaderGone => {
                    self.sessions.detach(self.id);
                    self.out = None;
                }
            }
        }
        if self.out.is_some() {
            self.finish(SignalEnd::Closed);
        }
    }

    async fn next(&self, batch: &mut Vec<crabkit_rtc::SignalItem>) -> Step {
        let Some(out) = self.out.as_ref() else {
            return self.queued(batch).await;
        };
        tokio::select! {
            biased;
            step = self.queued(batch) => step,
            () = out.closed() => Step::ReaderGone,
        }
    }

    async fn queued(&self, batch: &mut Vec<crabkit_rtc::SignalItem>) -> Step {
        if self.queue.drain_into(batch).await {
            Step::Batch
        } else {
            Step::QueueClosed
        }
    }

    /// Moves a batch to the channel without waiting. No part of it awaits, so the borrow of the
    /// engine that closes a slow participant cannot be held over one.
    fn hand_over(&mut self, batch: &mut Vec<crabkit_rtc::SignalItem>) {
        #[cfg(test)]
        if self.fault.get() {
            crate::fault::trip();
        }
        if self.detached.get() {
            // An explicit close: the shell reads no more, and the queue must not fill meanwhile.
            self.out = None;
        }
        let Some(out) = self.out.as_ref() else {
            batch.clear();
            return;
        };
        let mut refused = None;
        for item in batch.drain(..) {
            if let Err(why) = out.try_send(item.encoded_len(), || item.proto()) {
                refused = Some(why);
                break;
            }
        }
        batch.clear();
        match refused {
            None => {}
            Some(budget::Refused::Closed) => {
                self.sessions.detach(self.id);
                self.out = None;
            }
            Some(budget::Refused::Full) => {
                // A closed queue means the engine ended or replaced this session already, and
                // that is why no more messages come.
                if self.queue.is_closed() {
                    self.finish(SignalEnd::Closed);
                    return;
                }
                {
                    let now = Instant::now();
                    let mut engine = self.sessions.engine.borrow_mut();
                    engine.close_participant(self.pid, pb::DisconnectReason::SignalClose, false);
                    engine.process(now);
                }
                self.finish(SignalEnd::TooSlow);
            }
        }
    }

    /// Ends the session for the shell: it reads what is in the channel, then the reason.
    fn finish(&mut self, why: SignalEnd) {
        self.end.store(why as u8 + 1, Ordering::Release);
        self.sessions.open.borrow_mut().remove(&self.id);
        self.out = None;
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

    use pb::signal_response::Message as Resp;
    use tokio::task::LocalSet;

    use super::*;
    use crate::tests::{ROOM, decoded, engine, join_params, quiet_config};

    /// The engine closes the session while more waits for it than the channel takes. Both are
    /// seen in the same moment, and what the engine did is the reason.
    #[tokio::test]
    async fn a_session_the_engine_closed_ends_as_closed_also_with_a_full_channel() {
        let mut config = quiet_config();
        config.limits.signal_messages = 1;
        let engine = engine(&config);
        let sessions = Sessions::new(engine.clone(), &config.limits);
        let ended = async {
            let params = join_params(ROOM, "nadia");
            let joined = engine.borrow_mut().join(params, Instant::now()).unwrap();
            let pid = joined.pid;
            let mut session = sessions.open(joined);
            // Her task has not run yet: the answer to the join waits, and the goodbye after it.
            let reason = pb::DisconnectReason::RoomDeleted;
            engine.borrow_mut().close_participant(pid, reason, true);

            let first = session.signals.recv().await.expect("one message fits");
            assert!(matches!(decoded(&first), Some(Resp::Join(_))));
            assert_eq!(session.signals.recv().await, None, "and no other");
            session.signals.end()
        };
        assert_eq!(LocalSet::new().run_until(ended).await, SignalEnd::Closed);
        assert_eq!(sessions.open_count(), 0);
    }
}
