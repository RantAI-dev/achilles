//! The official VP8 and Opus test streams, which `scripts/media-vectors.sh` downloads.
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

use std::io::Write;
use std::path::{Path, PathBuf};

use achilles_media_codecs::{Decoded, I420, OpusTrackDecoder, VideoLimits, Vp8TrackDecoder};
use vp8_decoder::ivf::IvfReader;

#[path = "../../../vendor/vp8/crates/vp8-decoder/tests/common/md5.rs"]
#[rustfmt::skip]
#[allow(clippy::all, clippy::allow_attributes_without_reason, clippy::indexing_slicing, clippy::unwrap_used, reason = "copied code")]
mod md5;

/// `None` on a developer's machine without the streams, which is said on the terminal.
fn folder(name: &str) -> Option<PathBuf> {
    let root = std::env::var_os("ACHILLES_MEDIA_VECTORS").map_or_else(
        || PathBuf::from(std::env::var_os("HOME").unwrap()).join(".cache/achilles-media-vectors"),
        PathBuf::from,
    );
    let folder = root.join(name);
    if folder.is_dir() {
        return Some(folder);
    }
    let missing = format!(
        "{} is missing. Run scripts/media-vectors.sh",
        folder.display()
    );
    assert!(
        std::env::var_os("CI").is_none_or(|ci| ci != "true"),
        "{missing}"
    );
    // Not `eprintln!`: a passing test hides that.
    let note = format!("{missing}\nnot run: official vectors\n");
    std::io::stderr().write_all(note.as_bytes()).unwrap();
    None
}

fn picture_md5(picture: &I420<'_>) -> String {
    let mut md5 = md5::Md5::new();
    let (w, h) = (picture.width() as usize, picture.height() as usize);
    for (plane, stride, w, h) in [
        (picture.y(), picture.y_stride(), w, h),
        (
            picture.u(),
            picture.uv_stride(),
            w.div_ceil(2),
            h.div_ceil(2),
        ),
        (
            picture.v(),
            picture.uv_stride(),
            w.div_ceil(2),
            h.div_ceil(2),
        ),
    ] {
        for row in 0..h {
            md5.update(&plane[row * stride..][..w]);
        }
    }
    md5.hex()
}

#[test]
fn every_shown_vp8_picture_has_the_expected_md5() {
    let Some(folder) = folder("vp8") else { return };
    let mut streams: Vec<PathBuf> = std::fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    streams.retain(|path| path.extension().is_some_and(|e| e == "ivf"));
    streams.sort();
    assert_eq!(streams.len(), 59);
    for path in &streams {
        let stream = std::fs::read(path).unwrap();
        let list = std::fs::read_to_string(path.with_extension("ivf.md5")).unwrap();
        let expected: Vec<&str> = list
            .lines()
            .filter_map(|line| line.split_whitespace().next())
            .collect();
        let mut track = Vp8TrackDecoder::new(VideoLimits::default());
        let mut shown = Vec::new();
        for (i, frame) in IvfReader::new(&stream).unwrap().enumerate() {
            match track.decode(frame.unwrap().data) {
                Ok(Decoded::Shown(picture)) => shown.push(picture_md5(&picture)),
                Ok(Decoded::Hidden) => {}
                Err(error) => panic!("{}, frame {i}: {error}", path.display()),
            }
        }
        assert!(!shown.is_empty());
        assert_eq!(shown, expected, "{}", path.display());
    }
}

/// The packets of a stream, each with the state its range coder must end in.
fn opus_packets(stream: &[u8]) -> Vec<(u32, &[u8])> {
    let mut packets = Vec::new();
    let mut rest = stream;
    while !rest.is_empty() {
        let number = |at: usize| u32::from_be_bytes(rest[at..at + 4].try_into().unwrap());
        let (range, end) = (number(4), 8 + number(0) as usize);
        packets.push((range, &rest[8..end]));
        rest = &rest[end..];
    }
    packets
}

/// The root of the mean squared difference to an expected sound, in steps of 16 bit sound.
fn distance(sound: &[f32], path: &Path) -> f64 {
    let expected = std::fs::read(path).unwrap();
    assert_eq!(expected.len(), sound.len() * 2, "{}", path.display());
    let differences = expected.chunks_exact(2).zip(sound).map(|(bytes, &s)| {
        let expected = f64::from(i16::from_le_bytes([bytes[0], bytes[1]]));
        (f64::from(s) * 32768.0).round().clamp(-32768.0, 32767.0) - expected
    });
    (differences.map(|d| d * d).sum::<f64>() / sound.len() as f64).sqrt()
}

#[test]
fn every_opus_packet_ends_in_the_expected_state_and_sounds_as_expected() {
    let Some(folder) = folder("opus") else { return };
    for number in 1..=12 {
        let name = format!("testvector{number:02}");
        let stream = std::fs::read(folder.join(format!("{name}.bit"))).unwrap();
        let packets = opus_packets(&stream);
        assert!(!packets.is_empty());
        let (mut track, mut sound) = (OpusTrackDecoder::new().unwrap(), Vec::new());
        // The adapter keeps the state of the range coder to itself, so the codec shows it here.
        let mut codec = opus_pure::OpusDecoder::new(48_000, 2).unwrap();
        let mut buffer = vec![0.0; 5760 * 2];
        for (i, (range, packet)) in packets.iter().enumerate() {
            let samples = codec.decode(packet, 5760, &mut buffer).unwrap();
            assert_eq!(codec.final_range(), *range, "{name}, packet {i}");
            assert_eq!(
                track.decode(packet, &mut sound),
                Ok(samples),
                "{name}, packet {i}"
            );
        }
        let [stereo, no_inversion] =
            ["", "m"].map(|kind| distance(&sound, &folder.join(format!("{name}{kind}.dec"))));
        assert!(
            stereo.min(no_inversion) < 0.5,
            "{name}: {stereo} and {no_inversion}"
        );
    }
}
