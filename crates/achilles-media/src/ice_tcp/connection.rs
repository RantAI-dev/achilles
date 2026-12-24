//! One ICE over TCP connection, from its first byte to its end.

use std::time::Duration;

use crabkit_rtc::queue::LocalQueue;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::time::{Instant, timeout, timeout_at};

use super::frames::FrameReader;
use super::registry::Connection;

/// The first frame has to be complete this long after the connection was accepted. A client
/// connects in order to send its first check, so a socket that sends nothing is not one.
pub const FIRST_FRAME: Duration = Duration::from_secs(5);

/// A connection without a packet for this long is closed. A live ICE pair is checked every few
/// seconds, and after 30 seconds without an answer the ICE agents give the pair up themselves.
pub const IDLE: Duration = Duration::from_secs(30);

/// A write that makes no progress for this long closes the connection: the peer does not read.
pub const WRITE_STALL: Duration = Duration::from_secs(10);

/// No binding request is this long. Whoever sends a longer first frame is refused when its length
/// arrives, so a peer the engine does not know costs 2 KiB at most, not 64.
pub const FIRST_FRAME_MAX: usize = 2048;

/// What one write call may carry. Past it the buffer is given back instead of being kept.
const WRITE_KEEP: usize = 1 << 16;

/// Serves the connection until its peer closes it, a limit ends it or its task is dropped.
/// In each case dropping `connection` takes it from the engine again.
pub(crate) async fn serve<S>(stream: S, mut connection: Connection)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (mut reading, mut writing) = tokio::io::split(stream);
    let mut frames = FrameReader::default();
    let Ok(Some(first)) = timeout(FIRST_FRAME, first_frame(&mut reading, &mut frames)).await else {
        return;
    };
    if !connection.is_for_the_engine(&first) {
        return;
    }
    let queue = connection.hand_to_engine();
    connection.packet(&first);
    carry(&mut reading, &mut writing, &mut frames, &connection, &queue).await;
}

/// Carries packets both ways until one way ends: the peer closed or went quiet, or it stopped
/// taking what the engine sends.
pub(super) async fn carry(
    reading: &mut (impl AsyncRead + Unpin),
    writing: &mut (impl AsyncWrite + Unpin),
    frames: &mut FrameReader,
    connection: &Connection,
    queue: &LocalQueue<Vec<u8>>,
) {
    tokio::select! {
        () = read(reading, frames, connection) => {}
        () = write(writing, queue) => {}
    }
}

/// The first packet, or `None` when the stream ends first or announces a frame that cannot be a
/// binding request. Frames of length 0 are passed over and do not count.
async fn first_frame(
    stream: &mut (impl AsyncRead + Unpin),
    frames: &mut FrameReader,
) -> Option<Vec<u8>> {
    loop {
        if let Some(packet) = frames.next() {
            return Some(packet.to_vec());
        }
        if frames
            .declared()
            .is_some_and(|length| length > FIRST_FRAME_MAX)
        {
            return None;
        }
        if !matches!(frames.fill(stream).await, Ok(read) if read > 0) {
            return None;
        }
    }
}

/// Hands every packet to the engine until the stream ends or [`IDLE`] passes without one.
/// Frames of length 0 and bytes of an unfinished frame do not count as activity.
async fn read(
    stream: &mut (impl AsyncRead + Unpin),
    frames: &mut FrameReader,
    connection: &Connection,
) {
    let mut last_packet = Instant::now();
    loop {
        while let Some(packet) = frames.next() {
            connection.packet(packet);
            last_packet = Instant::now();
        }
        if !matches!(timeout_at(last_packet + IDLE, frames.fill(stream)).await, Ok(Ok(read)) if read > 0)
        {
            return;
        }
    }
}

/// Writes what the engine queues until a write stalls or fails. The queue has a limit of its
/// own and drops what does not fit, so a peer that reads slowly loses packets, never memory.
async fn write(stream: &mut (impl AsyncWrite + Unpin), queue: &LocalQueue<Vec<u8>>) {
    let mut batch = Vec::new();
    let mut bytes = Vec::new();
    while queue.drain_into(&mut batch).await {
        for frame in batch.drain(..) {
            bytes.extend_from_slice(&frame);
        }
        if !write_all(stream, &bytes).await {
            return;
        }
        if bytes.capacity() > WRITE_KEEP {
            bytes = Vec::new();
        }
        bytes.clear();
    }
}

/// `false` when the stream failed or took nothing for [`WRITE_STALL`]. Every byte the peer
/// takes starts the time anew.
async fn write_all(stream: &mut (impl AsyncWrite + Unpin), mut bytes: &[u8]) -> bool {
    while !bytes.is_empty() {
        let Ok(Ok(written)) = timeout(WRITE_STALL, stream.write(bytes)).await else {
            return false;
        };
        let Some(rest) = bytes.get(written..).filter(|_| written > 0) else {
            return false;
        };
        bytes = rest;
    }
    true
}
