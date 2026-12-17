//! Media type recognised from an object's first bytes. Only the first [`SNIFF_PREFIX_BYTES`] count,
//! so a rule never reads past the prefix the store keeps.

mod audio;

pub use audio::detect_upload;

/// Number of leading object bytes [`detect`] and [`detect_file`] read.
pub const SNIFF_PREFIX_BYTES: usize = 64;

/// Number of leading object bytes the store keeps for [`detect_upload`]. A browser recording's
/// Tracks element or `moov` box can sit past [`SNIFF_PREFIX_BYTES`], so this is larger.
pub const MEDIA_PROBE_BYTES: usize = 16384;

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

/// Returns the file media type the first bytes of an object announce, or `None` for any other
/// content.
///
/// Recognises the five [`detect`] types plus `image/gif`, `application/pdf`, `audio/mpeg`,
/// `audio/ogg`, `audio/wav`, `application/zip`, and `audio/mp4` for an `ftyp` box whose major
/// brand is `M4A `. Like [`detect`], only the first [`SNIFF_PREFIX_BYTES`] bytes of `prefix`
/// count. [`detect_upload`] narrows the WebM and MP4 answers further.
#[must_use]
pub fn detect_file(prefix: &[u8]) -> Option<&'static str> {
    let head = prefix.get(..SNIFF_PREFIX_BYTES.min(prefix.len()))?;

    if let Some(declared) = detect(head) {
        return Some(declared);
    }
    // An `ftyp` box with a brand [`detect`] rejects never falls through to another rule, except
    // the audio brand `M4A `.
    if head.get(4..8) == Some(b"ftyp".as_slice()) {
        if head.get(8..12) == Some(b"M4A ".as_slice()) {
            return Some("audio/mp4");
        }
        return None;
    }
    if head.starts_with(b"%PDF-") {
        return Some("application/pdf");
    }
    if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if head.starts_with(b"OggS") {
        return Some("audio/ogg");
    }
    if head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WAVE".as_slice()) {
        return Some("audio/wav");
    }
    if is_zip(head) {
        return Some("application/zip");
    }
    if is_mpeg_audio(head) {
        return Some("audio/mpeg");
    }
    None
}

fn is_zip(head: &[u8]) -> bool {
    head.starts_with(&[b'P', b'K', 0x03, 0x04])
        || head.starts_with(&[b'P', b'K', 0x05, 0x06])
        || head.starts_with(&[b'P', b'K', 0x07, 0x08])
}

fn is_mpeg_audio(head: &[u8]) -> bool {
    if head.starts_with(b"ID3") {
        return true;
    }
    let (Some(&first), Some(&second), Some(&third)) = (head.first(), head.get(1), head.get(2))
    else {
        return false;
    };
    // Frame sync: 0xFF, top three bits set, a non-reserved version, Layer II or III (Layer I is
    // excluded so a UTF-16LE byte order mark, FF FE, is never audio), then a valid bitrate and
    // sampling rate. 0xD8 (JPEG SOI) fails the sync test already; the check keeps that obvious.
    let layer = (second >> 1) & 0x03;
    first == 0xFF
        && second != 0xD8
        && second & 0xE0 == 0xE0
        && (second >> 3) & 0x03 != 0b01
        && (layer == 0b01 || layer == 0b10)
        && third >> 4 != 0x0F
        && (third >> 2) & 0x03 != 0b11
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
