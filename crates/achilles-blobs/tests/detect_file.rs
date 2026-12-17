//! W4-12: the eleven file types [`detect_file`] recognises, plus the strictness the row asserts
//! (PDF magic at offset 0 only, RIFF/WAVE pairing, MPEG frame-sync shape, prefix cap).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]
#![allow(clippy::indexing_slicing, reason = "tests")]

use achilles_blobs::sniff::{MEDIA_PROBE_BYTES, SNIFF_PREFIX_BYTES, detect_file, detect_upload};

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
    const { assert!(MEDIA_PROBE_BYTES > SNIFF_PREFIX_BYTES) };
}

/// ffmpeg 6.1: `-f lavfi -i sine=d=1 -c:a libopus -live 1 a.webm`. The first 359 bytes, which end
/// at the Tracks element: one audio TrackEntry, with the Segment size unknown.
const OPUS_WEBM_HEAD: &str = "1a45dfa39f4286810142f7810142f2810442f381084282847765626d42878104428581021853806701ffffffffffffff114d9b74ab4dbb8b53ab841549a96653ac81a14dbb8b53ab841654ae6b53ac81cd4dbb8c53ab841254c36753ac820137ec010000000000006800000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001549a966a72ad7b1830f42404d808d4c61766636302e31362e31303057418d4c61766636302e31362e3130301654ae6be5ae010000000000005cd7810173c588aeb144149f62e7a19c810022b59c83756e648881008686415f4f50555356aa83632ea056bb8404c4b400838102e1919f8101b58840e77000000000006264811063a2934f707573486561640101380180bb0000000000";

/// ffmpeg 6.1: `-f lavfi -i testsrc=d=1:s=64x64:r=10 -f lavfi -i sine=d=1 -c:v libvpx -b:v 100k
/// -c:a libopus -shortest -live 1 av.webm`. The first 432 bytes, through Tracks: one video and one
/// audio TrackEntry.
const VIDEO_AUDIO_WEBM_HEAD: &str = "1a45dfa39f4286810142f7810142f2810442f381084282847765626d42878104428581021853806701ffffffffffffff114d9b74ab4dbb8b53ab841549a96653ac81a14dbb8b53ab841654ae6b53ac81cd4dbb8c53ab841254c36753ac820180ec010000000000006800000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001549a966a72ad7b1830f42404d808d4c61766636302e31362e31303057418d4c61766636302e31362e3130301654ae6b40adae010000000000003fd7810173c58878a093816cd1a8e79c810022b59c83756e648881008685565f56503883810123e3838405f5e100e090b08140ba81409a810255b08455b98101ae010000000000005cd7810273c5885daa3d2ead2152639c810022b59c83756e648881008686415f4f50555356aa83632ea056bb8404c4b400838102e1919f8101b58840e77000000000006264811063a2934f707573486561640101380180bb0000000000";

/// ffmpeg 6.1: `-f lavfi -i sine=d=1 -c:a aac -movflags frag_keyframe+empty_moov+default_base_moof
/// -brand isom -f mp4 frag.mp4`. The first 729 bytes: the 701-byte moov box starts at byte 28 and holds one soun track.
const FRAGMENTED_AAC_MP4_HEAD: &str = "0000001c6674797069736f6d0000020069736f6d69736f366d703431000002bd6d6f6f760000006c6d766864000000000000000000000000000003e8000000000001000001000000000000000000000000010000000000000000000000000000000100000000000000000000000000004000000000000000000000000000000000000000000000000000000000000002000001bf7472616b0000005c746b68640000000300000000000000000000000100000000000000000000000000000000000000010100000000010000000000000000000000000000000100000000000000000000000000004000000000000000000000000000015b6d646961000000206d6468640000000000000000000000000000ac440000000055c400000000002d68646c720000000000000000736f756e000000000000000000000000536f756e6448616e646c657200000001066d696e6600000010736d686400000000000000000000002464696e660000001c6472656600000000000000010000000c75726c2000000001000000ca7374626c0000007e7374736400000000000000010000006e6d703461000000000000000100000000000000000001001000000000ac44000000000036657364730000000003808080250001000480808017401500000000010d8800010d880580808005120856e50006808080010200000014627472740000000000010d8800010d880000001073747473000000000000000000000010737473630000000000000000000000147374737a000000000000000000000000000000107374636f0000000000000000000000286d766578000000207472657800000000000000010000000100000000000000000000000000000062756474610000005a6d657461000000000000002168646c7200000000000000006d6469726170706c0000000000000000000000002d696c737400000025a9746f6f0000001d6461746100000001000000004c61766636302e31362e313030";

/// ffmpeg 6.1: `-f lavfi -i sine=d=1 -c:a aac a.m4a`. The first 64 bytes: the M4A brand, a free box,
/// and the start of an mdat that comes before the moov at the end of the file.
const M4A_HEAD: &str = "0000001c667479704d344120000002004d34412069736f6d69736f3200000008667265650000231f6d646174de02004c61766336302e33312e313032000260ac";

fn hex_prefix(text: &str) -> Vec<u8> {
    hex::decode(text).unwrap()
}

#[test]
fn a_real_opus_webm_recording_is_audio_webm() {
    let head = hex_prefix(OPUS_WEBM_HEAD);
    assert_eq!(detect_file(&head), Some("video/webm"));
    assert_eq!(detect_upload(&head), Some("audio/webm"));
    // One byte short of the end of Tracks: the TrackEntry is incomplete, so the base type stays.
    assert_eq!(detect_upload(&head[..head.len() - 1]), Some("video/webm"));
}

#[test]
fn a_real_video_and_audio_webm_stays_video_webm() {
    let head = hex_prefix(VIDEO_AUDIO_WEBM_HEAD);
    assert_eq!(detect_upload(&head), Some("video/webm"));
}

#[test]
fn a_real_fragmented_aac_mp4_is_audio_mp4() {
    let head = hex_prefix(FRAGMENTED_AAC_MP4_HEAD);
    assert_eq!(detect_file(&head), Some("video/mp4"));
    assert_eq!(detect_upload(&head), Some("audio/mp4"));
    // One byte short of the end of moov: the box is incomplete, so the base type stays.
    assert_eq!(detect_upload(&head[..head.len() - 1]), Some("video/mp4"));
}

#[test]
fn a_real_m4a_is_audio_mp4_with_mdat_before_moov() {
    let head = hex_prefix(M4A_HEAD);
    assert_eq!(detect_file(&head), Some("audio/mp4"));
    assert_eq!(detect_upload(&head), Some("audio/mp4"));
}
