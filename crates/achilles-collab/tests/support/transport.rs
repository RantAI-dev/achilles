//! The in-memory transport of the socket tests. The test writes inbound messages and reads what the
//! socket sends. The gate is a watch channel: while it is closed every write waits, which is how a
//! test stands in for a peer that never reads.

use achilles_collab::transport::{
    BoxFuture, DocInbound, DocOutbound, DocTransport, TransportClosed,
};
use tokio::sync::{mpsc, watch};

/// The socket's end of the pair.
pub struct ChanTransport {
    inbound: mpsc::UnboundedReceiver<DocInbound>,
    outbound: mpsc::UnboundedSender<DocOutbound>,
    gate: watch::Receiver<bool>,
}

impl DocTransport for ChanTransport {
    fn recv(&mut self) -> BoxFuture<'_, Option<DocInbound>> {
        Box::pin(async move { self.inbound.recv().await })
    }

    fn send(&mut self, frame: DocOutbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        Box::pin(async move {
            if self.gate.wait_for(|open| *open).await.is_err() {
                return Err(TransportClosed);
            }
            self.outbound.send(frame).map_err(|_| TransportClosed)
        })
    }
}

/// Both ends of one pair: the socket's transport, and the test's handles.
pub struct Ends {
    pub transport: ChanTransport,
    pub inbound: mpsc::UnboundedSender<DocInbound>,
    pub outbound: mpsc::UnboundedReceiver<DocOutbound>,
    pub gate: watch::Sender<bool>,
}

/// A new pair with the gate open.
pub fn pair() -> Ends {
    let (inbound_tx, inbound_rx) = mpsc::unbounded_channel();
    let (outbound_tx, outbound_rx) = mpsc::unbounded_channel();
    let (gate_tx, gate_rx) = watch::channel(true);
    Ends {
        transport: ChanTransport {
            inbound: inbound_rx,
            outbound: outbound_tx,
            gate: gate_rx,
        },
        inbound: inbound_tx,
        outbound: outbound_rx,
        gate: gate_tx,
    }
}
