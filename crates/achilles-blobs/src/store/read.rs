//! Read helpers of [`S3ObjectStore`]: the verified stream and the ranged first bytes.

use std::fmt::Display;
use std::time::Duration;

use bytes::Bytes;
use http::{HeaderMap, Method, StatusCode};
use http_body_util::BodyExt;
use hyper::body::Body;
use sha2_011::{Digest, Sha256};

use super::{S3ObjectStore, StoreError, VerifiedObject, read_bounded_body};
use crate::sniff::MEDIA_PROBE_BYTES;

impl S3ObjectStore {
    /// Shared streaming read behind [`ObjectStore::read_verified`] and
    /// [`ObjectStore::read_verified_stream`]: `Some(idle)` caps each wait for the initial response
    /// and each body frame, `None` waits unbounded like every other store method.
    pub(super) async fn read_verified_inner(
        &self,
        key: &str,
        max_bytes: u64,
        frame_idle_timeout: Option<Duration>,
    ) -> Result<VerifiedObject, StoreError> {
        let path = self.object_path(key);
        let res = match frame_idle_timeout {
            Some(idle) => {
                match tokio::time::timeout(idle, self.send_signed(Method::GET, &path, &[])).await {
                    Ok(res) => res?,
                    Err(_elapsed) => return Err(StoreError::Timeout),
                }
            }
            None => self.send_signed(Method::GET, &path, &[]).await?,
        };
        let status = res.status();
        if status == StatusCode::NOT_FOUND {
            return Err(StoreError::Missing);
        }
        if !status.is_success() {
            return Err(StoreError::Upstream(format!("GET returned {status}")));
        }
        let content_type = header_string(res.headers(), "content-type");
        let content_disposition = header_string(res.headers(), "content-disposition");

        let digest = digest_body(res.into_body(), max_bytes, frame_idle_timeout).await?;
        Ok(VerifiedObject {
            length: digest.length,
            sha256: digest.sha256,
            prefix: digest.prefix,
            content_type,
            content_disposition,
        })
    }

    pub(super) async fn read_head_inner(
        &self,
        key: &str,
        max: usize,
    ) -> Result<Vec<u8>, StoreError> {
        let Some(last) = max.checked_sub(1) else {
            return Ok(Vec::new());
        };
        let range = format!("bytes=0-{last}");
        let res = self
            .send_signed(Method::GET, &self.object_path(key), &[("range", &range)])
            .await?;
        let status = res.status();
        if status == StatusCode::NOT_FOUND {
            return Err(StoreError::Missing);
        }
        // An empty object has no first byte to hand out.
        if status == StatusCode::RANGE_NOT_SATISFIABLE {
            return Ok(Vec::new());
        }
        if !status.is_success() {
            return Err(StoreError::Upstream(format!("GET returned {status}")));
        }
        // A server that ignores the range answers 200 with everything, so the cap is applied here.
        read_bounded_body(res.into_body(), max).await
    }
}

struct BodyDigest {
    length: u64,
    sha256: [u8; 32],
    prefix: Vec<u8>,
}

/// Hashes a body one frame at a time, so memory holds the first bytes and one frame however large
/// the object is. Stops one byte past `max_bytes`.
async fn digest_body<B>(
    mut body: B,
    max_bytes: u64,
    frame_idle_timeout: Option<Duration>,
) -> Result<BodyDigest, StoreError>
where
    B: Body<Data = Bytes> + Unpin,
    B::Error: Display,
{
    let mut hasher = Sha256::new();
    let mut total: u64 = 0;
    let stop_at = max_bytes.saturating_add(1);
    let mut prefix = Vec::with_capacity(MEDIA_PROBE_BYTES);

    loop {
        let frame_opt = match frame_idle_timeout {
            Some(idle) => match tokio::time::timeout(idle, body.frame()).await {
                Ok(opt) => opt,
                Err(_elapsed) => return Err(StoreError::Timeout),
            },
            None => body.frame().await,
        };
        let Some(frame_res) = frame_opt else {
            break;
        };
        let frame =
            frame_res.map_err(|err| StoreError::Upstream(format!("GET stream error: {err}")))?;
        if let Some(chunk) = frame.data_ref() {
            let remaining = stop_at.saturating_sub(total);
            let take = usize::try_from(remaining)
                .unwrap_or(usize::MAX)
                .min(chunk.len());
            if let Some(slice) = chunk.get(..take) {
                hasher.update(slice);
                total = total.saturating_add(u64::try_from(slice.len()).unwrap_or(u64::MAX));
                let want = MEDIA_PROBE_BYTES.saturating_sub(prefix.len());
                let take = want.min(slice.len());
                prefix.extend_from_slice(slice.get(..take).unwrap_or_default());
            }
            if total >= stop_at {
                break;
            }
        }
    }

    Ok(BodyDigest {
        length: total,
        sha256: hasher.finalize().into(),
        prefix,
    })
}

fn header_string(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

#[cfg(test)]
#[path = "read_tests.rs"]
mod tests;
