//! Media type recognised from an object's first bytes. Only the first [`SNIFF_PREFIX_BYTES`] count,
//! so a rule never reads past the prefix the store keeps.

/// Number of leading object bytes [`detect`] reads.
pub const SNIFF_PREFIX_BYTES: usize = 64;

// Major brands accepted for video/mp4. "M4V " keeps its trailing space (4 bytes, as stored).
const MP4_BRANDS: [&[u8; 4]; 10] = [
    b"isom", b"iso2", b"iso4", b"iso5", b"iso6", b"mp41", b"mp42", b"avc1", b"dash", b"M4V ",
];

/// Returns the media type the first bytes of an object announce, or `None` for any other content.
///
/// Recognised: `image/jpeg`, `image/png`, `image/webp`, `video/mp4`, `video/webm`. The check reads
/// only the first [`SNIFF_PREFIX_BYTES`] bytes of `prefix`; bytes past that point never change the
/// result.
#[must_use]
pub fn detect(prefix: &[u8]) -> Option<&'static str> {
    let head = prefix.get(..SNIFF_PREFIX_BYTES.min(prefix.len()))?;

    if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if head.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WEBP".as_slice()) {
        return Some("image/webp");
    }
    if head.get(4..8) == Some(b"ftyp".as_slice()) {
        let brand = head.get(8..12)?;
        if MP4_BRANDS.iter().any(|known| brand == known.as_slice()) {
            return Some("video/mp4");
        }
        return None;
    }
    if head.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) && contains(head, b"webm") {
        return Some("video/webm");
    }
    None
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use super::detect;

    #[test]
    fn ftyp_with_a_disallowed_brand_never_falls_through_to_webm() {
        let mut bytes = [0u8; 64];
        bytes[0..4].copy_from_slice(&[0x1A, 0x45, 0xDF, 0xA3]);
        bytes[4..8].copy_from_slice(b"ftyp");
        bytes[8..12].copy_from_slice(b"webm");
        assert_eq!(detect(&bytes), None);
    }
}
