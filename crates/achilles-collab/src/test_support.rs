//! Test controls the acceptance tests drive, behind the `test-support` feature. A gate parks the
//! one caller that reaches it while armed, so a test can put its own action between two steps
//! that otherwise run back to back, then let the caller go with `release`.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tokio::sync::watch;

/// A one-shot pause: while armed, the first caller of `park` waits until `release`.
pub struct PauseGate {
    armed: AtomicBool,
    taken: AtomicBool,
    reached: watch::Sender<bool>,
    released: watch::Sender<bool>,
}

impl PauseGate {
    /// A disarmed gate: `park` returns at once until `arm` is called.
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            armed: AtomicBool::new(false),
            taken: AtomicBool::new(false),
            reached: watch::channel(false).0,
            released: watch::channel(false).0,
        })
    }

    /// Arms the gate: the next `park` caller stops and stays stopped until `release`.
    pub fn arm(&self) {
        self.taken.store(false, Ordering::SeqCst);
        self.reached.send_replace(false);
        self.released.send_replace(false);
        self.armed.store(true, Ordering::SeqCst);
    }

    /// Stops the first armed caller until `release`; every other caller goes through.
    pub(crate) async fn park(&self) {
        if !self.armed.load(Ordering::SeqCst) || self.taken.swap(true, Ordering::SeqCst) {
            return;
        }
        self.reached.send_replace(true);
        let mut released = self.released.subscribe();
        let _ = released.wait_for(|open| *open).await;
    }

    /// Resolves once an armed caller has parked.
    pub async fn wait_reached(&self) {
        let mut reached = self.reached.subscribe();
        let _ = reached.wait_for(|set| *set).await;
    }

    /// Lets the parked caller go on, and disarms the gate.
    pub fn release(&self) {
        self.armed.store(false, Ordering::SeqCst);
        self.released.send_replace(true);
    }
}
