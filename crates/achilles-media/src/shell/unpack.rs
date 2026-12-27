//! The `join_request` parameter: base64, then a small protobuf wrapper, then a join request that
//! may be compressed.

use std::io::Read;

use base64ct::{Base64Url, Base64UrlUnpadded, Encoding};
use crabkit_proto as pb;
use crabkit_proto::Message as _;
use pb::wrapped_join_request::Compression;

/// Why a join request cannot be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Unreadable {
    Malformed,
    TooLarge,
}

/// Reads the parameter. The request inside may have `limit` bytes, compressed or not.
pub(crate) fn join_request(text: &str, limit: usize) -> Result<pb::JoinRequest, Unreadable> {
    let wrapped = from_base64(text).ok_or(Unreadable::Malformed)?;
    let wrapped =
        pb::WrappedJoinRequest::decode(wrapped.as_slice()).map_err(|_| Unreadable::Malformed)?;
    let packed = wrapped.join_request.as_ref();
    let unpacked;
    let request = match Compression::try_from(wrapped.compression) {
        Ok(Compression::None) => packed,
        Ok(Compression::Gzip) => {
            unpacked = gunzip(packed, limit)?;
            unpacked.as_slice()
        }
        Err(_) => return Err(Unreadable::Malformed),
    };
    if request.len() > limit {
        return Err(Unreadable::TooLarge);
    }
    pb::JoinRequest::decode(request).map_err(|_| Unreadable::Malformed)
}

/// Unpacks until the data ends or the limit is passed, whatever sizes the data claims to have.
fn gunzip(packed: &[u8], limit: usize) -> Result<Vec<u8>, Unreadable> {
    let past_the_limit = u64::try_from(limit).unwrap_or(u64::MAX).saturating_add(1);
    let mut unpacked = Vec::new();
    flate2::read::GzDecoder::new(packed)
        .take(past_the_limit)
        .read_to_end(&mut unpacked)
        .map_err(|_| Unreadable::Malformed)?;
    if unpacked.len() > limit {
        return Err(Unreadable::TooLarge);
    }
    Ok(unpacked)
}

/// Clients differ in whether they pad.
pub(crate) fn from_base64(text: &str) -> Option<Vec<u8>> {
    Base64UrlUnpadded::decode_vec(text)
        .or_else(|_| Base64Url::decode_vec(text))
        .ok()
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

    use std::io::Write;

    use super::*;

    const LIMIT: usize = 10_000;

    fn request() -> pb::JoinRequest {
        pb::JoinRequest {
            metadata: "design-review".into(),
            participant_sid: "PA_1".into(),
            ..Default::default()
        }
    }

    fn gzip(data: &[u8]) -> Vec<u8> {
        let mut packer = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        packer.write_all(data).unwrap();
        packer.finish().unwrap()
    }

    fn wrapped(compression: i32, join_request: Vec<u8>) -> Vec<u8> {
        pb::WrappedJoinRequest {
            compression,
            join_request: join_request.into(),
        }
        .encode_to_vec()
    }

    fn text(compression: Compression, join_request: Vec<u8>) -> String {
        Base64UrlUnpadded::encode_string(&wrapped(compression as i32, join_request))
    }

    #[test]
    fn a_plain_and_a_compressed_request_are_read() {
        let plain = request().encode_to_vec();
        for (compression, data) in [
            (Compression::None, plain.clone()),
            (Compression::Gzip, gzip(&plain)),
        ] {
            assert_eq!(join_request(&text(compression, data), LIMIT), Ok(request()));
        }
        let padded = Base64Url::encode_string(&wrapped(0, plain));
        assert!(padded.ends_with('='), "{padded}");
        assert_eq!(join_request(&padded, LIMIT), Ok(request()));
    }

    #[test]
    fn a_request_over_the_limit_is_refused_packed_or_not() {
        let of_size = |size: usize| {
            let empty = pb::JoinRequest {
                metadata: "m".repeat(size),
                ..Default::default()
            };
            empty.encode_to_vec()
        };
        // The tag and the length take three bytes.
        for (data, answer) in [
            (of_size(LIMIT - 3), None),
            (of_size(LIMIT - 2), Some(Unreadable::TooLarge)),
        ] {
            let plain = text(Compression::None, data.clone());
            assert_eq!(join_request(&plain, LIMIT).err(), answer);
            let packed = text(Compression::Gzip, gzip(&data));
            assert_eq!(join_request(&packed, LIMIT).err(), answer);
        }
    }

    /// 64 MiB of zeros pack into 64 KiB. Nothing past the limit is unpacked.
    #[test]
    fn unpacking_stops_at_the_limit() {
        let packed = gzip(&vec![0; 64 << 20]);
        assert!(packed.len() < 128 << 10);
        assert_eq!(gunzip(&packed, LIMIT), Err(Unreadable::TooLarge));
        // The part that would fail comes after the limit, so it is never reached.
        let mut broken = packed;
        broken.truncate(1000);
        assert_eq!(gunzip(&broken, LIMIT), Err(Unreadable::TooLarge));
        assert_eq!(gunzip(&broken, 64 << 20), Err(Unreadable::Malformed));
    }

    #[test]
    fn what_is_no_join_request_is_malformed() {
        let plain = request().encode_to_vec();
        let mut cut = gzip(&plain);
        cut.truncate(cut.len() - 12);
        for text in [
            "%%%".to_owned(),
            "a".to_owned(),
            Base64UrlUnpadded::encode_string(b"\xff\xff\xff"),
            text(Compression::Gzip, plain.clone()),
            text(Compression::Gzip, cut),
            text(Compression::None, vec![0xff; 3]),
            Base64UrlUnpadded::encode_string(&wrapped(7, plain)),
        ] {
            let read = join_request(&text, LIMIT);
            assert_eq!(read, Err(Unreadable::Malformed), "{text}");
        }
    }
}
