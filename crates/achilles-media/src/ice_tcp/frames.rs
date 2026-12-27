//! RFC 4571 framing: each packet follows its length, 2 bytes, big endian.

use tokio::io::{AsyncRead, AsyncReadExt};

/// What a connection holds while nothing longer is under way.
const READ_CHUNK: usize = 2048;

/// Collects the bytes of a stream and gives out the packets in them.
///
/// The buffer grows only as far as the frame under way needs, so a quiet connection costs 2 KiB
/// and the largest frame 64 KiB.
#[derive(Default)]
pub(crate) struct FrameReader {
    buffer: Vec<u8>,
    /// Where the first frame that is not given out yet starts.
    start: usize,
}

impl FrameReader {
    /// The next complete packet. A frame of length 0 holds none and is passed over.
    pub(crate) fn next(&mut self) -> Option<&[u8]> {
        loop {
            let length = self.declared()?;
            let begin = self.start + 2;
            let end = begin + length;
            if self.buffer.len() < end {
                return None;
            }
            self.start = end;
            if length > 0 {
                return self.buffer.get(begin..end);
            }
        }
    }

    /// The length of the frame under way, once both bytes of it are here.
    pub(crate) fn declared(&self) -> Option<usize> {
        let (length, _) = self.buffer.get(self.start..)?.split_first_chunk::<2>()?;
        Some(usize::from(u16::from_be_bytes(*length)))
    }

    /// Reads more bytes of the stream. `Ok(0)` is its end. Call it after [`FrameReader::next`]
    /// returned `None`.
    pub(crate) async fn fill(
        &mut self,
        stream: &mut (impl AsyncRead + Unpin),
    ) -> std::io::Result<usize> {
        self.buffer.drain(..self.start);
        self.start = 0;
        let wanted = self
            .declared()
            .map_or(READ_CHUNK, |length| (2 + length).max(READ_CHUNK));
        if self.buffer.capacity() > wanted.max(2 * READ_CHUNK) {
            self.buffer.shrink_to(wanted);
        }
        self.buffer
            .reserve(wanted.saturating_sub(self.buffer.len()).max(1));
        stream.read_buf(&mut self.buffer).await
    }
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::indexing_slicing,
        reason = "tests"
    )]

    use tokio::io::AsyncWriteExt;

    use super::*;

    fn framed(packets: &[&[u8]]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for packet in packets {
            bytes.extend_from_slice(&u16::try_from(packet.len()).unwrap().to_be_bytes());
            bytes.extend_from_slice(packet);
        }
        bytes
    }

    /// Feeds `pieces` one write at a time and returns the packets that came out after each.
    async fn read_in_pieces(pieces: &[&[u8]]) -> Vec<Vec<Vec<u8>>> {
        let (mut near, mut far) = tokio::io::duplex(1 << 17);
        let mut reader = FrameReader::default();
        let mut seen = Vec::new();
        for piece in pieces {
            far.write_all(piece).await.unwrap();
            let mut left = piece.len();
            let mut packets = Vec::new();
            while left > 0 {
                left -= reader.fill(&mut near).await.unwrap();
                while let Some(packet) = reader.next() {
                    packets.push(packet.to_vec());
                }
            }
            seen.push(packets);
        }
        seen
    }

    #[tokio::test]
    async fn a_frame_split_in_the_middle_of_its_length_is_put_together() {
        let bytes = framed(&[b"first", b"second"]);
        // The cut falls between the two length bytes of the second frame.
        let (head, tail) = bytes.split_at(2 + 5 + 1);
        let seen = read_in_pieces(&[head, tail]).await;
        assert_eq!(seen, [vec![b"first".to_vec()], vec![b"second".to_vec()]]);
    }

    #[tokio::test]
    async fn a_frame_split_in_the_middle_of_its_packet_is_put_together() {
        let bytes = framed(&[b"first", b"second"]);
        let (head, tail) = bytes.split_at(2 + 3);
        let seen = read_in_pieces(&[head, tail]).await;
        assert_eq!(seen, [vec![], vec![b"first".to_vec(), b"second".to_vec()]]);
    }

    #[tokio::test]
    async fn every_cut_of_three_frames_gives_the_same_packets() {
        let big = vec![7; 3000];
        let bytes = framed(&[b"a", &big, b"", b"tail"]);
        for cut in 1..bytes.len() {
            let (head, tail) = bytes.split_at(cut);
            let seen: Vec<Vec<u8>> = read_in_pieces(&[head, tail])
                .await
                .into_iter()
                .flatten()
                .collect();
            assert_eq!(
                seen,
                [b"a".to_vec(), big.clone(), b"tail".to_vec()],
                "cut at {cut}"
            );
        }
    }

    #[tokio::test]
    async fn the_largest_frame_fits_and_the_buffer_shrinks_again() {
        let big = vec![9; usize::from(u16::MAX)];
        let bytes = framed(&[&big, b"small"]);
        let seen = read_in_pieces(&[&bytes]).await;
        assert_eq!(seen, [vec![big, b"small".to_vec()]]);

        let (mut near, mut far) = tokio::io::duplex(1 << 17);
        let mut reader = FrameReader::default();
        far.write_all(&bytes).await.unwrap();
        while reader.buffer.len() < bytes.len() {
            reader.fill(&mut near).await.unwrap();
        }
        while reader.next().is_some() {}
        far.write_all(&[0]).await.unwrap();
        reader.fill(&mut near).await.unwrap();
        assert!(
            reader.buffer.capacity() <= 2 * READ_CHUNK,
            "{}",
            reader.buffer.capacity()
        );
    }

    #[test]
    fn a_frame_of_length_zero_holds_no_packet() {
        let mut reader = FrameReader {
            buffer: framed(&[b"", b"", b"x", b""]),
            start: 0,
        };
        assert_eq!(reader.next(), Some(&b"x"[..]));
        assert_eq!(reader.next(), None);
        assert_eq!(
            reader.start,
            reader.buffer.len(),
            "the empty frames are used up"
        );
    }
}
