//! W4-24 acceptance (plan behaviours 1 to 13): the audio types of voice recordings. The fixtures in
//! `fixtures/voice/` are ffmpeg 6 output: WebM with `-c:a libopus -live 1`, M4A with `-c:a aac`, and
//! fragmented MP4 with `-movflags frag_keyframe+empty_moov+default_base_moof -brand isom`. The
//! `chrome-151-*` files are 1.5 s MediaRecorder recordings from headless Chrome 151 with a fake
//! microphone: `audio/webm;codecs=opus`, and `audio/mp4` (which this build records as Opus in MP4).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]
#![allow(clippy::indexing_slicing, reason = "tests")]

use achilles_blobs::ContentDisposition::Inline;
use achilles_blobs::mime_policy::{clamp_disposition, response_content_type, storage_content_type};
use achilles_blobs::sniff::{MEDIA_PROBE_BYTES, detect_file, detect_upload};

const OPUS_WEBM: &[u8] = include_bytes!("fixtures/voice/ffmpeg-opus-live.webm");
const VP8_OPUS_WEBM: &[u8] = include_bytes!("fixtures/voice/ffmpeg-vp8-opus.webm");
const AAC_M4A: &[u8] = include_bytes!("fixtures/voice/ffmpeg-aac.m4a");
const AAC_FRAGMENTED_MP4: &[u8] = include_bytes!("fixtures/voice/ffmpeg-aac-fragmented.mp4");
const H264_AAC_MP4: &[u8] = include_bytes!("fixtures/voice/ffmpeg-h264-aac.mp4");
const CHROME_OPUS_WEBM: &[u8] = include_bytes!("fixtures/voice/chrome-151-opus.webm");
const CHROME_OPUS_MP4: &[u8] = include_bytes!("fixtures/voice/chrome-151-opus.mp4");

/// Each fixture with the type `detect_upload` returns for the whole file.
const FIXTURES: [(&str, &[u8], &str); 7] = [
    ("ffmpeg-opus-live.webm", OPUS_WEBM, "audio/webm"),
    ("ffmpeg-vp8-opus.webm", VP8_OPUS_WEBM, "video/webm"),
    ("ffmpeg-aac.m4a", AAC_M4A, "audio/mp4"),
    ("ffmpeg-aac-fragmented.mp4", AAC_FRAGMENTED_MP4, "audio/mp4"),
    ("ffmpeg-h264-aac.mp4", H264_AAC_MP4, "video/mp4"),
    ("chrome-151-opus.webm", CHROME_OPUS_WEBM, "audio/webm"),
    ("chrome-151-opus.mp4", CHROME_OPUS_MP4, "audio/mp4"),
];

const EBML_HEADER: [u8; 4] = [0x1A, 0x45, 0xDF, 0xA3];
const SEGMENT: [u8; 4] = [0x18, 0x53, 0x80, 0x67];
const TRACKS: [u8; 4] = [0x16, 0x54, 0xAE, 0x6B];
const CLUSTER: [u8; 4] = [0x1F, 0x43, 0xB6, 0x75];
/// An 8-byte size vint whose value bits are all ones: EBML's "unknown size".
const UNKNOWN_SIZE: [u8; 8] = [0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF];

/// The bytes `detect_upload` is handed: the first `MEDIA_PROBE_BYTES` of an object.
fn probe(bytes: &[u8]) -> &[u8] {
    &bytes[..bytes.len().min(MEDIA_PROBE_BYTES)]
}

/// The shortest EBML size vint that holds `len`.
fn vint(len: usize) -> Vec<u8> {
    let len = u64::try_from(len).expect("length fits in 64 bits");
    for width in 1usize..=8 {
        let marker = 1u64 << (7 * width);
        // The all-ones value of each width is reserved for "unknown size".
        if len < marker - 1 {
            let bytes = (marker | len).to_be_bytes();
            return bytes[8 - width..].to_vec();
        }
    }
    panic!("payload too large for the test helper");
}

fn raw_element(id: &[u8], size: &[u8], payload: &[u8]) -> Vec<u8> {
    [id, size, payload].concat()
}

fn ebml_element(id: &[u8], payload: &[u8]) -> Vec<u8> {
    raw_element(id, &vint(payload.len()), payload)
}

/// A WebM file: an EBML header naming `webm`, then a Segment of unknown size holding `children`.
fn webm(children: &[Vec<u8>]) -> Vec<u8> {
    let mut out = ebml_element(&EBML_HEADER, &ebml_element(&[0x42, 0x82], b"webm"));
    out.extend_from_slice(&SEGMENT);
    out.extend_from_slice(&UNKNOWN_SIZE);
    for child in children {
        out.extend_from_slice(child);
    }
    out
}

/// One TrackEntry. TrackType 1 is video and 2 is audio.
fn track_entry(number: u8, track_type: u8, codec: &[u8]) -> Vec<u8> {
    let mut payload = ebml_element(&[0xD7], &[number]);
    payload.extend(ebml_element(&[0x83], &[track_type]));
    payload.extend(ebml_element(&[0x86], codec));
    ebml_element(&[0xAE], &payload)
}

fn tracks(entries: &[Vec<u8>]) -> Vec<u8> {
    ebml_element(&TRACKS, &entries.concat())
}

/// A Cluster with one timecode and no blocks.
fn cluster() -> Vec<u8> {
    ebml_element(&CLUSTER, &ebml_element(&[0xE7], &[0u8]))
}

/// A Cluster whose one SimpleBlock holds `len` bytes, so the file runs past the probe.
fn big_cluster(len: usize) -> Vec<u8> {
    let mut payload = ebml_element(&[0xE7], &[0u8]);
    payload.extend(ebml_element(&[0xA3], &vec![0x5Au8; len]));
    ebml_element(&CLUSTER, &payload)
}

/// A Void element of `len` bytes.
fn void(len: usize) -> Vec<u8> {
    ebml_element(&[0xEC], &vec![0u8; len])
}

fn mp4_box(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let size = u32::try_from(8 + payload.len()).expect("test box fits in 32 bits");
    let mut out = size.to_be_bytes().to_vec();
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    out
}

/// A box with a 64-bit size field (`size` = 1) holding `largesize` as the whole box length.
fn mp4_box_largesize(kind: &[u8; 4], largesize: u64) -> Vec<u8> {
    let mut out = 1u32.to_be_bytes().to_vec();
    out.extend_from_slice(kind);
    out.extend_from_slice(&largesize.to_be_bytes());
    out
}

fn ftyp(major: &[u8; 4], compatible: &[&[u8; 4]]) -> Vec<u8> {
    let mut payload = major.to_vec();
    payload.extend_from_slice(&[0u8; 4]);
    for brand in compatible {
        payload.extend_from_slice(*brand);
    }
    mp4_box(b"ftyp", &payload)
}

/// An `hdlr` box whose handler type sits at offset 16 of the box (8-byte header, version and flags,
/// pre_defined, then the handler type).
fn hdlr(handler: &[u8; 4]) -> Vec<u8> {
    let mut payload = vec![0u8; 8];
    payload.extend_from_slice(handler);
    payload.extend_from_slice(&[0u8; 13]);
    mp4_box(b"hdlr", &payload)
}

/// A `trak` with a `mdia` that holds one `hdlr` of handler type `handler`.
fn trak(handler: &[u8; 4]) -> Vec<u8> {
    mp4_box(b"trak", &mp4_box(b"mdia", &hdlr(handler)))
}

fn moov(traks: &[Vec<u8>]) -> Vec<u8> {
    mp4_box(b"moov", &traks.concat())
}

/// `fixture` cut or padded to exactly the probe size, then `tail` appended past the probe.
fn with_tail(fixture: &[u8], tail: &[u8]) -> Vec<u8> {
    let mut out = fixture.to_vec();
    out.resize(MEDIA_PROBE_BYTES, 0);
    out.extend_from_slice(tail);
    out
}

#[test]
fn a_chrome_or_firefox_opus_recording_is_audio_webm() {
    assert_eq!(detect_upload(probe(CHROME_OPUS_WEBM)), Some("audio/webm"));
    assert_eq!(detect_upload(probe(OPUS_WEBM)), Some("audio/webm"));
    // The base check still reads the file as video/webm; only the Tracks element narrows it.
    assert_eq!(detect_file(OPUS_WEBM), Some("video/webm"));
}

#[test]
fn a_webm_with_a_video_and_an_audio_track_is_video_webm() {
    let file = webm(&[
        tracks(&[track_entry(1, 1, b"V_VP8"), track_entry(2, 2, b"A_OPUS")]),
        cluster(),
    ]);
    assert_eq!(detect_upload(&file), Some("video/webm"));
    assert_eq!(detect_upload(probe(VP8_OPUS_WEBM)), Some("video/webm"));
    // The audio-only twin of the same file narrows, so the rule turns on the track types.
    let audio_only = webm(&[tracks(&[track_entry(1, 2, b"A_OPUS")]), cluster()]);
    assert_eq!(detect_upload(&audio_only), Some("audio/webm"));
}

#[test]
fn a_webm_whose_tracks_end_past_the_probe_stays_video_webm() {
    // The Tracks element is about 17 KB, so its last byte lies past byte 16384.
    let file = webm(&[
        tracks(&[track_entry(1, 2, b"A_OPUS"), void(17_000)]),
        cluster(),
    ]);
    assert!(file.len() > MEDIA_PROBE_BYTES);
    assert_eq!(detect_upload(probe(&file)), Some("video/webm"));
}

#[test]
fn a_webm_with_a_cluster_before_tracks_stays_video_webm() {
    let file = webm(&[cluster(), tracks(&[track_entry(1, 2, b"A_OPUS")])]);
    assert_eq!(detect_upload(&file), Some("video/webm"));
}

#[test]
fn an_m4a_brand_is_audio_mp4_wherever_moov_sits() {
    assert_eq!(detect_file(AAC_M4A), Some("audio/mp4"));
    assert_eq!(detect_upload(AAC_M4A), Some("audio/mp4"));
    // moov after mdat, as a plain .m4a writes it.
    let mut file = ftyp(b"M4A ", &[b"M4A ", b"isom"]);
    file.extend(mp4_box(b"mdat", &[0u8; 64]));
    file.extend(moov(&[trak(b"soun")]));
    assert_eq!(detect_file(&file), Some("audio/mp4"));
    assert_eq!(detect_upload(&file), Some("audio/mp4"));
}

#[test]
fn a_fragmented_audio_only_mp4_is_audio_mp4() {
    assert_eq!(detect_upload(AAC_FRAGMENTED_MP4), Some("audio/mp4"));
    assert_eq!(detect_upload(CHROME_OPUS_MP4), Some("audio/mp4"));
    for brand in [b"isom", b"iso5", b"mp42"] {
        let mut file = ftyp(brand, &[brand]);
        file.extend(moov(&[trak(b"soun")]));
        file.extend(mp4_box(b"moof", &[0u8; 16]));
        file.extend(mp4_box(b"mdat", &[0u8; 64]));
        assert_eq!(detect_upload(&file), Some("audio/mp4"), "brand {brand:?}");
    }
}

#[test]
fn an_isom_mp4_with_a_video_and_an_audio_track_is_video_mp4() {
    assert_eq!(detect_upload(H264_AAC_MP4), Some("video/mp4"));
    let mut file = ftyp(b"isom", &[b"isom"]);
    file.extend(moov(&[trak(b"soun"), trak(b"vide")]));
    assert_eq!(detect_upload(&file), Some("video/mp4"));
}

#[test]
fn an_isom_mp4_with_mdat_before_moov_is_video_mp4() {
    let mut file = ftyp(b"isom", &[b"isom"]);
    file.extend(mp4_box(b"mdat", &[0u8; 64]));
    file.extend(moov(&[trak(b"vide"), trak(b"soun")]));
    assert_eq!(detect_upload(&file), Some("video/mp4"));
}

#[test]
fn every_truncation_of_every_fixture_keeps_to_its_container() {
    for (name, bytes, narrowed) in FIXTURES {
        for len in 0..=bytes.len() {
            let prefix = &bytes[..len];
            let got = detect_upload(prefix);
            match detect_file(prefix) {
                None => assert_eq!(got, None, "{name} cut at {len} bytes"),
                Some(base) => assert!(
                    got == Some(base) || got == Some(narrowed),
                    "{name} cut at {len} bytes: got {got:?}, base {base}, narrowed {narrowed}"
                ),
            }
        }
    }
}

#[test]
fn hostile_sizes_never_panic_and_keep_the_base_type() {
    // A 64-bit box size of u64::MAX: the box runs past the probe, so the walk stops before moov.
    let mut largest = ftyp(b"isom", &[b"isom"]);
    largest.extend(mp4_box_largesize(b"free", u64::MAX));
    largest.extend(moov(&[trak(b"soun")]));
    assert_eq!(detect_upload(&largest), Some("video/mp4"));

    // A 32-bit size of 0 or 2 (under the 8-byte header) and a 64-bit size of 8 (under 16).
    for short in [0u32, 2] {
        let mut file = ftyp(b"isom", &[b"isom"]);
        file.extend_from_slice(&short.to_be_bytes());
        file.extend_from_slice(b"free");
        file.extend(moov(&[trak(b"soun")]));
        assert_eq!(detect_upload(&file), Some("video/mp4"), "size {short}");
    }
    let mut short64 = ftyp(b"isom", &[b"isom"]);
    short64.extend(mp4_box_largesize(b"free", 8));
    short64.extend(moov(&[trak(b"soun")]));
    assert_eq!(detect_upload(&short64), Some("video/mp4"));

    // EBML: a Tracks element of unknown size stops the walk; so does a size of 2^56 - 2 (the
    // largest value a size vint holds), and so does a size vint that starts with 0x00.
    let entry = track_entry(1, 2, b"A_OPUS");
    let unknown = webm(&[raw_element(&TRACKS, &UNKNOWN_SIZE, &entry)]);
    assert_eq!(detect_upload(&unknown), Some("video/webm"));
    let huge = webm(&[raw_element(
        &TRACKS,
        &[0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFE],
        &entry,
    )]);
    assert_eq!(detect_upload(&huge), Some("video/webm"));
    let malformed = webm(&[raw_element(&TRACKS, &[0x00], &entry)]);
    assert_eq!(detect_upload(&malformed), Some("video/webm"));
}

#[test]
fn bytes_past_the_probe_never_change_the_result() {
    assert_eq!(MEDIA_PROBE_BYTES, 16_384);
    for (name, bytes, expected) in FIXTURES {
        assert_eq!(
            detect_upload(&with_tail(bytes, &[])),
            Some(expected),
            "{name}"
        );
        let tails = [
            vec![0xFFu8; 1],
            vec![0x00u8; 8_000],
            (0..=255u8).cycle().take(9_000).collect::<Vec<u8>>(),
        ];
        for tail in tails {
            assert_eq!(
                detect_upload(&with_tail(bytes, &tail)),
                Some(expected),
                "{name} with a {}-byte tail",
                tail.len()
            );
        }
    }

    // A WebM longer than the probe: the Tracks lies inside it, and the bytes past it are a Cluster.
    let mut long = webm(&[tracks(&[track_entry(1, 2, b"A_OPUS")]), big_cluster(20_000)]);
    assert!(long.len() > MEDIA_PROBE_BYTES);
    assert_eq!(detect_upload(&long), Some("audio/webm"));
    for fill in [0x00u8, 0xFF, 0x5A] {
        let mut changed = long.clone();
        for byte in &mut changed[MEDIA_PROBE_BYTES..] {
            *byte = fill;
        }
        assert_eq!(
            detect_upload(&changed),
            Some("audio/webm"),
            "fill {fill:#04x}"
        );
    }
    long.extend_from_slice(&[0xEEu8; 4_096]);
    assert_eq!(detect_upload(&long), Some("audio/webm"));
}

#[test]
fn a_narrowing_walk_that_cannot_prove_the_track_kinds_keeps_the_base_type() {
    // A TrackEntry without a TrackType element.
    let mut untyped = ebml_element(&[0xD7], &[1u8]);
    untyped.extend(ebml_element(&[0x86], b"A_OPUS"));
    let file = webm(&[tracks(&[ebml_element(&[0xAE], &untyped)])]);
    assert_eq!(detect_upload(&file), Some("video/webm"));

    // A trak with no hdlr, and a moov with no trak at all.
    let mut no_handler = ftyp(b"isom", &[b"isom"]);
    no_handler.extend(moov(&[mp4_box(b"trak", &[0u8; 8])]));
    assert_eq!(detect_upload(&no_handler), Some("video/mp4"));
    let mut no_trak = ftyp(b"isom", &[b"isom"]);
    no_trak.extend(moov(&[]));
    assert_eq!(detect_upload(&no_trak), Some("video/mp4"));

    // mdat or moof before moov: the walk does not look past the media data.
    let mut mdat_first = ftyp(b"isom", &[b"isom"]);
    mdat_first.extend(mp4_box(b"mdat", &[0u8; 64]));
    mdat_first.extend(moov(&[trak(b"soun")]));
    assert_eq!(detect_upload(&mdat_first), Some("video/mp4"));
    let mut moof_first = ftyp(b"isom", &[b"isom"]);
    moof_first.extend(mp4_box(b"moof", &[0u8; 16]));
    moof_first.extend(moov(&[trak(b"soun")]));
    assert_eq!(detect_upload(&moof_first), Some("video/mp4"));
}

#[test]
fn audio_types_are_stored_under_their_own_name() {
    assert_eq!(storage_content_type("audio/mp4"), "audio/mp4");
    assert_eq!(storage_content_type("audio/webm"), "audio/webm");
}

#[test]
fn a_download_signs_an_audio_type_only_when_the_sniff_matches_it() {
    assert_eq!(
        response_content_type("audio/webm", Some("audio/webm"), false),
        "audio/webm"
    );
    assert_eq!(
        response_content_type("audio/mp4", Some("audio/mp4"), false),
        "audio/mp4"
    );
    assert_eq!(
        response_content_type("audio/webm", Some("video/webm"), false),
        "application/octet-stream"
    );
}

#[test]
fn audio_mp4_and_audio_webm_render_inline() {
    assert_eq!(clamp_disposition(Inline, Some("audio/mp4")), Inline);
    assert_eq!(clamp_disposition(Inline, Some("audio/webm")), Inline);
}
