//! Non-cancel-safe transport writer helpers enforcing write timeout and close budget.

use std::time::{Duration, Instant};

use achilles_core::error_codes::ErrorCode;
use tokio::sync::watch;

use crate::protocol::{CLOSE_GOING_AWAY, ErrorPayload, ServerFrame};
use crate::socket::{Outbound, Transport, TransportClosed};

pub(crate) enum WriteStop {
    TransportClosed,
    DropTransport,
    Disconnect(Instant),
    Shutdown(Instant),
}

/// Sends `frame` without cancelling an in-flight `transport.send` if shutdown or disconnect
/// arrives mid-write (behaviours 30, 32, 34).
pub(crate) async fn send_frame<T: Transport>(
    transport: &mut T,
    frame: Outbound,
    write_timeout: Duration,
    close_budget: Duration,
    shutdown_rx: &mut watch::Receiver<bool>,
    disconnect_rx: &mut watch::Receiver<bool>,
) -> Result<(), WriteStop> {
    if *shutdown_rx.borrow() {
        return Err(WriteStop::Shutdown(Instant::now() + close_budget));
    }
    if *disconnect_rx.borrow() {
        return Err(WriteStop::Disconnect(Instant::now() + close_budget));
    }

    let send_fut = transport.send(frame);
    tokio::pin!(send_fut);
    let write_sleep = tokio::time::sleep(write_timeout);
    tokio::pin!(write_sleep);

    let budget_reason = loop {
        tokio::select! {
            biased;
            res = &mut send_fut => {
                return match res {
                    Ok(()) => Ok(()),
                    Err(TransportClosed) => Err(WriteStop::TransportClosed),
                };
            }
            res = shutdown_rx.changed() => {
                if res.is_ok() && *shutdown_rx.borrow() {
                    break WriteStop::Shutdown(Instant::now() + close_budget);
                }
            }
            res = disconnect_rx.changed() => {
                if res.is_ok() && *disconnect_rx.borrow() {
                    break WriteStop::Disconnect(Instant::now() + close_budget);
                }
            }
            () = &mut write_sleep => {
                return Err(WriteStop::DropTransport);
            }
        }
    };

    let deadline = match budget_reason {
        WriteStop::Shutdown(d) | WriteStop::Disconnect(d) => d,
        WriteStop::TransportClosed | WriteStop::DropTransport => {
            return Err(WriteStop::DropTransport);
        }
    };
    match tokio::time::timeout_at(deadline.into(), send_fut).await {
        Ok(Ok(())) => Err(budget_reason),
        Ok(Err(TransportClosed)) => Err(WriteStop::TransportClosed),
        Err(_) => Err(WriteStop::DropTransport),
    }
}

/// Sends one `error` frame followed by `Close(close_code)` within `deadline`.
pub(crate) async fn close_with_error<T: Transport>(
    transport: &mut T,
    code: ErrorCode,
    close_code: u16,
    request_id: &str,
    deadline: Instant,
) {
    let error_frame = ServerFrame::Error {
        error: ErrorPayload {
            code: code.as_str().to_owned(),
            message: code.message().to_owned(),
            request_id: request_id.to_owned(),
        },
    };
    if send_within_deadline(transport, Outbound::Text(error_frame.to_text()), deadline)
        .await
        .is_err()
    {
        return;
    }
    let _ = send_within_deadline(
        transport,
        Outbound::Close {
            code: close_code,
            reason: code.as_str(),
        },
        deadline,
    )
    .await;
}

/// Sends `Close(1001)` without an `error` frame within `deadline`.
pub(crate) async fn close_going_away<T: Transport>(transport: &mut T, deadline: Instant) {
    let _ = send_within_deadline(
        transport,
        Outbound::Close {
            code: CLOSE_GOING_AWAY,
            reason: "shutting down",
        },
        deadline,
    )
    .await;
}

async fn send_within_deadline<T: Transport>(
    transport: &mut T,
    frame: Outbound,
    deadline: Instant,
) -> Result<(), TransportClosed> {
    match tokio::time::timeout_at(deadline.into(), transport.send(frame)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(TransportClosed)) | Err(_) => Err(TransportClosed),
    }
}
