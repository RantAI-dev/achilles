#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]

use super::*;

/// An EBML element whose size vint is `size`, length marker included.
fn element(id: &[u8], size: &[u8], payload: &[u8]) -> Vec<u8> {
    [id, size, payload].concat()
}

/// An EBML element with an 8-byte size vint.
fn ebml(id: &[u8], payload: &[u8]) -> Vec<u8> {
    let mut size = vec![0x01];
    size.extend_from_slice(&(payload.len() as u64).to_be_bytes()[1..]);
    element(id, &size, payload)
}

/// The reserved all-ones size: the element runs until its parent ends.
const UNKNOWN_SIZE: [u8; 8] = [0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF];

/// The largest size an 8-byte vint holds below the reserved value: 2^56 - 2.
const HUGE_SIZE: [u8; 8] = [0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFE];

fn webm_header() -> Vec<u8> {
    ebml(&[0x1A, 0x45, 0xDF, 0xA3], &ebml(&[0x42, 0x82], b"webm"))
}

fn segment(children: &[u8]) -> Vec<u8> {
    ebml(&[0x18, 0x53, 0x80, 0x67], children)
}

fn segment_unknown(children: &[u8]) -> Vec<u8> {
    element(&[0x18, 0x53, 0x80, 0x67], &UNKNOWN_SIZE, children)
}

fn webm(segment: &[u8]) -> Vec<u8> {
    [webm_header(), segment.to_vec()].concat()
}

fn track_entry(track_type: u8) -> Vec<u8> {
    ebml(
        &[0xAE],
        &[
            ebml(&[0xD7], &[1]),
            ebml(&[0x83], &[track_type]),
            ebml(&[0x86], b"A_OPUS"),
        ]
        .concat(),
    )
}

fn tracks(entries: &[Vec<u8>]) -> Vec<u8> {
    ebml(&[0x16, 0x54, 0xAE, 0x6B], &entries.concat())
}

fn cluster(payload_len: usize) -> Vec<u8> {
    ebml(&[0x1F, 0x43, 0xB6, 0x75], &vec![0xA3; payload_len])
}

fn void(payload_len: usize) -> Vec<u8> {
    ebml(&[0xEC], &vec![0; payload_len])
}

/// An MP4 box with a 32-bit size.
fn mp4box(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let size = u32::try_from(8 + payload.len()).unwrap();
    [size.to_be_bytes().as_slice(), kind.as_slice(), payload].concat()
}

/// An MP4 box whose 32-bit size is 1, so a 64-bit size follows the type.
fn mp4box_large(kind: &[u8; 4], large: u64, payload: &[u8]) -> Vec<u8> {
    [
        1_u32.to_be_bytes().as_slice(),
        kind.as_slice(),
        large.to_be_bytes().as_slice(),
        payload,
    ]
    .concat()
}

fn ftyp(brand: &[u8; 4]) -> Vec<u8> {
    let mut payload = brand.to_vec();
    payload.extend_from_slice(&[0, 0, 2, 0]);
    payload.extend_from_slice(b"isom");
    mp4box(b"ftyp", &payload)
}

fn hdlr(handler: &[u8; 4]) -> Vec<u8> {
    let mut payload = vec![0; 8];
    payload.extend_from_slice(handler);
    payload.extend_from_slice(&[0; 13]);
    mp4box(b"hdlr", &payload)
}

fn trak(handler: &[u8; 4]) -> Vec<u8> {
    mp4box(b"trak", &mp4box(b"mdia", &hdlr(handler)))
}

fn moov(traks: &[Vec<u8>]) -> Vec<u8> {
    mp4box(b"moov", &traks.concat())
}

/// Asserts `detect_upload` stays on the base type or its narrowed form for every prefix of
/// `file`, never panics, and returns the expected type for the whole file.
fn assert_every_truncation(file: &[u8], allowed: &[&str], whole: Option<&str>) {
    for len in 0..=file.len() {
        let got = detect_upload(&file[..len]);
        assert!(
            got.is_none() || allowed.contains(&got.unwrap()),
            "prefix {len} gave {got:?}"
        );
    }
    assert_eq!(detect_upload(file), whole);
}

#[test]
fn a_recording_with_one_audio_track_is_audio_webm() {
    // MediaRecorder-style: an unknown-size Segment and Cluster, then audio past the probe.
    let body = [
        void(4),
        tracks(&[track_entry(2)]),
        element(&[0x1F, 0x43, 0xB6, 0x75], &UNKNOWN_SIZE, &[0xA3; 20_000]),
    ]
    .concat();
    let file = webm(&segment_unknown(&body));
    assert_eq!(detect_upload(&file), Some("audio/webm"));
    assert_eq!(
        detect_upload(&file[..MEDIA_PROBE_BYTES]),
        Some("audio/webm")
    );
}

#[test]
fn a_video_and_audio_webm_is_video_webm() {
    let body = [tracks(&[track_entry(1), track_entry(2)]), cluster(100)].concat();
    assert_eq!(detect_upload(&webm(&segment(&body))), Some("video/webm"));
    let video_only = tracks(&[track_entry(1)]);
    assert_eq!(
        detect_upload(&webm(&segment(&video_only))),
        Some("video/webm")
    );
}

#[test]
fn tracks_ending_past_the_probe_keep_video_webm() {
    // Padding puts the Tracks element across byte 16384: it starts before the probe ends and
    // finishes after it. Bytes past the probe must not complete it.
    let header_len = webm_header().len() + 12;
    let padding = MEDIA_PROBE_BYTES - 10 - header_len - 9;
    let body = [void(padding), tracks(&[track_entry(2)])].concat();
    let file = webm(&segment_unknown(&body));
    assert_eq!(detect_upload(&file), Some("video/webm"));
    assert_eq!(
        detect_upload(&file[..MEDIA_PROBE_BYTES]),
        Some("video/webm")
    );
}

#[test]
fn a_cluster_before_tracks_keeps_video_webm() {
    let body = [cluster(100), tracks(&[track_entry(2)])].concat();
    assert_eq!(detect_upload(&webm(&segment(&body))), Some("video/webm"));
    let unknown = [
        element(&[0x1F, 0x43, 0xB6, 0x75], &UNKNOWN_SIZE, &[0xA3; 8]),
        tracks(&[track_entry(2)]),
    ]
    .concat();
    assert_eq!(
        detect_upload(&webm(&segment_unknown(&unknown))),
        Some("video/webm")
    );
}

#[test]
fn webm_tracks_with_a_missing_or_wrong_track_type_keep_video_webm() {
    let no_type = ebml(&[0xAE], &ebml(&[0xD7], &[1]));
    assert_eq!(
        detect_upload(&webm(&segment(&tracks(&[no_type])))),
        Some("video/webm")
    );
    assert_eq!(
        detect_upload(&webm(&segment(&tracks(&[track_entry(17)])))),
        Some("video/webm")
    );
    assert_eq!(
        detect_upload(&webm(&segment(&tracks(&[])))),
        Some("video/webm")
    );
    assert_eq!(
        detect_upload(&webm(&segment(&tracks(&[void(3)])))),
        Some("video/webm")
    );
}

#[test]
fn a_hostile_element_before_tracks_stops_the_walk() {
    // An unknown-size element other than Segment or Cluster, a zero ID byte, and an element
    // whose size is 2^56 - 2 all end the walk before Tracks.
    let unknown_void = element(&[0xEC], &UNKNOWN_SIZE, &[0; 4]);
    let huge = element(&[0xEC], &HUGE_SIZE, &[]);
    let zero_id = [0x00, 0x00, 0x00, 0x00, 0x81, 0x00];
    for hostile in [unknown_void, huge, zero_id.to_vec()] {
        let body = [hostile, tracks(&[track_entry(2)])].concat();
        assert_eq!(detect_upload(&webm(&segment(&body))), Some("video/webm"));
    }
}

#[test]
fn a_huge_segment_size_does_not_stop_the_walk() {
    let body = tracks(&[track_entry(2)]);
    let file = [
        webm_header(),
        element(&[0x18, 0x53, 0x80, 0x67], &HUGE_SIZE, &body),
    ]
    .concat();
    assert_eq!(detect_upload(&file), Some("audio/webm"));
}

#[test]
fn mp4_with_an_m4a_brand_is_audio_mp4_even_with_moov_after_mdat() {
    let file = [
        ftyp(b"M4A "),
        mp4box(b"mdat", &[0_u8; 2_000]),
        moov(&[trak(b"soun")]),
    ]
    .concat();
    assert_eq!(detect_file(&file), Some("audio/mp4"));
    assert_eq!(detect_upload(&file), Some("audio/mp4"));
}

#[test]
fn fragmented_audio_only_mp4_is_audio_mp4_for_every_isom_brand() {
    for brand in [b"isom", b"iso5", b"mp42"] {
        let file = [
            ftyp(brand),
            moov(&[trak(b"soun")]),
            mp4box(b"moof", &[0; 16]),
        ]
        .concat();
        assert_eq!(detect_upload(&file), Some("audio/mp4"), "{brand:?}");
    }
}

#[test]
fn mp4_with_a_video_and_an_audio_track_is_video_mp4() {
    let file = [ftyp(b"isom"), moov(&[trak(b"vide"), trak(b"soun")])].concat();
    assert_eq!(detect_upload(&file), Some("video/mp4"));
}

#[test]
fn mp4_with_mdat_before_moov_is_video_mp4() {
    let file = [
        ftyp(b"isom"),
        mp4box(b"mdat", &[0_u8; 64]),
        moov(&[trak(b"soun")]),
    ]
    .concat();
    assert_eq!(detect_upload(&file), Some("video/mp4"));
}

#[test]
fn mp4_moov_or_trak_that_does_not_fit_keeps_video_mp4() {
    // A moov declaring 10000 bytes when the probe holds only part of it.
    let mut moov_header = 10_000_u32.to_be_bytes().to_vec();
    moov_header.extend_from_slice(b"moov");
    let partial = [ftyp(b"isom"), moov_header, trak(b"soun")].concat();
    assert_eq!(detect_upload(&partial), Some("video/mp4"));

    // A trak with no mdia, a trak whose mdia has no hdlr, and an hdlr shorter than its handler.
    let no_mdia = mp4box(b"trak", &mp4box(b"tkhd", &[0; 4]));
    let no_hdlr = mp4box(b"trak", &mp4box(b"mdia", &mp4box(b"mdhd", &[0; 4])));
    let short_hdlr = mp4box(b"trak", &mp4box(b"mdia", &mp4box(b"hdlr", &[0; 4])));
    for trak_without_handler in [no_mdia, no_hdlr, short_hdlr] {
        let file = [ftyp(b"isom"), mp4box(b"moov", &trak_without_handler)].concat();
        assert_eq!(detect_upload(&file), Some("video/mp4"));
    }
}

#[test]
fn mp4_box_sizes_below_their_header_or_at_u64_max_stop_the_walk() {
    // Sizes 2 to 7 are smaller than the header, a 64-bit size under 16 is too, and size 0 runs
    // to the end of the file. Each one stops the walk before the audio moov that follows.
    let bad_boxes: [Vec<u8>; 4] = [
        [0, 0, 0, 2, b'f', b'r', b'e', b'e'].to_vec(),
        [0, 0, 0, 7, b'f', b'r', b'e', b'e'].to_vec(),
        [0, 0, 0, 1, b'f', b'r', b'e', b'e', 0, 0, 0, 0, 0, 0, 0, 8].to_vec(),
        [0, 0, 0, 0, b'f', b'r', b'e', b'e'].to_vec(),
    ];
    for bad in bad_boxes {
        let file = [ftyp(b"isom"), bad, moov(&[trak(b"soun")])].concat();
        assert_eq!(detect_upload(&file), Some("video/mp4"));
    }
    let huge_box = [
        ftyp(b"isom"),
        mp4box_large(b"free", u64::MAX, &[]),
        moov(&[trak(b"soun")]),
    ]
    .concat();
    assert_eq!(detect_upload(&huge_box), Some("video/mp4"));
    let huge_moov = [ftyp(b"isom"), mp4box_large(b"moov", u64::MAX, &[])].concat();
    assert_eq!(detect_upload(&huge_moov), Some("video/mp4"));
}

#[test]
fn a_walk_past_its_element_budget_keeps_the_base_type() {
    // 70 free boxes before moov: the walk stops after 64 top-level boxes.
    let mut file = ftyp(b"isom");
    for _ in 0..70 {
        file.extend(mp4box(b"free", &[]));
    }
    file.extend(moov(&[trak(b"soun")]));
    assert_eq!(detect_upload(&file), Some("video/mp4"));
}

#[test]
fn bytes_past_the_probe_never_change_the_result() {
    let file = webm(&segment_unknown(
        &[tracks(&[track_entry(2)]), cluster(20_000)].concat(),
    ));
    let mut scrambled = file.clone();
    for byte in &mut scrambled[MEDIA_PROBE_BYTES..] {
        *byte = 0xAB;
    }
    assert_eq!(detect_upload(&file), detect_upload(&scrambled));
    assert_eq!(detect_upload(&scrambled), Some("audio/webm"));
}

#[test]
fn every_truncation_of_each_fixture_keeps_base_or_narrowed_type() {
    let webm_audio = webm(&segment_unknown(
        &[void(4), tracks(&[track_entry(2)]), cluster(64)].concat(),
    ));
    assert_every_truncation(
        &webm_audio,
        &["video/webm", "audio/webm"],
        Some("audio/webm"),
    );

    let webm_video = webm(&segment(
        &[tracks(&[track_entry(1), track_entry(2)])].concat(),
    ));
    assert_every_truncation(
        &webm_video,
        &["video/webm", "audio/webm"],
        Some("video/webm"),
    );

    let mp4_audio = [
        ftyp(b"isom"),
        moov(&[trak(b"soun")]),
        mp4box(b"moof", &[0; 8]),
    ]
    .concat();
    assert_every_truncation(&mp4_audio, &["video/mp4", "audio/mp4"], Some("audio/mp4"));

    let mp4_video = [ftyp(b"isom"), moov(&[trak(b"vide"), trak(b"soun")])].concat();
    assert_every_truncation(&mp4_video, &["video/mp4", "audio/mp4"], Some("video/mp4"));
}

#[test]
fn a_probe_without_a_media_type_stays_none() {
    let probes: [&[u8]; 4] = [
        b"",
        b"hello world",
        b"\x1a\x45\xdf\xa3",
        b"\x00\x00\x00\x08ftypzzzz",
    ];
    for probe in probes {
        assert_eq!(detect_upload(probe).is_none(), detect_file(probe).is_none());
    }
}
