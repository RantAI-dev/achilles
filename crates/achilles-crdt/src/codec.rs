//! The byte-level helpers of snapshots: the SHA-256 check of stored bytes and the bounded zstd
//! decompression. Pure functions, so the unit tests need no database.

use sha2::{Digest, Sha256};

use crate::error::CrdtError;

/// SHA-256 of `bytes`.
pub(crate) fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

/// Checks stored bytes against the length and the SHA-256 of their metadata. A mismatch is
/// `SnapshotCorrupt`, and the bytes are not used.
pub(crate) fn check_stored(
    bytes: &[u8],
    size_bytes: i64,
    sha256: &[u8; 32],
) -> Result<(), CrdtError> {
    let size_matches = i64::try_from(bytes.len()).is_ok_and(|len| len == size_bytes);
    if size_matches && digest(bytes) == *sha256 {
        Ok(())
    } else {
        Err(CrdtError::SnapshotCorrupt)
    }
}

/// Decompresses one zstd frame of at most `max_bytes`. Output longer than that, and bytes that are
/// not zstd, are `SnapshotCorrupt`.
pub(crate) fn decompress(stored: &[u8], max_bytes: usize) -> Result<Vec<u8>, CrdtError> {
    zstd::bulk::decompress(stored, max_bytes).map_err(|_| CrdtError::SnapshotCorrupt)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn zstd_round_trip_returns_the_original_bytes() {
        let raw = b"a Yjs snapshot, a few bytes long".repeat(64);
        let packed = zstd::bulk::compress(&raw, 3).expect("zstd compresses");
        let back = decompress(&packed, raw.len()).expect("the bound fits the output");
        assert_eq!(back, raw);
    }

    #[test]
    fn decompression_refuses_output_longer_than_the_bound() {
        let raw = vec![7_u8; 4096];
        let packed = zstd::bulk::compress(&raw, 3).expect("zstd compresses");
        let err = decompress(&packed, 4095).expect_err("one byte over the bound");
        assert!(matches!(err, CrdtError::SnapshotCorrupt), "got {err:?}");
        assert_eq!(decompress(&packed, 4096).expect("exactly the bound"), raw);
    }

    #[test]
    fn decompression_refuses_bytes_that_are_not_zstd() {
        let err = decompress(b"plain text, not a frame", 1024).expect_err("not zstd");
        assert!(matches!(err, CrdtError::SnapshotCorrupt), "got {err:?}");
    }

    #[test]
    fn digest_is_sha256_of_the_bytes() {
        // SHA-256("abc") from FIPS 180-2.
        let expected: [u8; 32] = [
            0xba, 0x78, 0x16, 0xbf, 0x8f, 0x01, 0xcf, 0xea, 0x41, 0x41, 0x40, 0xde, 0x5d, 0xae,
            0x22, 0x23, 0xb0, 0x03, 0x61, 0xa3, 0x96, 0x17, 0x7a, 0x9c, 0xb4, 0x10, 0xff, 0x61,
            0xf2, 0x00, 0x15, 0xad,
        ];
        assert_eq!(digest(b"abc"), expected);
    }

    #[test]
    fn check_stored_accepts_matching_bytes_and_refuses_a_mismatch() {
        let bytes = b"stored bytes";
        let size = i64::try_from(bytes.len()).unwrap();
        let sha = digest(bytes);
        check_stored(bytes, size, &sha).expect("matching size and digest");

        let err = check_stored(bytes, size + 1, &sha).expect_err("length mismatch");
        assert!(matches!(err, CrdtError::SnapshotCorrupt), "got {err:?}");

        let err = check_stored(bytes, size, &digest(b"other")).expect_err("digest mismatch");
        assert!(matches!(err, CrdtError::SnapshotCorrupt), "got {err:?}");
    }
}
