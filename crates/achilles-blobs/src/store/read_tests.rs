#![allow(clippy::unwrap_used, reason = "tests")]

use std::convert::Infallible;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::task::{Context, Poll};

use hyper::body::Frame;

use super::*;

const FRAME: usize = 64 * 1024;
const FRAMES: usize = 512;

/// How many frames are alive, and the most that ever were at once.
#[derive(Default)]
struct Held {
    now: AtomicUsize,
    most: AtomicUsize,
}

/// The bytes of one frame, counted until the last reader lets go of them.
struct Tracked {
    bytes: Vec<u8>,
    held: Arc<Held>,
}

impl AsRef<[u8]> for Tracked {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

impl Drop for Tracked {
    fn drop(&mut self) {
        self.held.now.fetch_sub(1, Ordering::SeqCst);
    }
}

/// A body that makes each frame only when it is asked for.
struct Frames {
    left: usize,
    held: Arc<Held>,
}

impl Body for Frames {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        if self.left == 0 {
            return Poll::Ready(None);
        }
        self.left -= 1;
        let now = self.held.now.fetch_add(1, Ordering::SeqCst) + 1;
        self.held.most.fetch_max(now, Ordering::SeqCst);
        let frame = Tracked {
            bytes: vec![7; FRAME],
            held: self.held.clone(),
        };
        Poll::Ready(Some(Ok(Frame::data(Bytes::from_owner(frame)))))
    }
}

#[tokio::test]
async fn a_large_file_is_never_whole_in_memory() {
    let held = Arc::new(Held::default());
    let body = Frames {
        left: FRAMES,
        held: held.clone(),
    };
    let size = (FRAME * FRAMES) as u64;

    let digest = digest_body(body, size, None).await.unwrap();

    assert_eq!(digest.length, size);
    assert_eq!(digest.prefix.len(), MEDIA_PROBE_BYTES);
    let expected: [u8; 32] = Sha256::digest(vec![7; FRAME * FRAMES]).into();
    assert_eq!(digest.sha256, expected);
    assert_eq!(held.most.load(Ordering::SeqCst), 1, "one frame at a time");
    assert_eq!(held.now.load(Ordering::SeqCst), 0);
}
