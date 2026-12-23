//! What a closed socket does last: it waits for the client's own close. A connection dropped with
//! unread bytes is reset by TCP, and a client that was still sending then sees 1006 instead of the
//! close code. The gateway socket and the document socket share this wait and its limit.

use std::future::Future;

use tokio::sync::{Semaphore, watch};

/// Bounds how many closed sockets wait at once.
pub struct LingerPlaces(Semaphore);

impl LingerPlaces {
    /// `max` closed sockets may wait at once.
    #[must_use]
    pub fn new(max: usize) -> Self {
        Self(Semaphore::new(max))
    }

    /// Runs `linger` until it ends or `shutdown` turns true: no shutdown waits for a peer. With no
    /// place free it returns at once, and the caller drops the connection.
    pub async fn wait(
        &self,
        mut shutdown: watch::Receiver<bool>,
        linger: impl Future<Output = ()> + Send,
    ) {
        let Ok(_place) = self.0.try_acquire() else {
            return;
        };
        let stopping = async {
            // A signal whose sender is gone never fires.
            if shutdown.wait_for(|stop| *stop).await.is_err() {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            biased;
            () = stopping => {}
            () = linger => {}
        }
    }
}
