//! Raster image dimensions read from the file header only: PNG IHDR, JPEG start-of-frame,
//! WebP VP8/VP8L/VP8X and the GIF logical screen descriptor. No pixel data is decoded and no
//! allocation grows with a claimed size, so a hostile header is only ever `None` or a pair of
//! numbers; [`within_cap`] decides whether the pair is acceptable.

/// Largest width or height, in pixels, a thumbnail may claim (W4-2c).
pub const THUMBNAIL_MAX_PX: u32 = 400;

/// Largest width or height, in pixels, an embedded raster image may claim.
pub const EMBEDDED_IMAGE_MAX_PX: u32 = 16_384;

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Returns `(width, height)` from an image header, or `None` when the header is missing,
/// truncated or malformed.
#[must_use]
pub fn image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.get(..8) == Some(PNG_SIGNATURE.as_slice()) {
        return png_dimensions(bytes);
    }
    if bytes.get(..2) == Some(&[0xFF, 0xD8][..]) {
        return jpeg_dimensions(bytes);
    }
    if bytes.get(..4) == Some(b"RIFF".as_slice()) && bytes.get(8..12) == Some(b"WEBP".as_slice()) {
        return webp_dimensions(bytes);
    }
    if bytes.get(..6) == Some(b"GIF87a".as_slice()) || bytes.get(..6) == Some(b"GIF89a".as_slice())
    {
        let width = le16(bytes.get(6..8)?);
        let height = le16(bytes.get(8..10)?);
        return Some((u32::from(width), u32::from(height)));
    }
    None
}

/// Returns true only when the header parses and both sides are within `1..=max_px`.
#[must_use]
pub fn within_cap(bytes: &[u8], max_px: u32) -> bool {
    match image_dimensions(bytes) {
        Some((width, height)) => (1..=max_px).contains(&width) && (1..=max_px).contains(&height),
        None => false,
    }
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.get(12..16) != Some(b"IHDR".as_slice()) {
        return None;
    }
    let width = be32(bytes.get(16..20)?);
    let height = be32(bytes.get(20..24)?);
    Some((width, height))
}

/// Start-of-frame markers: every `SOFn` except DHT (`C4`), JPG (`C8`) and DAC (`CC`).
const fn is_sof(marker: u8) -> bool {
    matches!(
        marker,
        0xC0 | 0xC1 | 0xC2 | 0xC3 | 0xC5 | 0xC6 | 0xC7 | 0xC9 | 0xCA | 0xCB | 0xCD | 0xCE | 0xCF
    )
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut pos = 2usize;
    loop {
        if bytes.get(pos) != Some(&0xFF) {
            return None;
        }
        // Skip 0xFF padding bytes; the marker is the first non-0xFF byte after the prefix.
        let mut marker_at = pos.checked_add(1)?;
        while bytes.get(marker_at) == Some(&0xFF) {
            marker_at = marker_at.checked_add(1)?;
        }
        let marker = *bytes.get(marker_at)?;
        // Start of scan or end of image before any frame: no dimensions to report.
        if marker == 0xDA || marker == 0xD9 || marker == 0x00 {
            return None;
        }
        // Standalone markers carry no length field.
        if marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            pos = marker_at.checked_add(1)?;
            continue;
        }
        let seg_len = usize::from(be16(
            bytes.get(marker_at.checked_add(1)?..marker_at.checked_add(3)?)?,
        ));
        if seg_len < 2 {
            return None;
        }
        if is_sof(marker) {
            if seg_len < 7 {
                return None;
            }
            // Length field, then precision (1 byte), height (2) and width (2), big-endian.
            let height = be16(bytes.get(marker_at.checked_add(4)?..marker_at.checked_add(6)?)?);
            let width = be16(bytes.get(marker_at.checked_add(6)?..marker_at.checked_add(8)?)?);
            return Some((u32::from(width), u32::from(height)));
        }
        pos = marker_at.checked_add(1)?.checked_add(seg_len)?;
    }
}

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    match bytes.get(12..16) {
        Some(b"VP8X") => {
            let width = le24(bytes.get(24..27)?).checked_add(1)?;
            let height = le24(bytes.get(27..30)?).checked_add(1)?;
            Some((width, height))
        }
        Some(b"VP8L") => {
            if bytes.get(20) != Some(&0x2F) {
                return None;
            }
            let packed = le32(bytes.get(21..25)?);
            let width = (packed & 0x3FFF).checked_add(1)?;
            let height = ((packed >> 14) & 0x3FFF).checked_add(1)?;
            Some((width, height))
        }
        Some(b"VP8 ") => {
            if bytes.get(23..26) != Some(&[0x9D, 0x01, 0x2A][..]) {
                return None;
            }
            let width = u32::from(le16(bytes.get(26..28)?) & 0x3FFF);
            let height = u32::from(le16(bytes.get(28..30)?) & 0x3FFF);
            Some((width, height))
        }
        _ => None,
    }
}

fn be16(bytes: &[u8]) -> u16 {
    u16::from_be_bytes([
        bytes.first().copied().unwrap_or(0),
        bytes.get(1).copied().unwrap_or(0),
    ])
}

fn le16(bytes: &[u8]) -> u16 {
    u16::from_le_bytes([
        bytes.first().copied().unwrap_or(0),
        bytes.get(1).copied().unwrap_or(0),
    ])
}

fn be32(bytes: &[u8]) -> u32 {
    u32::from_be_bytes([
        bytes.first().copied().unwrap_or(0),
        bytes.get(1).copied().unwrap_or(0),
        bytes.get(2).copied().unwrap_or(0),
        bytes.get(3).copied().unwrap_or(0),
    ])
}

fn le24(bytes: &[u8]) -> u32 {
    let b0 = u32::from(bytes.first().copied().unwrap_or(0));
    let b1 = u32::from(bytes.get(1).copied().unwrap_or(0));
    let b2 = u32::from(bytes.get(2).copied().unwrap_or(0));
    b0 | (b1 << 8) | (b2 << 16)
}

fn le32(bytes: &[u8]) -> u32 {
    u32::from_le_bytes([
        bytes.first().copied().unwrap_or(0),
        bytes.get(1).copied().unwrap_or(0),
        bytes.get(2).copied().unwrap_or(0),
        bytes.get(3).copied().unwrap_or(0),
    ])
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]
#[allow(clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&PNG_SIGNATURE);
        bytes.extend_from_slice(&13u32.to_be_bytes());
        bytes.extend_from_slice(b"IHDR");
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes
    }

    fn gif(width: u16, height: u16) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"GIF89a");
        bytes.extend_from_slice(&width.to_le_bytes());
        bytes.extend_from_slice(&height.to_le_bytes());
        bytes
    }

    /// SOI, one APP0 segment, then a start-of-frame segment for `marker`.
    fn jpeg(marker: u8, width: u16, height: u16) -> Vec<u8> {
        let mut bytes = vec![0xFF, 0xD8];
        bytes.extend_from_slice(&[0xFF, 0xE0, 0x00, 0x10]);
        bytes.extend_from_slice(b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00");
        bytes.extend_from_slice(&[0xFF, marker, 0x00, 0x11, 0x08]);
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&[0x03, 0x01, 0x22]);
        bytes
    }

    fn webp_lossy(width: u16, height: u16) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF\x00\x00\x00\x00WEBPVP8 ");
        bytes.extend_from_slice(&14u32.to_le_bytes());
        bytes.extend_from_slice(&[0, 0, 0, 0x9D, 0x01, 0x2A]);
        bytes.extend_from_slice(&width.to_le_bytes());
        bytes.extend_from_slice(&height.to_le_bytes());
        bytes
    }

    #[test]
    fn png_dimensions_come_from_ihdr() {
        assert_eq!(image_dimensions(&png(1920, 1080)), Some((1920, 1080)));
        assert_eq!(image_dimensions(&png(1, 1)), Some((1, 1)));
    }

    #[test]
    fn gif_dimensions_come_from_the_screen_descriptor() {
        assert_eq!(image_dimensions(&gif(320, 200)), Some((320, 200)));
        let mut gif87 = gif(2, 3);
        gif87[..6].copy_from_slice(b"GIF87a");
        assert_eq!(image_dimensions(&gif87), Some((2, 3)));
    }

    #[test]
    fn jpeg_dimensions_come_from_the_first_frame() {
        assert_eq!(image_dimensions(&jpeg(0xC0, 640, 480)), Some((640, 480)));
        assert_eq!(image_dimensions(&jpeg(0xC2, 800, 600)), Some((800, 600)));
        // DHT is not a frame: it is walked past, and the SOF0 after it wins.
        let mut with_dht = vec![0xFF, 0xD8, 0xFF, 0xC4, 0x00, 0x05, 1, 2, 3];
        with_dht.extend_from_slice(&jpeg(0xC0, 111, 222)[2..]);
        assert_eq!(image_dimensions(&with_dht), Some((111, 222)));
    }

    #[test]
    fn webp_dimensions_cover_lossy_lossless_and_extended() {
        assert_eq!(image_dimensions(&webp_lossy(960, 640)), Some((960, 640)));

        // VP8L: signature byte, then width-1 and height-1 in 14 bits each.
        let mut lossless = Vec::new();
        lossless.extend_from_slice(b"RIFF\x00\x00\x00\x00WEBPVP8L");
        lossless.extend_from_slice(&5u32.to_le_bytes());
        lossless.push(0x2F);
        let packed = 99u32 | (49u32 << 14);
        lossless.extend_from_slice(&packed.to_le_bytes());
        assert_eq!(image_dimensions(&lossless), Some((100, 50)));

        // VP8X: canvas size minus one in 24-bit little-endian fields.
        let mut extended = Vec::new();
        extended.extend_from_slice(b"RIFF\x00\x00\x00\x00WEBPVP8X");
        extended.extend_from_slice(&10u32.to_le_bytes());
        extended.extend_from_slice(&[0, 0, 0, 0]);
        extended.extend_from_slice(&4095u32.to_le_bytes()[..3]);
        extended.extend_from_slice(&2047u32.to_le_bytes()[..3]);
        assert_eq!(image_dimensions(&extended), Some((4096, 2048)));
    }

    #[test]
    fn caps_admit_the_boundary_and_refuse_zero_and_over() {
        assert!(within_cap(&png(400, 400), THUMBNAIL_MAX_PX));
        assert!(!within_cap(&png(401, 400), THUMBNAIL_MAX_PX));
        assert!(!within_cap(&png(400, 401), THUMBNAIL_MAX_PX));
        assert!(within_cap(&png(16_384, 16_384), EMBEDDED_IMAGE_MAX_PX));
        assert!(!within_cap(&png(16_385, 10), EMBEDDED_IMAGE_MAX_PX));
        assert!(!within_cap(&png(20_000, 20_000), EMBEDDED_IMAGE_MAX_PX));
        assert_eq!(
            image_dimensions(&png(20_000, 20_000)),
            Some((20_000, 20_000))
        );
        assert!(!within_cap(&png(0, 10), EMBEDDED_IMAGE_MAX_PX));
        assert!(!within_cap(&png(10, 0), EMBEDDED_IMAGE_MAX_PX));
    }

    #[test]
    fn truncated_and_hostile_headers_never_panic() {
        for bytes in [
            Vec::new(),
            vec![0x89],
            b"\x89PNG\r\n\x1a\n".to_vec(),
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR".to_vec(),
            b"\xff\xd8".to_vec(),
            b"\xff\xd8\xff".to_vec(),
            b"\xff\xd8\xff\xe0\xff\xff".to_vec(),
            b"\xff\xd8\xff\xda\x00\x08".to_vec(),
            b"GIF89a\x01".to_vec(),
            b"RIFF\x00\x00\x00\x00WEBPVP8 ".to_vec(),
            b"RIFF\x00\x00\x00\x00WEBPXXXX\x00\x00\x00\x00".to_vec(),
            b"plain bytes, no header".to_vec(),
        ] {
            assert_eq!(image_dimensions(&bytes), None, "{bytes:?}");
            assert!(!within_cap(&bytes, EMBEDDED_IMAGE_MAX_PX), "{bytes:?}");
        }
        // A segment length that runs past the slice end is truncated, not a panic.
        let mut overrun = jpeg(0xC0, 10, 10);
        overrun.truncate(10);
        assert_eq!(image_dimensions(&overrun), None);
        // A segment length below its own two bytes is malformed.
        let mut bad_len = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x01, 0x00];
        bad_len.extend_from_slice(&jpeg(0xC0, 1, 1)[2..]);
        assert_eq!(image_dimensions(&bad_len), None);
        // Every prefix of a valid header is safe to parse.
        for valid in [png(7, 9), gif(7, 9), jpeg(0xC1, 7, 9), webp_lossy(7, 9)] {
            for end in 0..=valid.len() {
                let _ = image_dimensions(&valid[..end]);
            }
        }
    }
}
