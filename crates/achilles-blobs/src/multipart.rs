//! Sizes of a multipart upload, and the URL a browser sends one part to.

use std::time::{Duration, SystemTime};

use achilles_core::s3_config::S3Config;

use crate::sigv4::{self, Credentials};

/// Every part but the last has exactly this many bytes: R2 refuses unequal ones.
pub const PART_SIZE: u64 = 8 * 1024 * 1024;

/// How many parts a file of `size` bytes is sent in. An empty file is refused with 0.
#[must_use]
pub fn part_count(size: u64) -> u32 {
    u32::try_from(size.div_ceil(PART_SIZE)).unwrap_or(u32::MAX)
}

/// The exact length of part `part_number` (from 1) of a file of `size` bytes, or `None` when the
/// file has no such part.
#[must_use]
pub fn part_length(size: u64, part_number: u32) -> Option<u64> {
    if !(1..=part_count(size)).contains(&part_number) {
        return None;
    }
    let before = u64::from(part_number - 1).checked_mul(PART_SIZE)?;
    Some(size.checked_sub(before)?.min(PART_SIZE))
}

/// One part of one upload.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PartTarget<'a> {
    pub key: &'a str,
    pub upload_id: &'a str,
    pub part_number: u32,
    pub length: u64,
}

/// A presigned `PUT` for one part on the public endpoint. Its length is signed, so the URL takes
/// exactly `part.length` bytes.
#[must_use]
pub fn presign_part_url(
    creds: &Credentials,
    config: &S3Config,
    part: &PartTarget<'_>,
    expires: Duration,
    now: SystemTime,
) -> String {
    let path = format!("/{}/{}", config.bucket, part.key.trim_start_matches('/'));
    let part_number = part.part_number.to_string();
    let length = part.length.to_string();
    sigv4::presign_url(
        creds,
        &sigv4::Request {
            method: "PUT",
            endpoint: &config.public_endpoint,
            path: &path,
            query: &[("partNumber", &part_number), ("uploadId", part.upload_id)],
            headers: &[("content-length", &length)],
        },
        expires,
        now,
    )
}
