//! W4-12: the eleven file types [`detect_file`] recognises, plus the strictness the row asserts
//! (PDF magic at offset 0 only, RIFF/WAVE pairing, MPEG frame-sync shape, prefix cap).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]
#![allow(clippy::indexing_slicing, reason = "tests")]

use achilles_blobs::sniff::{MEDIA_PROBE_BYTES, SNIFF_PREFIX_BYTES, detect_file};

#[test]
fn recognises_all_eleven_types() {
    let cases: &[(&[u8], Option<&str>)] = &[
        (b"\xff\xd8\xff\xe0\x00\x10JFIF\x00", Some("image/jpeg")),
        (b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR", Some("image/png")),
        (b"RIFF\x24\x00\x00\x00WEBPVP8 ", Some("image/webp")),
        (b"GIF87a\x01\x00\x01\x00", Some("image/gif")),
        (b"GIF89a\x01\x00\x01\x00", Some("image/gif")),
        (b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n", Some("application/pdf")),
        (b"\x00\x00\x00\x18ftypisom\x00\x00", Some("video/mp4")),
        (
            b"\x1a\x45\xdf\xa3\x42\x86\x81\x01webm\x42",
            Some("video/webm"),
        ),
        (b"ID3\x04\x00\x00\x00\x00\x00\x00", Some("audio/mpeg")),
        (b"\xff\xfb\x90\x00\x00\x00\x00\x00", Some("audio/mpeg")),
        (b"OggS\x00\x02\x00\x00\x00\x00\x00\x00", Some("audio/ogg")),
        (b"RIFF\x24\x00\x00\x00WAVEfmt ", Some("audio/wav")),
        (
            b"PK\x03\x04\x14\x00\x00\x00\x08\x00",
            Some("application/zip"),
        ),
        (
            b"PK\x05\x06\x00\x00\x00\x00\x00\x00",
            Some("application/zip"),
        ),
        (
            b"PK\x07\x08\x00\x00\x00\x00\x00\x00",
            Some("application/zip"),
        ),
    ];
    for (prefix, expected) in cases {
        assert_eq!(detect_file(prefix), *expected, "{prefix:?}");
    }
}

#[test]
fn pdf_magic_only_counts_at_offset_zero() {
    assert_eq!(detect_file(b"%PDF-1.7\n"), Some("application/pdf"));
    assert_eq!(detect_file(b"\n%PDF-1.7\n"), None);
    assert_eq!(detect_file(b" %PDF-1.7\n"), None);
    assert_eq!(detect_file(b"%PDF"), None);
}

#[test]
fn wav_needs_riff_and_wave() {
    assert_eq!(
        detect_file(b"RIFF\x24\x00\x00\x00WAVEfmt "),
        Some("audio/wav")
    );
    assert_eq!(detect_file(b"RIFF\x24\x00\x00\x00AVI LIST"), None);
    assert_eq!(detect_file(b"RIFX\x24\x00\x00\x00WAVEfmt "), None);
    assert_eq!(detect_file(b"RIFF\x24\x00\x00\x00WAV"), None);
}

#[test]
fn mpeg_needs_id3_or_a_valid_frame_sync() {
    assert_eq!(detect_file(b"ID3\x03\x00\x00"), Some("audio/mpeg"));
    assert_eq!(detect_file(b"\xff\xfb\x00\x00"), Some("audio/mpeg"));
    assert_eq!(detect_file(b"\xff\xf3\x00\x00"), Some("audio/mpeg"));
    // Layer bits 00 are reserved, so no frame sync.
    assert_eq!(detect_file(b"\xff\xe0\x00\x00"), None);
    // Top three bits not all set.
    assert_eq!(detect_file(b"\xff\xd8\x00\x00"), None);
    // JPEG SOI stays JPEG, never MPEG.
    assert_eq!(detect_file(b"\xff\xd8\xff\xe0"), Some("image/jpeg"));
    assert_eq!(detect_file(b"\xff"), None);
    // A UTF-16LE byte order mark (FF FE, Layer I bits) is text, never audio.
    assert_eq!(detect_file(b"\xff\xfe<\x00h\x00t\x00m\x00l\x00>\x00"), None);
    assert_eq!(detect_file(b"\xff\xfeA\x00"), None);
    // Bitrate index 1111 and sampling index 11 are invalid.
    assert_eq!(detect_file(b"\xff\xfb\xf0\x00"), None);
    assert_eq!(detect_file(b"\xff\xfb\x0c\x00"), None);
}

#[test]
fn zip_needs_a_local_empty_or_spanned_header() {
    assert_eq!(detect_file(b"PK\x03\x04"), Some("application/zip"));
    assert_eq!(detect_file(b"PK\x05\x06"), Some("application/zip"));
    assert_eq!(detect_file(b"PK\x07\x08"), Some("application/zip"));
    assert_eq!(detect_file(b"PK\x01\x02"), None);
    assert_eq!(detect_file(b"PK"), None);
}

#[test]
fn unrecognised_and_short_inputs_are_none() {
    assert_eq!(detect_file(b""), None);
    assert_eq!(detect_file(b"hello world"), None);
    assert_eq!(detect_file(b"<!doctype html><script>"), None);
    assert_eq!(detect_file(b"GIF89"), None);
    assert_eq!(detect_file(b"Ogg"), None);
}

#[test]
fn an_unknown_ftyp_brand_never_falls_through() {
    let mut bytes = [0u8; 64];
    bytes[0..4].copy_from_slice(&[0x1A, 0x45, 0xDF, 0xA3]);
    bytes[4..8].copy_from_slice(b"ftyp");
    bytes[8..12].copy_from_slice(b"webm");
    assert_eq!(detect_file(&bytes), None);
}

#[test]
fn only_the_first_64_bytes_count() {
    assert_eq!(SNIFF_PREFIX_BYTES, 64);
    // "webm" beyond byte 64 does not count, exactly as in `detect`.
    let mut ebml = vec![0u8; 64];
    ebml[0..4].copy_from_slice(&[0x1A, 0x45, 0xDF, 0xA3]);
    ebml.extend_from_slice(b"webm");
    assert_eq!(detect_file(&ebml), None);
}

#[test]
fn an_ftyp_with_the_m4a_brand_is_audio_mp4() {
    // ftyp (size 20, brand "M4A ", minor version 0, compatible "M4A " and "isom"), then an mdat.
    let head = b"\x00\x00\x00\x14ftypM4A \x00\x00\x00\x00M4A isom\x00\x00\x00\x08mdat";
    assert_eq!(detect_file(head), Some("audio/mp4"));
    // The other audio brand is not a sniffed type, and an unknown brand still returns None.
    assert_eq!(
        detect_file(b"\x00\x00\x00\x14ftypM4B \x00\x00\x00\x00"),
        None
    );
    assert_eq!(
        detect_file(b"\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00"),
        None
    );
}

#[test]
fn the_probe_keeps_sixteen_kib_for_upload_sniffing() {
    assert_eq!(MEDIA_PROBE_BYTES, 16 * 1024);
    assert!(MEDIA_PROBE_BYTES > SNIFF_PREFIX_BYTES);
}
